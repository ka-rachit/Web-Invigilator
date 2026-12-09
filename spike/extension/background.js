const RELAY_WS_URL = "ws://127.0.0.1:19222/extension?token=spike-token";

let ws = null;
let attachedTabId = null;
let rootSessionId = null;
const childSessions = new Set();

function connectRelay() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(RELAY_WS_URL);
    socket.onopen = () => {
      ws = socket;
      resolve();
    };
    socket.onerror = (err) => reject(err);
    socket.onclose = () => {
      ws = null;
    };
    socket.onmessage = async (event) => {
      const msg = JSON.parse(event.data);
      if (msg.type === "attach_active_tab") {
        let tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        let t = tabs[0];
        if (t?.id && (!t.url || !t.url.includes("127.0.0.1:19301"))) {
          await chrome.tabs.update(t.id, { url: "http://127.0.0.1:19301/" });
        }
        for (let i = 0; i < 40; i++) {
          tabs = await chrome.tabs.query({ active: true, currentWindow: true });
          t = tabs[0];
          if (t?.id && t.url && t.url.includes("127.0.0.1:19301") && t.status === "complete") {
            await attachToTab(t.id);
            return;
          }
          await new Promise((r) => setTimeout(r, 250));
        }
        if (t?.id) await attachToTab(t.id);
        return;
      }
      if (msg.type === "cdp_command") {
        await handleCdpCommand(msg);
      }
    };
  });
}

async function attachToTab(tabId) {
  if (attachedTabId !== null && attachedTabId !== tabId) {
    try {
      await chrome.debugger.detach({ tabId: attachedTabId });
    } catch {}
  }
  await chrome.debugger.attach({ tabId }, "1.3");
  attachedTabId = tabId;
  rootSessionId = `root-tab-${tabId}`;
  childSessions.clear();

  const tab = await chrome.tabs.get(tabId);
  let realTargetInfo = null;
  try {
    const res = await chrome.debugger.sendCommand({ tabId }, "Target.getTargetInfo");
    realTargetInfo = res?.targetInfo || null;
  } catch {}

  ws?.send(
    JSON.stringify({
      type: "attached",
      tabId,
      rootSessionId,
      targetInfo: realTargetInfo || {
        targetId: `target-tab-${tabId}`,
        type: "page",
        title: tab.title || "",
        url: tab.url || "about:blank",
        attached: true,
        canAccessOpener: false,
        browserContextId: "default-context",
      },
    })
  );
}

async function handleCdpCommand(msg) {
  const { id, method, params, sessionId } = msg;
  try {
    const target =
      sessionId && sessionId !== rootSessionId && childSessions.has(sessionId)
        ? { tabId: attachedTabId, sessionId }
        : { tabId: attachedTabId };

    const result = await chrome.debugger.sendCommand(target, method, params || {});
    ws?.send(
      JSON.stringify({
        type: "cdp_response",
        id,
        sessionId,
        result: result ?? {},
      })
    );
  } catch (err) {
    ws?.send(
      JSON.stringify({
        type: "cdp_response",
        id,
        sessionId,
        error: { message: err?.message || String(err) },
      })
    );
  }
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId !== attachedTabId) return;
  let sessionId = source.sessionId || rootSessionId;

  if (method === "Target.attachedToTarget" && params?.sessionId) {
    childSessions.add(params.sessionId);
  } else if (method === "Target.detachedFromTarget" && params?.sessionId) {
    childSessions.delete(params.sessionId);
  }

  ws?.send(
    JSON.stringify({
      type: "cdp_event",
      method,
      params: params || {},
      sessionId,
    })
  );
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === attachedTabId) {
    attachedTabId = null;
    rootSessionId = null;
    childSessions.clear();
    ws?.send(JSON.stringify({ type: "detached", reason }));
  }
});

chrome.action.onClicked.addListener(async (tab) => {
  await connectRelay();
  if (tab.id) {
    await attachToTab(tab.id);
  }
});

// Connect immediately in spike so automated runner can trigger attach_active_tab
connectRelay().catch(() => {});
