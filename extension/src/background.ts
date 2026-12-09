import {
  CompanionToExtMessageSchema,
  TOAST_COPY,
  isRestrictedUrl,
  type ExtToCompanionMessage,
  type HitlPromptPayload,
  type TargetInfo,
  type ToastPayload,
} from "../../shared/protocol.js";

declare const __RELAY_PORT__: number;
declare const __RELAY_TOKEN__: string;

const RELAY_PORT = typeof __RELAY_PORT__ !== "undefined" ? __RELAY_PORT__ : 19222;
const RELAY_TOKEN = typeof __RELAY_TOKEN__ !== "undefined" ? __RELAY_TOKEN__ : "";

interface ActiveRun {
  runId: string;
  tabId: number;
  rootSessionId: string;
  ws: WebSocket;
  childSessions: Set<string>;
  initialOrigin: string;
}

let activeRun: ActiveRun | null = null;

async function showToastInTab(tabId: number, toast: ToastPayload): Promise<void> {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["dist/toast.js"],
    });
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (payload) => {
        window.__webInvigilatorShowToast?.(payload);
      },
      args: [toast],
    });
  } catch {
    // Fallback badge if scripting is blocked
    await showBadgeFallback(tabId, toast.title);
  }
}

async function showHitlInTab(tabId: number, prompt: HitlPromptPayload): Promise<void> {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["dist/toast.js"],
  });
  await chrome.scripting.executeScript({
    target: { tabId },
    func: (payload) => {
      window.__webInvigilatorShowHitl?.(payload);
    },
    args: [prompt],
  });
}

async function showBadgeFallback(tabId: number, title: string): Promise<void> {
  try {
    await chrome.action.setBadgeText({ tabId, text: "!" });
    await chrome.action.setBadgeBackgroundColor({ tabId, color: "#ef4444" });
    await chrome.action.setTitle({ tabId, title });
    setTimeout(() => {
      chrome.action.setBadgeText({ tabId, text: "" }).catch(() => {});
      chrome.action.setTitle({ tabId, title: "Reject non-essential cookies" }).catch(() => {});
    }, 4500);
  } catch {}
}

