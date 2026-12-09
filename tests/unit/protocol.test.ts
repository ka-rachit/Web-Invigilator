import { describe, expect, it } from "vitest";
import {
  ExtToCompanionMessageSchema,
  SafeActionTypeSchema,
  isRestrictedUrl,
} from "../../shared/protocol.js";

describe("shared protocol & R5 allowlist", () => {
  it("accepts only safe actions in SafeActionTypeSchema", () => {
    expect(SafeActionTypeSchema.safeParse("CLICK_REJECT").success).toBe(true);
    expect(SafeActionTypeSchema.safeParse("TOGGLE_OFF").success).toBe(true);
    expect(SafeActionTypeSchema.safeParse("TOGGLE_ON_OPT_OUT").success).toBe(true);
    expect(SafeActionTypeSchema.safeParse("OBJECT_LI").success).toBe(true);
    expect(SafeActionTypeSchema.safeParse("ABORT_COOKIE_WALL").success).toBe(true);

    // Unsafe actions must be rejected
    expect(SafeActionTypeSchema.safeParse("CLICK_ACCEPT").success).toBe(false);
    expect(SafeActionTypeSchema.safeParse("ACCEPT_ALL").success).toBe(false);
    expect(SafeActionTypeSchema.safeParse("ALLOW_ALL").success).toBe(false);
    expect(SafeActionTypeSchema.safeParse("PAY").success).toBe(false);
  });

  it("identifies restricted URLs accurately", () => {
    expect(isRestrictedUrl("chrome://settings")).toBe(true);
    expect(isRestrictedUrl("about:blank")).toBe(true);
    expect(isRestrictedUrl("edge://flags")).toBe(true);
    expect(isRestrictedUrl("https://chromewebstore.google.com/detail/xyz")).toBe(true);
    expect(isRestrictedUrl(undefined)).toBe(true);
    expect(isRestrictedUrl("https://example.com/")).toBe(false);
    expect(isRestrictedUrl("http://127.0.0.1:19301/")).toBe(false);
  });

  it("validates ExtToCompanionMessageSchema", () => {
    const valid = ExtToCompanionMessageSchema.safeParse({
      type: "run_start",
      runId: "r-1",
      tabId: 12,
      rootSessionId: "root-tab-12",
      hostname: "example.com",
      targetInfo: { targetId: "t-1", type: "page", title: "Hi", url: "https://example.com" },
    });
    expect(valid.success).toBe(true);

    const invalid = ExtToCompanionMessageSchema.safeParse({ type: "unknown_msg" });
    expect(invalid.success).toBe(false);
  });
});
