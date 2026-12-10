import type { Frame, Page } from "playwright";
import type { BannerRule } from "./rules/schema.js";

export interface DetectionResult {
  found: boolean;
  family: string | null;
  rule: BannerRule | null;
  frame: Frame | null;
  bannerSelector: string | null;
  isCookieWall: boolean;
}

const GENERIC_BANNER_HEURISTICS = [
  "[role='dialog']",
  "[aria-modal='true']",
  "[id*='cookie' i]",
  "[class*='cookie' i]",
  "[id*='consent' i]",
  "[class*='consent' i]",
  "[id*='gdpr' i]",
  "[class*='privacy' i]",
];

interface FrameScanHit {
  matchedRuleIndex: number | null;
  bannerSelector: string;
  isCookieWall: boolean;
}

const PER_FRAME_SCAN_TIMEOUT_MS = 800;

function buildFrameScanExpression(
  rInputs: Array<{ selectors: string[]; globals: string[]; cookieWallSelectors: string[] }>,
  heuristics: string[]
): string {
  const payload = JSON.stringify({ rInputs, heuristics });
  return `(() => {
    const { rInputs, heuristics } = ${payload};
    const CONSENT_RE = /\\b(cookie|cookies|consent|gdpr|privacy|personal\\s+data|tracking|advertising|analytics)\\b/i;

    const roots = [document];
    const queue = Array.from(document.querySelectorAll("*"));
    let visited = 0;
    while (queue.length > 0 && visited < 4000) {
      const el = queue.shift();
      visited++;
      if (el && el.shadowRoot) {
        roots.push(el.shadowRoot);
        queue.push(...Array.from(el.shadowRoot.querySelectorAll("*")));
      }
    }

    const queryDeep = (selector) => {
      const found = [];
      for (const root of roots) {
        try {
          found.push(...Array.from(root.querySelectorAll(selector)));
        } catch {}
      }
      return found;
    };

    const isElVisible = (el) => {
      const style = window.getComputedStyle(el);
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        Number.parseFloat(style.opacity || "1") <= 0
      ) {
        return false;
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const hasInteractiveButton = (container) => {
      const btns = container.querySelectorAll("button, [role='button'], a[href]");
      for (const b of Array.from(btns)) {
        if (isElVisible(b)) return true;
      }
      return false;
    };

    // 1. Check known CMP rules in priority order
    for (let i = 0; i < rInputs.length; i++) {
      const rule = rInputs[i];
      let matchedSelector = null;

      for (const sel of rule.selectors) {
        const els = queryDeep(sel);
        const visibleEl = els.find(isElVisible);
        if (visibleEl) {
          visibleEl.setAttribute("data-wi-banner", "1");
          matchedSelector = "[data-wi-banner='1']";
          break;
        }
      }

      if (!matchedSelector && rule.globals.length > 0) {
        const hasGlobal = rule.globals.some((g) => typeof window[g] !== "undefined");
        if (hasGlobal) {
          for (const sel of rule.selectors) {
            const els = queryDeep(sel);
            const visibleEl = els.find(isElVisible);
            if (visibleEl) {
              visibleEl.setAttribute("data-wi-banner", "1");
              matchedSelector = "[data-wi-banner='1']";
              break;
            }
          }
        }
      }

      if (matchedSelector) {
        const isCookieWall = rule.cookieWallSelectors.some((ws) =>
          queryDeep(ws).some(isElVisible)
        );
        return {
          matchedRuleIndex: i,
          bannerSelector: matchedSelector,
          isCookieWall,
        };
      }
    }

    // 2. Heuristic scan for unknown banners (attributes/roles)
    for (const sel of heuristics) {
      const els = queryDeep(sel).slice(0, 8);
      for (const el of els) {
        if (!isElVisible(el)) continue;
        const text = (el.textContent || "").replace(/\\s+/g, " ").trim();
        if (text.length >= 20 && text.length <= 4500 && CONSENT_RE.test(text) && hasInteractiveButton(el)) {
          el.setAttribute("data-wi-banner", "1");
          return {
            matchedRuleIndex: null,
            bannerSelector: "[data-wi-banner='1']",
            isCookieWall: false,
          };
        }
      }
    }

    // 3. Modern floating/fixed/sticky plain-div banners (no role=dialog or cookie class)
    const candidates = [];
    for (const root of roots) {
      const blocks = root.querySelectorAll("div, section, aside, footer, form");
      for (const el of Array.from(blocks).slice(0, 800)) {
        const style = window.getComputedStyle(el);
        const pos = style.position;
        const z = Number.parseInt(style.zIndex || "0", 10);
        if (pos !== "fixed" && pos !== "sticky" && !(Number.isFinite(z) && z >= 50)) {
          continue;
        }
        if (!isElVisible(el)) continue;
        const rect = el.getBoundingClientRect();
        if (rect.height < 40 || rect.height > window.innerHeight * 0.95) continue;
        const text = (el.textContent || "").replace(/\\s+/g, " ").trim();
        if (text.length < 20 || text.length > 2500) continue;
        if (!CONSENT_RE.test(text)) continue;
        if (!hasInteractiveButton(el)) continue;
        candidates.push({ el, area: rect.width * rect.height });
      }
    }

    if (candidates.length > 0) {
      candidates.sort((a, b) => a.area - b.area);
      const best = candidates[0];
      best.el.setAttribute("data-wi-banner", "1");
      return {
        matchedRuleIndex: null,
        bannerSelector: "[data-wi-banner='1']",
        isCookieWall: false,
      };
    }

    return null;
  })()`;
}

