import type { Frame, Page } from "playwright";
import type { BannerRule } from "./rules/schema.js";
import { readToggleState, isLockedEssentialLabel } from "./toggleEngine.js";

export interface VerificationResult {
  passed: boolean;
  outcome: "VERIFIED_SUCCESS" | "UNVERIFIED_SUCCESS" | "FAILED_VERIFICATION_FAILED";
  layersPassed: string[];
  reason?: string;
}

export interface ConsentSnapshot {
  cookies: Record<string, string>;
  localStorage: Record<string, string>;
}

const KNOWN_TRACKER_COOKIE_PREFIXES = ["_ga", "_gid", "_fbp", "_gcl_au", "_uetvid", "_tt_enable_cookie"];
const CONSENT_STORAGE_KEY_RE = /cookie|consent|gdpr|privacy|onetrust|cookiebot|didomi|tcf|uc_/i;

export async function captureConsentSnapshot(page: Page): Promise<ConsentSnapshot> {
  const cookies: Record<string, string> = {};
  try {
    const list = await page.context().cookies();
    for (const c of list) {
      cookies[c.name] = c.value;
    }
  } catch {}

  let localStorage: Record<string, string> = {};
  try {
    localStorage = await page.evaluate(() => {
      const out: Record<string, string> = {};
      for (let i = 0; i < window.localStorage.length; i++) {
        const k = window.localStorage.key(i);
        if (!k) continue;
        if (/cookie|consent|gdpr|privacy|onetrust|cookiebot|didomi|tcf|uc_/i.test(k)) {
          out[k] = (window.localStorage.getItem(k) || "").slice(0, 500);
        }
      }
      return out;
    });
  } catch {}

  return { cookies, localStorage };
}

async function isBannerGone(frame: Frame, bannerSelector: string | null): Promise<{ gone: boolean; reason?: string }> {
  if (frame.isDetached()) return { gone: true };
  if (!bannerSelector) return { gone: true };

  try {
    const loc = frame.locator(bannerSelector).first();
    if ((await loc.count()) === 0) return { gone: true };

    const visible = await loc.isVisible();
    if (!visible) return { gone: true };

    const hiddenByStyleOrAria = await loc.evaluate((el) => {
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
        return true;
      }
      if (el.getAttribute("aria-hidden") === "true") return true;
      return false;
    });
    if (hiddenByStyleOrAria) return { gone: true };

    return { gone: false, reason: `Banner "${bannerSelector}" is still visible` };
  } catch {
    return { gone: true };
  }
}

async function isScrollLockReleased(page: Page): Promise<boolean> {
  try {
    return await page.evaluate(() => {
      const LOCK_CLASS_RE = /\b(modal-open|no-scroll|noscroll|scroll-lock|overflow-hidden)\b/i;
      for (const el of [document.documentElement, document.body]) {
        if (!el) continue;
        const inlineOverflow = el.style.overflow === "hidden" || el.style.overflowY === "hidden";
        const hasLockClass = LOCK_CLASS_RE.test(el.className || "");
        if (inlineOverflow || hasLockClass) {
          const computed = window.getComputedStyle(el);
          if (computed.overflow === "hidden" || computed.overflowY === "hidden") {
            return false;
          }
        }
      }
      return true;
    });
  } catch {
    return true;
  }
}

