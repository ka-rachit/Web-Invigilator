import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";

dotenv.config({ quiet: true });

export interface CompanionConfig {
  relayPort: number;
  relayToken: string;
  allowedExtensionIds: string[];
  runTimeoutMs: number;
  stepTimeoutMs: number;
  maxLlmCallsPerRun: number;
  maxLlmSteps: number;
  hitlTimeoutMs: number;
  llmPrimaryModel: string;
  llmFallbackModels: string[];
  googleApiKey: string;
  deepseekApiKey: string;
  openaiApiKey: string;
  langsmithTracing: boolean;
  langsmithApiKey: string;
  langsmithProject: string;
  langsmithEndpoint: string;
  localLogPath: string;
}

export function resolveOrCreateRelayToken(tokenFilePath = path.resolve(".relay-token")): string {
  const envToken = process.env.RELAY_TOKEN?.trim();
  if (envToken) return envToken;

  if (fs.existsSync(tokenFilePath)) {
    const saved = fs.readFileSync(tokenFilePath, "utf8").trim();
    if (saved.length >= 16) return saved;
  }

  const generated = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(tokenFilePath, generated, { encoding: "utf8", mode: 0o600 });
  return generated;
}

function parseIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadConfig(): CompanionConfig {
  const allowedIdsRaw = process.env.ALLOWED_EXTENSION_IDS ?? "";
  const fallbackRaw = process.env.LLM_FALLBACK_MODELS ?? "";

  return {
    relayPort: parseIntEnv("RELAY_PORT", 19222),
    relayToken: resolveOrCreateRelayToken(),
    allowedExtensionIds: allowedIdsRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    runTimeoutMs: parseIntEnv("RUN_TIMEOUT_MS", 30_000),
    stepTimeoutMs: parseIntEnv("STEP_TIMEOUT_MS", 8_000),
    maxLlmCallsPerRun: parseIntEnv("MAX_LLM_CALLS_PER_RUN", 4),
    maxLlmSteps: parseIntEnv("MAX_LLM_STEPS", 6),
    hitlTimeoutMs: parseIntEnv("HITL_TIMEOUT_MS", 20_000),
    llmPrimaryModel: process.env.LLM_PRIMARY_MODEL?.trim() || "google/gemini-2.5-flash",
    llmFallbackModels: fallbackRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    googleApiKey: process.env.GOOGLE_API_KEY?.trim() || "",
    deepseekApiKey: process.env.DEEPSEEK_API_KEY?.trim() || "",
    openaiApiKey: process.env.OPENAI_API_KEY?.trim() || "",
    langsmithTracing: process.env.LANGSMITH_TRACING === "true",
    langsmithApiKey: process.env.LANGSMITH_API_KEY?.trim() || "",
    langsmithProject: process.env.LANGSMITH_PROJECT?.trim() || "web-invigilator",
    langsmithEndpoint: process.env.LANGSMITH_ENDPOINT?.trim() || "https://api.smith.langchain.com",
    localLogPath: process.env.LOCAL_LOG_PATH?.trim() || "logs/runs.jsonl",
  };
}
