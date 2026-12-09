import fs from "node:fs";
import path from "node:path";
import { RunRecordSchema, type RunRecord } from "../../../shared/protocol.js";
import { loadConfig } from "../config.js";

export interface RunStatsSummary {
  totalRuns: number;
  verifiedSuccess: number;
  unverifiedSuccess: number;
  noBanner: number;
  failed: number;
  byFailureSource: Record<string, number>;
  byTier: Record<string, number>;
  llmCalls: number;
  llmTotalTokens: number;
  llmAvgLatencyMs: number;
  byModel: Record<string, { runs: number; tokens: number }>;
  hitlAsked: number;
  hitlAnswers: Record<string, number>;
  topFailingFamilies: Array<{ family: string; count: number }>;
  topFailingHosts: Array<{ hostname: string; count: number }>;
}

export function readJsonlRecords(logPath: string): RunRecord[] {
  const abs = path.resolve(logPath);
  if (!fs.existsSync(abs)) return [];
  const lines = fs.readFileSync(abs, "utf8").split(/\r?\n/).filter(Boolean);
  const records: RunRecord[] = [];
  for (const line of lines) {
    try {
      records.push(RunRecordSchema.parse(JSON.parse(line)));
    } catch {}
  }
  return records;
}

export function computeStats(records: RunRecord[]): RunStatsSummary {
  const byFailureSource: Record<string, number> = {};
  const byTier: Record<string, number> = {};
  const byModel: Record<string, { runs: number; tokens: number }> = {};
  const hitlAnswers: Record<string, number> = {};
  const failingFamilies: Record<string, number> = {};
  const failingHosts: Record<string, number> = {};

  let verifiedSuccess = 0;
  let unverifiedSuccess = 0;
  let noBanner = 0;
  let failed = 0;
  let llmCalls = 0;
  let llmTotalTokens = 0;
  let llmTotalLatency = 0;
  let hitlAsked = 0;

  for (const r of records) {
    if (r.outcome === "VERIFIED_SUCCESS") verifiedSuccess++;
    else if (r.outcome === "UNVERIFIED_SUCCESS") unverifiedSuccess++;
    else if (r.outcome === "NO_BANNER") noBanner++;
    else failed++;

    byTier[r.tier_used] = (byTier[r.tier_used] ?? 0) + 1;

    if (r.failure_source) {
      byFailureSource[r.failure_source] = (byFailureSource[r.failure_source] ?? 0) + 1;
      const fam = r.banner_family || "unknown";
      failingFamilies[fam] = (failingFamilies[fam] ?? 0) + 1;
      failingHosts[r.site_hostname] = (failingHosts[r.site_hostname] ?? 0) + 1;
    }

    if (r.llm_called) {
      llmCalls++;
      llmTotalTokens += r.tokens_total;
      llmTotalLatency += r.llm_latency_ms;
      const m = r.llm_provider_model || "unknown";
      const entry = byModel[m] ?? { runs: 0, tokens: 0 };
      entry.runs++;
      entry.tokens += r.tokens_total;
      byModel[m] = entry;
    }

    if (r.hitl_asked) {
      hitlAsked++;
      const ans = r.hitl_answer || "unknown";
      hitlAnswers[ans] = (hitlAnswers[ans] ?? 0) + 1;
    }
  }

  return {
    totalRuns: records.length,
    verifiedSuccess,
    unverifiedSuccess,
    noBanner,
    failed,
    byFailureSource,
    byTier,
    llmCalls,
    llmTotalTokens,
    llmAvgLatencyMs: llmCalls > 0 ? Math.round(llmTotalLatency / llmCalls) : 0,
    byModel,
    hitlAsked,
    hitlAnswers,
    topFailingFamilies: Object.entries(failingFamilies)
      .map(([family, count]) => ({ family, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10),
    topFailingHosts: Object.entries(failingHosts)
      .map(([hostname, count]) => ({ hostname, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10),
  };
}

const isMain =
  typeof process !== "undefined" &&
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop() || "");

if (isMain) {
  const config = loadConfig();
  const records = readJsonlRecords(config.localLogPath);
  const summary = computeStats(records);
  console.log("=== Web Invigilator Local Stats ===");
  console.log(JSON.stringify(summary, null, 2));
}
