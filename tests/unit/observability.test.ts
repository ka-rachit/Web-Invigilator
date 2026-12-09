import { describe, expect, it } from "vitest";
import { redactRunRecord, sanitizeHostname } from "../../companion/src/observability/logger.js";
import { computeStats } from "../../companion/src/observability/stats.js";
import type { RunRecord } from "../../shared/protocol.js";

describe("observability redaction & stats", () => {
  it("strips paths, queries, and schemes from hostnames", () => {
    expect(sanitizeHostname("https://example.com/checkout?token=secret#frag")).toBe("example.com");
    expect(sanitizeHostname("example.com/path?a=1")).toBe("example.com");
  });

  it("redacts RunRecord and computes matching stats", () => {
    const r1: RunRecord = redactRunRecord({
      run_id: "r1",
      timestamp: "2026-12-09T10:00:00.000Z",
      site_hostname: "https://shop.example.com/cart?session=abc",
      banner_family: "onetrust",
      rule_version: "1.0.0",
      tier_used: "rules",
      outcome: "VERIFIED_SUCCESS",
      failure_source: null,
      llm_called: false,
      llm_provider_model: null,
      tokens_total: 0,
      llm_latency_ms: 0,
      total_duration_ms: 900,
      steps_count: 1,
      actions_taken: [{ tier: "rules", action: "CLICK_REJECT", label: "Reject All" }],
      hitl_asked: false,
      hitl_answer: null,
      verification_layers_passed: ["V1", "V2"],
      verification_score: 1,
    });
    expect(r1.site_hostname).toBe("shop.example.com");

    const r2: RunRecord = {
      ...r1,
      run_id: "r2",
      site_hostname: "unknown.example",
      banner_family: "unknown",
      tier_used: "llm",
      outcome: "FAILED_VALIDATION_REJECTED",
      failure_source: "validation_rejected",
      llm_called: true,
      llm_provider_model: "google/gemini-2.5-flash",
      tokens_total: 420,
      llm_latency_ms: 650,
      verification_layers_passed: [],
      verification_score: 0,
    };

    const stats = computeStats([r1, r2]);
    expect(stats.totalRuns).toBe(2);
    expect(stats.verifiedSuccess).toBe(1);
    expect(stats.failed).toBe(1);
    expect(stats.byFailureSource.validation_rejected).toBe(1);
    expect(stats.byTier.rules).toBe(1);
    expect(stats.byTier.llm).toBe(1);
    expect(stats.llmTotalTokens).toBe(420);
  });
});
