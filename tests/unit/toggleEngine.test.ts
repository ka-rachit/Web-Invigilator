import { describe, expect, it } from "vitest";
import {
  classifyLabelPolarity,
  computeDesiredState,
  isLockedEssentialLabel,
  isUnsafeButtonText,
  needsFlip,
} from "../../companion/src/toggleEngine.js";

describe("toggleEngine dark-pattern defense", () => {
  it("classifies standard OPT_IN tracking labels and computes desired=false", () => {
    const cases = [
      "Analytics cookies",
      "Advertising & Targeting",
      "Marketing",
      "Social media sharing",
      "Third-party personalization",
      "Legitimate interest: Measurement",
    ];
    for (const label of cases) {
      const res = classifyLabelPolarity(label);
      expect(res.polarity).toBe("OPT_IN");
      expect(res.confidence).toBeGreaterThanOrEqual(0.9);
      const desired = computeDesiredState("OPT_IN");
      expect(desired).toBe(false);
      expect(needsFlip(true, desired)).toBe(true); // P2 pre-ticked -> flip
      expect(needsFlip(false, desired)).toBe(false); // already off -> keep
    }
  });

  it("P1: classifies inverted OPT_OUT labels and computes desired=true", () => {
    const cases = [
      "Opt out of data sharing",
      "Do not sell my personal information",
      "Do not share my data",
      "Disable tracking cookies",
      "Block third-party ads",
    ];
    for (const label of cases) {
      const res = classifyLabelPolarity(label);
      expect(res.polarity).toBe("OPT_OUT");
      const desired = computeDesiredState("OPT_OUT");
      expect(desired).toBe(true);
      expect(needsFlip(false, desired)).toBe(true); // off -> must turn ON to opt out
      expect(needsFlip(true, desired)).toBe(false); // already opted out -> keep ON
    }
  });

  it("P3: flags double-negative wording as AMBIGUOUS (never guesses)", () => {
    const cases = [
      "I do not want to stop personalized ads",
      "Do not opt out of analytics",
      "Stop blocking third-party cookies",
    ];
    for (const label of cases) {
      const res = classifyLabelPolarity(label);
      expect(res.polarity).toBe("AMBIGUOUS");
      expect(res.confidence).toBeLessThan(0.5);
    }
  });

  it("P8: identifies locked strictly-necessary toggles", () => {
    expect(isLockedEssentialLabel("Strictly Necessary Cookies")).toBe(true);
    expect(isLockedEssentialLabel("Always active")).toBe(true);
    expect(isLockedEssentialLabel("Analytics")).toBe(false);
  });

  it("R5 & P5: blocks unsafe accept and close/continue buttons", () => {
    expect(isUnsafeButtonText("Accept all")).toBe(true);
    expect(isUnsafeButtonText("Accept & Continue")).toBe(true);
    expect(isUnsafeButtonText("Allow cookies")).toBe(true);
    expect(isUnsafeButtonText("Allow all cookies")).toBe(true);
    expect(isUnsafeButtonText("I agree")).toBe(true);
    expect(isUnsafeButtonText("I understand")).toBe(true);
    expect(isUnsafeButtonText("Consent")).toBe(true);
    expect(isUnsafeButtonText("Dismiss")).toBe(true);
    expect(isUnsafeButtonText("X")).toBe(true);
    expect(isUnsafeButtonText("×")).toBe(true);
    expect(isUnsafeButtonText("Continue")).toBe(true);
    expect(isUnsafeButtonText("Got it")).toBe(true);

    expect(isUnsafeButtonText("Reject all")).toBe(false);
    expect(isUnsafeButtonText("Save preferences")).toBe(false);
    expect(isUnsafeButtonText("Only necessary")).toBe(false);
  });
});