async function scanSingleFrame(
  frame: Frame,
  rules: BannerRule[]
): Promise<FrameScanHit | null> {
  if (frame.isDetached()) return null;

  const ruleInputs = rules.map((r) => ({
    selectors: r.detect.selectors,
    globals: r.detect.globals,
    cookieWallSelectors: r.cookieWallSelectors,
  }));

  const expr = buildFrameScanExpression(ruleInputs, GENERIC_BANNER_HEURISTICS);
  const evalPromise = frame.evaluate(expr) as Promise<FrameScanHit | null>;

  try {
    return await Promise.race([
      evalPromise,
      new Promise<null>((resolve) =>
        setTimeout(() => resolve(null), PER_FRAME_SCAN_TIMEOUT_MS)
      ),
    ]);
  } catch {
    return null;
  }
}

export async function detectConsentBanner(
  page: Page,
  rules: BannerRule[],
  waitMs = 2000
): Promise<DetectionResult> {
  const deadline = Date.now() + waitMs;

  while (true) {
    const frames = page.frames().filter((f) => !f.isDetached());
    const scanResults = await Promise.all(
      frames.map(async (frame) => ({
        frame,
        hit: await scanSingleFrame(frame, rules),
      }))
    );

    let bestRuleMatch: { frame: Frame; hit: FrameScanHit } | null = null;
    let firstHeuristicMatch: { frame: Frame; hit: FrameScanHit } | null = null;

    for (const item of scanResults) {
      if (!item.hit) continue;
      if (item.hit.matchedRuleIndex !== null) {
        if (
          !bestRuleMatch ||
          item.hit.matchedRuleIndex < bestRuleMatch.hit.matchedRuleIndex!
        ) {
          bestRuleMatch = { frame: item.frame, hit: item.hit };
        }
      } else if (!firstHeuristicMatch) {
        firstHeuristicMatch = { frame: item.frame, hit: item.hit };
      }
    }

    const chosen = bestRuleMatch ?? firstHeuristicMatch;
    if (chosen) {
      const rule =
        chosen.hit.matchedRuleIndex !== null
          ? rules[chosen.hit.matchedRuleIndex] ?? null
          : null;
      return {
        found: true,
        family: rule ? rule.family : "unknown",
        rule,
        frame: chosen.frame,
        bannerSelector: chosen.hit.bannerSelector,
        isCookieWall: chosen.hit.isCookieWall,
      };
    }

    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 300));
  }

  return {
    found: false,
    family: null,
    rule: null,
    frame: null,
    bannerSelector: null,
    isCookieWall: false,
  };
}
