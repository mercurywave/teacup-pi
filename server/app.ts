import { createServer } from "node:http";
import path from "node:path";
import express from "express";
import { WebSocket, WebSocketServer } from "ws";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { ConversationId, Cursor, EntryId, Harness } from "@earendil-works/pi-durable";
import type { ServerEvent } from "../shared/protocol.js";

function message(error: unknown): string {
  return error instanceof Error ? error.message : "Unexpected server error";
}

function parseId(value: string): ConversationId {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("Invalid chat ID");
  return Number(value) as ConversationId;
}

function validOrigin(host: string | undefined, origin: string | undefined): boolean {
  if (!host) return false;
  try {
    const hostname = new URL(`http://${host}`).hostname;
    if (!["localhost", "127.0.0.1", "[::1]"].includes(hostname)) return false;
    if (!origin) return true;
    const url = new URL(origin);
    return ["http:", "https:"].includes(url.protocol) && url.host === host;
  } catch {
    return false;
  }
}

export function createApp(harness: Harness, staticDir: string, options: { llmConfigured?: boolean } = {}) {
  const app = express();
  const server = createServer(app);
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  const send = (socket: WebSocket, event: ServerEvent) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(event));
  };
  const list = async () => {
    const ids: number[] = [];
    let cursor: Cursor | undefined;
    do {
      const page = await harness.commit((tx) => tx.scanConversations({}, 100, cursor), context);
      ids.push(...page.items.filter((item) => !item.owner && !item.parent).map((item) => item.id));
      cursor = page.next;
    } while (cursor);
    return ids.reverse();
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

  app.use((req, res, next) => {
    if (!validOrigin(req.headers.host, req.headers.origin)) {
      res.status(403).json({ error: "Access is restricted to localhost and same-origin requests" });
      return;
    }
    next();
  });
  app.use(express.json({ limit: "1mb" }));
  app.get("/api/health", (_req, res) => res.json({ ok: true, llmConfigured: options.llmConfigured ?? true }));
  app.get("/api/sessions", async (_req, res) => res.json({ ids: await list() }));
  app.post("/api/sessions", async (_req, res) => {
    const conversation = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
    await broadcastSessions();
    res.status(201).json({ id: conversation.id });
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
    const { content, requestId } = req.body ?? {};
    if (typeof content !== "string" || !content.trim() || content.length > 100000 ||
        typeof requestId !== "string" || !/^[a-zA-Z0-9-]{1,100}$/.test(requestId)) {
      res.status(400).json({ error: "A message and valid request ID are required" });
      return;
    }
    const conversation = await requireConversation(parseId(req.params.id));
    const submission = await conversation.submit({ type: "input", content, requestId, whenBusy: "followUp" }, context);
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
    res.status(500).json({ error: message(error) });
  });

  server.on("upgrade", (req, socket, head) => {
    if (req.url !== "/api/live" || !req.headers.origin || !validOrigin(req.headers.host, req.headers.origin)) {
      socket.destroy();
      return;
    }
    sockets.handleUpgrade(req, socket, head, (ws) => sockets.emit("connection", ws));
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
  return { app, server, sockets };
}
