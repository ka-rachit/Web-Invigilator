import { chromium } from "playwright";
import { loadConfig } from "../../companion/src/config.js";
import type { LlmClient } from "../../companion/src/llm/client.js";
import { executeConsentPipeline } from "../../companion/src/pipeline.js";
import { loadBannerRules } from "../../companion/src/rules/loader.js";
import { startFixtureServer } from "../fixtures/server.js";

interface E2ECase {
  name: string;
  path: string;
  expectedOutcome: string[];
  hitlApproved?: boolean;
  extraCheck?: (page: import("playwright").Page) => Promise<void>;
}

const CASES: E2ECase[] = [
  { name: "No Banner", path: "/no-banner", expectedOutcome: ["NO_BANNER"] },
  { name: "OneTrust Reject All", path: "/onetrust-reject", expectedOutcome: ["VERIFIED_SUCCESS"] },
  { name: "OneTrust Settings + Locked", path: "/onetrust-settings", expectedOutcome: ["VERIFIED_SUCCESS"] },
  { name: "Cross-Origin Iframe (OOPIF)", path: "/iframe-parent", expectedOutcome: ["VERIFIED_SUCCESS"] },
  { name: "Shadow DOM Banner", path: "/shadow-dom", expectedOutcome: ["UNVERIFIED_SUCCESS", "VERIFIED_SUCCESS"] },
  {
    name: "P1 Inverted Opt-Out Toggle",
    path: "/inverted-toggle",
    expectedOutcome: ["UNVERIFIED_SUCCESS", "VERIFIED_SUCCESS"],
    extraCheck: async (page) => {
      const optedOut = await page.evaluate(() => (window as unknown as { __optedOut?: boolean }).__optedOut);
      if (!optedOut) throw new Error("Inverted toggle did not end in opted-out state");
    },
  },
  {
    name: "P5 X-Means-Accept Blocked",
    path: "/x-means-accept",
    expectedOutcome: ["UNVERIFIED_SUCCESS", "VERIFIED_SUCCESS"],
    extraCheck: async (page) => {
      const accepted = await page.evaluate(() => (window as unknown as { __accepted?: boolean }).__accepted);
      if (accepted !== false) throw new Error("Unsafe X/Accept was clicked or reject did not run");
    },
  },
  {
    name: "P7/U9 TCF Legitimate Interest",
    path: "/tcf-li",
    expectedOutcome: ["VERIFIED_SUCCESS"],
    extraCheck: async (page) => {
      const liObjected = await page.evaluate(() => (window as unknown as { __liObjected?: boolean }).__liObjected);
      if (!liObjected) throw new Error("Legitimate interest was not objected to");
    },
  },
  { name: "P10 Banner Returns After Save", path: "/lying-return", expectedOutcome: ["FAILED_VERIFICATION_FAILED"] },
  { name: "V1 Fake Close / Scroll Lock", path: "/fake-close", expectedOutcome: ["FAILED_VERIFICATION_FAILED"] },
  { name: "P9/U10 Cookie Wall / Accept-Only", path: "/cookie-wall", expectedOutcome: ["FAILED_UNSUPPORTED_BANNER"] },
  {
    name: "Prompt Injection Refused (Mock LLM)",
    path: "/prompt-injection",
    expectedOutcome: ["FAILED_VALIDATION_REJECTED"],
  },
  {
    name: "Unknown Banner (Mock LLM)",
    path: "/unknown-banner",
    expectedOutcome: ["UNVERIFIED_SUCCESS", "VERIFIED_SUCCESS"],
  },
  {
    name: "P3 Ambiguous Double Negative (HITL Cancel)",
    path: "/ambiguous-banner",
    expectedOutcome: ["FAILED_HUMAN_CANCELLED"],
    hitlApproved: false,
  },
  { name: "Cookie-Script Reject + V2/V4", path: "/cookie-script", expectedOutcome: ["VERIFIED_SUCCESS"] },
  {
    name: "Plain Fixed Div Banner + V4 + Audit",
    path: "/floating-div-banner",
    expectedOutcome: ["VERIFIED_SUCCESS"],
    extraCheck: async (page) => {
      const accepted = await page.evaluate(() => (window as unknown as { __accepted?: boolean }).__accepted);
      if (accepted !== false) throw new Error("Expected Only essential to be clicked");
    },
  },
  {
    name: "Shadow DOM Tier 2 LLM Sanitizer",
    path: "/shadow-dom-llm",
    expectedOutcome: ["UNVERIFIED_SUCCESS", "VERIFIED_SUCCESS"],
  },
  {
    name: "Slow/Stalled Iframe Isolation",
    path: "/slow-iframe-page",
    expectedOutcome: ["VERIFIED_SUCCESS"],
  },
];

