import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import type { Duplex } from "node:stream";
import { rm } from "node:fs/promises";
import path from "node:path";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import httpProxy from "http-proxy";
import { WebSocket, WebSocketServer } from "ws";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { ConversationId, Cursor, EntryId, Harness } from "@earendil-works/pi-durable";
import { IMAGE_TYPES, MAX_IMAGE_BYTES, MAX_IMAGES, type Bot, type BotList, type ChatSummary, type ImageAttachment, type ServerEvent } from "../shared/protocol.js";
import { Auth } from "./auth.js";
import { FileError, imageMimeType, listWorkspace, readWorkspaceFile, readWorkspaceImage, saveUpload, unsafeRelativePath, type FileEntry } from "./files.js";
import { MAX_SOUL_LENGTH, readSoul, writeSoul } from "./soul.js";
import type { PluginManager } from "./plugins.js";
import type { RoutineManager } from "./routines.js";
import { DEFAULT_BOT_SLUG, sharedWorkspace, type BotStore } from "./bots.js";
import { ChatMetadataStore } from "./chat-metadata.js";
import { GitCredentialStore, gitTarget, type GitTarget } from "./git-credentials.js";
import { configure } from "@earendil-works/pi-durable";
import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { codeModeExtensionFor, ModelSettingsError, modelSettingsFor } from "./model-settings.js";
import { NotificationSettingsStore } from "./notification-settings.js";
import { TimezoneSettingsStore } from "./timezone-settings.js";
import { botInstructions } from "./conversation-instructions.js";
import type { BoardManager } from "./board.js";
import { BUILT_IN_SKILLS_DIR, listBotSkills } from "./skills.js";
import { collectStats } from "./stats.js";
import { listGitRepositories } from "./git-review.js";

/** The longest reply a notification carries, so a long answer stays a summary. */
const NOTIFICATION_BODY_LIMIT = 400;

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * The final assistant text of a settled submission's answer entry, for the browser notification.
 * Only a reply that ended cleanly with text counts: an aborted, errored, or tool-only answer has
 * nothing to announce.
 */
function replyText(entry: { readonly model?: readonly unknown[] } | undefined): string {
  const messages = Array.isArray(entry?.model) ? entry.model as unknown[] : [];
  for (const message of [...messages].reverse()) {
    const assistant = record(message);
    if (assistant.role !== "assistant" || assistant.stopReason !== "stop") continue;
    const parts = Array.isArray(assistant.content) ? assistant.content as unknown[] : [];
    const text = parts.map((part) => record(part).type === "text" && typeof record(part).text === "string" ? record(part).text as string : "")
      .filter(Boolean).join("\n").trim();
    if (text) return text.length > NOTIFICATION_BODY_LIMIT ? `${text.slice(0, NOTIFICATION_BODY_LIMIT)}…` : text;
  }
  return "";
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : "Unexpected server error";
}

function parseId(value: string): ConversationId {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("Invalid chat ID");
  return Number(value) as ConversationId;
}

function validImage(value: unknown): value is ImageAttachment {
  if (typeof value !== "object" || value === null) return false;
  const image = value as Record<string, unknown>;
  if (image.type !== "image" || typeof image.mimeType !== "string"
    || !IMAGE_TYPES.some((type) => type === image.mimeType) || typeof image.data !== "string"
    || image.data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4
    || /[^A-Za-z0-9+/=]/.test(image.data)) return false;
  const bytes = Buffer.from(image.data, "base64");
  if (!bytes.length || bytes.length > MAX_IMAGE_BYTES || bytes.toString("base64") !== image.data) return false;
  return imageMimeType(bytes) === image.mimeType;
}

function validOrigin(host: string | undefined, origin: string | undefined, allowedHosts: string[]): boolean {
  if (!host || !/^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(:\d{1,5})?$/i.test(host)) return false;
  try {
    const hostUrl = new URL(`http://${host}`);
    const hostname = hostUrl.hostname.toLowerCase();
    const octets = hostname.split(".").map(Number);
    const privateIp = isIP(hostname) === 4 && (octets[0] === 10
      || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31)
      || (octets[0] === 192 && octets[1] === 168)
      || octets[0] === 127);
    if (!privateIp && !["localhost", "[::1]"].includes(hostname) && !allowedHosts.includes(hostname)) return false;
    if (!origin) return true;
    const url = new URL(origin);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password
      && url.origin === origin && url.host === new URL(`${url.protocol}//${host}`).host;
  } catch {
    return false;
  }
}

