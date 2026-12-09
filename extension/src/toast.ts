export {};

declare global {
  interface Window {
    __webInvigilatorShowToast?: (payload: {
      kind: "success" | "warning" | "error" | "info";
      title: string;
      detail?: string;
      durationMs?: number;
    }) => void;
    __webInvigilatorShowHitl?: (prompt: {
      runId: string;
      bannerSummary: string;
      proposedAction: string;
      reason: string;
      timeoutMs: number;
    }) => void;
  }
}

const HOST_ID = "web-invigilator-toast-host";

function getOrCreateRoot(): ShadowRoot {
  const existing = document.getElementById(HOST_ID);
  if (existing) existing.remove();

  const host = document.createElement("div");
  host.id = HOST_ID;
  host.style.all = "initial";
  host.style.position = "fixed";
  host.style.top = "16px";
  host.style.right = "16px";
  host.style.zIndex = "2147483647";
  document.documentElement.appendChild(host);
  return host.attachShadow({ mode: "closed" });
}

const COLORS: Record<string, { bg: string; border: string; accent: string }> = {
  success: { bg: "#0f172a", border: "#22c55e", accent: "#4ade80" },
  warning: { bg: "#0f172a", border: "#f59e0b", accent: "#fbbf24" },
  error: { bg: "#0f172a", border: "#ef4444", accent: "#f87171" },
  info: { bg: "#0f172a", border: "#38bdf8", accent: "#7dd3fc" },
};

window.__webInvigilatorShowToast = (payload) => {
  const shadow = getOrCreateRoot();
  const palette = COLORS[payload.kind] ?? COLORS.info!;

  const style = document.createElement("style");
  style.textContent = `
    .wi-toast {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: ${palette.bg};
      color: #f8fafc;
      border: 1px solid ${palette.border};
      border-left: 4px solid ${palette.border};
      border-radius: 8px;
      padding: 12px 16px;
      min-width: 260px;
      max-width: 380px;
      box-shadow: 0 10px 25px rgba(0,0,0,0.35);
      font-size: 13px;
      line-height: 1.4;
    }
    .wi-title { font-weight: 600; color: ${palette.accent}; }
    .wi-detail { margin-top: 4px; color: #cbd5e1; font-size: 12px; }
  `;

  const box = document.createElement("div");
  box.className = "wi-toast";
  box.setAttribute("role", "status");

  const title = document.createElement("div");
  title.className = "wi-title";
  title.textContent = payload.title;
  box.appendChild(title);

  if (payload.detail) {
    const detail = document.createElement("div");
    detail.className = "wi-detail";
    detail.textContent = payload.detail;
    box.appendChild(detail);
  }

  shadow.appendChild(style);
  shadow.appendChild(box);

  const duration = payload.durationMs ?? 4500;
  setTimeout(() => {
    document.getElementById(HOST_ID)?.remove();
  }, duration);
};

window.__webInvigilatorShowHitl = (prompt) => {
  const shadow = getOrCreateRoot();
  const style = document.createElement("style");
  style.textContent = `
    .wi-hitl {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #0f172a;
      color: #f8fafc;
      border: 1px solid #f59e0b;
      border-left: 4px solid #f59e0b;
      border-radius: 8px;
      padding: 14px 16px;
      width: 340px;
      box-shadow: 0 12px 28px rgba(0,0,0,0.45);
      font-size: 13px;
      line-height: 1.45;
    }
    .wi-h-title { font-weight: 600; color: #fbbf24; margin-bottom: 6px; }
    .wi-h-row { margin-bottom: 6px; color: #e2e8f0; }
    .wi-h-label { color: #94a3b8; font-size: 11px; text-transform: uppercase; }
    .wi-h-actions { display: flex; gap: 8px; margin-top: 10px; justify-content: flex-end; }
    button {
      border: none;
      border-radius: 6px;
      padding: 6px 12px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .wi-cancel { background: #334155; color: #f8fafc; }
    .wi-proceed { background: #22c55e; color: #052e16; }
  `;

  const box = document.createElement("div");
  box.className = "wi-hitl";

  const title = document.createElement("div");
  title.className = "wi-h-title";
  title.textContent = "Confirm cookie action";
  box.appendChild(title);

  const addRow = (label: string, text: string) => {
    const row = document.createElement("div");
    row.className = "wi-h-row";
    const lbl = document.createElement("div");
    lbl.className = "wi-h-label";
    lbl.textContent = label;
    const val = document.createElement("div");
    val.textContent = text;
    row.appendChild(lbl);
    row.appendChild(val);
    box.appendChild(row);
  };

  addRow("Banner", prompt.bannerSummary);
  addRow("Proposed Action", prompt.proposedAction);
  addRow("Why unsure", prompt.reason);

  const actions = document.createElement("div");
  actions.className = "wi-h-actions";

  const cancelBtn = document.createElement("button");
  cancelBtn.className = "wi-cancel";
  cancelBtn.textContent = "Cancel";

  const proceedBtn = document.createElement("button");
  proceedBtn.className = "wi-proceed";
  proceedBtn.textContent = "Proceed";

  actions.appendChild(cancelBtn);
  actions.appendChild(proceedBtn);
  box.appendChild(actions);

  shadow.appendChild(style);
  shadow.appendChild(box);

  let settled = false;
  const finish = (approved: boolean, timedOut: boolean) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    document.getElementById(HOST_ID)?.remove();
    chrome.runtime.sendMessage({
      type: "hitl_decision",
      runId: prompt.runId,
      approved,
      timedOut,
    });
  };

  cancelBtn.addEventListener("click", () => finish(false, false));
  proceedBtn.addEventListener("click", () => finish(true, false));

  const timer = setTimeout(() => finish(false, true), prompt.timeoutMs);
};
