import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import type { Extension, Harness } from "@earendil-works/pi-durable";
import type { EffectiveModelSettings, ModelSettings } from "../shared/protocol.js";
import type { Config } from "./config.js";

const empty: ModelSettings = {
  model: null,
  contextWindow: null,
  maxTokens: null,
  thinkingLevel: null,
  compactionPreset: null,
  codeModeEnabled: null,
};
const thinkingLevels = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const compactionPresets = new Set(["lean", "balanced", "preserve"]);
const compactionRatios = {
  lean: { reserve: 0.25, recent: 0.15, background: 0.15 },
  balanced: { reserve: 0.2, recent: 0.25, background: 0.1 },
  preserve: { reserve: 0.15, recent: 0.4, background: 0.05 },
} as const;
const services = new WeakMap<Harness, ModelSettingsService>();
const codeModeExtensions = new WeakMap<Harness, Extension>();

export class ModelSettingsError extends Error {}

export function attachModelSettings(harness: Harness, service: ModelSettingsService, codeModeExtension: Extension): void {
  services.set(harness, service);
  codeModeExtensions.set(harness, codeModeExtension);
}

export function modelSettingsFor(harness: Harness): ModelSettingsService {
  const service = services.get(harness);
  if (!service) throw new Error("Model settings are unavailable");
  return service;
}

export function codeModeExtensionFor(harness: Harness): Extension {
  const extension = codeModeExtensions.get(harness);
  if (!extension) throw new Error("Code mode is unavailable");
  return extension;
}

export class ModelSettingsService {
  readonly models = createModels();
  private readonly db: DatabaseSync;
  private discoveredDefault: string | undefined;

  constructor(readonly config: Config) {
    mkdirSync(path.join(config.dataDir, "config"), { recursive: true });
    this.db = new DatabaseSync(path.join(config.dataDir, "config", "model-settings.sqlite"));
    this.db.exec(`CREATE TABLE IF NOT EXISTS model_settings (
      scope INTEGER PRIMARY KEY, model TEXT, context_window INTEGER, max_tokens INTEGER,
      thinking_level TEXT, compaction_preset TEXT, code_mode_enabled INTEGER
    )`);
    const modelSettingsColumns = this.db.prepare("PRAGMA table_info(model_settings)").all() as Array<{ name: string }>;
    if (!modelSettingsColumns.some((column) => column.name === "thinking_level")) {
      this.db.exec("ALTER TABLE model_settings ADD COLUMN thinking_level TEXT");
    }
    if (!modelSettingsColumns.some((column) => column.name === "compaction_preset")) {
      this.db.exec("ALTER TABLE model_settings ADD COLUMN compaction_preset TEXT");
    }
    if (!modelSettingsColumns.some((column) => column.name === "code_mode_enabled")) {
      this.db.exec("ALTER TABLE model_settings ADD COLUMN code_mode_enabled INTEGER");
    }
    this.db.exec("CREATE TABLE IF NOT EXISTS model_discovery (base_url TEXT PRIMARY KEY, model TEXT NOT NULL)");
    this.db.exec(`CREATE TABLE IF NOT EXISTS model_providers (
      provider TEXT PRIMARY KEY, model TEXT NOT NULL, context_window INTEGER NOT NULL, max_tokens INTEGER NOT NULL
    )`);
    const cached = this.db.prepare("SELECT model FROM model_discovery WHERE base_url = ?")
      .get(config.baseUrl) as { model: string } | undefined;
    this.discoveredDefault = cached?.model;
    if (config.baseUrl) {
      const providers = this.db.prepare("SELECT provider, model, context_window, max_tokens FROM model_providers").all() as Array<{
        provider: string; model: string; context_window: number; max_tokens: number;
      }>;
      for (const saved of providers) this.register(saved.provider, saved.model, saved.context_window, saved.max_tokens);
    }
    if (config.baseUrl && config.model) {
      this.register("configured", config.model, config.contextWindow, config.maxTokens);
    }
  }

