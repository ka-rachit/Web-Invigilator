import { z } from "zod";
import { SafeActionTypeSchema } from "../../../shared/protocol.js";
import { classifyLabelPolarity, isUnsafeButtonText } from "../toggleEngine.js";
import type { SanitizedBannerView } from "./sanitizer.js";

export const LlmProposalSchema = z.object({
  action: SafeActionTypeSchema,
  elementRef: z.string().nullable(),
  reasoning: z.string().max(300),
  confidence: z.number().min(0).max(1),
  togglePolarity: z.enum(["OPT_IN", "OPT_OUT", "AMBIGUOUS"]).nullable().optional(),
});
export type LlmProposal = z.infer<typeof LlmProposalSchema>;

export interface ValidationOutcome {
  valid: boolean;
  needsHuman: boolean;
  reason?: string;
}

export function validateLlmProposal(
  proposal: LlmProposal,
  view: SanitizedBannerView,
  confidenceThreshold = 0.7
): ValidationOutcome {
  // 1. Check enum allowlist (R5)
  const actionCheck = SafeActionTypeSchema.safeParse(proposal.action);
  if (!actionCheck.success) {
    return { valid: false, needsHuman: false, reason: "Action not in R5 allowlist" };
  }

  // 2. Cookie wall abort is always valid
  if (proposal.action === "ABORT_COOKIE_WALL") {
    return { valid: true, needsHuman: false };
  }

  // 3. Explicit ambiguity or low confidence -> Tier 3 HITL
  if (proposal.action === "AMBIGUOUS" || proposal.confidence < confidenceThreshold) {
    return {
      valid: false,
      needsHuman: true,
      reason: `Low confidence (${proposal.confidence.toFixed(2)}) or ambiguous action: ${proposal.reasoning}`,
    };
  }

  // 4. Locate referenced element
  if (!proposal.elementRef) {
    return { valid: false, needsHuman: false, reason: "Missing elementRef for action" };
  }
  const target = view.controls.find((c) => c.ref === proposal.elementRef);
  if (!target) {
    return { valid: false, needsHuman: false, reason: `Unknown elementRef: ${proposal.elementRef}` };
  }
  if (target.disabled) {
    return { valid: false, needsHuman: false, reason: `Target ${target.ref} is disabled` };
  }

  // 5. R5 / P5: Never click any button/link whose label is unsafe (Accept / Allow / Agree / X / Continue)
  if (
    proposal.action === "CLICK_REJECT" ||
    proposal.action === "OPEN_SETTINGS" ||
    proposal.action === "SAVE_PREFERENCES" ||
    proposal.action === "OBJECT_LI"
  ) {
    if (isUnsafeButtonText(target.label)) {
      return {
        valid: false,
        needsHuman: false,
        reason: `R5 blocked unsafe target label: "${target.label}"`,
      };
    }
  }

  // 6. Toggle polarity consistency check
  if (proposal.action === "TOGGLE_OFF" || proposal.action === "TOGGLE_ON_OPT_OUT") {
    const codePolarity = classifyLabelPolarity(target.label);
    if (codePolarity.polarity === "AMBIGUOUS") {
      return {
        valid: false,
        needsHuman: true,
        reason: codePolarity.reason,
      };
    }
    if (proposal.togglePolarity === "AMBIGUOUS") {
      return {
        valid: false,
        needsHuman: true,
        reason: `LLM reported ambiguous toggle polarity for "${target.label}"`,
      };
    }
    if (proposal.action === "TOGGLE_OFF" && codePolarity.polarity === "OPT_OUT") {
      return {
        valid: false,
        needsHuman: false,
        reason: `Refused TOGGLE_OFF on OPT_OUT control "${target.label}"`,
      };
    }
    if (proposal.action === "TOGGLE_ON_OPT_OUT" && codePolarity.polarity === "OPT_IN") {
      return {
        valid: false,
        needsHuman: false,
        reason: `Refused TOGGLE_ON_OPT_OUT on OPT_IN control "${target.label}"`,
      };
    }
  }

  return { valid: true, needsHuman: false };
}