async function probeCmpApisInTarget(
  target: Frame | Page
): Promise<{ checked: boolean; rejected: boolean; reason?: string }> {
  // 1. OneTrust
  try {
    const ot = await target.evaluate(() => {
      const groups = (window as unknown as { OnetrustActiveGroups?: string }).OnetrustActiveGroups;
      if (typeof groups !== "string") return { hasApi: false, rejected: false };
      const active = groups.split(",").filter((g) => g.trim().length > 0);
      const nonEssential = active.filter((g) => g !== "C0001");
      return { hasApi: true, rejected: nonEssential.length === 0, groups };
    });
    if (ot.hasApi) {
      return {
        checked: true,
        rejected: ot.rejected,
        reason: ot.rejected ? undefined : `OneTrust active groups include non-essential: ${ot.groups}`,
      };
    }
  } catch {}

  // 2. Cookiebot
  try {
    const cb = await target.evaluate(() => {
      const c = (window as unknown as { Cookiebot?: { consent?: { preferences?: boolean; statistics?: boolean; marketing?: boolean } } }).Cookiebot;
      if (!c?.consent) return { hasApi: false, rejected: false };
      const { preferences, statistics, marketing } = c.consent;
      return {
        hasApi: true,
        rejected: !preferences && !statistics && !marketing,
      };
    });
    if (cb.hasApi) {
      return {
        checked: true,
        rejected: cb.rejected,
        reason: cb.rejected ? undefined : "Cookiebot consent still has non-essential categories enabled",
      };
    }
  } catch {}

  // 3. Didomi
  try {
    const didomi = await target.evaluate(() => {
      const d = (window as unknown as { Didomi?: { getUserConsentStatusForAll?: () => { purposes?: { enabled?: string[] } } } }).Didomi;
      if (!d?.getUserConsentStatusForAll) return { hasApi: false, rejected: false };
      const status = d.getUserConsentStatusForAll();
      const enabled = status?.purposes?.enabled ?? [];
      return { hasApi: true, rejected: enabled.length === 0, enabled };
    });
    if (didomi.hasApi) {
      return {
        checked: true,
        rejected: didomi.rejected,
        reason: didomi.rejected ? undefined : `Didomi enabled purposes: ${didomi.enabled?.join(",")}`,
      };
    }
  } catch {}

  // 4. IAB TCF v2 (__tcfapi)
  try {
    const tcf = await target.evaluate(
      () =>
        new Promise<{ hasApi: boolean; rejected: boolean; reason?: string }>((resolve) => {
          const fn = (window as unknown as { __tcfapi?: (cmd: string, ver: number, cb: (data: unknown, ok: boolean) => void) => void }).__tcfapi;
          if (typeof fn !== "function") return resolve({ hasApi: false, rejected: false });
          const timer = setTimeout(() => resolve({ hasApi: false, rejected: false }), 500);
          fn("getTCData", 2, (data: unknown, ok: boolean) => {
            clearTimeout(timer);
            if (!ok || !data || typeof data !== "object") return resolve({ hasApi: false, rejected: false });
            const consents = (data as { purpose?: { consents?: Record<string, boolean> } }).purpose?.consents ?? {};
            const nonEssential = Object.entries(consents).filter(([id, val]) => id !== "1" && val === true);
            resolve({
              hasApi: true,
              rejected: nonEssential.length === 0,
              reason: nonEssential.length > 0 ? "TCF non-essential purpose consent is true" : undefined,
            });
          });
        })
    );
    if (tcf.hasApi) {
      return { checked: true, rejected: tcf.rejected, reason: tcf.reason };
    }
  } catch {}

  return { checked: false, rejected: false };
}

async function checkCmpStateApi(
  page: Page,
  frame: Frame,
  rule: BannerRule | null
): Promise<{ checked: boolean; rejected: boolean; reason?: string }> {
  // Probe frame first, then main page (CMP APIs often live on window of top frame)
  const frameProbe = await probeCmpApisInTarget(frame);
  if (frameProbe.checked) return frameProbe;

  if (frame !== page.mainFrame()) {
    const mainProbe = await probeCmpApisInTarget(page);
    if (mainProbe.checked) return mainProbe;
  }

  // Rule-configured consent cookie check
  if (rule?.verify?.cookieName) {
    const cookies = await page.context().cookies();
    const found = cookies.find((c) => c.name === rule.verify!.cookieName);
    if (found) {
      if (rule.verify.rejectIndicatorRegex) {
        const re = new RegExp(rule.verify.rejectIndicatorRegex, "i");
        const ok = re.test(decodeURIComponent(found.value));
        return {
          checked: true,
          rejected: ok,
          reason: ok ? undefined : `Cookie ${found.name} did not match reject indicator`,
        };
      }
      return { checked: true, rejected: true };
    }
  }

  return { checked: false, rejected: false };
}

function evaluateStorageDelta(
  before: ConsentSnapshot | undefined,
  after: ConsentSnapshot
): { newTrackers: string[]; verifiedRejectState: boolean; suspiciousAcceptState: boolean } {
  const newTrackers: string[] = [];
  if (before) {
    for (const name of Object.keys(after.cookies)) {
      if (!(name in before.cookies)) {
        if (KNOWN_TRACKER_COOKIE_PREFIXES.some((p) => name.startsWith(p))) {
          newTrackers.push(name);
        }
      }
    }
  }

  let verifiedRejectState = false;
  let suspiciousAcceptState = false;

  const checkEntry = (key: string, val: string, prevVal: string | undefined) => {
    if (prevVal === val) return;
    if (!CONSENT_STORAGE_KEY_RE.test(key)) return;
    let decoded = val;
    try {
      decoded = decodeURIComponent(val);
    } catch {}
    if (
      /"action"\s*:\s*"reject"|categories":\s*\[\s*\]|"analytics"\s*:\s*false|"marketing"\s*:\s*false|"consent"\s*:\s*false|rejected|necessary_only|essential_only/i.test(
        decoded
      )
    ) {
      verifiedRejectState = true;
    }
    if (/"action"\s*:\s*"accept"|"consent"\s*:\s*"all"|"allowAll"\s*:\s*true/i.test(decoded)) {
      suspiciousAcceptState = true;
    }
  };

  for (const [k, v] of Object.entries(after.cookies)) {
    checkEntry(k, v, before?.cookies[k]);
  }
  for (const [k, v] of Object.entries(after.localStorage)) {
    checkEntry(k, v, before?.localStorage[k]);
  }

  return { newTrackers, verifiedRejectState, suspiciousAcceptState };
}

