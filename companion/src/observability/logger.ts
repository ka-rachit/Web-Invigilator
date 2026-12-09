import fs from "node:fs";
import path from "node:path";
import { Client } from "langsmith";
import { RunTree } from "langsmith/run_trees";
import { RunRecordSchema, type RunRecord } from "../../../shared/protocol.js";
import type { CompanionConfig } from "../config.js";

export function sanitizeHostname(raw: string): string {
  try {
    if (raw.includes("://")) {
      return new URL(raw).hostname || "unknown";
    }
    return raw.split("/")[0]?.split("?")[0]?.split("#")[0] || "unknown";
  } catch {
    return "unknown";
  }
}

export function redactRunRecord(record: RunRecord): RunRecord {
  const sanitized: RunRecord = {
    ...record,
    site_hostname: sanitizeHostname(record.site_hostname),
  };
  return RunRecordSchema.parse(sanitized);
}

export class ObservabilityLogger {
  private readonly config: CompanionConfig;
  private readonly lsClient: Client | null;

  constructor(config: CompanionConfig) {
    this.config = config;
    if (config.langsmithTracing && config.langsmithApiKey) {
      this.lsClient = new Client({
        apiKey: config.langsmithApiKey,
        apiUrl: config.langsmithEndpoint,
      });
    } else {
      this.lsClient = null;
    }
  }

  appendLocalJsonl(record: RunRecord): void {
    const safe = redactRunRecord(record);
    const logPath = path.resolve(this.config.localLogPath);
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, JSON.stringify(safe) + "\n", "utf8");
  }

  async recordRun(record: RunRecord): Promise<void> {
    const safe = redactRunRecord(record);
    this.appendLocalJsonl(safe);

    if (!this.lsClient) return;

    try {
      const rootRun = new RunTree({
        id: safe.run_id,
        name: "consent_run",
        run_type: "chain",
        project_name: this.config.langsmithProject,
        client: this.lsClient,
        inputs: {
          site_hostname: safe.site_hostname,
          banner_family: safe.banner_family,
        },
        tags: [
          `tier:${safe.tier_used}`,
          `outcome:${safe.outcome}`,
          ...(safe.failure_source ? [`failure:${safe.failure_source}`] : []),
          ...(safe.banner_family ? [`family:${safe.banner_family}`] : []),
        ],
        extra: {
          metadata: { ...safe },
        },
      });
      await rootRun.postRun();

      if (safe.llm_called) {
        const llmChild = rootRun.createChild({
          name: "tier2_llm",
          run_type: "llm",
          inputs: {
            site_hostname: safe.site_hostname,
            model: safe.llm_provider_model,
          },
        });
        await llmChild.postRun();
        await llmChild.end({
          outputs: {
            tokens_total: safe.tokens_total,
            llm_latency_ms: safe.llm_latency_ms,
          },
        });
        await llmChild.patchRun();
      }

      await rootRun.end({
        outputs: {
          outcome: safe.outcome,
          verification_layers_passed: safe.verification_layers_passed,
          verification_score: safe.verification_score,
        },
      });
      await rootRun.patchRun();

      await this.lsClient.createFeedback(safe.run_id, "verification_score", {
        score: safe.verification_score,
        comment: `outcome=${safe.outcome}`,
      });
    } catch (err) {
      // Never lose a local record or crash a run if LangSmith upload fails
      console.warn("[observability] LangSmith upload failed:", err instanceof Error ? err.message : err);
    }
  }
}
