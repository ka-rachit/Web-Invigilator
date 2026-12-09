import { z } from "zod";

export const MAX_RELAY_MESSAGE_BYTES = 4 * 1024 * 1024; // 4 MiB

/**
 * R5: Explicit allowlist of safe action types.
 * Any action outside this enum (e.g., Accept, Allow, Agree, Pay) is rejected in code.
 */
export const SafeActionTypeSchema = z.enum([
  "CLICK_REJECT",
  "OPEN_SETTINGS",
  "TOGGLE_OFF",
  "TOGGLE_ON_OPT_OUT",
  "OBJECT_LI",
  "SAVE_PREFERENCES",
  "ABORT_COOKIE_WALL",
  "AMBIGUOUS",
]);
export type SafeActionType = z.infer<typeof SafeActionTypeSchema>;

export const OutcomeClassSchema = z.enum([
  "VERIFIED_SUCCESS",
  "UNVERIFIED_SUCCESS",
  "NO_BANNER",
  "NEEDS_HUMAN",
  "CANCELLED",
  "FAILED_UNSUPPORTED_PAGE",
  "FAILED_COMPANION_OFFLINE",
  "FAILED_UNSUPPORTED_BANNER",
  "FAILED_TIMEOUT",
  "FAILED_VALIDATION_REJECTED",
  "FAILED_VERIFICATION_FAILED",
  "FAILED_RELAY_OR_CDP_ERROR",
  "FAILED_LLM_ERROR_OR_RATELIMIT",
  "FAILED_HUMAN_CANCELLED",
  "FAILED_UNKNOWN",
]);
export type OutcomeClass = z.infer<typeof OutcomeClassSchema>;

export const FailureSourceSchema = z.enum([
  "rule_no_match",
  "rule_failed",
  "llm_ambiguous",
  "llm_error_or_ratelimit",
  "validation_rejected",
  "verification_failed",
  "relay_or_cdp_error",
  "companion_offline",
  "timeout",
  "human_cancelled",
  "unsupported_page",
]);
export type FailureSource = z.infer<typeof FailureSourceSchema>;

export const TierUsedSchema = z.enum(["rules", "llm", "human", "none"]);
export type TierUsed = z.infer<typeof TierUsedSchema>;

export const ToastKindSchema = z.enum(["success", "warning", "error", "info"]);
export type ToastKind = z.infer<typeof ToastKindSchema>;

export const ToastPayloadSchema = z.object({
  kind: ToastKindSchema,
  title: z.string().min(1).max(200),
  detail: z.string().max(300).optional(),
  durationMs: z.number().int().positive().max(15000).default(4500),
});
export type ToastPayload = z.infer<typeof ToastPayloadSchema>;

export const HitlPromptPayloadSchema = z.object({
  runId: z.string().min(1),
  bannerSummary: z.string().min(1).max(300),
  proposedAction: z.string().min(1).max(300),
  reason: z.string().min(1).max(300),
  timeoutMs: z.number().int().positive().max(60000),
});
export type HitlPromptPayload = z.infer<typeof HitlPromptPayloadSchema>;

export const TargetInfoSchema = z.object({
  targetId: z.string(),
  type: z.string(),
  title: z.string().default(""),
  url: z.string().default("about:blank"),
  attached: z.boolean().default(true),
  canAccessOpener: z.boolean().optional(),
  browserContextId: z.string().optional(),
});
export type TargetInfo = z.infer<typeof TargetInfoSchema>;

// Extension -> Companion messages
export const ExtToCompanionMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("run_start"),
    runId: z.string().min(1),
    tabId: z.number().int().nonnegative(),
    rootSessionId: z.string().min(1),
    hostname: z.string().min(1),
    targetInfo: TargetInfoSchema,
  }),
  z.object({
    type: z.literal("cdp_response"),
    id: z.number().int(),
    sessionId: z.string().optional(),
    result: z.unknown().optional(),
    error: z.object({ message: z.string(), code: z.number().optional() }).optional(),
  }),
  z.object({
    type: z.literal("cdp_event"),
    method: z.string(),
    params: z.record(z.unknown()).default({}),
    sessionId: z.string(),
  }),
  z.object({
    type: z.literal("detached"),
    tabId: z.number().int(),
    reason: z.string(),
  }),
  z.object({
    type: z.literal("hitl_response"),
    runId: z.string().min(1),
    approved: z.boolean(),
    timedOut: z.boolean().default(false),
  }),
]);
export type ExtToCompanionMessage = z.infer<typeof ExtToCompanionMessageSchema>;

// Companion -> Extension messages
export const CompanionToExtMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("cdp_command"),
    id: z.number().int(),
    method: z.string(),
    params: z.record(z.unknown()).default({}),
    sessionId: z.string().optional(),
  }),
  z.object({
    type: z.literal("show_toast"),
    runId: z.string().min(1),
    toast: ToastPayloadSchema,
  }),
  z.object({
    type: z.literal("hitl_prompt"),
    prompt: HitlPromptPayloadSchema,
  }),
  z.object({
    type: z.literal("run_end"),
    runId: z.string().min(1),
    outcome: OutcomeClassSchema,
    detach: z.boolean().default(true),
  }),
]);
export type CompanionToExtMessage = z.infer<typeof CompanionToExtMessageSchema>;

export const ActionAuditEntrySchema = z.object({
  tier: z.enum(["rules", "llm", "human"]),
  action: z.string().max(40),
  label: z.string().max(100),
});
export type ActionAuditEntry = z.infer<typeof ActionAuditEntrySchema>;

export const RunRecordSchema = z.object({
  run_id: z.string(),
  timestamp: z.string(),
  site_hostname: z.string(),
  banner_family: z.string().nullable(),
  rule_version: z.string().nullable(),
  tier_used: TierUsedSchema,
  outcome: OutcomeClassSchema,
  failure_source: FailureSourceSchema.nullable(),
  llm_called: z.boolean(),
  llm_provider_model: z.string().nullable(),
  tokens_total: z.number().int().nonnegative(),
  llm_latency_ms: z.number().nonnegative(),
  total_duration_ms: z.number().nonnegative(),
  steps_count: z.number().int().nonnegative(),
  actions_taken: z.array(ActionAuditEntrySchema).default([]),
  hitl_asked: z.boolean(),
  hitl_answer: z.enum(["proceed", "cancel", "timeout"]).nullable(),
  verification_layers_passed: z.array(z.string()),
  verification_score: z.union([z.literal(0), z.literal(1)]),
});
export type RunRecord = z.infer<typeof RunRecordSchema>;

export const TOAST_COPY = {
  SUCCESS: "Consent managed successfully",
  UNVERIFIED_SUCCESS: "Consent managed (unverified)",
  NO_BANNER: "No consent banner found",
  UNSUPPORTED_PAGE: "This page cannot be modified",
  COMPANION_OFFLINE: "Failed to manage consent — companion not running",
  COOKIE_WALL: "Failed to manage consent — no reject option available",
  TIMEOUT: "Failed to manage consent — timed out",
  HUMAN_CANCELLED: "Failed to manage consent — cancelled",
  GENERIC_FAIL: "Failed to manage consent",
} as const;

export function isRestrictedUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return true;
  const lower = rawUrl.toLowerCase();
  return (
    lower.startsWith("chrome://") ||
    lower.startsWith("chrome-extension://") ||
    lower.startsWith("edge://") ||
    lower.startsWith("about:") ||
    lower.startsWith("devtools://") ||
    lower.startsWith("view-source:") ||
    lower.startsWith("https://chrome.google.com/webstore") ||
    lower.startsWith("https://chromewebstore.google.com")
  );
}
