import crypto from "node:crypto";
import http from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import {
  CompanionToExtMessageSchema,
  ExtToCompanionMessageSchema,
  MAX_RELAY_MESSAGE_BYTES,
  type CompanionToExtMessage,
  type ExtToCompanionMessage,
  type TargetInfo,
} from "../../shared/protocol.js";

export interface ActiveSession {
  runId: string;
  tabId: number;
  rootSessionId: string;
  hostname: string;
  targetInfo: TargetInfo;
  extWs: WebSocket;
  cdpWs: WebSocket | null;
}

export interface RelayHandlers {
  onRunStart: (session: ActiveSession) => Promise<void>;
  onDetached: (tabId: number, reason: string) => void;
  onHitlResponse: (runId: string, approved: boolean, timedOut: boolean) => void;
}

export interface RelayOptions {
  port: number;
  token: string;
  allowedExtensionIds?: string[];
  handlers: RelayHandlers;
}

function timingSafeTokenMatch(provided: string | null, expected: string): boolean {
  if (!provided) return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function isAllowedExtensionOrigin(origin: string | undefined, allowedIds: string[]): boolean {
  if (!origin) return false;
  const match = /^chrome-extension:\/\/([a-p]{32})$/.exec(origin);
  if (!match) return false;
  if (allowedIds.length === 0) return true;
  return allowedIds.includes(match[1]!);
}

export class CdpRelayServer {
  private readonly port: number;
  private readonly token: string;
  private readonly allowedExtensionIds: string[];
  private readonly handlers: RelayHandlers;

  private server: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private boundPort = 0;

  // One active run per tabId
  private readonly activeByTab = new Map<number, ActiveSession>();
  private readonly activeByRun = new Map<string, ActiveSession>();
  private nextExtCmdId = 1;
  private readonly pendingClientIds = new Map<number, { runId: string; clientId: number }>();

  constructor(options: RelayOptions) {
    this.port = options.port;
    this.token = options.token;
    this.allowedExtensionIds = options.allowedExtensionIds ?? [];
    this.handlers = options.handlers;
  }

  getPort(): number {
    return this.boundPort || this.port;
  }

  getCdpWsUrl(runId: string): string {
    return `ws://127.0.0.1:${this.getPort()}/devtools/browser/${encodeURIComponent(runId)}?token=${encodeURIComponent(this.token)}`;
  }

  getCdpHttpUrl(): string {
    return `http://127.0.0.1:${this.getPort()}`;
  }

  async start(): Promise<void> {
    if (this.server) return;

    this.server = http.createServer((req, res) => {
      const url = new URL(req.url || "/", `http://127.0.0.1:${this.getPort()}`);
      const cleanPath = url.pathname.replace(/\/+$/, "") || "/";

      if (cleanPath === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (cleanPath === "/json/version") {
        const latest = Array.from(this.activeByRun.values()).at(-1);
        const wsPath = latest
          ? `/devtools/browser/${encodeURIComponent(latest.runId)}?token=${encodeURIComponent(this.token)}`
          : `/devtools/browser/none?token=${encodeURIComponent(this.token)}`;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            Browser: "Chrome/130.0.0.0",
            "Protocol-Version": "1.3",
            webSocketDebuggerUrl: `ws://127.0.0.1:${this.getPort()}${wsPath}`,
          })
        );
        return;
      }

      if (cleanPath === "/json/list" || cleanPath === "/json") {
        const list = Array.from(this.activeByRun.values()).map((s) => ({
          id: s.targetInfo.targetId,
          type: "page",
          title: s.targetInfo.title,
          url: s.targetInfo.url,
          webSocketDebuggerUrl: `ws://127.0.0.1:${this.getPort()}/devtools/browser/${encodeURIComponent(s.runId)}?token=${encodeURIComponent(this.token)}`,
        }));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(list));
        return;
      }

      res.writeHead(404);
      res.end();
    });

    this.wss = new WebSocketServer({
      server: this.server,
      maxPayload: MAX_RELAY_MESSAGE_BYTES,
      verifyClient: (info, done) => {
        const url = new URL(info.req.url || "/", `http://127.0.0.1:${this.getPort()}`);
        const authHeader = info.req.headers.authorization?.replace(/^Bearer\s+/i, "") ?? null;
        const queryToken = url.searchParams.get("token");

        if (!timingSafeTokenMatch(queryToken ?? authHeader, this.token)) {
          done(false, 401, "Unauthorized");
          return;
        }
        if (url.pathname === "/extension") {
          if (!isAllowedExtensionOrigin(info.origin, this.allowedExtensionIds)) {
            done(false, 403, "Forbidden origin");
            return;
          }
          done(true);
          return;
        }
        if (/^\/devtools\/browser\/([^/]+)$/.test(url.pathname)) {
          done(true);
          return;
        }
        done(false, 404, "Unknown path");
      },
    });

    this.wss.on("connection", (ws, req) => {
      const url = new URL(req.url || "/", `http://127.0.0.1:${this.getPort()}`);
      if (url.pathname === "/extension") {
        this.handleExtensionConnection(ws);
        return;
      }
      const browserMatch = /^\/devtools\/browser\/([^/]+)$/.exec(url.pathname);
      if (browserMatch) {
        const runId = decodeURIComponent(browserMatch[1]!);
        this.handleCdpClientConnection(ws, runId);
      }
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.port, "127.0.0.1", () => {
        const addr = this.server!.address();
        if (addr && typeof addr === "object") {
          this.boundPort = addr.port;
        }
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    for (const s of this.activeByRun.values()) {
      try {
        s.cdpWs?.close();
      } catch {}
      try {
        s.extWs.close();
      } catch {}
    }
    this.activeByRun.clear();
    this.activeByTab.clear();
    this.pendingClientIds.clear();

    await new Promise<void>((resolve) => {
      if (!this.wss) return resolve();
      this.wss.close(() => resolve());
    });
    await new Promise<void>((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
    });
    this.wss = null;
    this.server = null;
  }

  sendToExtension(runId: string, msg: CompanionToExtMessage): boolean {
    const session = this.activeByRun.get(runId);
    if (!session || session.extWs.readyState !== session.extWs.OPEN) return false;
    const validated = CompanionToExtMessageSchema.parse(msg);
    session.extWs.send(JSON.stringify(validated));
    return true;
  }

  endRun(runId: string): void {
    const session = this.activeByRun.get(runId);
    if (!session) return;
    this.activeByRun.delete(runId);
    this.activeByTab.delete(session.tabId);
    for (const [extId, pending] of this.pendingClientIds.entries()) {
      if (pending.runId === runId) {
        this.pendingClientIds.delete(extId);
      }
    }
    try {
      session.cdpWs?.close();
    } catch {}
  }

  private handleExtensionConnection(ws: WebSocket): void {
    let connRunId: string | null = null;

    ws.on("message", (raw) => {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(raw.toString());
      } catch {
        ws.close(1003, "Invalid JSON");
        return;
      }

      const parsed = ExtToCompanionMessageSchema.safeParse(parsedJson);
      if (!parsed.success) {
        ws.close(1003, "Invalid message schema");
        return;
      }

      const msg: ExtToCompanionMessage = parsed.data;

      if (msg.type === "run_start") {
        if (this.activeByTab.has(msg.tabId)) {
          // One active run per tab
          this.sendDirect(ws, {
            type: "show_toast",
            runId: msg.runId,
            toast: {
              kind: "warning",
              title: "Already running on this tab",
              durationMs: 3000,
            },
          });
          this.sendDirect(ws, {
            type: "run_end",
            runId: msg.runId,
            outcome: "CANCELLED",
            detach: false,
          });
          return;
        }

        const session: ActiveSession = {
          runId: msg.runId,
          tabId: msg.tabId,
          rootSessionId: msg.rootSessionId,
          hostname: msg.hostname,
          targetInfo: msg.targetInfo,
          extWs: ws,
          cdpWs: null,
        };
        connRunId = msg.runId;
        this.activeByTab.set(msg.tabId, session);
        this.activeByRun.set(msg.runId, session);

        void this.handlers.onRunStart(session);
        return;
      }

      if (msg.type === "cdp_response") {
        const pending = this.pendingClientIds.get(msg.id);
        if (pending) {
          this.pendingClientIds.delete(msg.id);
          const session = this.activeByRun.get(pending.runId);
          if (session?.cdpWs && session.cdpWs.readyState === session.cdpWs.OPEN) {
            session.cdpWs.send(
              JSON.stringify({
                id: pending.clientId,
                sessionId: msg.sessionId,
                ...(msg.error ? { error: msg.error } : { result: msg.result ?? {} }),
              })
            );
          }
        }
        return;
      }

      if (msg.type === "cdp_event") {
        const session = connRunId ? this.activeByRun.get(connRunId) : undefined;
        if (session?.cdpWs && session.cdpWs.readyState === session.cdpWs.OPEN) {
          session.cdpWs.send(
            JSON.stringify({
              method: msg.method,
              params: msg.params,
              sessionId: msg.sessionId,
            })
          );
        }
        return;
      }

      if (msg.type === "detached") {
        this.handlers.onDetached(msg.tabId, msg.reason);
        return;
      }

      if (msg.type === "hitl_response") {
        this.handlers.onHitlResponse(msg.runId, msg.approved, msg.timedOut);
        return;
      }
    });

    ws.on("close", () => {
      if (connRunId) {
        const session = this.activeByRun.get(connRunId);
        if (session) {
          this.handlers.onDetached(session.tabId, "extension_ws_closed");
        }
      }
    });
  }

  private handleCdpClientConnection(ws: WebSocket, runId: string): void {
    const session = this.activeByRun.get(runId);
    if (!session) {
      ws.close(1008, "Unknown runId");
      return;
    }
    session.cdpWs = ws;

    ws.on("message", (raw) => {
      let msg: { id: number; method: string; params?: Record<string, unknown>; sessionId?: string };
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      const { id, method, params, sessionId } = msg;

      const reply = (result: unknown) => {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ id, sessionId, result }));
        }
      };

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
          ws.send(
            JSON.stringify({
              method: "Target.targetCreated",
              params: { targetInfo: session.targetInfo },
            })
          );
          return;
        }
        if (method === "Target.getTargets") {
          reply({ targetInfos: [session.targetInfo] });
          return;
        }
        if (method === "Target.getTargetInfo") {
          reply({ targetInfo: session.targetInfo });
          return;
        }
        if (method === "Target.setAutoAttach") {
          const extId = this.nextExtCmdId++;
          this.sendDirect(session.extWs, {
            type: "cdp_command",
            id: extId,
            method: "Target.setAutoAttach",
            params: { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
            sessionId: session.rootSessionId,
          });
          ws.send(
            JSON.stringify({
              method: "Target.attachedToTarget",
              params: {
                sessionId: session.rootSessionId,
                targetInfo: session.targetInfo,
                waitingForDebugger: false,
              },
            })
          );
          reply({});
          return;
        }
        if (method === "Target.attachToTarget") {
          reply({ sessionId: session.rootSessionId });
          ws.send(
            JSON.stringify({
              method: "Target.attachedToTarget",
              params: {
                sessionId: session.rootSessionId,
                targetInfo: session.targetInfo,
                waitingForDebugger: false,
              },
            })
          );
          return;
        }
        reply({});
        return;
      }

      if (session.extWs.readyState !== session.extWs.OPEN) {
        ws.send(
          JSON.stringify({
            id,
            sessionId,
            error: { message: "Extension disconnected" },
          })
        );
        return;
      }

      const extId = this.nextExtCmdId++;
      this.pendingClientIds.set(extId, { runId, clientId: id });
      this.sendDirect(session.extWs, {
        type: "cdp_command",
        id: extId,
        method,
        params: params ?? {},
        sessionId,
      });
    });

    ws.on("close", () => {
      if (session.cdpWs === ws) {
        session.cdpWs = null;
      }
    });
  }

  private sendDirect(ws: WebSocket, msg: CompanionToExtMessage): void {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }
}
