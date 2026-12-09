import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { CdpRelayServer, isAllowedExtensionOrigin } from "../../companion/src/relay.js";

describe("CdpRelayServer security", () => {
  let relay: CdpRelayServer | null = null;

  afterEach(async () => {
    if (relay) {
      await relay.stop();
      relay = null;
    }
  });

  it("validates chrome-extension:// origins", () => {
    const validId = "a".repeat(32);
    expect(isAllowedExtensionOrigin(`chrome-extension://${validId}`, [])).toBe(true);
    expect(isAllowedExtensionOrigin(`chrome-extension://${validId}`, [validId])).toBe(true);
    expect(isAllowedExtensionOrigin(`chrome-extension://${validId}`, ["b".repeat(32)])).toBe(false);
    expect(isAllowedExtensionOrigin("https://evil.example", [])).toBe(false);
    expect(isAllowedExtensionOrigin(undefined, [])).toBe(false);
  });

  it("rejects missing/wrong token and bad origin on 127.0.0.1", async () => {
    relay = new CdpRelayServer({
      port: 0,
      token: "secret-test-token-1234",
      handlers: {
        onRunStart: async () => {},
        onDetached: () => {},
        onHitlResponse: () => {},
      },
    });
    await relay.start();
    const port = relay.getPort();

    // 1. Bad token -> handshake rejected with 401
    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/extension?token=wrong`, {
          origin: `chrome-extension://${"a".repeat(32)}`,
        });
        ws.on("open", () => reject(new Error("Should not have opened")));
        ws.on("unexpected-response", (_req, res) => {
          if (res.statusCode === 401) resolve();
          else reject(new Error(`Unexpected status ${res.statusCode}`));
        });
        ws.on("error", () => {});
      })
    ).resolves.toBeUndefined();

    // 2. Good token, bad origin -> handshake rejected with 403
    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/extension?token=secret-test-token-1234`, {
          origin: "https://attacker.example",
        });
        ws.on("open", () => reject(new Error("Should not have opened")));
        ws.on("unexpected-response", (_req, res) => {
          if (res.statusCode === 403) resolve();
          else reject(new Error(`Unexpected status ${res.statusCode}`));
        });
        ws.on("error", () => {});
      })
    ).resolves.toBeUndefined();

    // 3. Good token, valid extension origin
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/extension?token=secret-test-token-1234`, {
        origin: `chrome-extension://${"a".repeat(32)}`,
      });
      ws.on("open", () => {
        ws.close();
        resolve();
      });
      ws.on("error", reject);
    });
  });
});