function connectRelay(token: string, port: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/extension?token=${encodeURIComponent(token)}`);
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {}
      reject(new Error("Companion connection timed out"));
    }, 1500);

    ws.onopen = () => {
      clearTimeout(timer);
      resolve(ws);
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error("Companion unreachable"));
    };
  });
}

function sendExtMessage(ws: WebSocket, msg: ExtToCompanionMessage): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

async function cleanupRun(detachDebugger: boolean): Promise<void> {
  const run = activeRun;
  activeRun = null;
  if (!run) return;

  if (detachDebugger) {
    try {
      await chrome.debugger.detach({ tabId: run.tabId });
    } catch {}
  }
  try {
    run.ws.close();
  } catch {}
}

async function startRunForTab(tab: chrome.tabs.Tab): Promise<void> {
  if (!tab.id) return;
  const tabId = tab.id;

  if (isRestrictedUrl(tab.url)) {
    await showBadgeFallback(tabId, TOAST_COPY.UNSUPPORTED_PAGE);
    return;
  }

  if (activeRun) {
    await showToastInTab(tabId, {
      kind: "warning",
      title: "Already running on a tab",
      durationMs: 3000,
    });
    return;
  }

  let ws: WebSocket;
  try {
    ws = await connectRelay(RELAY_TOKEN, RELAY_PORT);
  } catch {
    await showToastInTab(tabId, {
      kind: "error",
      title: TOAST_COPY.COMPANION_OFFLINE,
      durationMs: 4500,
    });
    return;
  }

  const runId = crypto.randomUUID();
  const rootSessionId = `root-tab-${tabId}`;

  try {
    await chrome.debugger.attach({ tabId }, "1.3");
  } catch (err) {
    try {
      ws.close();
    } catch {}
    await showToastInTab(tabId, {
      kind: "error",
      title: TOAST_COPY.GENERIC_FAIL,
      detail: err instanceof Error ? err.message : "Could not attach debugger",
      durationMs: 4500,
    });
    return;
  }

  let targetInfo: TargetInfo = {
    targetId: `target-tab-${tabId}`,
    type: "page",
    title: tab.title ?? "",
    url: tab.url ?? "about:blank",
    attached: true,
    canAccessOpener: false,
  };

  try {
    const res = (await chrome.debugger.sendCommand({ tabId }, "Target.getTargetInfo")) as {
      targetInfo?: TargetInfo;
    };
    if (res?.targetInfo) {
      targetInfo = res.targetInfo;
    }
  } catch {}

  let hostname = "unknown";
  let initialOrigin = "";
  try {
    const parsedUrl = new URL(tab.url ?? "");
    hostname = parsedUrl.hostname || "unknown";
    initialOrigin = parsedUrl.origin;
  } catch {}

  activeRun = {
    runId,
    tabId,
    rootSessionId,
    ws,
    childSessions: new Set(),
    initialOrigin,
  };

  ws.onmessage = async (event) => {
    const run = activeRun;
    if (!run || run.runId !== runId) return;

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(String(event.data));
    } catch {
      return;
    }

    const parsed = CompanionToExtMessageSchema.safeParse(parsedJson);
    if (!parsed.success) return;

    const msg = parsed.data;
    if (msg.type === "cdp_command") {
      try {
        const target =
          msg.sessionId && msg.sessionId !== run.rootSessionId && run.childSessions.has(msg.sessionId)
            ? { tabId: run.tabId, sessionId: msg.sessionId }
            : { tabId: run.tabId };

        const result = await chrome.debugger.sendCommand(target, msg.method, msg.params);
        sendExtMessage(run.ws, {
          type: "cdp_response",
          id: msg.id,
          sessionId: msg.sessionId,
          result: result ?? {},
        });
      } catch (err) {
        sendExtMessage(run.ws, {
          type: "cdp_response",
          id: msg.id,
          sessionId: msg.sessionId,
          error: { message: err instanceof Error ? err.message : String(err) },
        });
      }
      return;
    }

    if (msg.type === "show_toast") {
      await showToastInTab(run.tabId, msg.toast);
      return;
    }

    if (msg.type === "hitl_prompt") {
      try {
        await showHitlInTab(run.tabId, msg.prompt);
      } catch {
        sendExtMessage(run.ws, {
          type: "hitl_response",
          runId: msg.prompt.runId,
          approved: false,
          timedOut: false,
        });
      }
      return;
    }

    if (msg.type === "run_end") {
      await cleanupRun(msg.detach);
    }
  };

  ws.onclose = () => {
    if (activeRun?.runId === runId) {
      void cleanupRun(true);
    }
  };

  sendExtMessage(ws, {
    type: "run_start",
    runId,
    tabId,
    rootSessionId,
    hostname,
    targetInfo,
  });
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  const run = activeRun;
  if (!run || source.tabId !== run.tabId) return;

  const p = (params ?? {}) as Record<string, unknown>;
  if (method === "Target.attachedToTarget" && typeof p.sessionId === "string") {
    run.childSessions.add(p.sessionId);
  } else if (method === "Target.detachedFromTarget" && typeof p.sessionId === "string") {
    run.childSessions.delete(p.sessionId);
  }

  sendExtMessage(run.ws, {
    type: "cdp_event",
    method,
    params: p,
    sessionId: source.sessionId ?? run.rootSessionId,
  });
});

chrome.debugger.onDetach.addListener((source, reason) => {
  const run = activeRun;
  if (!run || source.tabId !== run.tabId) return;
  sendExtMessage(run.ws, { type: "detached", tabId: run.tabId, reason });
  void cleanupRun(false);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  const run = activeRun;
  if (!run || run.tabId !== tabId) return;
  sendExtMessage(run.ws, { type: "detached", tabId, reason: "tab_closed" });
  void cleanupRun(false);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  const run = activeRun;
  if (!run || run.tabId !== tabId || !changeInfo.url) return;
  try {
    const newOrigin = new URL(changeInfo.url).origin;
    if (run.initialOrigin && newOrigin !== run.initialOrigin) {
      sendExtMessage(run.ws, { type: "detached", tabId, reason: "navigated_away" });
      void cleanupRun(true);
    }
  } catch {}
});

chrome.runtime.onMessage.addListener((msg) => {
  const run = activeRun;
  if (msg?.type === "hitl_decision" && run && run.runId === msg.runId) {
    sendExtMessage(run.ws, {
      type: "hitl_response",
      runId: msg.runId,
      approved: Boolean(msg.approved),
      timedOut: Boolean(msg.timedOut),
    });
  }
});

chrome.action.onClicked.addListener((tab) => {
  void startRunForTab(tab);
});
