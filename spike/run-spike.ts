import http from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { chromium } from "playwright";
import { Stagehand } from "@browserbasehq/stagehand";

const RELAY_PORT = 19222;
const MAIN_PORT = 19301;
const IFRAME_PORT = 19302;
const CHROME_PATH = chromium.executablePath();

interface AttachedState {
  tabId: number;
  rootSessionId: string;
  targetInfo: Record<string, unknown>;
}

async function startFixtureServers(): Promise<http.Server[]> {
  const mainServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!DOCTYPE html>
<html>
<head><title>Spike Main Page</title></head>
<body>
  <h1>Spike Main Page</h1>
  <button id="main-btn" onclick="this.textContent='main-clicked'">Main Button</button>
  <iframe id="cmp-frame" src="http://127.0.0.1:${IFRAME_PORT}/iframe.html" width="400" height="200"></iframe>
</body>
</html>`);
  });

  const iframeServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!DOCTYPE html>
<html>
<head><title>Spike Cross-Origin Iframe</title></head>
<body>
  <p>Cross-origin consent frame</p>
  <button id="iframe-reject" onclick="document.getElementById('status').textContent='clicked'">Reject in Iframe</button>
  <span id="status">idle</span>
</body>
</html>`);
  });

  await new Promise<void>((r) => mainServer.listen(MAIN_PORT, "127.0.0.1", r));
  await new Promise<void>((r) => iframeServer.listen(IFRAME_PORT, "127.0.0.1", r));
  return [mainServer, iframeServer];
}

