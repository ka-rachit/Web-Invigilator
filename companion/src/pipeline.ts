import type { Page } from "playwright";
import {
  TOAST_COPY,
  type ActionAuditEntry,
  type FailureSource,
  type OutcomeClass,
  type TierUsed,
  type ToastPayload,
} from "../../shared/protocol.js";
import type { CompanionConfig } from "./config.js";
import { detectConsentBanner } from "./detector.js";
import { createConfiguredLlmClient, type LlmClient } from "./llm/client.js";
import { runTier2Llm } from "./llm/tier2.js";
import type { BannerRule } from "./rules/schema.js";
import { runTier1Rule } from "./rules/tier1.js";
import { captureConsentSnapshot, verifyConsentOutcome } from "./verifier.js";

export interface PipelineResult {
  outcome: OutcomeClass;
  failureSource: FailureSource | null;
  bannerFamily: string | null;
  ruleVersion: string | null;
  tierUsed: TierUsed;
  llmCalled: boolean;
  llmProviderModel: string | null;
  tokensTotal: number;
  llmLatencyMs: number;
  stepsCount: number;
  actionsTaken: ActionAuditEntry[];
  hitlAsked: boolean;
  hitlAnswer: "proceed" | "cancel" | "timeout" | null;
  verificationLayersPassed: string[];
  toast: ToastPayload;
}

function toastForVerification(
  outcome: "VERIFIED_SUCCESS" | "UNVERIFIED_SUCCESS" | "FAILED_VERIFICATION_FAILED",
  reason?: string
): ToastPayload {
  if (outcome === "VERIFIED_SUCCESS") {
    return { kind: "success", title: TOAST_COPY.SUCCESS, durationMs: 4500 };
  }
  if (outcome === "UNVERIFIED_SUCCESS") {
    return { kind: "success", title: TOAST_COPY.UNVERIFIED_SUCCESS, durationMs: 4500 };
  }
  return {
    kind: "error",
    title: TOAST_COPY.GENERIC_FAIL,
    detail: reason?.slice(0, 120) || "verification failed",
    durationMs: 4500,
  };
}

