import { createServer, request, type Server } from "node:http";
import { connect } from "node:net";
import { chmod, unlink } from "node:fs/promises";
import { controlAddress, PluginManager } from "./plugins.js";

async function removeStaleSocket(address: string): Promise<void> {
  if (process.platform === "win32") return;
  const active = await new Promise<boolean>((resolve, reject) => {
    const socket = connect(address);
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") resolve(false);
      else if (error.code === "ECONNREFUSED") resolve(false);
      else reject(error);
    });
  });
  if (active) throw new Error("A plugin supervisor is already listening");
  try { await unlink(address); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

export async function openPluginControl(dataDir: string, manager: PluginManager): Promise<Server> {
  const address = controlAddress(dataDir);
  await removeStaleSocket(address);
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== "POST" || req.url !== "/") throw new Error("Invalid control request");
      let body = "";
      for await (const chunk of req) {
        body += String(chunk);
        if (body.length > 4096) throw new Error("Control request too large");
      }
      const input: unknown = JSON.parse(body);
      if (typeof input !== "object" || input === null || !("action" in input)) throw new Error("Invalid control request");
      const action = input.action;
      const id = "id" in input && typeof input.id === "string" ? input.id : "";
      let result: unknown;
      if (action === "list") result = { plugins: manager.list(), error: manager.registryError };
      else if (action === "logs") result = { logs: manager.logs(id) };
      else if (action === "reload") { await manager.reload(); result = { plugins: manager.list() }; }
      else if (action === "start" || action === "stop" || action === "restart") {
        await manager.command(action, id);
        result = { plugins: manager.list() };
      } else throw new Error("Unknown control action");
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

export async function closePluginControl(server: Server, dataDir: string): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  if (process.platform !== "win32") {
    try { await unlink(controlAddress(dataDir)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
}

export async function pluginControlRequest(dataDir: string, action: string, id?: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: controlAddress(dataDir), path: "/", method: "POST" }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { body += chunk; });
      res.on("end", () => {
        try {
          const result: unknown = JSON.parse(body);
          if (res.statusCode !== 200) {
            reject(new Error(typeof result === "object" && result !== null && "error" in result ? String(result.error) : "Control request failed"));
          } else resolve(result);
        } catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    req.end(JSON.stringify({ action, id }));
  });
}
