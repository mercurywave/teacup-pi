import path from "node:path";

export interface Config {
  dataDir: string;
  baseUrl: string;
  model: string;
  timezone: string;
  timezoneConfigured: boolean;
  apiKey: string;
  contextWindow: number;
  maxTokens: number;
  port: number;
  host: string;
  allowedHosts: string[];
}

function positiveInteger(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`${name} must be a positive integer`);
  return parsed;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  let baseUrl = env.LLM_BASE_URL?.trim() || "";
  const model = env.LLM_MODEL?.trim() || "";
  if (model && !baseUrl) throw new Error("LLM_BASE_URL is required when LLM_MODEL is set");
  if (baseUrl) {
    let url: URL;
    try {
      url = new URL(baseUrl);
    } catch {
      throw new Error("LLM_BASE_URL must be an absolute HTTP(S) URL");
    }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error("LLM_BASE_URL must be an HTTP(S) URL without credentials, query, or fragment");
    }
    baseUrl = url.toString().replace(/\/$/, "");
  }
  const contextWindow = positiveInteger(env.LLM_CONTEXT_WINDOW, 32768, "LLM_CONTEXT_WINDOW");
  const maxTokens = positiveInteger(env.LLM_MAX_TOKENS, 4096, "LLM_MAX_TOKENS");
  if (maxTokens >= contextWindow) throw new Error("LLM_MAX_TOKENS must be smaller than LLM_CONTEXT_WINDOW");
  const port = positiveInteger(env.PORT, 3000, "PORT");
  if (port > 65535) throw new Error("PORT must be at most 65535");
  const timezoneConfigured = Boolean(env.TEACUP_TIMEZONE?.trim());
  const timezone = env.TEACUP_TIMEZONE?.trim() || "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
  } catch {
    throw new Error("TEACUP_TIMEZONE must be a valid IANA time zone");
  }
  return {
    dataDir: path.resolve(env.DATA_DIR || "./data"),
    baseUrl,
    model,
    timezone,
    timezoneConfigured,
    apiKey: env.LLM_API_KEY || "not-needed",
    contextWindow,
    maxTokens,
    port,
    host: env.HOST || "127.0.0.1",
    allowedHosts: (env.TEACUP_ALLOWED_HOSTS || "").split(",").map((host) => host.trim().toLowerCase()).filter(Boolean),
  };
}
