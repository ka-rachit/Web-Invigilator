import type { Frame, Locator } from "playwright";
import type { ActionAuditEntry } from "../../../shared/protocol.js";
import type { BannerRule } from "./schema.js";
import { applyNonEssentialToggles, isUnsafeButtonText } from "../toggleEngine.js";

export interface Tier1Result {
  status: "acted" | "no_match" | "cookie_wall" | "ambiguous" | "failed";
  stepsCount: number;
  actionsTaken: ActionAuditEntry[];
  reason?: string;
}

async function findSafeVisibleButton(
  frame: Frame,
  selectors: string[]
): Promise<{ locator: Locator; label: string } | null> {
  for (const sel of selectors) {
    try {
      const loc = frame.locator(sel).first();
      if ((await loc.count()) === 0) continue;
      if (!(await loc.isVisible())) continue;

      const text =
        (await loc.innerText().catch(() => "")) ||
        (await loc.getAttribute("aria-label").catch(() => "")) ||
        "";
      if (isUnsafeButtonText(text)) {
        continue; // R5 / P5 guard: never click unsafe button
      }
      return { locator: loc, label: text.replace(/\s+/g, " ").trim().slice(0, 100) };
    } catch {}
  }
  return null;
}

async function isAcceptOnlyBanner(frame: Frame, rule: BannerRule): Promise<boolean> {
  try {
    const buttons = frame.locator("button, a[role='button'], input[type='button'], input[type='submit']");
    const count = await buttons.count();
    if (count === 0) return false;
    let hasSafeOption = false;
    let hasUnsafeAccept = false;
    for (let i = 0; i < Math.min(count, 15); i++) {
      const btn = buttons.nth(i);
      if (!(await btn.isVisible().catch(() => false))) continue;
      const text =
        (await btn.innerText().catch(() => "")) ||
        (await btn.getAttribute("aria-label").catch(() => "")) ||
        "";
      if (!text.trim()) continue;
      if (isUnsafeButtonText(text)) {
        if (/\b(accept|allow|agree|subscribe|pay)\b/i.test(text)) {
          hasUnsafeAccept = true;
        }
      } else {
        hasSafeOption = true;
      }
    }
    return hasUnsafeAccept && !hasSafeOption && rule.family === "generic";
  } catch {
    return false;
  }
}

export async function runTier1Rule(frame: Frame, rule: BannerRule): Promise<Tier1Result> {
  let stepsCount = 0;
  const actionsTaken: ActionAuditEntry[] = [];

  // 1. Try direct Reject All button
  const rejectBtn = await findSafeVisibleButton(frame, rule.rejectAllSelectors);
  if (rejectBtn) {
    await rejectBtn.locator.click();
    stepsCount++;
    actionsTaken.push({ tier: "rules", action: "CLICK_REJECT", label: rejectBtn.label });
    return { status: "acted", stepsCount, actionsTaken };
  }

  // 2. Try multi-step: Open Settings -> Toggles -> Legitimate Interest -> Save
  const settingsBtn = await findSafeVisibleButton(frame, rule.openSettingsSelectors);
  if (settingsBtn) {
    await settingsBtn.locator.click();
    stepsCount++;
    actionsTaken.push({ tier: "rules", action: "OPEN_SETTINGS", label: settingsBtn.label });
    await new Promise((r) => setTimeout(r, 300));

    if (rule.toggles) {
      const toggleRes = await applyNonEssentialToggles(frame, rule.toggles);
      if (toggleRes.ambiguousReason) {
        return { status: "ambiguous", stepsCount, actionsTaken, reason: toggleRes.ambiguousReason };
      }
      if (!toggleRes.ok) {
        return { status: "failed", stepsCount, actionsTaken, reason: toggleRes.failureReason };
      }
      stepsCount += toggleRes.togglesFlipped;
      if (toggleRes.togglesFlipped > 0) {
        actionsTaken.push({
          tier: "rules",
          action: "TOGGLES_SET",
          label: `${toggleRes.togglesFlipped} toggle(s) updated`,
        });
      }
    }

    // U9 / P7: Legitimate Interest layer
    if (rule.legitimateInterest) {
      const liTab = await findSafeVisibleButton(frame, rule.legitimateInterest.tabSelectors);
      if (liTab) {
        await liTab.locator.click();
        stepsCount++;
        actionsTaken.push({ tier: "rules", action: "OPEN_LI_TAB", label: liTab.label });
        await new Promise((r) => setTimeout(r, 200));
      }
      const liObjectAll = await findSafeVisibleButton(frame, rule.legitimateInterest.objectAllSelectors);
      if (liObjectAll) {
        await liObjectAll.locator.click();
        stepsCount++;
        actionsTaken.push({ tier: "rules", action: "OBJECT_LI", label: liObjectAll.label });
      }
    }

    const saveBtn = await findSafeVisibleButton(frame, rule.saveSelectors);
    if (!saveBtn) {
      return { status: "failed", stepsCount, actionsTaken, reason: "Save preferences button not found" };
    }
    await saveBtn.locator.click();
    stepsCount++;
    actionsTaken.push({ tier: "rules", action: "SAVE_PREFERENCES", label: saveBtn.label });
    return { status: "acted", stepsCount, actionsTaken };
  }

  // 3. Check if banner is an accept-only / cookie wall
  if (await isAcceptOnlyBanner(frame, rule)) {
    return {
      status: "cookie_wall",
      stepsCount,
      actionsTaken,
      reason: "Banner offers only Accept/Pay with no reject option",
    };
  }

  return {
    status: "no_match",
    stepsCount,
    actionsTaken,
    reason: `No matching reject/settings selector for ${rule.family}`,
  };
}
