import type { Frame } from "playwright";
import type { ActionAuditEntry } from "../../../shared/protocol.js";
import type { CompanionConfig } from "../config.js";
import type { LlmClient } from "./client.js";
import { extractSanitizedBanner } from "./sanitizer.js";
import { validateLlmProposal } from "./validator.js";

export interface Tier2Result {
  status: "acted" | "cookie_wall" | "ambiguous" | "validation_rejected" | "llm_error";
  stepsCount: number;
  actionsTaken: ActionAuditEntry[];
  llmCalls: number;
  tokensTotal: number;
  llmLatencyMs: number;
  providerModel: string | null;
  proposedActionSummary?: string;
  reason?: string;
  executeAmbiguousAction?: () => Promise<void>;
}

export async function runTier2Llm(
  frame: Frame,
  bannerSelector: string | null,
  llmClient: LlmClient,
  config: CompanionConfig
): Promise<Tier2Result> {
  let stepsCount = 0;
  const actionsTaken: ActionAuditEntry[] = [];
  let llmCalls = 0;
  let tokensTotal = 0;
  let llmLatencyMs = 0;
  let providerModel: string | null = null;

  for (let step = 0; step < config.maxLlmSteps; step++) {
    if (llmCalls >= config.maxLlmCallsPerRun) {
      return {
        status: "llm_error",
        stepsCount,
        actionsTaken,
        llmCalls,
        tokensTotal,
        llmLatencyMs,
        providerModel,
        reason: "Exceeded max LLM calls per run",
      };
    }

    const view = await extractSanitizedBanner(frame, bannerSelector);
    if (view.controls.length === 0) {
      // Banner disappeared after previous step
      if (stepsCount > 0) {
        return {
          status: "acted",
          stepsCount,
          actionsTaken,
          llmCalls,
          tokensTotal,
          llmLatencyMs,
          providerModel,
        };
      }
      return {
        status: "ambiguous",
        stepsCount,
        actionsTaken,
        llmCalls,
        tokensTotal,
        llmLatencyMs,
        providerModel,
        reason: "No interactive controls found in banner",
      };
    }

    let callRes;
    try {
      llmCalls++;
      callRes = await llmClient.proposeAction(view, step);
      tokensTotal += callRes.tokensTotal;
      llmLatencyMs += callRes.latencyMs;
      providerModel = callRes.providerModel;
    } catch (err) {
      return {
        status: "llm_error",
        stepsCount,
        actionsTaken,
        llmCalls,
        tokensTotal,
        llmLatencyMs,
        providerModel,
        reason: err instanceof Error ? err.message : String(err),
      };
    }

    const { proposal } = callRes;
    const validation = validateLlmProposal(proposal, view);

    if (validation.needsHuman) {
      const target = view.controls.find((c) => c.ref === proposal.elementRef);
      return {
        status: "ambiguous",
        stepsCount,
        actionsTaken,
        llmCalls,
        tokensTotal,
        llmLatencyMs,
        providerModel,
        proposedActionSummary: target
          ? `${proposal.action} on "${target.label}"`
          : proposal.action,
        reason: validation.reason,
        executeAmbiguousAction: target
          ? async () => {
              await frame.locator(`[data-wi-ref="${target.ref}"]`).first().click();
            }
          : undefined,
      };
    }

    if (!validation.valid) {
      return {
        status: "validation_rejected",
        stepsCount,
        actionsTaken,
        llmCalls,
        tokensTotal,
        llmLatencyMs,
        providerModel,
        reason: validation.reason,
      };
    }

    if (proposal.action === "ABORT_COOKIE_WALL") {
      return {
        status: "cookie_wall",
        stepsCount,
        actionsTaken,
        llmCalls,
        tokensTotal,
        llmLatencyMs,
        providerModel,
        reason: proposal.reasoning,
      };
    }

    // Execute the validated action
    const targetControl = view.controls.find((c) => c.ref === proposal.elementRef)!;
    const locator = frame.locator(`[data-wi-ref="${targetControl.ref}"]`).first();

    // Only flip toggle if needed
    if (proposal.action === "TOGGLE_OFF" && targetControl.checked === false) {
      continue;
    }
    if (proposal.action === "TOGGLE_ON_OPT_OUT" && targetControl.checked === true) {
      continue;
    }

    await locator.click();
    stepsCount++;
    actionsTaken.push({
      tier: "llm",
      action: proposal.action,
      label: targetControl.label.slice(0, 100),
    });
    await new Promise((r) => setTimeout(r, 300));

    if (proposal.action === "CLICK_REJECT" || proposal.action === "SAVE_PREFERENCES") {
      return {
        status: "acted",
        stepsCount,
        actionsTaken,
        llmCalls,
        tokensTotal,
        llmLatencyMs,
        providerModel,
      };
    }
  }

  return {
    status: "acted",
    stepsCount,
    actionsTaken,
    llmCalls,
    tokensTotal,
    llmLatencyMs,
    providerModel,
  };
}