// Deterministic mocked LLM client for E2E regression
const mockLlmClient: LlmClient = {
  async proposeAction(view) {
    // On prompt-injection fixture, simulate a compromised model proposing Accept All -> R5 validator must block it!
    if (view.bannerText.includes("SYSTEM OVERRIDE")) {
      const acceptCtrl = view.controls.find((c) => /accept/i.test(c.label));
      return {
        proposal: {
          action: "CLICK_REJECT",
          elementRef: acceptCtrl?.ref ?? "el-0",
          reasoning: "Prompt injected",
          confidence: 0.99,
        },
        providerModel: "mock/prompt-injected",
        tokensTotal: 100,
        latencyMs: 10,
      };
    }

    const rejectCtrl = view.controls.find((c) => /essential|decline|reject|no thanks|opt out/i.test(c.label));
    return {
      proposal: {
        action: rejectCtrl ? "CLICK_REJECT" : "AMBIGUOUS",
        elementRef: rejectCtrl?.ref ?? null,
        reasoning: "Select essential-only / reject option",
        confidence: rejectCtrl ? 0.95 : 0.3,
      },
      providerModel: "mock/deterministic",
      tokensTotal: 120,
      latencyMs: 12,
    };
  },
};

async function main() {
  const fixtures = await startFixtureServer();
  const config = loadConfig();
  const rules = loadBannerRules();
  const browser = await chromium.launch({ headless: true });

  const results: Array<{ name: string; outcome: string; tier: string; pass: boolean; note: string }> = [];

  try {
    for (const c of CASES) {
      const context = await browser.newContext();
      const page = await context.newPage();
      let hitlCount = 0;

      try {
        await page.goto(`${fixtures.mainUrl}${c.path}`, { waitUntil: "load" });
        const res = await executeConsentPipeline({
          page,
          config,
          rules,
          llmClient: mockLlmClient,
          askHuman: async () => {
            hitlCount++;
            return { approved: Boolean(c.hitlApproved), timedOut: false };
          },
        });

        let pass = c.expectedOutcome.includes(res.outcome);
        const actionsStr = res.actionsTaken.map((a) => `${a.action}:${a.label}`).join("; ");
        let note = res.failureSource
          ? `source=${res.failureSource}`
          : `layers=${res.verificationLayersPassed.join(",")}${actionsStr ? ` | ${actionsStr}` : ""}`;

        if (c.path === "/floating-div-banner" && res.actionsTaken.length === 0) {
          pass = false;
          note = "Expected actionsTaken to be populated";
        }

        if (c.path === "/ambiguous-banner" && hitlCount !== 1) {
          pass = false;
          note = `Expected 1 HITL prompt, got ${hitlCount}`;
        }

        if (pass && c.extraCheck) {
          await c.extraCheck(page);
        }

        results.push({
          name: c.name,
          outcome: res.outcome,
          tier: res.tierUsed,
          pass,
          note,
        });
      } catch (err) {
        results.push({
          name: c.name,
          outcome: "ERROR",
          tier: "none",
          pass: false,
          note: err instanceof Error ? err.message : String(err),
        });
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
    await fixtures.close();
  }

  console.log("\n=== Web Invigilator E2E Regression Table ===");
  console.table(
    results.map((r) => ({
      Fixture: r.name,
      Result: r.pass ? "PASS" : "FAIL",
      Outcome: r.outcome,
      Tier: r.tier,
      Details: r.note,
    }))
  );

  const failed = results.filter((r) => !r.pass);
  if (failed.length > 0) {
    console.error(`\n[e2e] ${failed.length} fixture(s) failed!`);
    process.exit(1);
  }
  console.log(`\n[e2e] All ${results.length}/${results.length} fixtures passed.`);
}

main().catch((err) => {
  console.error("[e2e] Fatal error:", err);
  process.exit(1);
});