export function createApp(harness: Harness, staticDir: string, options: {
  auth: Auth;
  dataDir: string;
  bots: BotStore;
  allowedHosts?: string[];
  timezone?: string;
  timezoneConfigured?: boolean;
  llmConfigured?: boolean;
  plugins?: PluginManager;
  routines?: RoutineManager;
  board?: BoardManager;
  onRoutineRun?: (botId: number) => void;
  getStartupFailure?: () => Promise<string | null>;
  retryStartup?: () => void | Promise<void>;
  builtInSkillsDir?: string;
}) {
  const app = express();
  const server = createServer(app);
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  const socketSessions = new Map<WebSocket, string>();
  const pluginSockets = new Map<Duplex, string>();
  const proxy = httpProxy.createProxyServer({});
  const allowedHosts = options.allowedHosts ?? [];
  const chatMetadata = new ChatMetadataStore(options.dataDir);
  const timezoneSettings = new TimezoneSettingsStore(options.dataDir, options.timezone ?? "UTC", options.timezoneConfigured === true);
  const modelSettings = modelSettingsFor(harness);
  const notificationSettings = new NotificationSettingsStore(options.dataDir);
  const send = (socket: WebSocket, event: ServerEvent) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(event));
  };
  /** The bot every request falls back to when it does not name one. */
  const defaultBot = options.bots.ensureDefault();
  /**
   * The bot a request operates on. An absent reference means the default bot; a reference that
   * names no bot is reported as a missing bot rather than silently falling back.
   */
  const resolveBot = (value: unknown): Bot | undefined => {
    if (value === undefined || value === null || value === "") return defaultBot;
    if (typeof value !== "string" && typeof value !== "number") return undefined;
    return options.bots.resolve(value);
  };
  const list = async (bot: Bot): Promise<ChatSummary[]> => {
    const ids: number[] = [];
    let cursor: Cursor | undefined;
    do {
      const page = await harness.commit((tx) => tx.scanConversations({}, 100, cursor), context);
      ids.push(...page.items.filter((item) => !item.owner && !item.parent).map((item) => item.id));
      cursor = page.next;
    } while (cursor);
    return ids.reverse().flatMap((id) => {
      const metadata = chatMetadata.get(id);
      if (!metadata || metadata.botId !== bot.id || metadata.isTask) return [];
      return [{ id, botId: bot.id, createdAt: metadata.createdAt, title: metadata.title, isRoutine: metadata.isRoutine, isPinned: metadata.isPinned }];
    });
  };
  /**
   * A chat the caller may use: it must exist and belong to the bot in scope. Returns undefined
   * instead of throwing, so a caller can choose between a quiet "nothing to do" and an error.
   */
  const findBotConversation = async (id: ConversationId, bot: Bot) => {
    const metadata = chatMetadata.get(id);
    if (!metadata || metadata.botId !== bot.id) return undefined;
    const settings = modelSettings.effective(bot.id);
    await harness.commit(async (tx) => configure(tx, id, {
      cwd: options.bots.paths(bot).workspace,
      ...(metadata.isRoutine || metadata.isTask ? { thinkingLevel: settings.thinkingLevel } : {}),
      compaction: settings.compaction,
      extensions: settings.codeModeEnabled ? null : { remove: [codeModeExtensionFor(harness)] },
      instructions: await botInstructions(bot, options.dataDir, options.bots),
    }), context);
    return (await harness.conversation(id, context)) ?? undefined;
  };
  const requireBotConversation = async (id: ConversationId, bot: Bot) => {
    const conversation = await findBotConversation(id, bot);
    if (!conversation) throw new Error("Chat not found");
    return conversation;
  };
  const botList = async (): Promise<BotList> => ({
    bots: options.bots.summaries({ chats: chatMetadata.counts(), routines: options.routines?.counts() ?? new Map() }).map((bot) => ({
      ...bot,
      pinnedChats: chatMetadata.list(bot.id)
        .filter((chat) => chat.isPinned && !chat.isTask)
        .map((chat) => ({
          id: chat.conversationId,
          botId: chat.botId,
          createdAt: chat.createdAt,
          title: chat.title,
          isRoutine: chat.isRoutine,
          isPinned: chat.isPinned,
        })),
    })),
    activeBotId: defaultBot.id,
  });
  const broadcastBots = async () => {
    const event: ServerEvent = { type: "bots", bots: await botList() };
    for (const socket of sockets.clients) send(socket, event);
  };
  const broadcastSessions = async (bot: Bot = defaultBot) => {
    const event: ServerEvent = { type: "sessions", ids: await list(bot), botId: bot.id };
    for (const socket of sockets.clients) send(socket, event);
  };
  const broadcastProfiles = (botId: number) => {
    const event: ServerEvent = { type: "profiles-changed", botId };
    for (const socket of sockets.clients) send(socket, event);
  };
  const broadcastStartupFailure = async () => {
    const failure = await (options.getStartupFailure?.() ?? Promise.resolve(null));
    const event: ServerEvent = { type: "startup-failure", failure };
    for (const socket of sockets.clients) send(socket, event);
  };

  app.use((req, res, next) => {
    if (!validOrigin(req.headers.host, req.headers.origin, allowedHosts)
      || (!["GET", "HEAD"].includes(req.method) && !req.headers.origin)) {
      res.status(403).json({ error: "Invalid host or origin" });
      return;
    }
    next();
  });
  const pluginPath = (url: string | undefined) => /^\/apps\/([a-z0-9]+(?:-[a-z0-9]+)*)(\/[^?]*)?(\?.*)?$/.exec(url ?? "");
  const stripSessionCookie = (req: import("node:http").IncomingMessage) => {
    const cookies = (req.headers.cookie ?? "").split(";").map((part) => part.trim())
      .filter((part) => part && !part.startsWith("teacup_session="));
    if (cookies.length) req.headers.cookie = cookies.join("; ");
    else delete req.headers.cookie;
  };
  app.use((req, res, next) => {
    if (!req.url.startsWith("/apps/")) { next(); return; }
    if (!options.auth.session(req)) { res.status(401).send("Pair this browser to continue."); return; }
    const match = pluginPath(req.url);
    if (!match || !options.plugins?.list().some((plugin) => plugin.id === match[1])) {
      res.status(404).send("Plugin not found."); return;
    }
    if (!match[2]) { res.redirect(308, `/apps/${match[1]}/${match[3] ?? ""}`); return; }
    const port = options.plugins.target(match[1]);
    if (!port) { res.status(503).send("Plugin is not running."); return; }
    stripSessionCookie(req);
    proxy.web(req, res, { target: `http://127.0.0.1:${port}` }, (error) => {
      console.error(`Plugin ${match[1]} proxy failed:`, error);
      if (!res.headersSent) res.status(502).send("Plugin server is unavailable.");
      else res.destroy();
    });
  });
  app.use("/api/sessions/:id/messages", express.json({ limit: "8mb" }));
  app.use("/api/board/tasks", express.json({ limit: "8mb" }));
  app.use("/api/git-credentials", express.json({ limit: "128kb" }), (error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const tooLarge = typeof error === "object" && error !== null && "type" in error && error.type === "entity.too.large";
    res.status(tooLarge ? 413 : 400).json({ error: tooLarge ? "Request is too large" : "Invalid request body" });
  });
  app.use(express.json({ limit: "1mb" }));
  app.get("/api/health", (_req, res) => res.json({ ok: true, llmConfigured: options.llmConfigured ?? true }));
  app.post("/api/auth/pair", (req, res) => {
    const result = options.auth.pair(req.body?.code);
    if (result === "limited") {
      res.status(429).json({ error: "Too many attempts. Try again in a minute." });
      return;
    }
    if (result === "invalid") {
      res.status(401).json({ error: "Invalid pairing code." });
      return;
    }
    res.setHeader("Set-Cookie", options.auth.cookie(result.token, result.expires, req.headers.origin?.startsWith("https:") === true));
    res.json({ ok: true });
  });
  app.post("/api/auth/pair-requests", (req, res) => {
    const request = options.auth.createPairRequest(req.body?.label);
    res.json(request);
  });
  app.post("/api/auth/pair-requests/:id/status", (req, res) => {
    const result = options.auth.pairRequestStatus(req.params.id, req.body?.secret);
    if (result === "invalid") {
      res.status(401).json({ error: "Invalid pairing request." });
      return;
    }
    if (result === "expired") {
      res.status(404).json({ error: "Pairing request expired." });
      return;
    }
    if (result === "pending") {
      res.json({ status: "pending" });
      return;
    }
    res.setHeader("Set-Cookie", options.auth.cookie(result.token, result.expires, req.headers.origin?.startsWith("https:") === true));
    res.json({ status: "approved" });
  });
  app.use("/api", (req, res, next) => {
    if (!options.auth.session(req)) {
      res.status(401).json({ error: "Pair this browser to continue." });
      return;
    }
    next();
  });
  app.get("/api/auth/pair-requests", (_req, res) => {
    res.json({ requests: options.auth.pendingPairRequests() });
  });
  app.post("/api/auth/pair-requests/:id/approve", (req, res) => {
    const result = options.auth.approvePairRequest(req.params.id);
    if (result === "invalid") {
      res.status(404).json({ error: "Pairing request expired or unavailable." });
      return;
    }
    res.json({ ok: true });
  });
  app.post("/api/auth/pair-requests/:id/reject", (req, res) => {
    const result = options.auth.rejectPairRequest(req.params.id);
    if (result === "invalid") {
      res.status(404).json({ error: "Pairing request unavailable." });
      return;
    }
    res.json({ ok: true });
  });
  app.get("/api/auth/session", (_req, res) => res.json({ ok: true }));
  // The "notify when a reply is ready" preference. Scope 0 is the global default; a bot's scope
  // holds its own choice, and `inherit` clears it so the bot follows the global setting again.
  app.get("/api/notification-settings", (req, res) => {
    const scope = notificationScope(req.query.scope, res);
    if (scope === undefined) return;
    const settings = notificationSettings.get();
    res.json({ settings, effective: scope === "global" ? settings.global : settings.bots[String(scope)] ?? settings.global });
  });
  app.put("/api/notification-settings", (req, res) => {
    const scope = notificationScope(req.body?.scope, res);
    if (scope === undefined) return;
    try {
      const value = notificationSettings.set(scope, req.body?.value);
      res.json({ scope: scope === "global" ? 0 : scope, value });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });
  app.get("/api/timezone-settings", (_req, res) => {
    res.json(timezoneSettings.get());
  });
  app.put("/api/timezone-settings", async (req, res, next) => {
    try {
      const setting = timezoneSettings.set(req.body?.timezone);
      chatMetadata.setTimezone(setting.timezone);
      for (const bot of options.bots.list()) await broadcastSessions(bot);
      res.json(setting);
    } catch (error) {
      if (error instanceof Error) res.status(400).json({ error: error.message });
      else next(error);
    }
  });
  app.get("/api/models", async (_req, res) => {
    try { res.json({ models: await modelSettings.discover() }); }
    catch (error) { res.status(502).json({ error: message(error) }); }
  });
  app.get("/api/model-settings", (req, res) => {
    const scope = credentialScope(req.query.scope, res);
    if (scope === undefined) return;
    res.json({ settings: modelSettings.get(scope), effective: modelSettings.effective(scope) });
  });
  app.put("/api/model-settings", (req, res, next) => {
    const scope = credentialScope(req.body?.scope, res);
    if (scope === undefined) return;
    try {
      const settings = modelSettings.set(scope, req.body?.settings, options.bots.list().map((bot) => bot.id));
      res.json({ settings, effective: modelSettings.effective(scope) });
    } catch (error) {
      if (error instanceof ModelSettingsError) res.status(400).json({ error: error.message });
      else next(error);
    }
  });
  const credentialScope = (value: unknown, res: express.Response): number | undefined => {
    if (typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value))) {
      res.status(400).json({ error: "Select a valid credential scope" });
      return undefined;
    }
    const id = Number(value);
    if (id !== 0 && !options.bots.resolve(id)) {
      res.status(404).json({ error: "Bot not found" });
      return undefined;
    }
    return id;
  };
  /**
   * The scope of a notification preference. It shares the credential scope's shape — `0` is the
   * global default and a bot id names a bot — but is validated on its own, because the global
   * scope is a number here where the credential endpoints carry it as text.
   */
  const notificationScope = (value: unknown, res: express.Response): "global" | number | undefined => {
    if (typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value))) {
      res.status(400).json({ error: "Select a valid scope" });
      return undefined;
    }
    const id = Number(value);
    if (id === 0) return "global";
    if (!options.bots.resolve(id)) {
      res.status(404).json({ error: "Bot not found" });
      return undefined;
    }
    return id;
  };
  const credentialTarget = (value: unknown, res: express.Response): GitTarget | undefined => {
    if (typeof value !== "string" || value.length > 8192) {
      res.status(400).json({ error: "Enter a valid HTTP(S) URL" });
      return undefined;
    }
    try {
      return gitTarget(value);
    } catch {
      res.status(400).json({ error: "Enter an HTTP(S) URL without credentials, query, or fragment" });
      return undefined;
    }
  };
  app.use("/api/git-credentials", (_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  app.get("/api/git-credentials", (req, res, next) => {
    const scope = credentialScope(req.query.scope, res);
    if (scope === undefined) return;
    try {
      const store = new GitCredentialStore(options.dataDir);
      try { res.json({ credentials: store.list(scope) }); } finally { store.close(); }
    } catch (error) { next(error); }
  });
  app.put("/api/git-credentials", (req, res, next) => {
    const scope = credentialScope(req.body?.scope, res);
    if (scope === undefined) return;
    const target = credentialTarget(req.body?.url, res);
    if (!target) return;
    const username: unknown = req.body?.username;
    const password: unknown = req.body?.password;
    if (typeof username !== "string" || !username || username.length > 8192 || /[\r\n\0]/.test(username)
      || typeof password !== "string" || !password || password.length > 65536 || /[\r\n\0]/.test(password)) {
      res.status(400).json({ error: "Username and password or token are required and cannot contain newlines" });
      return;
    }
    try {
      const store = new GitCredentialStore(options.dataDir);
      try { store.set(scope, { ...target, username, password }); } finally { store.close(); }
      res.json({ ok: true });
    } catch (error) { next(error); }
  });
  app.delete("/api/git-credentials", (req, res, next) => {
    const scope = credentialScope(req.body?.scope, res);
    if (scope === undefined) return;
    const target = credentialTarget(req.body?.url, res);
    if (!target) return;
    try {
      const store = new GitCredentialStore(options.dataDir);
      let removed: boolean;
      try { removed = store.remove(scope, target); } finally { store.close(); }
      if (!removed) { res.status(404).json({ error: "Credential not found" }); return; }
      res.json({ ok: true });
    } catch (error) { next(error); }
  });
  app.get("/api/plugins", (_req, res) => res.json({
    plugins: options.plugins?.list() ?? [],
    error: options.plugins?.registryError,
  }));
  app.post("/api/plugins/:id/restart", async (req, res, next) => {
    if (!options.plugins) {
      res.status(503).json({ error: "The app supervisor is unavailable." });
      return;
    }
    try {
      await options.plugins.command("restart", req.params.id);
      res.json({ plugins: options.plugins.list() });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.startsWith("Unknown plugin:")) res.status(404).json({ error: message });
      else next(error);
    }
  });
  const runPluginCommand = async (req: Request, res: Response, _next: NextFunction) => {
    if (!options.plugins) {
      res.status(503).json({ error: "The app supervisor is unavailable." });
      return;
    }
    try {
      const pluginId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      const commandId = Array.isArray(req.params.commandId) ? req.params.commandId[0] : req.params.commandId;
      const result = await options.plugins.runCommand(pluginId, commandId);
      res.json({ ...result, plugins: options.plugins.list() });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.startsWith("Unknown plugin:") || message.startsWith("Unknown command ")) res.status(404).json({ error: message });
      else res.status(500).json({ error: message });
    }
  };
  app.post("/api/plugins/:id/commands/:commandId/run", runPluginCommand);
  app.get("/api/startup-failure", async (_req, res) => {
    const failure = await (options.getStartupFailure?.() ?? Promise.resolve(null));
    res.json({ failure });
  });
  app.post("/api/startup-failure/retry", async (_req, res) => {
    if (options.llmConfigured === false) {
      res.status(503).json({ error: "LLM is not configured. Set LLM_BASE_URL to enable retry." });
      return;
    }
    res.json({ accepted: true });
    void options.retryStartup?.();
  });

  // Bots. The UI keeps its own selected bot, so these endpoints only report and manage the set.
  app.get("/api/bots", async (_req, res, next) => {
    try {
      res.json(await botList());
    } catch (error) {
      next(error);
    }
  });
  app.get("/api/stats", async (req, res, next) => {
    let botId: number | undefined;
    if (req.query.bot !== undefined) {
      if (typeof req.query.bot !== "string") {
        res.status(400).json({ error: "A valid bot is required" });
        return;
      }
      const bot = options.bots.resolve(req.query.bot);
      if (!bot) {
        res.status(404).json({ error: "Bot not found" });
        return;
      }
      botId = bot.id;
    }
    try {
      res.json(await collectStats(harness, chatMetadata, options.bots.list(), botId));
    } catch (error) {
      next(error);
    }
  });
  app.post("/api/bots", async (req, res, next) => {
    try {
      const name: unknown = req.body?.name;
      const slug: unknown = req.body?.slug;
      const avatarStyle: unknown = req.body?.avatarStyle;
      const avatarSeed: unknown = req.body?.avatarSeed;
      if (typeof name !== "string") {
        res.status(400).json({ error: "A bot name is required" });
        return;
      }
      if (slug !== undefined && (typeof slug !== "string" || !slug)) {
        res.status(400).json({ error: "Bot slug must be text when provided" });
        return;
      }
      if (avatarStyle !== undefined && avatarStyle !== null &&
          (typeof avatarStyle !== "string" || !["gaze", "moods", "sprouts", "critters"].includes(avatarStyle))) {
        res.status(400).json({ error: "Avatar style must be gaze, moods, sprouts, or critters" });
        return;
      }
      if (avatarSeed !== undefined && avatarSeed !== null && typeof avatarSeed !== "string") {
        res.status(400).json({ error: "Avatar seed must be text" });
        return;
      }
      const bot = options.bots.create({
        name,
        slug: slug as string | undefined,
        avatarStyle: avatarStyle as Bot["avatarStyle"],
        avatarSeed: avatarSeed as string | null | undefined,
      });
      res.status(201).json(bot);
      await broadcastBots();
    } catch (error) {
      if (res.headersSent) { next(error); return; }
      res.status(400).json({ error: message(error) });
    }
  });
  app.get("/api/bots/:id", (req, res) => {
    const bot = resolvePathBot(req.params.id);
    if (!bot) { res.status(404).json({ error: "Bot not found" }); return; }
    res.json(bot);
  });
  app.put("/api/bots/:id", async (req, res, next) => {
    try {
      const bot = resolvePathBot(req.params.id);
      if (!bot) { res.status(404).json({ error: "Bot not found" }); return; }
      const name: unknown = req.body?.name;
      const slug: unknown = req.body?.slug;
      const avatarStyle: unknown = req.body?.avatarStyle;
      const avatarSeed: unknown = req.body?.avatarSeed;
      if (name !== undefined && typeof name !== "string") {
        res.status(400).json({ error: "Bot name must be text" });
        return;
      }
      if (slug !== undefined && (typeof slug !== "string" || !slug)) {
        res.status(400).json({ error: "Bot slug must be text when provided" });
        return;
      }
      if (avatarStyle !== undefined && avatarStyle !== null &&
          (typeof avatarStyle !== "string" || !["gaze", "moods", "sprouts", "critters"].includes(avatarStyle))) {
        res.status(400).json({ error: "Avatar style must be gaze, moods, sprouts, or critters" });
        return;
      }
      if (avatarSeed !== undefined && avatarSeed !== null && typeof avatarSeed !== "string") {
        res.status(400).json({ error: "Avatar seed must be text" });
        return;
      }
      // A bot's directory is derived from its slug, so re-slugging would orphan everything it owns.
      if (slug !== undefined && slug !== bot.slug) {
        res.status(400).json({ error: "A bot's slug cannot be changed after it is created" });
        return;
      }
      const updated = options.bots.update(bot.id, {
        name: name as string | undefined,
        slug: slug as string | undefined,
        avatarStyle: avatarStyle as Bot["avatarStyle"],
        avatarSeed: avatarSeed as string | null | undefined,
      });
      res.json(updated);
      await broadcastBots();
    } catch (error) {
      if (res.headersSent) { next(error); return; }
      res.status(400).json({ error: message(error) });
    }
  });
  app.delete("/api/bots/:id", async (req, res, next) => {
    const bot = resolvePathBot(req.params.id);
    if (!bot) { res.status(404).json({ error: "Bot not found" }); return; }
    try {
      if (bot.slug === DEFAULT_BOT_SLUG) throw new Error("The default bot cannot be deleted");
      options.board?.assertCanDeleteBot(bot.id);
      options.bots.delete(bot.id, { chatMetadata, routines: options.routines });
      options.board?.store.deleteBot(bot.id);
      modelSettings.remove(bot.id);
      // The bot's apps live in its directory, which is about to be removed: stop them and let the
      // supervisor drop them from the registry. Best-effort, like the directory removal below.
      const apps = options.plugins;
      if (apps) {
        try {
          await apps.reload();
        } catch (error) {
          console.error(`Plugin registry reload after deleting ${bot.slug} failed:`, error);
        }
      }
      // The bot's row is gone, so its directory can no longer be recovered through the API; remove
      // it here. The shared workspace is never touched. Best-effort: a directory that cannot be
      // removed is logged, not a failed delete.
      await rm(options.bots.paths(bot).directory, { recursive: true, force: true })
        .catch((error: unknown) => console.error(`Bot directory for ${bot.slug} could not be removed:`, error));
      res.json({ ok: true });
      await broadcastBots();
    } catch (error) {
      if (res.headersSent) { next(error); return; }
      res.status(400).json({ error: message(error) });
    }
  });

  // Soul, routines, and sessions are all scoped to the bot in play for the request.
  const botOf = (req: express.Request, res: express.Response): Bot | undefined => {
    try {
      const bot = resolveBot(req.query.bot ?? req.body?.bot ?? req.params.bot);
      if (!bot) {
        res.status(404).json({ error: "Bot not found" });
        return undefined;
      }
      return bot;
    } catch (error) {
      res.status(404).json({ error: message(error) });
      return undefined;
    }
  };

  const boardOperation = (handler: (req: express.Request, bot: Bot) => unknown | Promise<unknown>) =>
    async (req: express.Request, res: express.Response) => {
      const bot = botOf(req, res);
      if (!bot) return;
      if (!options.board) { res.status(503).json({ error: "Board is unavailable" }); return; }
      try { res.json(await handler(req, bot)); }
      catch (error) { res.status(400).json({ error: message(error) }); }
    };
  const boardId = (req: express.Request): string => {
    const id = req.params.id;
    if (typeof id !== "string" || !id) throw new Error("Invalid task ID");
    return id;
  };

  app.get("/api/board", boardOperation((_req, bot) => ({
    tasks: options.board!.store.list(bot.id),
    instructions: options.board!.store.instructions(bot.id),
    queue: options.board!.store.queue(),
    profiles: options.board!.store.profiles(bot.id),
    queueProfileId: options.board!.store.queueProfile(bot.id),
  })));
  app.get("/api/board/profiles", boardOperation((_req, bot) =>
    ({ profiles: options.board!.store.profiles(bot.id) })));
  app.post("/api/board/profiles", boardOperation((req, bot) => {
    const profile = options.board!.store.saveProfile(bot.id, null, record(req.body));
    broadcastProfiles(bot.id);
    return profile;
  }));
  app.put("/api/board/profiles/:id", boardOperation((req, bot) => {
    const profile = options.board!.store.saveProfile(bot.id, boardId(req), record(req.body));
    broadcastProfiles(bot.id);
    return profile;
  }));
  app.delete("/api/board/profiles/:id", boardOperation((req, bot) => {
    options.board!.store.deleteProfile(bot.id, boardId(req));
    broadcastProfiles(bot.id);
    return { ok: true };
  }));
  app.put("/api/board/queue-profile", boardOperation((req, bot) =>
    ({ profileId: options.board!.store.setQueueProfile(bot.id, record(req.body).profileId) })));
  app.post("/api/board/tasks", boardOperation((req, bot) => {
    const task = options.board!.store.create(bot.id, record(req.body));
    options.board!.kick();
    return task;
  }));
  app.put("/api/board/tasks/:id", boardOperation((req, bot) => {
    const task = options.board!.store.update(bot.id, boardId(req), record(req.body));
    options.board!.kick();
    return task;
  }));
  app.delete("/api/board/tasks/:id", boardOperation((req, bot) => {
    options.board!.store.delete(bot.id, boardId(req));
    return { ok: true };
  }));
  app.post("/api/board/tasks/:id/chat", boardOperation(async (req, bot) => {
    if (options.llmConfigured === false) throw new Error("LLM is not configured. Set LLM_BASE_URL to enable messages.");
    if (!options.board) throw new Error("Board is unavailable");
    const id = boardId(req);
    const original = options.board.store.get(bot.id, id);
    if (original.status !== "ideas") throw new Error("Only ideas can be converted to a chat");
    if (original.runState === "running") throw new Error("Stop the task before converting it to a chat");
    const draft = record(req.body);
    const patch: Record<string, unknown> = {};
    for (const key of ["title", "description", "profileId", "tags", "autoDone", "priority"]) {
      if (Object.hasOwn(draft, key)) patch[key] = draft[key];
    }
    const task = options.board.store.update(bot.id, id, patch);

    const conversation = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
    const profile = options.board.store.taskProfile(task);
    let model;
    try {
      model = await modelSettings.resolve(bot.id, profile?.model);
    } catch (error) {
      throw new Error(message(error));
    }
    const settings = modelSettings.effective(bot.id);
    await harness.commit(async (tx) => configure(tx, conversation.id, {
      model,
      cwd: options.bots.paths(bot).workspace,
      thinkingLevel: profile?.thinkingLevel ?? settings.thinkingLevel,
      compaction: settings.compaction,
      extensions: settings.codeModeEnabled ? null : { remove: [codeModeExtensionFor(harness)] },
      instructions: await botInstructions(bot, options.dataDir, options.bots),
    }), context);
    const createdAt = new Date().toISOString();
    chatMetadata.ensure(conversation.id, bot.id, createdAt);
    options.board.store.setChatProfile(bot.id, conversation.id, task.profileId ?? options.board.store.queueProfile(bot.id));

    const content = task.description.trim()
      ? `${task.title}\n\n${task.description}`
      : task.title;
    const submission = await conversation.submit({
      type: "input",
      content,
      requestId: `board-chat:${task.id}:${randomUUID()}`,
      whenBusy: "steer",
    }, context);
    watchForReply(bot, conversation, submission.id);
    options.board.store.delete(bot.id, id);
    await broadcastSessions(bot);
    return { id: conversation.id, botId: bot.id };
  }));
  app.post("/api/board/tasks/:id/comments", boardOperation((req, bot) =>
    options.board!.comment(bot.id, boardId(req), record(req.body).body, record(req.body).resubmit, record(req.body).images)));
  app.post("/api/board/actions", boardOperation((req, bot) =>
    options.board!.bulkAction(bot.id, record(req.body).action)));
  app.post("/api/board/tasks/:id/stop", boardOperation((req, bot) => options.board!.stop(bot.id, boardId(req))));
  app.post("/api/board/tasks/:id/resume", boardOperation((req, bot) => options.board!.resume(bot.id, boardId(req))));
  app.get("/api/board/tasks/:id/transcript", boardOperation(async (req, bot) =>
    ({ text: await options.board!.transcript(bot.id, boardId(req)) })));
  app.put("/api/board/instructions", boardOperation((req, bot) =>
    ({ instructions: options.board!.store.setInstructions(bot.id, record(req.body).instructions) })));
  app.put("/api/board/queue", boardOperation((req) => {
    const settings = options.board!.store.setQueue(record(req.body));
    options.board!.kick();
    return settings;
  }));
  /** A bot named in a path. An unusable id is a missing bot, not a server error. */
  const resolvePathBot = (value: string | undefined): Bot | undefined => options.bots.resolve(value);
  /**
   * The workspace a file request describes. `scope=shared` names the application's shared
   * workspace; anything else falls back to the bot in play, so the browser has one endpoint for
   * both. The result is a directory the caller may read, never a path it supplied.
   */
  const filesRoot = (req: express.Request, res: express.Response): string | undefined => {
    const scope = req.query.scope;
    if (scope === "shared") return sharedWorkspace(options.dataDir);
    if (scope !== undefined && scope !== "agent") {
      res.status(400).json({ error: "Files must be listed from an agent or shared workspace" });
      return undefined;
    }
    const bot = botOf(req, res);
    if (!bot) return undefined;
    return options.bots.paths(bot).workspace;
  };
  app.get("/api/git/status", async (req, res, next) => {
    const scope = req.query.scope;
    let root: string;
    if (scope === "shared") {
      root = sharedWorkspace(options.dataDir);
    } else if (scope === "agent" || scope === undefined) {
      const bot = botOf(req, res);
      if (!bot) return;
      root = options.bots.paths(bot).workspace;
    } else {
      res.status(400).json({ error: "Git status must be requested for an agent or the shared workspace" });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    try {
      res.json(await listGitRepositories(root));
    } catch (error) {
      next(error);
    }
  });
  app.get("/api/soul", async (req, res, next) => {
    const bot = botOf(req, res);
    if (!bot) return;
    try {
      res.json({ botId: bot.id, content: await readSoul(options.bots.paths(bot).directory) });
    } catch (error) {
      next(error);
    }
  });
  app.put("/api/soul", async (req, res, next) => {
    const bot = botOf(req, res);
    if (!bot) return;
    const content: unknown = req.body?.content;
    if (typeof content !== "string" || content.length > MAX_SOUL_LENGTH) {
      res.status(400).json({ error: `Soul must be text no longer than ${MAX_SOUL_LENGTH} characters` });
      return;
    }
    try {
      await writeSoul(options.bots.paths(bot).directory, content);
      res.json({ botId: bot.id, content });
    } catch (error) {
      next(error);
    }
  });
  app.get("/api/skills", async (req, res, next) => {
    const bot = botOf(req, res);
    if (!bot) return;
    try {
      const skills = await listBotSkills(
        options.bots.paths(bot),
        options.builtInSkillsDir ?? BUILT_IN_SKILLS_DIR,
      );
      res.json({ botId: bot.id, skills });
    } catch (error) {
      next(error);
    }
  });
  app.get("/api/routines", (req, res) => {
    const bot = botOf(req, res);
    if (!bot) return;
    res.json({ routines: options.routines?.list(bot.id) ?? [], botId: bot.id });
  });
  app.delete("/api/routines/:id", (req, res) => {
    if (!options.routines) {
      res.status(503).json({ error: "Routine management is unavailable." });
      return;
    }
    const deleted = options.routines.delete(req.params.id);
    if (!deleted) {
      res.status(404).json({ error: "Routine not found" });
      return;
    }
    void broadcastBots();
    res.json({ ok: true });
  });
  // The file browser lists a workspace, previews one of its files, and accepts files dropped from
  // the desktop. Uploads only add: they stream to a unique name inside the workspace and never
  // overwrite or remove what an agent has placed there.
  app.get("/api/files", async (req, res, next) => {
    const root = filesRoot(req, res);
    if (!root) return;
    try {
      res.json(await listWorkspace(root));
    } catch (error) {
      next(error);
    }
  });
  app.get("/api/files/content", async (req, res, next) => {
    const root = filesRoot(req, res);
    if (!root) return;
    const requested = req.query.path;
    if (unsafeRelativePath(requested)) {
      res.status(400).json({ error: "A file path inside the workspace is required" });
      return;
    }
    try {
      res.json(await readWorkspaceFile(root, requested as string));
    } catch (error) {
      // A file removed between the listing and the click is a missing file, not a fault.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") { res.status(404).json({ error: "That file no longer exists" }); return; }
      next(error);
    }
  });
  app.get("/api/files/image", async (req, res, next) => {
    const root = filesRoot(req, res);
    if (!root) return;
    const requested = req.query.path;
    if (typeof requested !== "string" || unsafeRelativePath(requested)) {
      res.status(400).json({ error: "An image path inside the workspace is required" });
      return;
    }
    try {
      const image = await readWorkspaceImage(root, requested);
      res.set({ "Content-Type": image.mimeType, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store" });
      res.send(image.data);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") { res.status(404).json({ error: "That image no longer exists" }); return; }
      next(error);
    }
  });
  /**
   * Uploads files dropped onto the workspace page. The body is multipart; each part is one dropped
   * file, whose name — the file's own, even when a folder was dropped — arrives in its headers.
   * Each part is saved under a fresh name in the workspace, so a drop adds without replacing.
   */
  app.post("/api/files/upload", (req, res) => {
    const root = filesRoot(req, res);
    if (!root) return;
    // The boundary is a parameter of the content type, quoted or bare. The lookbehind keeps the
    // separator out of the value, so a body's leading `--` can never be mistaken for one.
    const boundary = /(?:^|(?<=;))\s*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(req.headers["content-type"] ?? "");
    if (!boundary) {
      res.status(400).json({ error: "Uploads must be multipart form data" });
      return;
    }
    // A boundary arrives quoted or bare; whichever group matched, the other is absent.
    const delimiter = Buffer.from(`--${(boundary[1] ?? boundary[2] ?? "").trim()}`);
    const headerEnd = Buffer.from("\r\n\r\n");
    const parts: Array<{ name: string; data: Buffer }> = [];
    let buffer = Buffer.alloc(0);
    let opened = false;
    let closed = false;
    let broken = false;
    const fail = (error: Error) => {
      broken = true;
      req.destroy(error);
    };
    req.on("error", (error) => fail(error instanceof Error ? error : new Error("Upload interrupted")));
    /**
     * One part: its header block names the dropped file, and its body runs to the delimiter that
     * follows. A part without a filename is a plain field and is skipped.
     */
    const parsePart = (block: Buffer) => {
      const split = block.indexOf(headerEnd);
      if (split === -1) return;
      const filename = /content-disposition:[^\r\n]*filename="([^"]*)"/i.exec(block.subarray(0, split).toString("utf8"))?.[1];
      if (filename === undefined) return;
      parts.push({ name: filename, data: block.subarray(split + headerEnd.length) });
    };
    req.on("data", (chunk: Buffer) => {
      if (broken || closed) return;
      buffer = Buffer.concat([buffer, chunk]);
      if (!opened) {
        // The body opens with the boundary itself; anything before it is preamble.
        const at = buffer.indexOf(delimiter);
        if (at === -1) { buffer = Buffer.alloc(0); return; }
        buffer = buffer.subarray(at + delimiter.length);
        opened = true;
      }
      for (;;) {
        // Each part ends at the next delimiter, preceded by a CRLF that belongs to it.
        const at = buffer.indexOf(delimiter);
        if (at === -1) break;
        const next = buffer.subarray(at + delimiter.length, at + delimiter.length + 2);
        if (next.length < 2) return;
        if (next.equals(Buffer.from("--"))) {
          // The closing boundary ends the last part, whose body runs to the CRLF before it.
          parsePart(buffer.subarray(0, Math.max(0, at - 2)));
          closed = true;
          buffer = Buffer.alloc(0);
          return;
        }
        // A part runs from just past its delimiter to the CRLF before the next one.
        parsePart(buffer.subarray(0, Math.max(0, at - 2)));
        buffer = buffer.subarray(at + delimiter.length);
      }
    });
    req.on("end", () => {
      if (broken) return;
      // A body that opened with its boundary but never reached the closing one was interrupted
      // mid-upload; nothing is saved. A body that never opened at all — the empty case — carries no
      // parts and is accepted having saved nothing.
      if (!closed && opened) { res.status(400).json({ error: "That upload was cut off before it finished" }); return; }
      void (async () => {
        try {
          const entries: FileEntry[] = [];
          for (const part of parts) entries.push(await saveUpload(root, part.name, part.data));
          res.json({ ok: true, entries });
        } catch (error) {
          res.status(error instanceof FileError ? error.status : 400).json({ error: message(error) });
        }
      })();
    });
  });
  app.post("/api/auth/logout", (req, res) => {
    const session = options.auth.session(req);
    if (!session) {
      res.status(401).json({ error: "Pair this browser to continue." });
      return;
    }
    options.auth.revoke(session);
    for (const [socket, hash] of socketSessions) {
      if (hash === session.hash) socket.close(1008, "Session revoked");
    }
    for (const [socket, hash] of pluginSockets) {
      if (hash === session.hash) socket.destroy();
    }
    res.setHeader("Set-Cookie", options.auth.cookie("", 0, req.headers.origin?.startsWith("https:") === true));
    res.json({ ok: true });
  });
  app.get("/api/sessions", async (req, res, next) => {
    const bot = botOf(req, res);
    if (!bot) return;
    try {
      res.json({ ids: await list(bot), botId: bot.id });
    } catch (error) {
      next(error);
    }
  });
  app.get("/api/sessions/:id/profile", async (req, res, next) => {
    const bot = botOf(req, res);
    if (!bot) return;
    if (!options.board) { res.status(503).json({ error: "Profiles are unavailable" }); return; }
    try {
      const id = parseId(req.params.id);
      const metadata = chatMetadata.get(id);
      if (!metadata || metadata.botId !== bot.id || metadata.isRoutine || metadata.isTask || !(await harness.conversation(id, context))) throw new Error("Chat not found");
      res.json({ profiles: options.board.store.profiles(bot.id), profileId: options.board.store.chatProfile(bot.id, id)?.id ?? null });
    } catch (error) { next(error); }
  });
  app.put("/api/sessions/:id/profile", async (req, res, next) => {
    const bot = botOf(req, res);
    if (!bot) return;
    if (!options.board) { res.status(503).json({ error: "Profiles are unavailable" }); return; }
    try {
      const id = parseId(req.params.id);
      const metadata = chatMetadata.get(id);
      if (!metadata || metadata.botId !== bot.id || metadata.isRoutine || metadata.isTask || !(await harness.conversation(id, context))) throw new Error("Chat not found");
      let profileId: string | null;
      try { profileId = options.board.store.setChatProfile(bot.id, id, record(req.body).profileId); }
      catch (error) { res.status(400).json({ error: message(error) }); return; }
      res.json({ profileId });
      broadcastProfiles(bot.id);
    } catch (error) { next(error); }
  });
  app.post("/api/sessions", async (req, res, next) => {
    const bot = botOf(req, res);
    if (!bot) return;
    try {
      const conversation = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
      const settings = modelSettings.effective(bot.id);
      await harness.commit(async (tx) => configure(tx, conversation.id, {
        model: modelSettings.reference(bot.id) ?? null,
        cwd: options.bots.paths(bot).workspace,
        thinkingLevel: settings.thinkingLevel,
        compaction: settings.compaction,
        extensions: settings.codeModeEnabled ? null : { remove: [codeModeExtensionFor(harness)] },
        instructions: await botInstructions(bot, options.dataDir, options.bots),
      }), context);
      const createdAt = new Date().toISOString();
      chatMetadata.ensure(conversation.id, bot.id, createdAt);
      res.status(201).json({ id: conversation.id, botId: bot.id });
      await broadcastSessions(bot);
    } catch (error) {
      next(error);
    }
  });
  app.put("/api/sessions/:id", async (req, res, next) => {
    const bot = botOf(req, res);
    if (!bot) return;
    const id = parseId(req.params.id);
    try {
      // Renaming another bot's chat is a missing chat here, so it is reported before any work starts.
      if (!(await findBotConversation(id as ConversationId, bot))) throw new Error("Chat not found");
      const title = req.body?.title;
      if (typeof title !== "string" || !title.trim() || title.trim().length > 200) {
        res.status(400).json({ error: "Chat title must be between 1 and 200 characters" });
        return;
      }
      const metadata = chatMetadata.setTitle(id, title.trim());
      res.json({ id, botId: bot.id, title: metadata.title, createdAt: metadata.createdAt });
      await broadcastSessions(bot);
    } catch (error) {
      next(error);
    }
  });
  app.put("/api/sessions/:id/pin", async (req, res, next) => {
    const bot = botOf(req, res);
    if (!bot) return;
    const id = parseId(req.params.id);
    const isPinned = record(req.body).pinned;
    if (typeof isPinned !== "boolean") {
      res.status(400).json({ error: "Pinned must be a boolean" });
      return;
    }
    try {
      const metadata = chatMetadata.get(id);
      if (!metadata || metadata.botId !== bot.id || metadata.isTask || !(await harness.conversation(id, context))) {
        throw new Error("Chat not found");
      }
      chatMetadata.setPinned(id, bot.id, isPinned);
      res.json({ id, botId: bot.id, isPinned });
      await broadcastSessions(bot);
    } catch (error) {
      next(error);
    }
  });
  app.get("/api/sessions/:id/entries", async (req, res, next) => {
    const bot = botOf(req, res);
    if (!bot) return;
    const before = req.query.before;
    if (typeof before !== "string" || !/^[1-9]\d*$/.test(before) || !Number.isSafeInteger(Number(before))) {
      res.status(400).json({ error: "A valid before entry ID is required" });
      return;
    }
    try {
      const conversation = await requireBotConversation(parseId(req.params.id), bot);
      const page = await conversation.entries({ maxEntryId: (Number(before) - 1) as EntryId }, 101, undefined, context);
      res.json({ entries: page.items.slice(0, 100).reverse(), hasMore: page.items.length > 100 || page.next !== undefined });
    } catch (error) {
      next(error);
    }
  });
  app.get("/api/sessions/:id/context", async (req, res, next) => {
    const bot = botOf(req, res);
    if (!bot) return;
    try {
      const conversation = await requireBotConversation(parseId(req.params.id), bot);
      const view = await conversation.context(context);
      const tokens = view.messages.reduce((total, message) => total + estimateTokens(message), 0);
      const effective = modelSettings.effective(bot.id);
      const contextWindow = effective.contextWindow;
      res.json({
        tokens,
        contextWindow,
        percent: contextWindow > 0 ? Math.min(100, (tokens / contextWindow) * 100) : 0,
      });
    } catch (error) {
      next(error);
    }
  });
  app.post("/api/sessions/:id/compact", async (req, res, next) => {
    const bot = botOf(req, res);
    if (!bot) return;
    try {
      const conversation = await requireBotConversation(parseId(req.params.id), bot);
      const taskId = await conversation.compact(undefined, context);
      res.status(202).json({ taskId: String(taskId) });
    } catch (error) {
      next(error);
    }
  });
  app.post("/api/sessions/:id/messages", async (req, res, next) => {
    if (options.llmConfigured === false) {
      res.status(503).json({ error: "LLM is not configured. Set LLM_BASE_URL to enable messages." });
      return;
    }
    const { content, requestId, images = [] } = req.body ?? {};
    if (typeof content !== "string" || content.length > 100000 ||
        !Array.isArray(images) || images.length > MAX_IMAGES || !images.every(validImage) ||
        (!content.trim() && images.length === 0) ||
        images.reduce((total, image: ImageAttachment) => total + Buffer.byteLength(image.data, "base64"), 0) > MAX_IMAGE_BYTES ||
        typeof requestId !== "string" || !/^[a-zA-Z0-9-]{1,100}$/.test(requestId)) {
      res.status(400).json({ error: "A message, valid images (up to 4, 5 MiB total), and valid request ID are required" });
      return;
    }
    const bot = botOf(req, res);
    if (!bot) return;
    try {
      const conversation = await requireBotConversation(parseId(req.params.id), bot);
      const metadata = chatMetadata.get(conversation.id);
      const profile = metadata && !metadata.isRoutine && !metadata.isTask ? options.board?.store.chatProfile(bot.id, conversation.id) : undefined;
      let model;
      try { model = await modelSettings.resolve(bot.id, profile?.model); }
      catch (error) { res.status(503).json({ error: message(error) }); return; }
      await conversation.configure({ model, thinkingLevel: profile?.thinkingLevel ?? modelSettings.effective(bot.id).thinkingLevel }, context);
      const input = images.length ? [...(content.trim() ? [{ type: "text" as const, text: content }] : []), ...images] : content;
      const submission = await conversation.submit({ type: "input", content: input, requestId, whenBusy: "steer" }, context);
      // A chat the user typed into may announce its finished reply; a routine's chat never does.
      // The chat can be marked a routine's between the message and its answer.
      watchForReply(bot, conversation, submission.id);
      res.status(202).json({ submissionId: submission.id });
    } catch (error) {
      next(error);
    }
  });
  app.post("/api/sessions/:id/stop", async (req, res, next) => {
    const bot = botOf(req, res);
    if (!bot) return;
    // Stopping is idempotent, so a chat this bot does not own simply has nothing to stop.
    const conversation = await findBotConversation(parseId(req.params.id), bot);
    if (!conversation) { res.json({ ok: true }); return; }
    try {
      await conversation.abort(context);
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });
  app.use("/api", (_req, res) => res.status(404).json({ error: "Not found" }));
  app.use(express.static(staticDir));
  // Every other GET is a page of the single-page app — a deep link, a refresh, or a link opened in a
  // new tab — so it is served the app shell and the client routes it.
  app.get("/*path", (_req, res) => res.sendFile(path.join(staticDir, "index.html")));
  app.use((error: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    // A chat or bot that is not there is an expected outcome, reported as 404 rather than a fault.
    if (error instanceof Error && (error.message === "Chat not found" || error.message === "Bot not found")) {
      if (res.headersSent) { next(error); return; }
      res.status(404).json({ error: error.message });
      return;
    }
    // A file the browser asked for that cannot be shown — outside the workspace, a directory, or
    // binary — carries its own status and a message meant for the user.
    if (error instanceof FileError) {
      if (res.headersSent) { next(error); return; }
      res.status(error.status).json({ error: error.message });
      return;
    }
    console.error(`Request failed (${req.method} ${req.originalUrl}):`, error);

    if (typeof error === "object" && error !== null && "type" in error && error.type === "entity.too.large") {
      res.status(413).json({ error: "Request is too large" });
      return;
    }
    res.status(500).json({ error: message(error) });
  });

  server.on("upgrade", (req, socket, head) => {
    const session = options.auth.session(req);
    if (req.url?.startsWith("/apps/")) {
      const match = pluginPath(req.url);
      const port = match?.[2] && options.plugins?.target(match[1]);
      if (!session || !req.headers.origin || !validOrigin(req.headers.host, req.headers.origin, allowedHosts) || !port) {
        socket.destroy();
        return;
      }
      pluginSockets.set(socket, session.hash);
      let expiry: ReturnType<typeof setTimeout>;
      const scheduleExpiry = () => {
        const remaining = session.expires - Date.now();
        if (remaining <= 0) socket.destroy();
        else expiry = setTimeout(scheduleExpiry, Math.min(remaining, 2_147_483_647));
      };
      scheduleExpiry();
      socket.once("close", () => { clearTimeout(expiry); pluginSockets.delete(socket); });
      stripSessionCookie(req);
      proxy.ws(req, socket, head, { target: `http://127.0.0.1:${port}` }, (error) => {
        console.error(`Plugin ${match?.[1]} WebSocket proxy failed:`, error);
        socket.destroy();
      });
      return;
    }
    if (req.url !== "/api/live" || !req.headers.origin || !validOrigin(req.headers.host, req.headers.origin, allowedHosts) || !session) {
      socket.destroy();
      return;
    }
    sockets.handleUpgrade(req, socket, head, (ws) => {
      socketSessions.set(ws, session.hash);
      let expiry: ReturnType<typeof setTimeout>;
      const scheduleExpiry = () => {
        const remaining = session.expires - Date.now();
        if (remaining <= 0) ws.close(1008, "Session expired");
        else expiry = setTimeout(scheduleExpiry, Math.min(remaining, 2_147_483_647));
      };
      scheduleExpiry();
      ws.once("close", () => { clearTimeout(expiry); socketSessions.delete(ws); });
      sockets.emit("connection", ws);
    });
  });
  sockets.on("connection", (socket) => {
    let awaitingPong = false;
    socket.on("pong", () => { awaitingPong = false; });
    const heartbeat = setInterval(() => {
      if (awaitingPong) {
        console.warn("Live WebSocket heartbeat timed out; closing connection.");
        socket.terminate();
        return;
      }
      if (socket.readyState === WebSocket.OPEN) {
        awaitingPong = true;
        socket.ping();
      }
    }, 25_000);
    heartbeat.unref();
    socket.once("close", () => clearInterval(heartbeat));
    let bot = defaultBot;
    let watch: Awaited<ReturnType<Awaited<ReturnType<typeof requireBotConversation>>["watch"]>> | undefined;
    let operations = Promise.resolve();
    const enqueue = (fn: () => Promise<void>) => {
      operations = operations.then(fn).catch((error: unknown) => {
        console.error("WebSocket operation failed:", error);
        send(socket, { type: "error", message: message(error) });
      });
    };
    enqueue(async () => {
      send(socket, { type: "bots", bots: await botList() });
      send(socket, { type: "sessions", ids: await list(bot), botId: bot.id });
    });
    socket.on("message", (data) => enqueue(async () => {
      const command: unknown = JSON.parse(data.toString());
      if (typeof command !== "object" || command === null || !("open" in command) || typeof command.open !== "number") {
        throw new Error("Invalid live subscription");
      }
      // A client may follow its selected bot across, so the subscription carries both.
      const nextBot = "botId" in command && command.botId !== undefined ? resolveBot(command.botId as number | string) ?? bot : bot;
      // `open: 0` means "stop watching and follow this bot": a brand-new bot has no chats to open,
      // and the sessions event that follows tells the client what to select.
      if (command.open === 0) {
        if (watch) await watch.stop();
        watch = undefined;
        bot = nextBot;
        send(socket, { type: "sessions", ids: await list(nextBot), botId: nextBot.id });
        return;
      }
      const id = parseId(String(command.open));
      const conversation = await requireBotConversation(id, nextBot);
      if (watch) await watch.stop();
      bot = nextBot;
      const next = await conversation.watch(context, { min: 100, max: 200 });
      if (socket.readyState !== WebSocket.OPEN) {
        await next.stop();
        return;
      }
      watch = next;
      send(socket, { type: "view", id, botId: bot.id, view: next.value });
      next.start(async (call) => {
        if (watch !== next) return;
        if (call.kind === "failed") {
          console.error("Conversation watch failed:", call.error);
          send(socket, { type: "error", message: "Conversation updates failed; reconnecting may help." });
        } else {
          send(socket, { type: "view", id, botId: bot.id, view: call.value });
        }
      });
    }));
    socket.on("close", () => enqueue(async () => { if (watch) await watch.stop(); }));
    socket.on("error", (error) => console.error("WebSocket failed:", error));
  });
  /**
   * Announces the latest answered user submission once the entire conversation is idle. Several
   * messages can steer the same run, and a submission can settle before after-run work completes.
   */
  const announced = new Set<string>();
  const latestSubmission = new Map<ConversationId, import("@earendil-works/pi-durable").SubmissionId>();
  const watchForReply = (bot: Bot, conversation: Awaited<ReturnType<typeof requireBotConversation>>, submissionId: import("@earendil-works/pi-durable").SubmissionId) => {
    const conversationId = conversation.id;
    const key = `${conversationId}:${submissionId}`;
    if (announced.has(key)) return;
    announced.add(key);
    latestSubmission.set(conversationId, submissionId);
    // The wait is fire-and-forget: a failure here must never fail the user's message.
    void (async () => {
      try {
        const handle = await harness.submission(submissionId, context);
        if (!handle) return;
        const settled = await handle.wait(context);
        if (settled.status !== "done" || settled.answer === undefined) return;
        await conversation.waitForIdle(context);
        if (latestSubmission.get(conversationId) !== submissionId) return;
        // A routine chat stays quiet, even when a message was submitted through this endpoint.
        const metadata = chatMetadata.get(conversationId);
        if (!metadata || metadata.botId !== bot.id || metadata.isRoutine) return;
        const entry = await harness.commit((tx) => tx.entry(settled.answer), context);
        if (latestSubmission.get(conversationId) !== submissionId) return;
        const event: ServerEvent = { type: "reply-ready", id: conversationId, botId: bot.id, body: replyText(entry) };
        let sent = false;
        for (const socket of sockets.clients) {
          if (socket.readyState === WebSocket.OPEN) { send(socket, event); sent = true; }
        }
        if (!sent) console.warn(`A reply in chat ${conversationId} finished with no browser connected to notify.`);
      } catch (error) {
        console.error("Reply notification watch failed:", error);
      }
    })();
  };
  if (options.routines && options.onRoutineRun) options.routines.setOnRun(options.onRoutineRun);
  return {
    app,
    server,
    sockets,
    pluginSockets,
    broadcastBots,
    broadcastSessions,
    broadcastStartupFailure,
    chatMetadata,
    closeChatMetadata: () => {
      timezoneSettings.close();
      chatMetadata.close();
    },
    closeNotificationSettings: () => notificationSettings.close(),
    closeTimezoneSettings: () => timezoneSettings.close(),
  };
}