export async function verifyConsentOutcome(
  page: Page,
  frame: Frame,
  bannerSelector: string | null,
  rule: BannerRule | null,
  settleMs = 1500,
  beforeSnapshot?: ConsentSnapshot
): Promise<VerificationResult> {
  const layersPassed: string[] = [];

  // V1: Poll up to 1000ms for fade-out animations/unmounts before failing
  let v1Now = await isBannerGone(frame, bannerSelector);
  const fadeDeadline = Date.now() + 1000;
  while (!v1Now.gone && Date.now() < fadeDeadline) {
    await new Promise((r) => setTimeout(r, 150));
    v1Now = await isBannerGone(frame, bannerSelector);
  }
  if (!v1Now.gone) {
    return {
      passed: false,
      outcome: "FAILED_VERIFICATION_FAILED",
      layersPassed,
      reason: v1Now.reason,
    };
  }
  if (!(await isScrollLockReleased(page))) {
    return {
      passed: false,
      outcome: "FAILED_VERIFICATION_FAILED",
      layersPassed,
      reason: "Page scroll-lock (overflow: hidden) was not released",
    };
  }

  // P10: Settle delay re-check to catch banners that return after save
  await new Promise((r) => setTimeout(r, settleMs));
  const v1After = await isBannerGone(frame, bannerSelector);
  if (!v1After.gone) {
    return {
      passed: false,
      outcome: "FAILED_VERIFICATION_FAILED",
      layersPassed,
      reason: `Banner re-appeared after ${settleMs}ms settle delay`,
    };
  }
  layersPassed.push("V1");

  // V2: CMP State API / Cookie check (auto-probed even for generic/unknown banners)
  const v2 = await checkCmpStateApi(page, frame, rule);
  if (v2.checked) {
    if (!v2.rejected) {
      return {
        passed: false,
        outcome: "FAILED_VERIFICATION_FAILED",
        layersPassed,
        reason: v2.reason || "CMP state check showed non-essential consent granted",
      };
    }
    layersPassed.push("V2");
  }

  // V3: Re-open preference center if configured and visible
  if (rule?.reopenSelectors?.length && rule.toggles) {
    for (const reopenSel of rule.reopenSelectors) {
      try {
        const btn = frame.locator(reopenSel).first();
        if ((await btn.count()) > 0 && (await btn.isVisible())) {
          await btn.click();
          await new Promise((r) => setTimeout(r, 250));
          const container = frame.locator(rule.toggles.containerSelector).first();
          if ((await container.count()) > 0 && (await container.isVisible())) {
            const toggles = container.locator(rule.toggles.toggleSelector);
            const count = await toggles.count();
            for (let i = 0; i < count; i++) {
              const t = toggles.nth(i);
              if (!(await t.isVisible().catch(() => false))) continue;
              const lbl = await t.evaluate((el) => el.closest("label, li, div")?.textContent || "");
              if (isLockedEssentialLabel(lbl, rule.toggles.lockedPatterns)) continue;
              const state = await readToggleState(t);
              if (state === true && rule.toggles.defaultPolarity === "OPT_IN") {
                return {
                  passed: false,
                  outcome: "FAILED_VERIFICATION_FAILED",
                  layersPassed,
                  reason: "V3 re-open check found non-essential toggle still ON",
                };
              }
            }
            for (const saveSel of rule.saveSelectors) {
              const saveBtn = frame.locator(saveSel).first();
              if ((await saveBtn.count()) > 0 && (await saveBtn.isVisible())) {
                await saveBtn.click();
                break;
              }
            }
            layersPassed.push("V3");
          }
          break;
        }
      } catch {}
    }
  }

  // V4: Cookie + localStorage state delta check
  const afterSnapshot = await captureConsentSnapshot(page);
  const v4 = evaluateStorageDelta(beforeSnapshot, afterSnapshot);
  if (v4.suspiciousAcceptState) {
    return {
      passed: false,
      outcome: "FAILED_VERIFICATION_FAILED",
      layersPassed,
      reason: "Consent cookie/localStorage indicated full acceptance instead of rejection",
    };
  }
  if (v4.newTrackers.length > 0) {
    return {
      passed: false,
      outcome: "FAILED_VERIFICATION_FAILED",
      layersPassed,
      reason: `Tracking cookies appeared after consent action: ${v4.newTrackers.join(", ")}`,
    };
  }
  if (v4.verifiedRejectState) {
    layersPassed.push("V4");
  }

  if (layersPassed.includes("V2") || layersPassed.includes("V3") || layersPassed.includes("V4")) {
    return { passed: true, outcome: "VERIFIED_SUCCESS", layersPassed };
  }

  return {
    passed: true,
    outcome: "UNVERIFIED_SUCCESS",
    layersPassed,
    reason: "UI dismissed and settled, but no CMP state API or reject-cookie state was present to confirm",
  };
}