  get(scope: number): ModelSettings {
    const row = this.db.prepare("SELECT model, context_window, max_tokens, thinking_level, compaction_preset, code_mode_enabled FROM model_settings WHERE scope = ?")
      .get(scope) as {
        model: string | null;
        context_window: number | null;
        max_tokens: number | null;
        thinking_level: ModelSettings["thinkingLevel"];
        compaction_preset: ModelSettings["compactionPreset"];
        code_mode_enabled: number | null;
      } | undefined;
    return row
      ? {
        model: row.model,
        contextWindow: row.context_window,
        maxTokens: row.max_tokens,
        thinkingLevel: row.thinking_level,
        compactionPreset: row.compaction_preset,
        codeModeEnabled: row.code_mode_enabled === null ? null : row.code_mode_enabled !== 0,
      }
      : { ...empty };
  }

  effective(scope: number, replacement?: { scope: number; settings: ModelSettings }): EffectiveModelSettings {
    const global = replacement?.scope === 0 ? replacement.settings : this.get(0);
    const bot = scope === 0 ? empty : replacement?.scope === scope ? replacement.settings : this.get(scope);
    const contextWindow = bot.contextWindow ?? global.contextWindow ?? this.config.contextWindow;
    const maxTokens = bot.maxTokens ?? global.maxTokens ?? this.config.maxTokens;
    const compactionPreset = bot.compactionPreset ?? global.compactionPreset ?? "balanced";
    const ratios = compactionRatios[compactionPreset];
    const reserveTokens = Math.min(contextWindow - 1, Math.max(maxTokens + 2000, Math.round(contextWindow * ratios.reserve)));
    const blockingThreshold = contextWindow - reserveTokens;
    return {
      model: bot.model ?? global.model ?? (this.config.model || null),
      contextWindow,
      maxTokens,
      thinkingLevel: bot.thinkingLevel ?? global.thinkingLevel ?? "off",
      compactionPreset,
      codeModeEnabled: bot.codeModeEnabled ?? global.codeModeEnabled ?? true,
      compaction: {
        enabled: true,
        reserveTokens,
        keepRecentTokens: Math.round(contextWindow * ratios.recent),
        backgroundTokens: Math.min(Math.round(contextWindow * ratios.background), blockingThreshold),
      },
    };
  }

  set(scope: number, value: unknown, botIds: number[]): ModelSettings {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new ModelSettingsError("Invalid model settings");
    const input = value as Record<string, unknown>;
    if (input.model !== null && (typeof input.model !== "string" || !input.model.trim() || input.model.length > 512)) {
      throw new ModelSettingsError("Model must be a non-empty name or null");
    }
    for (const key of ["contextWindow", "maxTokens"] as const) {
      if (input[key] !== null && (typeof input[key] !== "number" || !Number.isSafeInteger(input[key]) || input[key] < 1)) {
        throw new ModelSettingsError(`${key} must be a positive integer or null`);
      }
    }
    if (input.thinkingLevel != null && (typeof input.thinkingLevel !== "string" || !thinkingLevels.has(input.thinkingLevel))) {
      throw new ModelSettingsError("Thinking level must be off, minimal, low, medium, high, xhigh, max, or null");
    }
    if (input.compactionPreset != null && (typeof input.compactionPreset !== "string" || !compactionPresets.has(input.compactionPreset))) {
      throw new ModelSettingsError("Compaction preset must be lean, balanced, preserve, or null");
    }
    if (input.codeModeEnabled != null && typeof input.codeModeEnabled !== "boolean") {
      throw new ModelSettingsError("Code mode must be true, false, or null");
    }
    const settings: ModelSettings = {
      model: typeof input.model === "string" ? input.model.trim() : null,
      contextWindow: input.contextWindow as number | null,
      maxTokens: input.maxTokens as number | null,
      thinkingLevel: (input.thinkingLevel as ModelSettings["thinkingLevel"] | undefined) ?? null,
      compactionPreset: (input.compactionPreset as ModelSettings["compactionPreset"] | undefined) ?? null,
      codeModeEnabled: (input.codeModeEnabled as boolean | undefined) ?? null,
    };
    for (const id of scope === 0 ? [0, ...botIds] : [scope]) {
      const effective = this.effective(id, { scope, settings });
      if (effective.maxTokens >= effective.contextWindow) {
        throw new ModelSettingsError(`Max tokens must be smaller than context window${id ? ` for bot ${id}` : ""}`);
      }
    }
    this.db.prepare(`INSERT INTO model_settings (scope, model, context_window, max_tokens, thinking_level, compaction_preset, code_mode_enabled)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope) DO UPDATE SET model = excluded.model, context_window = excluded.context_window,
        max_tokens = excluded.max_tokens, thinking_level = excluded.thinking_level,
        compaction_preset = excluded.compaction_preset, code_mode_enabled = excluded.code_mode_enabled`)
      .run(scope, settings.model, settings.contextWindow, settings.maxTokens, settings.thinkingLevel, settings.compactionPreset,
        settings.codeModeEnabled === null ? null : Number(settings.codeModeEnabled));
    return settings;
  }