function startRelay() {
  let extWs: WebSocket | null = null;
  let cdpWs: WebSocket | null = null;
  let attached: AttachedState | null = null;
  let nextExtCmdId = 1;

  const pendingExt = new Map<
    number,
    { resolve: (res: unknown) => void; reject: (err: Error) => void }
  >();
  const pendingClientIds = new Map<number, number>(); // extCmdId -> clientCdpId

  let onExtConnected: (() => void) | null = null;
  let onAttached: ((state: AttachedState) => void) | null = null;

  const server = http.createServer((req, res) => {
    const cleanPath = (req.url || "/").split("?")[0]?.replace(/\/+$/, "") || "/";
    if (cleanPath === "/json/version") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          Browser: "Chrome/130.0.0.0",
          "Protocol-Version": "1.3",
          webSocketDebuggerUrl: `ws://127.0.0.1:${RELAY_PORT}/devtools/browser/spike`,
        })
      );
      return;
    }
    if (cleanPath === "/json/list" || cleanPath === "/json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify(
          attached
            ? [
                {
                  id: attached.targetInfo.targetId,
                  type: "page",
                  title: attached.targetInfo.title,
                  url: attached.targetInfo.url,
                  webSocketDebuggerUrl: `ws://127.0.0.1:${RELAY_PORT}/devtools/page/${attached.targetInfo.targetId}`,
                },
              ]
            : []
        )
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const wss = new WebSocketServer({ server });

  wss.on("connection", (ws, req) => {
    const url = new URL(req.url || "/", `http://127.0.0.1:${RELAY_PORT}`);
    if (url.pathname === "/extension") {
      if (url.searchParams.get("token") !== "spike-token") {
        ws.close(1008, "Unauthorized");
        return;
      }
      extWs = ws;
      onExtConnected?.();
      onExtConnected = null;

      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === "attached") {
          attached = {
            tabId: msg.tabId,
            rootSessionId: msg.rootSessionId,
            targetInfo: msg.targetInfo,
          };
          onAttached?.(attached);
          onAttached = null;
        } else if (msg.type === "cdp_response") {
          if (msg.error) {
            console.log("[spike-cdp-err]", msg.id, msg.sessionId, msg.error.message);
          }
          if (msg.result?.frameTree) {
            console.log("[spike-frameTree]", msg.result.frameTree.frame?.url, "children:", msg.result.frameTree.childFrames?.length);
          }
          const clientId = pendingClientIds.get(msg.id);
          if (clientId !== undefined) {
            pendingClientIds.delete(msg.id);
            cdpWs?.send(
              JSON.stringify({
                id: clientId,
                sessionId: msg.sessionId,
                ...(msg.error ? { error: msg.error } : { result: msg.result ?? {} }),
              })
            );
          } else {
            const p = pendingExt.get(msg.id);
            if (p) {
              pendingExt.delete(msg.id);
              if (msg.error) p.reject(new Error(msg.error.message));
              else p.resolve(msg.result);
            }
          }
        } else if (msg.type === "cdp_event") {
          if (msg.method === "Runtime.executionContextCreated") {
            console.log("[spike-ctx]", JSON.stringify(msg.params?.context?.auxData));
          }
          cdpWs?.send(
            JSON.stringify({
              method: msg.method,
              params: msg.params,
              sessionId: msg.sessionId,
            })
          );
        }
      });
      return;
    }

    if (url.pathname.startsWith("/devtools/browser")) {
      cdpWs = ws;
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        const { id, method, params, sessionId } = msg;

        const reply = (result: unknown) => {
          ws.send(JSON.stringify({ id, sessionId, result }));
        };

        // Browser-level synthetic CDP handlers (no sessionId)
        if (!sessionId) {
          if (method === "Browser.getVersion") {
            reply({
              protocolVersion: "1.3",
              product: "Chrome/130.0.0.0",
              revision: "1",
              userAgent: "Mozilla/5.0",
              jsVersion: "13.0",
            });
            return;
          }
          if (method === "Target.getBrowserContexts") {
            reply({ browserContextIds: [] });
            return;
          }
          if (method === "Target.setDiscoverTargets") {
            reply({});
            if (attached) {
              ws.send(
                JSON.stringify({
                  method: "Target.targetCreated",
                  params: { targetInfo: attached.targetInfo },
                })
              );
            }
            return;
          }
          if (method === "Target.getTargets") {
            reply({ targetInfos: attached ? [attached.targetInfo] : [] });
            return;
          }
          if (method === "Target.getTargetInfo") {
            reply({ targetInfo: attached ? attached.targetInfo : undefined });
            return;
          }
          if (method === "Target.setAutoAttach") {
            if (attached && extWs) {
              // Forward Target.setAutoAttach to the tab so OOPIFs auto-attach!
              const extId = nextExtCmdId++;
              extWs.send(
                JSON.stringify({
                  type: "cdp_command",
                  id: extId,
                  method: "Target.setAutoAttach",
                  params: { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
                  sessionId: attached.rootSessionId,
                })
              );
              // Emit Target.attachedToTarget BEFORE replying to Target.setAutoAttach
              ws.send(
                JSON.stringify({
                  method: "Target.attachedToTarget",
                  params: {
                    sessionId: attached.rootSessionId,
                    targetInfo: attached.targetInfo,
                    waitingForDebugger: false,
                  },
                })
              );
              reply({});
            } else {
              reply({});
            }
            return;
          }
          if (method === "Target.attachToTarget" && attached) {
            reply({ sessionId: attached.rootSessionId });
            ws.send(
              JSON.stringify({
                method: "Target.attachedToTarget",
                params: {
                  sessionId: attached.rootSessionId,
                  targetInfo: attached.targetInfo,
                  waitingForDebugger: false,
                },
              })
            );
            return;
          }
          // Default empty ack for unhandled browser-level commands (e.g., Browser.setDownloadBehavior)
          reply({});
          return;
        }

        // Session-scoped command -> forward to chrome.debugger
        if (!extWs || !attached) {
          ws.send(
            JSON.stringify({
              id,
              sessionId,
              error: { message: "Extension not attached" },
            })
          );
          return;
        }
        const extId = nextExtCmdId++;
        pendingClientIds.set(extId, id);
        extWs.send(
          JSON.stringify({
            type: "cdp_command",
            id: extId,
            method,
            params,
            sessionId,
          })
        );
      });
    }
  });

  return {
    start: () => new Promise<void>((r) => server.listen(RELAY_PORT, "127.0.0.1", r)),
    stop: () => {
      wss.close();
      server.close();
    },
    waitForExtension: () =>
      new Promise<void>((resolve, reject) => {
        if (extWs) return resolve();
        const timer = setTimeout(() => {
          onExtConnected = null;
          reject(new Error("Timed out waiting for extension service worker to connect"));
        }, 20000);
        onExtConnected = () => {
          clearTimeout(timer);
          resolve();
        };
      }),
    triggerAttachActiveTab: () =>
      new Promise<AttachedState>((resolve) => {
        onAttached = resolve;
        extWs?.send(JSON.stringify({ type: "attach_active_tab" }));
      }),
  };
}

