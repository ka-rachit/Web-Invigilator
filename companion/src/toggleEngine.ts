import type { Frame, Locator } from "playwright";

export type TogglePolarity = "OPT_IN" | "OPT_OUT" | "AMBIGUOUS";

export interface PolarityResult {
  polarity: TogglePolarity;
  confidence: number;
  reason: string;
}

const DOUBLE_NEGATIVE_PATTERNS = [
  /\bdo\s+not\s+want\s+to\s+stop\b/i,
  /\bdo\s+not\s+opt[\s-]?out\b/i,
  /\bopt[\s-]?out\s+of\s+not\b/i,
  /\bnot\s+disable\b/i,
  /\bnever\s+block\b/i,
  /\bstop\s+blocking\b/i,
  /\bdisable\s+opt[\s-]?out\b/i,
];

const OPT_OUT_PATTERNS = [
  /\bopt[\s-]?out\b/i,
  /\bdo\s+not\s+sell\b/i,
  /\bdo\s+not\s+share\b/i,
  /\bdon'?t\s+sell\b/i,
  /\breject\s+non[\s-]?essential\b/i,
  /\bdisable\s+(?:tracking|cookies|ads|advertising|analytics|personalization)\b/i,
  /\bblock\s+(?:tracking|cookies|ads|third[\s-]?party)\b/i,
  /\bobject\s+to\s+(?:legitimate\s+interest|processing)\b/i,
];

const OPT_IN_PATTERNS = [
  /\banalytics?\b/i,
  /\badvertising\b/i,
  /\bads\b/i,
  /\bmarketing\b/i,
  /\bpersonaliz(?:ation|ed)\b/i,
  /\btargeting\b/i,
  /\bfunctional\b/i,
  /\bpreferences?\b/i,
  /\bperformance\b/i,
  /\bsocial\s*media\b/i,
  /\bthird[\s-]?party\b/i,
  /\blegitimate\s+interest\b/i,
  /\ballow\b/i,
  /\baccept\b/i,
  /\benable\b/i,
  /\bshare\s+(?:my\s+)?data\b/i,
  /\bsale\s+of\s+personal\b/i,
  /\bmeasurement\b/i,
  /\bstatistics\b/i,
];

const UNSAFE_BUTTON_PATTERNS = [
  /^\s*accept(?:\s+all)?\s*$/i,
  /^\s*allow(?:\s+all)?\s*$/i,
  /^\s*agree(?:\s+all)?\s*$/i,
  /^\s*consent\s*$/i,
  /^\s*dismiss\s*$/i,
  /\bi\s+agree\b/i,
  /\bi\s+understand\b/i,
  /\baccept\s+(?:all|cookies|selected|recommended|and)\b|\baccept\s*&/i,
  /\ballow\s+(?:all|cookies|selected|recommended|and)\b|\ballow\s*&/i,
  /\byes,?\s*(?:i\s+accept|continue)\b/i,
  /\bsubscribe\b/i,
  /\bpay\b/i,
  // P5: Close / Continue / Got it / Okay are unsafe unless a verified rule overrides
  /^\s*[x×✕]\s*$/i,
  /^\s*close\s*$/i,
  /^\s*continue\s*$/i,
  /^\s*got\s+it\s*$/i,
  /^\s*ok(?:ay)?\s*$/i,
];

export function isUnsafeButtonText(text: string): boolean {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return true;
  return UNSAFE_BUTTON_PATTERNS.some((re) => re.test(normalized));
}

export function isLockedEssentialLabel(
  label: string,
  lockedPatterns: string[] = ["strictly necessary", "always active", "essential", "required"]
): boolean {
  const lower = label.toLowerCase();
  return lockedPatterns.some((p) => lower.includes(p.toLowerCase()));
}

export function classifyLabelPolarity(
  label: string,
  defaultPolarity: "OPT_IN" | "OPT_OUT" = "OPT_IN"
): PolarityResult {
  const clean = label.replace(/\s+/g, " ").trim();
  if (!clean) {
    return { polarity: "AMBIGUOUS", confidence: 0.1, reason: "Empty toggle label" };
  }

  // P3: Double negatives must NEVER be guessed
  if (DOUBLE_NEGATIVE_PATTERNS.some((re) => re.test(clean))) {
    return {
      polarity: "AMBIGUOUS",
      confidence: 0.2,
      reason: `Double-negative or confusing wording: "${clean.slice(0, 80)}"`,
    };
  }

  // P1: Inverted / opt-out toggles
  if (OPT_OUT_PATTERNS.some((re) => re.test(clean))) {
    return {
      polarity: "OPT_OUT",
      confidence: 0.95,
      reason: "Label expresses opt-out / do-not-sell / disable",
    };
  }

  // Standard opt-in tracking categories
  if (OPT_IN_PATTERNS.some((re) => re.test(clean))) {
    return {
      polarity: "OPT_IN",
      confidence: 0.95,
      reason: "Label expresses tracking/consent category",
    };
  }

  return {
    polarity: defaultPolarity,
    confidence: 0.65,
    reason: `Fallback to default polarity (${defaultPolarity})`,
  };
}