  remove(scope: number): void {
    this.db.prepare("DELETE FROM model_settings WHERE scope = ?").run(scope);
  }

  async discover(): Promise<string[]> {
    if (!this.config.baseUrl) throw new Error("Set LLM_BASE_URL to discover models");
    const base = this.config.baseUrl;
    const urls = [`${base}/models`, `${base.replace(/\/v1$/, "")}/models`];
    const failures: string[] = [];
    for (const url of new Set(urls)) {
      try {
        const response = await fetch(url, {
          headers: { Authorization: `Bearer ${this.config.apiKey}` },
          signal: AbortSignal.timeout(5000),
          redirect: "error",
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const body: unknown = await response.json();
        if (!body || typeof body !== "object" || !("data" in body) || !Array.isArray(body.data)) {
          throw new Error("Invalid model list");
        }
        const names = [...new Set(body.data.flatMap((item: unknown) =>
          item && typeof item === "object" && "id" in item && typeof item.id === "string" && item.id.trim()
            ? [item.id] : []))];
        if (!names.length) throw new Error("No models advertised");
        this.db.prepare(`INSERT INTO model_discovery (base_url, model) VALUES (?, ?)
          ON CONFLICT(base_url) DO UPDATE SET model = excluded.model`).run(base, names[0]);
        this.discoveredDefault = names[0];
        return names;
      } catch (error) {
        failures.push(error instanceof Error ? error.message : "Request failed");
      }
    }
    throw new Error(`Could not discover models (${failures.join("; ")}). Enter a model name manually.`);
  }

  reference(scope: number, modelOverride?: string | null): { provider: string; modelId: string } | undefined {
    const settings = this.effective(scope);
    const model = modelOverride ?? settings.model ?? this.discoveredDefault;
    if (!this.config.baseUrl || !model) return undefined;
    const identity = JSON.stringify([scope, model, settings.contextWindow, settings.maxTokens]);
    const provider = `configured-${createHash("sha256").update(identity).digest("hex")}`;
    if (this.models.getProvider(provider)) return { provider, modelId: model };
    this.db.prepare("INSERT OR IGNORE INTO model_providers (provider, model, context_window, max_tokens) VALUES (?, ?, ?, ?)")
      .run(provider, model, settings.contextWindow, settings.maxTokens);
    this.register(provider, model, settings.contextWindow, settings.maxTokens);
    return { provider, modelId: model };
  }

  private register(provider: string, model: string, contextWindow: number, maxTokens: number): void {
    this.models.setProvider(createProvider({
      id: provider,
      name: "Configured OpenAI-compatible provider",
      baseUrl: this.config.baseUrl,
      auth: { apiKey: { name: "Configured key", resolve: async () => ({ auth: { apiKey: this.config.apiKey } }) } },
      models: [{
        id: model, name: model, api: "openai-completions", provider, baseUrl: this.config.baseUrl,
        reasoning: true,
        thinkingLevelMap: { xhigh: "xhigh", max: "max" },
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow, maxTokens,
      }],
      api: openAICompletionsApi(),
    }));
  }

  async resolve(scope: number, modelOverride?: string | null): Promise<{ provider: string; modelId: string }> {
    let ref = this.reference(scope, modelOverride);
    if (!ref && this.config.baseUrl) {
      await this.discover();
      ref = this.reference(scope, modelOverride);
    }
    if (!ref) throw new Error("LLM is not configured. Set LLM_BASE_URL and choose a model.");
    return ref;
  }

  close(): void { this.db.close(); }
}