async function main() {
  const servers = await startFixtureServers();
  const relay = startRelay();
  await relay.start();

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wi-spike-"));
  const extDir = path.resolve("spike/extension");
  let chromeProc: ChildProcess | null = null;

  try {
    chromeProc = spawn(
      CHROME_PATH,
      [
        `--user-data-dir=${userDataDir}`,
        `--disable-extensions-except=${extDir}`,
        `--load-extension=${extDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        `http://127.0.0.1:${MAIN_PORT}/`,
      ],
      { stdio: "ignore" }
    );

    console.log("[spike] Waiting for extension service worker to connect...");
    await relay.waitForExtension();
    console.log("[spike] Extension connected. Attaching chrome.debugger to active tab...");
    const attached = await relay.triggerAttachActiveTab();
    console.log("[spike] Attached to tab:", attached.tabId, attached.targetInfo.url);

    // 1. Test Playwright over CDP relay (including cross-origin iframe)
    console.log("[spike] Connecting Playwright over CDP relay...");
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${RELAY_PORT}`);
    const context = browser.contexts()[0];
    if (!context) throw new Error("No browser context from connectOverCDP");
    const page = context.pages()[0];
    if (!page) throw new Error("No page from connectOverCDP");

    console.log("[spike] pages:", context.pages().length, "isClosed:", page.isClosed(), "url:", JSON.stringify(page.url()));
    console.log("[spike] calling page.title()...");
    const title = await Promise.race([
      page.title(),
      new Promise<string>((_, rej) => setTimeout(() => rej(new Error("page.title() timed out")), 5000)),
    ]);
    console.log("[spike] Playwright page.title():", title);
    if (title !== "Spike Main Page") {
      throw new Error(`Unexpected title: ${title}`);
    }

    // Locate and click inside cross-origin iframe
    const frame = page.frameLocator("#cmp-frame");
    const btn = frame.locator("#iframe-reject");
    await btn.waitFor({ state: "visible", timeout: 5000 });
    await btn.click();
    const statusText = await frame.locator("#status").textContent();
    console.log("[spike] Cross-origin iframe status after click:", statusText);
    if (statusText !== "clicked") {
      throw new Error(`Expected 'clicked', got '${statusText}'`);
    }

    await browser.close();

    // 2. Test Stagehand v3 over CDP relay
    console.log("[spike] Connecting Stagehand v3 over CDP relay...");
    const stagehand = new Stagehand({
      env: "LOCAL",
      verbose: 1,
      disablePino: true,
      localBrowserLaunchOptions: {
        cdpUrl: `ws://127.0.0.1:${RELAY_PORT}/devtools/browser/spike`,
      },
    });
    await Promise.race([
      stagehand.init(),
      new Promise((_, rej) => setTimeout(() => rej(new Error("stagehand.init() timed out")), 15000)),
    ]);
    const shPage = stagehand.context.pages()[0];
    if (!shPage) throw new Error("No page in Stagehand v3 context");
    const shTitle = await shPage.title();
    console.log("[spike] Stagehand v3 page.title():", shTitle);
    await stagehand.close();

    console.log("[spike] SUCCESS: Playwright + Stagehand v3 + cross-origin iframe all worked!");
  } finally {
    chromeProc?.kill();
    relay.stop();
    for (const s of servers) s.close();
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((err) => {
  console.error("[spike] FAILED:", err);
  process.exit(1);
});
