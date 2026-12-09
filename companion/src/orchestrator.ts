import { chromium, type Browser, type Page } from "playwright";
import {
  TOAST_COPY,
  type ActionAuditEntry,
  type FailureSource,
  type OutcomeClass,
  type RunRecord,
  type TierUsed,
  type ToastPayload,
} from "../../shared/protocol.js";
import type { CompanionConfig } from "./config.js";
import type { ActiveSession, CdpRelayServer } from "./relay.js";

export interface RunPipelineDeps {
  executePageRun?: (ctx: {
    session: ActiveSession;
    page: Page;
    config: CompanionConfig;
    askHuman: (prompt: {
      bannerSummary: string;
      proposedAction: string;
      reason: string;
    }) => Promise<{ approved: boolean; timedOut: boolean }>;
  }) => Promise<{
    outcome: OutcomeClass;
    failureSource: FailureSource | null;
    bannerFamily: string | null;
    ruleVersion: string | null;
    tierUsed: TierUsed;
    llmCalled: boolean;
    llmProviderModel: string | null;
    tokensTotal: number;
    llmLatencyMs: number;
    stepsCount: number;
    actionsTaken?: ActionAuditEntry[];
    hitlAsked: boolean;
    hitlAnswer: "proceed" | "cancel" | "timeout" | null;
    verificationLayersPassed: string[];
    toast: ToastPayload;
  }>;
  onRunFinished?: (record: RunRecord) => Promise<void> | void;
}

export class RunOrchestrator {
  private readonly config: CompanionConfig;
  private readonly relay: CdpRelayServer;
  private readonly deps: RunPipelineDeps;
  private readonly hitlWaiters = new Map<
    string,
    (res: { approved: boolean; timedOut: boolean }) => void
  >();
  private readonly abortedTabs = new Map<number, string>();

  constructor(config: CompanionConfig, relay: CdpRelayServer, deps: RunPipelineDeps = {}) {
    this.config = config;
    this.relay = relay;
    this.deps = deps;
  }

  handleDetached(tabId: number, reason: string): void {
    this.abortedTabs.set(tabId, reason);
  }

  handleHitlResponse(runId: string, approved: boolean, timedOut: boolean): void {
    const waiter = this.hitlWaiters.get(runId);
    if (waiter) {
      this.hitlWaiters.delete(runId);
      waiter({ approved, timedOut });
    }
  }

