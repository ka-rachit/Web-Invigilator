import { loadConfig } from "./config.js";
import type { LlmClient } from "./llm/client.js";
import { ObservabilityLogger } from "./observability/logger.js";
import { RunOrchestrator } from "./orchestrator.js";
import { executeConsentPipeline } from "./pipeline.js";
import { CdpRelayServer } from "./relay.js";
import { loadBannerRules } from "./rules/loader.js";

export async function startCompanion(overrides?: { llmClient?: LlmClient }) {
  const config = loadConfig();
  const rules = loadBannerRules();
  const logger = new ObservabilityLogger(config);
  let orchestrator: RunOrchestrator;

  const relay = new CdpRelayServer({
    port: config.relayPort,
    token: config.relayToken,
    allowedExtensionIds: config.allowedExtensionIds,
    handlers: {
      onRunStart: (session) => orchestrator.handleRunStart(session),
      onDetached: (tabId, reason) => orchestrator.handleDetached(tabId, reason),
      onHitlResponse: (runId, approved, timedOut) =>
        orchestrator.handleHitlResponse(runId, approved, timedOut),
    },
  });

  orchestrator = new RunOrchestrator(config, relay, {
    executePageRun: ({ page, config: cfg, askHuman }) =>
      executeConsentPipeline({
        page,
        config: cfg,
        rules,
        llmClient: overrides?.llmClient,
        askHuman,
      }),
    onRunFinished: (record) => logger.recordRun(record),
  });

  await relay.start();

  console.log(
    `[companion] Listening on http://127.0.0.1:${relay.getPort()} (${rules.length} rule families loaded)`
  );
  return { config, relay, orchestrator, rules, logger };
}

const isMain =
  typeof process !== "undefined" &&
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop() || "");

if (isMain) {
  startCompanion().catch((err) => {
    console.error("[companion] Failed to start:", err);
    process.exit(1);
  });
}