export function computeDesiredState(polarity: "OPT_IN" | "OPT_OUT"): boolean {
  return polarity === "OPT_OUT";
}

export function needsFlip(currentState: boolean, desiredState: boolean): boolean {
  return currentState !== desiredState;
}

export async function readToggleState(locator: Locator): Promise<boolean | null> {
  return await locator.evaluate((el) => {
    if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
      return el.checked;
    }
    const ariaChecked = el.getAttribute("aria-checked");
    if (ariaChecked === "true") return true;
    if (ariaChecked === "false") return false;

    const ariaPressed = el.getAttribute("aria-pressed");
    if (ariaPressed === "true") return true;
    if (ariaPressed === "false") return false;

    const cls = (el.className || "").toString().toLowerCase();
    if (/\b(checked|active|on|enabled)\b/.test(cls)) return true;
    if (/\b(unchecked|inactive|off|disabled)\b/.test(cls)) return false;
    return null;
  });
}

export async function isToggleDisabled(locator: Locator): Promise<boolean> {
  return await locator.evaluate((el) => {
    if (el instanceof HTMLInputElement && el.disabled) return true;
    if (el.getAttribute("aria-disabled") === "true") return true;
    if (el.hasAttribute("disabled")) return true;
    return false;
  });
}

export interface ToggleApplyResult {
  ok: boolean;
  togglesProcessed: number;
  togglesFlipped: number;
  ambiguousReason?: string;
  failureReason?: string;
}

export async function applyNonEssentialToggles(
  frame: Frame,
  opts: {
    containerSelector: string;
    toggleSelector: string;
    labelSelector?: string;
    defaultPolarity?: "OPT_IN" | "OPT_OUT";
    lockedPatterns?: string[];
  }
): Promise<ToggleApplyResult> {
  const container = frame.locator(opts.containerSelector).first();
  if ((await container.count()) === 0) {
    return { ok: false, togglesProcessed: 0, togglesFlipped: 0, failureReason: "Toggle container not found" };
  }

  const toggles = container.locator(opts.toggleSelector);
  const count = await toggles.count();
  if (count === 0) {
    return { ok: true, togglesProcessed: 0, togglesFlipped: 0 };
  }

  let togglesProcessed = 0;
  let togglesFlipped = 0;
  const expectedStates: Array<{ locator: Locator; desired: boolean; label: string }> = [];

  for (let i = 0; i < count; i++) {
    const toggle = toggles.nth(i);
    if (!(await toggle.isVisible().catch(() => false))) continue;

    const label = await toggle.evaluate((el, labelSel) => {
      const aria = el.getAttribute("aria-label") || el.getAttribute("title");
      if (aria) return aria.trim();
      const id = el.getAttribute("id");
      if (id) {
        const forLbl = document.querySelector(`label[for="${CSS.escape(id)}"]`);
        if (forLbl?.textContent) return forLbl.textContent.trim();
      }
      const parent = el.closest("label, li, tr, div, section");
      if (parent && labelSel) {
        const sub = parent.querySelector(labelSel);
        if (sub?.textContent) return sub.textContent.trim();
      }
      return parent?.textContent?.trim() || "";
    }, opts.labelSelector ?? null);

    // P8: Locked or strictly necessary -> leave alone
    if (
      (await isToggleDisabled(toggle)) ||
      isLockedEssentialLabel(label, opts.lockedPatterns)
    ) {
      togglesProcessed++;
      continue;
    }

    const polarityRes = classifyLabelPolarity(label, opts.defaultPolarity ?? "OPT_IN");
    if (polarityRes.polarity === "AMBIGUOUS" || polarityRes.confidence < 0.6) {
      return {
        ok: false,
        togglesProcessed,
        togglesFlipped,
        ambiguousReason: polarityRes.reason,
      };
    }

    const current = await readToggleState(toggle);
    if (current === null) {
      return {
        ok: false,
        togglesProcessed,
        togglesFlipped,
        ambiguousReason: `Could not read toggle state for "${label.slice(0, 60)}"`,
      };
    }

    const desired = computeDesiredState(polarityRes.polarity);
    if (needsFlip(current, desired)) {
      await toggle.click({ force: false });
      togglesFlipped++;
    }
    expectedStates.push({ locator: toggle, desired, label });
    togglesProcessed++;
  }

  // P6: Re-read every toggle before Save
  for (const item of expectedStates) {
    const reRead = await readToggleState(item.locator);
    if (reRead !== item.desired) {
      return {
        ok: false,
        togglesProcessed,
        togglesFlipped,
        failureReason: `Toggle "${item.label.slice(0, 60)}" did not reach desired state (${item.desired})`,
      };
    }
  }

  return { ok: true, togglesProcessed, togglesFlipped };
}
