import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import { chmod, unlink } from "node:fs/promises";
import { boardControlAddress } from "./board-control-client.js";
import { BoardManager } from "./board.js";
import { BotStore } from "./bots.js";

async function removeStaleSocket(address: string): Promise<void> {
  if (process.platform === "win32") return;
  const active = await new Promise<boolean>((resolve, reject) => {
    const socket = connect(address);
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ECONNREFUSED") resolve(false);
      else reject(error);
    });
  });
  if (active) throw new Error("A board supervisor is already listening");
  try { await unlink(address); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Expected an object");
  return value as Record<string, unknown>;
}

export async function openBoardControl(dataDir: string, manager: BoardManager, bots: BotStore): Promise<Server> {
  const address = boardControlAddress(dataDir);
  await removeStaleSocket(address);
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== "POST" || req.url !== "/") throw new Error("Invalid control request");
      let body = "";
      for await (const chunk of req) {
        body += String(chunk);
        if (body.length > 8 * 1024 * 1024) throw new Error("Control request too large");
      }
      const input = object(JSON.parse(body));
      if (typeof input.botId !== "number" || !Number.isSafeInteger(input.botId) || !bots.get(input.botId)) throw new Error("Bot not found");
      const botId = input.botId;
      const id = typeof input.id === "string" ? input.id : "";
      let result: unknown;
      switch (input.action) {
        case "list": result = { tasks: manager.store.list(botId) }; break;
        case "get": result = manager.store.get(botId, id); break;
        case "create":
          result = manager.store.create(botId, input);
          manager.kick();
          break;
        case "update":
          result = manager.store.update(botId, id, object(input.patch));
          manager.kick();
          break;
        case "move":
          result = manager.store.update(botId, id, { status: input.status });
          manager.kick();
          break;
        case "comment": result = manager.store.comment(botId, id, input.body, "agent"); break;
        case "delete": manager.store.delete(botId, id); result = { ok: true }; break;
        case "resume": result = manager.resume(botId, id); break;
        case "stop": result = await manager.stop(botId, id); break;
        case "transfer": {
          if (typeof input.botName !== "string" || !input.botName.trim()) throw new Error("Bot name is required");
          const target = bots.resolveName(input.botName);
          if (!target) throw new Error(`Bot not found: ${input.botName.trim()}`);
          result = manager.store.transfer(botId, id, target.id);
          manager.kick();
          break;
        }
        case "instructions":
          result = { instructions: input.instructions === undefined
            ? manager.store.instructions(botId)
            : manager.store.setInstructions(botId, input.instructions) };
          break;
        default: throw new Error("Unknown board action");
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(result));
    } catch (error) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(address, () => { server.off("error", reject); resolve(); });
  });
  if (process.platform !== "win32") await chmod(address, 0o600);
  return server;
}

export async function closeBoardControl(server: Server, dataDir: string): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  if (process.platform !== "win32") {
    try { await unlink(boardControlAddress(dataDir)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
}