  async handleRunStart(session: ActiveSession): Promise<void> {
    const startedAt = Date.now();
    this.abortedTabs.delete(session.tabId);

    let outcome: OutcomeClass = "FAILED_UNKNOWN";
    let failureSource: FailureSource | null = null;
    let bannerFamily: string | null = null;
    let ruleVersion: string | null = null;
    let tierUsed: TierUsed = "none";
    let llmCalled = false;
    let llmProviderModel: string | null = null;
    let tokensTotal = 0;
    let llmLatencyMs = 0;
    let stepsCount = 0;
    let actionsTaken: ActionAuditEntry[] = [];
    let hitlAsked = false;
    let hitlAnswer: "proceed" | "cancel" | "timeout" | null = null;
    let verificationLayersPassed: string[] = [];
    let toast: ToastPayload = {
      kind: "error",
      title: TOAST_COPY.GENERIC_FAIL,
      durationMs: 4500,
    };

    let browser: Browser | null = null;

    try {
      const wsUrl = this.relay.getCdpWsUrl(session.runId);
      const runPromise = (async () => {
        browser = await chromium.connectOverCDP(wsUrl);
        const context = browser.contexts()[0];
        const page = context?.pages()[0];
        if (!page) {
          throw new Error("No active page available via CDP relay");
        }
        page.setDefaultTimeout(this.config.stepTimeoutMs);

        if (this.deps.executePageRun) {
          return await this.deps.executePageRun({
            session,
            page,
            config: this.config,
            askHuman: (prompt) => this.askHuman(session.runId, prompt),
          });
        }

        // Phase 1 skeleton default: verify page title is readable, return NO_BANNER
        await page.title();
        return {
          outcome: "NO_BANNER" as OutcomeClass,
          failureSource: null,
          bannerFamily: null,
          ruleVersion: null,
          tierUsed: "none" as TierUsed,
          llmCalled: false,
          llmProviderModel: null,
          tokensTotal: 0,
          llmLatencyMs: 0,
          stepsCount: 0,
          hitlAsked: false,
          hitlAnswer: null,
          verificationLayersPassed: [],
          toast: {
            kind: "info" as const,
            title: TOAST_COPY.NO_BANNER,
            durationMs: 4000,
          },
        };
      })();

      const timeoutPromise = new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("RUN_TIMEOUT")), this.config.runTimeoutMs);
      });

      const result = await Promise.race([runPromise, timeoutPromise]);
      outcome = result.outcome;
      failureSource = result.failureSource;
      bannerFamily = result.bannerFamily;
      ruleVersion = result.ruleVersion;
      tierUsed = result.tierUsed;
      llmCalled = result.llmCalled;
      llmProviderModel = result.llmProviderModel;
      tokensTotal = result.tokensTotal;
      llmLatencyMs = result.llmLatencyMs;
      stepsCount = result.stepsCount;
      actionsTaken = result.actionsTaken ?? [];
      hitlAsked = result.hitlAsked;
      hitlAnswer = result.hitlAnswer;
      verificationLayersPassed = result.verificationLayersPassed;
      toast = result.toast;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === "RUN_TIMEOUT") {
        outcome = "FAILED_TIMEOUT";
        failureSource = "timeout";
        toast = { kind: "error", title: TOAST_COPY.TIMEOUT, durationMs: 4500 };
      } else if (this.abortedTabs.has(session.tabId)) {
        outcome = "FAILED_RELAY_OR_CDP_ERROR";
        failureSource = "relay_or_cdp_error";
        toast = {
          kind: "error",
          title: TOAST_COPY.GENERIC_FAIL,
          detail: `detached: ${this.abortedTabs.get(session.tabId)}`,
          durationMs: 4500,
        };
      } else {
        outcome = "FAILED_RELAY_OR_CDP_ERROR";
        failureSource = "relay_or_cdp_error";
        toast = {
          kind: "error",
          title: TOAST_COPY.GENERIC_FAIL,
          detail: msg.slice(0, 120),
          durationMs: 4500,
        };
      }
    } finally {
      this.hitlWaiters.delete(session.runId);
      if (browser) {
        try {
          await (browser as Browser).close();
        } catch {}
      }
      this.relay.sendToExtension(session.runId, {
        type: "show_toast",
        runId: session.runId,
        toast,
      });
      this.relay.sendToExtension(session.runId, {
        type: "run_end",
        runId: session.runId,
        outcome,
        detach: true,
      });
      this.relay.endRun(session.runId);

      const record: RunRecord = {
        run_id: session.runId,
        timestamp: new Date(startedAt).toISOString(),
        site_hostname: session.hostname,
        banner_family: bannerFamily,
        rule_version: ruleVersion,
        tier_used: tierUsed,
        outcome,
        failure_source: failureSource,
        llm_called: llmCalled,
        llm_provider_model: llmProviderModel,
        tokens_total: tokensTotal,
        llm_latency_ms: llmLatencyMs,
        total_duration_ms: Date.now() - startedAt,
        steps_count: stepsCount,
        actions_taken: actionsTaken.slice(0, 10),
        hitl_asked: hitlAsked,
        hitl_answer: hitlAnswer,
        verification_layers_passed: verificationLayersPassed,
        verification_score:
          outcome === "VERIFIED_SUCCESS" || outcome === "UNVERIFIED_SUCCESS" ? 1 : 0,
      };
      await this.deps.onRunFinished?.(record);
    }
  }

  private askHuman(
    runId: string,
    prompt: { bannerSummary: string; proposedAction: string; reason: string }
  ): Promise<{ approved: boolean; timedOut: boolean }> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.hitlWaiters.delete(runId);
        resolve({ approved: false, timedOut: true });
      }, this.config.hitlTimeoutMs + 1000);

      this.hitlWaiters.set(runId, (res) => {
        clearTimeout(timer);
        resolve(res);
      });

      const sent = this.relay.sendToExtension(runId, {
        type: "hitl_prompt",
        prompt: {
          runId,
          bannerSummary: prompt.bannerSummary,
          proposedAction: prompt.proposedAction,
          reason: prompt.reason,
          timeoutMs: this.config.hitlTimeoutMs,
        },
      });
      if (!sent) {
        clearTimeout(timer);
        this.hitlWaiters.delete(runId);
        resolve({ approved: false, timedOut: false });
      }
    });
  }
}