export async function executeConsentPipeline(params: {
  page: Page;
  config: CompanionConfig;
  rules: BannerRule[];
  llmClient?: LlmClient;
  askHuman: (prompt: {
    bannerSummary: string;
    proposedAction: string;
    reason: string;
  }) => Promise<{ approved: boolean; timedOut: boolean }>;
}): Promise<PipelineResult> {
  const { page, config, rules, askHuman } = params;
  const llmClient = params.llmClient ?? createConfiguredLlmClient(config);

  const detected = await detectConsentBanner(page, rules, 2000);
  if (!detected.found || !detected.frame) {
    return {
      outcome: "NO_BANNER",
      failureSource: null,
      bannerFamily: null,
      ruleVersion: null,
      tierUsed: "none",
      llmCalled: false,
      llmProviderModel: null,
      tokensTotal: 0,
      llmLatencyMs: 0,
      stepsCount: 0,
      actionsTaken: [],
      hitlAsked: false,
      hitlAnswer: null,
      verificationLayersPassed: [],
      toast: { kind: "info", title: TOAST_COPY.NO_BANNER, durationMs: 4000 },
    };
  }

  if (detected.isCookieWall) {
    return {
      outcome: "FAILED_UNSUPPORTED_BANNER",
      failureSource: "rule_failed",
      bannerFamily: detected.family,
      ruleVersion: detected.rule?.version ?? null,
      tierUsed: "rules",
      llmCalled: false,
      llmProviderModel: null,
      tokensTotal: 0,
      llmLatencyMs: 0,
      stepsCount: 0,
      actionsTaken: [],
      hitlAsked: false,
      hitlAnswer: null,
      verificationLayersPassed: [],
      toast: { kind: "error", title: TOAST_COPY.COOKIE_WALL, durationMs: 4500 },
    };
  }

  const beforeSnapshot = await captureConsentSnapshot(page);
  let stepsCount = 0;
  const actionsTaken: ActionAuditEntry[] = [];
  let tier1FailureSource: FailureSource | null = null;
  let ambiguityPrompt: {
    proposedAction: string;
    reason: string;
    execute?: () => Promise<void>;
  } | null = null;

  // TIER 1: Deterministic rules (no LLM)
  if (detected.rule) {
    const t1 = await runTier1Rule(detected.frame, detected.rule);
    stepsCount += t1.stepsCount;
    actionsTaken.push(...t1.actionsTaken);

    if (t1.status === "cookie_wall") {
      return {
        outcome: "FAILED_UNSUPPORTED_BANNER",
        failureSource: "rule_failed",
        bannerFamily: detected.family,
        ruleVersion: detected.rule.version,
        tierUsed: "rules",
        llmCalled: false,
        llmProviderModel: null,
        tokensTotal: 0,
        llmLatencyMs: 0,
        stepsCount,
        actionsTaken,
        hitlAsked: false,
        hitlAnswer: null,
        verificationLayersPassed: [],
        toast: { kind: "error", title: TOAST_COPY.COOKIE_WALL, durationMs: 4500 },
      };
    }

    if (t1.status === "acted") {
      const v = await verifyConsentOutcome(
        page,
        detected.frame,
        detected.bannerSelector,
        detected.rule,
        1500,
        beforeSnapshot
      );
      if (v.passed) {
        return {
          outcome: v.outcome,
          failureSource: null,
          bannerFamily: detected.family,
          ruleVersion: detected.rule.version,
          tierUsed: "rules",
          llmCalled: false,
          llmProviderModel: null,
          tokensTotal: 0,
          llmLatencyMs: 0,
          stepsCount,
          actionsTaken,
          hitlAsked: false,
          hitlAnswer: null,
          verificationLayersPassed: v.layersPassed,
          toast: toastForVerification(v.outcome, v.reason),
        };
      }
      tier1FailureSource = "verification_failed";
    } else if (t1.status === "ambiguous") {
      ambiguityPrompt = {
        proposedAction: "Review ambiguous toggle wording",
        reason: t1.reason || "Toggle polarity is ambiguous",
      };
    } else {
      tier1FailureSource = t1.status === "no_match" ? "rule_no_match" : "rule_failed";
    }
  } else {
    tier1FailureSource = "rule_no_match";
  }

  // TIER 2: LLM (only if Tier 1 did not match, failed, or was ambiguous)
  let llmCalled = false;
  let llmProviderModel: string | null = null;
  let tokensTotal = 0;
  let llmLatencyMs = 0;

  if (!ambiguityPrompt) {
    const t2 = await runTier2Llm(detected.frame, detected.bannerSelector, llmClient, config);
    llmCalled = t2.llmCalls > 0;
    llmProviderModel = t2.providerModel;
    tokensTotal = t2.tokensTotal;
    llmLatencyMs = t2.llmLatencyMs;
    stepsCount += t2.stepsCount;
    actionsTaken.push(...t2.actionsTaken);

    if (t2.status === "cookie_wall") {
      return {
        outcome: "FAILED_UNSUPPORTED_BANNER",
        failureSource: "rule_failed",
        bannerFamily: detected.family,
        ruleVersion: detected.rule?.version ?? null,
        tierUsed: "llm",
        llmCalled,
        llmProviderModel,
        tokensTotal,
        llmLatencyMs,
        stepsCount,
        actionsTaken,
        hitlAsked: false,
        hitlAnswer: null,
        verificationLayersPassed: [],
        toast: { kind: "error", title: TOAST_COPY.COOKIE_WALL, durationMs: 4500 },
      };
    }

    if (t2.status === "validation_rejected") {
      return {
        outcome: "FAILED_VALIDATION_REJECTED",
        failureSource: "validation_rejected",
        bannerFamily: detected.family,
        ruleVersion: detected.rule?.version ?? null,
        tierUsed: "llm",
        llmCalled,
        llmProviderModel,
        tokensTotal,
        llmLatencyMs,
        stepsCount,
        actionsTaken,
        hitlAsked: false,
        hitlAnswer: null,
        verificationLayersPassed: [],
        toast: {
          kind: "error",
          title: TOAST_COPY.GENERIC_FAIL,
          detail: t2.reason?.slice(0, 120) || "unsafe action rejected",
          durationMs: 4500,
        },
      };
    }

    if (t2.status === "llm_error") {
      return {
        outcome: "FAILED_LLM_ERROR_OR_RATELIMIT",
        failureSource: "llm_error_or_ratelimit",
        bannerFamily: detected.family,
        ruleVersion: detected.rule?.version ?? null,
        tierUsed: "llm",
        llmCalled,
        llmProviderModel,
        tokensTotal,
        llmLatencyMs,
        stepsCount,
        actionsTaken,
        hitlAsked: false,
        hitlAnswer: null,
        verificationLayersPassed: [],
        toast: {
          kind: "error",
          title: TOAST_COPY.GENERIC_FAIL,
          detail: t2.reason?.slice(0, 120) || "LLM error",
          durationMs: 4500,
        },
      };
    }

    if (t2.status === "acted") {
      const v = await verifyConsentOutcome(
        page,
        detected.frame,
        detected.bannerSelector,
        detected.rule,
        1500,
        beforeSnapshot
      );
      return {
        outcome: v.outcome,
        failureSource: v.passed ? null : "verification_failed",
        bannerFamily: detected.family,
        ruleVersion: detected.rule?.version ?? null,
        tierUsed: "llm",
        llmCalled,
        llmProviderModel,
        tokensTotal,
        llmLatencyMs,
        stepsCount,
        actionsTaken,
        hitlAsked: false,
        hitlAnswer: null,
        verificationLayersPassed: v.layersPassed,
        toast: toastForVerification(v.outcome, v.reason),
      };
    }

    if (t2.status === "ambiguous") {
      if (tier1FailureSource === "verification_failed" && !t2.executeAmbiguousAction) {
        return {
          outcome: "FAILED_VERIFICATION_FAILED",
          failureSource: "verification_failed",
          bannerFamily: detected.family,
          ruleVersion: detected.rule?.version ?? null,
          tierUsed: "rules",
          llmCalled,
          llmProviderModel,
          tokensTotal,
          llmLatencyMs,
          stepsCount,
          actionsTaken,
          hitlAsked: false,
          hitlAnswer: null,
          verificationLayersPassed: [],
          toast: toastForVerification("FAILED_VERIFICATION_FAILED", t2.reason),
        };
      }
      ambiguityPrompt = {
        proposedAction: t2.proposedActionSummary || "Manual review required",
        reason: t2.reason || "LLM was uncertain",
        execute: t2.executeAmbiguousAction,
      };
    }
  }

  // TIER 3: Human in the loop (HITL) ONLY on genuine ambiguity
  if (ambiguityPrompt) {
    const humanRes = await askHuman({
      bannerSummary: `Banner (${detected.family ?? "unknown"}) on this page`,
      proposedAction: ambiguityPrompt.proposedAction,
      reason: ambiguityPrompt.reason,
    });
    const hitlAnswer = humanRes.timedOut ? "timeout" : humanRes.approved ? "proceed" : "cancel";

    if (!humanRes.approved) {
      return {
        outcome: "FAILED_HUMAN_CANCELLED",
        failureSource: "human_cancelled",
        bannerFamily: detected.family,
        ruleVersion: detected.rule?.version ?? null,
        tierUsed: "human",
        llmCalled,
        llmProviderModel,
        tokensTotal,
        llmLatencyMs,
        stepsCount,
        actionsTaken,
        hitlAsked: true,
        hitlAnswer,
        verificationLayersPassed: [],
        toast: {
          kind: "error",
          title: humanRes.timedOut ? TOAST_COPY.TIMEOUT : TOAST_COPY.HUMAN_CANCELLED,
          durationMs: 4500,
        },
      };
    }

    if (ambiguityPrompt.execute) {
      await ambiguityPrompt.execute();
      stepsCount++;
      actionsTaken.push({
        tier: "human",
        action: "HUMAN_APPROVED",
        label: ambiguityPrompt.proposedAction.slice(0, 100),
      });
    }

    const v = await verifyConsentOutcome(
      page,
      detected.frame,
      detected.bannerSelector,
      detected.rule,
      1500,
      beforeSnapshot
    );
    return {
      outcome: v.outcome,
      failureSource: v.passed ? null : "verification_failed",
      bannerFamily: detected.family,
      ruleVersion: detected.rule?.version ?? null,
      tierUsed: "human",
      llmCalled,
      llmProviderModel,
      tokensTotal,
      llmLatencyMs,
      stepsCount,
      actionsTaken,
      hitlAsked: true,
      hitlAnswer,
      verificationLayersPassed: v.layersPassed,
      toast: toastForVerification(v.outcome, v.reason),
    };
  }

  return {
    outcome: "FAILED_UNSUPPORTED_BANNER",
    failureSource: tier1FailureSource ?? "llm_ambiguous",
    bannerFamily: detected.family,
    ruleVersion: detected.rule?.version ?? null,
    tierUsed: "none",
    llmCalled,
    llmProviderModel,
    tokensTotal,
    llmLatencyMs,
    stepsCount,
    actionsTaken,
    hitlAsked: false,
    hitlAnswer: null,
    verificationLayersPassed: [],
    toast: { kind: "error", title: TOAST_COPY.GENERIC_FAIL, detail: "unsupported banner", durationMs: 4500 },
  };
}
