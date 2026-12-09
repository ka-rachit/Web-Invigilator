import type { Frame } from "playwright";

export interface SanitizedControl {
  ref: string;
  tag: string;
  role: string;
  label: string;
  checked: boolean | null;
  disabled: boolean;
}

export interface SanitizedBannerView {
  bannerText: string;
  controls: SanitizedControl[];
}

export async function extractSanitizedBanner(
  frame: Frame,
  bannerSelector: string | null
): Promise<SanitizedBannerView> {
  const rootSel = JSON.stringify(bannerSelector || "body");

  const expr = `(() => {
    const sel = ${rootSel};
    const getRoots = (start) => {
      const roots = [start];
      const queue = Array.from(start.querySelectorAll("*"));
      let visited = 0;
      while (queue.length > 0 && visited < 4000) {
        const el = queue.shift();
        visited++;
        if (el && el.shadowRoot) {
          roots.push(el.shadowRoot);
          queue.push(...Array.from(el.shadowRoot.querySelectorAll("*")));
        }
      }
      return roots;
    };

    let root = null;
    for (const r of getRoots(document)) {
      try {
        const hit = r.querySelector(sel);
        if (hit) { root = hit; break; }
      } catch {}
    }
    if (!root) root = document.body;

    const rawText = (root.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 800);

    const interactive = [];
    const seen = new Set();
    for (const r of getRoots(root)) {
      const found = r.querySelectorAll(
        "button, [role='button'], a[href], input[type='checkbox'], [role='switch'], [role='checkbox']"
      );
      for (const el of Array.from(found)) {
        if (!seen.has(el)) {
          seen.add(el);
          interactive.push(el);
        }
      }
    }

    const controls = [];
    let idx = 0;
    for (const el of interactive) {
      if (idx >= 30) break;
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") continue;

      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;

      const ref = "el-" + idx;
      el.setAttribute("data-wi-ref", ref);

      let label =
        el.getAttribute("aria-label") ||
        el.getAttribute("title") ||
        (el.textContent || "").replace(/\\s+/g, " ").trim();

      if (!label && el instanceof HTMLInputElement && el.id) {
        const rootNode = el.getRootNode();
        const lbl = rootNode.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (lbl && lbl.textContent) label = lbl.textContent.replace(/\\s+/g, " ").trim();
      }
      if (!label) {
        const parentLbl = el.closest("label, li, tr");
        if (parentLbl && parentLbl.textContent) {
          label = parentLbl.textContent.replace(/\\s+/g, " ").trim();
        }
      }

      let checked = null;
      if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
        checked = el.checked;
      } else if (el.hasAttribute("aria-checked")) {
        checked = el.getAttribute("aria-checked") === "true";
      } else if (el.hasAttribute("aria-pressed")) {
        checked = el.getAttribute("aria-pressed") === "true";
      }

      const disabled =
        (el instanceof HTMLInputElement && el.disabled) ||
        (el instanceof HTMLButtonElement && el.disabled) ||
        el.getAttribute("aria-disabled") === "true";

      controls.push({
        ref,
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute("role") || el.tagName.toLowerCase(),
        label: label.slice(0, 120),
        checked,
        disabled,
      });
      idx++;
    }

    return { bannerText: rawText, controls };
  })()`;

  return (await frame.evaluate(expr)) as SanitizedBannerView;
}
