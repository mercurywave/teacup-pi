import { createServer } from "node:http";
import { isIP } from "node:net";
import type { Duplex } from "node:stream";
import path from "node:path";
import express from "express";
import httpProxy from "http-proxy";
import { WebSocket, WebSocketServer } from "ws";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { ConversationId, Cursor, EntryId, Harness } from "@earendil-works/pi-durable";
import { IMAGE_TYPES, MAX_IMAGE_BYTES, MAX_IMAGES, type ChatSummary, type ImageAttachment, type ServerEvent } from "../shared/protocol.js";
import { Auth } from "./auth.js";
import { MAX_SOUL_LENGTH, readSoul, writeSoul } from "./soul.js";
import type { PluginManager } from "./plugins.js";
import type { RoutineManager } from "./routines.js";
import { ChatMetadataStore } from "./chat-metadata.js";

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
  switch (image.mimeType) {
    case "image/jpeg": return bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));
    case "image/png": return bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    case "image/gif": return ["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii"));
    case "image/webp": return bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP";
    default: return false;
  }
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
  allowedHosts?: string[];
  llmConfigured?: boolean;
  plugins?: PluginManager;
  routines?: RoutineManager;
  onRoutineRun?: () => void;
  getStartupFailure?: () => Promise<string | null>;
  retryStartup?: () => void | Promise<void>;
}) {
  const app = express();
  const server = createServer(app);
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  const socketSessions = new Map<WebSocket, string>();
  const pluginSockets = new Map<Duplex, string>();
  const proxy = httpProxy.createProxyServer({});
  const allowedHosts = options.allowedHosts ?? [];
  const chatMetadata = new ChatMetadataStore(options.dataDir);
  const send = (socket: WebSocket, event: ServerEvent) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(event));
  };
  const list = async (): Promise<ChatSummary[]> => {
    const ids: number[] = [];
    let cursor: Cursor | undefined;
    do {
      const page = await harness.commit((tx) => tx.scanConversations({}, 100, cursor), context);
      ids.push(...page.items.filter((item) => !item.owner && !item.parent).map((item) => item.id));
      cursor = page.next;
    } while (cursor);
    return ids.reverse().map((id) => {
      const metadata = chatMetadata.ensure(id);
      return { id, createdAt: metadata.createdAt, title: metadata.title, isRoutine: metadata.isRoutine };
    });
  };
  const requireConversation = async (id: ConversationId) => {
    const conversation = await harness.conversation(id, context);
    if (!conversation) throw new Error("Chat not found");
    return conversation;
  };
  const broadcastSessions = async () => {
    const event: ServerEvent = { type: "sessions", ids: await list() };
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
  app.use("/api", (req, res, next) => {
    if (!options.auth.session(req)) {
      res.status(401).json({ error: "Pair this browser to continue." });
      return;
    }
    next();
  });
  app.get("/api/auth/session", (_req, res) => res.json({ ok: true }));
  app.get("/api/plugins", (_req, res) => res.json({
    plugins: options.plugins?.list() ?? [],
    error: options.plugins?.registryError,
  }));
  app.get("/api/startup-failure", async (_req, res) => {
    const failure = await (options.getStartupFailure?.() ?? Promise.resolve(null));
    res.json({ failure });
  });
  app.post("/api/startup-failure/retry", async (_req, res) => {
    if (options.llmConfigured === false) {
      res.status(503).json({ error: "LLM is not configured. Set LLM_BASE_URL and LLM_MODEL to enable retry." });
      return;
    }
    res.json({ accepted: true });
    void options.retryStartup?.();
  });
  app.get("/api/soul", async (_req, res) => res.json({ content: await readSoul(options.dataDir) }));
  app.put("/api/soul", async (req, res) => {
    const content: unknown = req.body?.content;
    if (typeof content !== "string" || content.length > MAX_SOUL_LENGTH) {
      res.status(400).json({ error: `Soul must be text no longer than ${MAX_SOUL_LENGTH} characters` });
      return;
    }
    await writeSoul(options.dataDir, content);
    res.json({ content });
  });
  app.get("/api/routines", (_req, res) => res.json({ routines: options.routines?.list() ?? [] }));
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
    res.json({ ok: true });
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
  app.get("/api/sessions", async (_req, res) => res.json({ ids: await list() }));
  app.post("/api/sessions", async (_req, res) => {
    const conversation = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
    const createdAt = new Date().toISOString();
    chatMetadata.ensure(conversation.id, createdAt);
    await broadcastSessions();
    res.status(201).json({ id: conversation.id });
  });
  app.put("/api/sessions/:id", async (req, res) => {
    const id = parseId(req.params.id);
    await requireConversation(id as ConversationId);
    const title = req.body?.title;
    if (typeof title !== "string" || !title.trim() || title.trim().length > 200) {
      res.status(400).json({ error: "Chat title must be between 1 and 200 characters" });
      return;
    }
    const metadata = chatMetadata.setTitle(id, title.trim());
    await broadcastSessions();
    res.json({ id, title: metadata.title, createdAt: metadata.createdAt });
  });
  app.get("/api/sessions/:id/entries", async (req, res) => {
    const conversation = await requireConversation(parseId(req.params.id));
    const before = req.query.before;
    if (typeof before !== "string" || !/^[1-9]\d*$/.test(before) || !Number.isSafeInteger(Number(before))) {
      res.status(400).json({ error: "A valid before entry ID is required" });
      return;
    }
    const page = await conversation.entries({ maxEntryId: (Number(before) - 1) as EntryId }, 101, undefined, context);
    res.json({ entries: page.items.slice(0, 100).reverse(), hasMore: page.items.length > 100 || page.next !== undefined });
  });
  app.post("/api/sessions/:id/messages", async (req, res) => {
    if (options.llmConfigured === false) {
      res.status(503).json({ error: "LLM is not configured. Set LLM_BASE_URL and LLM_MODEL to enable messages." });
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
    const conversation = await requireConversation(parseId(req.params.id));
    const input = images.length ? [...(content.trim() ? [{ type: "text" as const, text: content }] : []), ...images] : content;
    const submission = await conversation.submit({ type: "input", content: input, requestId, whenBusy: "steer" }, context);
    res.status(202).json({ submissionId: submission.id });
  });
  app.post("/api/sessions/:id/stop", async (req, res) => {
    const conversation = await requireConversation(parseId(req.params.id));
    await conversation.abort(context);
    res.json({ ok: true });
  });
  app.use("/api", (_req, res) => res.status(404).json({ error: "Not found" }));
  app.use(express.static(staticDir));
  app.get("/", (_req, res) => res.sendFile(path.join(staticDir, "index.html")));
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error("Request failed:", error);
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
    let watch: Awaited<ReturnType<Awaited<ReturnType<typeof requireConversation>>["watch"]>> | undefined;
    let operations = Promise.resolve();
    const enqueue = (fn: () => Promise<void>) => {
      operations = operations.then(fn).catch((error: unknown) => {
        console.error("WebSocket operation failed:", error);
        send(socket, { type: "error", message: message(error) });
      });
    };
    enqueue(async () => send(socket, { type: "sessions", ids: await list() }));
    socket.on("message", (data) => enqueue(async () => {
      const command: unknown = JSON.parse(data.toString());
      if (typeof command !== "object" || command === null || !("open" in command) || typeof command.open !== "number") {
        throw new Error("Invalid live subscription");
      }
      const id = parseId(String(command.open));
      if (watch) await watch.stop();
      const conversation = await requireConversation(id);
      const next = await conversation.watch(context, { min: 100, max: 200 });
      if (socket.readyState !== WebSocket.OPEN) {
        await next.stop();
        return;
      }
      watch = next;
      send(socket, { type: "view", id, view: next.value });
      next.start(async (call) => {
        if (watch !== next) return;
        if (call.kind === "failed") {
          console.error("Conversation watch failed:", call.error);
          send(socket, { type: "error", message: "Conversation updates failed; reconnecting may help." });
        } else {
          send(socket, { type: "view", id, view: call.value });
        }
      });
    }));
    socket.on("close", () => enqueue(async () => { if (watch) await watch.stop(); }));
    socket.on("error", (error) => console.error("WebSocket failed:", error));
  });
  if (options.routines && options.onRoutineRun) options.routines.setOnRun(options.onRoutineRun);
  return { app, server, sockets, pluginSockets, broadcastSessions, broadcastStartupFailure, closeChatMetadata: () => chatMetadata.close() };
}
