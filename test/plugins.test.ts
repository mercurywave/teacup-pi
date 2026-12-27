import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { test } from "node:test";
import WebSocket from "ws";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createApp } from "../server/app.js";
import { Auth } from "../server/auth.js";
import { BotStore } from "../server/bots.js";
import { readConfig } from "../server/config.js";
import { openDefaultHarness } from "./helpers.js";
import { closePluginControl, openPluginControl, pluginControlRequest } from "../server/plugin-control.js";
import { PluginManager, readPlugins } from "../server/plugins.js";

const exec = promisify(execFile);
const require = createRequire(import.meta.url);

async function unusedPort(): Promise<number> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

async function waitFor(fn: () => boolean | Promise<boolean>, timeout = 10000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!await fn()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for plugin");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test("validates the registry and keeps applied apps on invalid reload", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-plugin-validation-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const workspace = path.join(dataDir, "workspace");
  await mkdir(workspace, { recursive: true });
  const file = path.join(dataDir, "plugins.json");
  const plugin = { id: "my-app", name: "My App", port: 4101, cwd: ".", command: [process.execPath, "-e", "setInterval(() => {}, 1000)"] };
  const registry = (plugins: unknown[]) => writeFile(file, JSON.stringify({ plugins }));
  assert.deepEqual(await readPlugins(dataDir, 3000), []);
  await registry([plugin, { ...plugin }]);
  await assert.rejects(readPlugins(dataDir, 3000), /duplicate id/);
  await registry([plugin, { ...plugin, id: "other" }]);
  await assert.rejects(readPlugins(dataDir, 3000), /port/);
  await registry([{ ...plugin, cwd: "../outside" }]);
  await assert.rejects(readPlugins(dataDir, 3000), /inside the workspace/);
  await registry([{ ...plugin, command: "node server.js" }]);
  await assert.rejects(readPlugins(dataDir, 3000), /array/);
  await registry([{ ...plugin, commands: [{ id: "build", name: "Build", command: [process.execPath, "-e", "process.exit(0)"] }] }]);
  const withCommands = await readPlugins(dataDir, 3000);
  assert.deepEqual(withCommands[0].commands?.map(({ id, name }) => ({ id, name })),
    [{ id: "build", name: "Build" }]);
  // An app may name the bot it belongs to; the slug must resolve. The store is closed before the
  // temp directory is removed so its file handle does not block cleanup on Windows.
  const botStore = new BotStore(dataDir);
  await registry([{ ...plugin, bot: "no-such-bot" }]);
  await assert.rejects(readPlugins(dataDir, 3000, botStore), /unknown bot/);
  await registry([{ ...plugin, bot: 7 }]);
  await assert.rejects(readPlugins(dataDir, 3000, botStore), /bot must be a bot slug/);
  botStore.close();
  await registry([plugin]);
  const manager = new PluginManager(dataDir, 3000);
  t.after(() => manager.shutdown());
  await manager.reload();
  await waitFor(() => manager.list()[0]?.status === "running");
  await writeFile(file, "{");
  await assert.rejects(manager.reload(), /Invalid/);
  assert.equal(manager.list()[0].status, "running");
  assert.match(manager.registryError ?? "", /Invalid/);
  await registry([]);
  await manager.reload();
  assert.deepEqual(manager.list(), []);
  assert.equal(manager.registryError, undefined);
});

test("supervises apps and proxies authenticated HTTP and WebSockets", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-plugin-integration-"));
  const { harness, bots, close } = await openDefaultHarness(readConfig({ DATA_DIR: dataDir }));
  const auth = new Auth(dataDir);
  const port = await unusedPort();
  const manager = new PluginManager(dataDir, 3000, bots);
  const control = await openPluginControl(dataDir, manager);
  const app = createApp(harness, dataDir, { auth, dataDir, bots, plugins: manager });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const address = app.server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    for (const socket of app.pluginSockets.keys()) socket.destroy();
    for (const socket of app.sockets.clients) socket.terminate();
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
    await closePluginControl(control, dataDir);
    await manager.shutdown();
    await harness.close(BACKGROUND_CONTEXT);
    app.closeChatMetadata();
    app.closeNotificationSettings();
    close();
    await rm(dataDir, { recursive: true, force: true });
  });
  // A bot-bound app's code lives in the bot's private workspace; a global app's lives in the
  // shared workspace.
  const workspace = path.join(dataDir, "workspace");
  const botWorkspace = path.join(bots.paths(bots.getBySlug("bot")!).directory, "workspace");
  await writeFile(path.join(botWorkspace, "plugin.cjs"), `
const http = require("node:http");
const { WebSocketServer } = require(${JSON.stringify(require.resolve("ws"))});
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", chunk => body += chunk);
  req.on("end", () => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ url: req.url, body, cookie: req.headers.cookie, pid: process.pid, base: process.env.TEACUP_APP_BASE_PATH, botId: process.env.TEACUP_GIT_BOT_ID, cwd: process.cwd() })); });
});
const ws = new WebSocketServer({ server });
ws.on("connection", (socket, req) => socket.send(JSON.stringify({ url: req.url, cookie: req.headers.cookie })));
server.listen(Number(process.env.PORT), process.env.HOST, () => console.log("ready"));
`);
  const plugin = {
    id: "my-app",
    name: "My App",
    port,
    cwd: ".",
    command: [process.execPath, "plugin.cjs"],
    bot: "bot",
    commands: [{ id: "build", name: "Build", command: [process.execPath, "-e", "require('node:fs').writeFileSync('build-result.txt', 'ok')"] }],
  };
  await writeFile(path.join(dataDir, "plugins.json"), JSON.stringify({ plugins: [plugin] }));
  const cli = (args: string[]) => exec(process.execPath, ["--import", "tsx", "server/plugin-cli.ts", ...args], {
    cwd: process.cwd(), env: { ...process.env, DATA_DIR: dataDir, PORT: "3000" },
  });
  assert.match((await cli(["lint"])).stdout, /Registry valid: 1/);
  await cli(["reload"]);
  await waitFor(() => manager.logs("my-app").includes("ready"));
  assert.match((await cli(["status"])).stdout, /my-app/);
  assert.equal((await fetch(`${base}/api/plugins`)).status, 401);
  assert.equal((await fetch(`${base}/apps/my-app/`)).status, 401);
  const { code } = JSON.parse(await readFile(path.join(dataDir, "config", "auth.json"), "utf8")) as { code: string };
  const pair = await fetch(`${base}/api/auth/pair`, {
    method: "POST", headers: { Origin: base, "Content-Type": "application/json" }, body: JSON.stringify({ code }),
  });
  const cookie = pair.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie);
  const headers = { Cookie: `${cookie}; app_cookie=ok`, Origin: base, "Content-Type": "application/json" };
  // The bot binding reaches the API, and the app runs from the bot's private workspace.
  const listed = await (await fetch(`${base}/api/plugins`, { headers })).json() as { plugins: Array<{ id: string; bot?: string }> };
  assert.equal(listed.plugins[0].bot, "bot");
  const listedWithCommands = await (await fetch(`${base}/api/plugins`, { headers })).json() as { plugins: Array<{ commands?: Array<{ id: string; name: string }> }> };
  assert.deepEqual(listedWithCommands.plugins[0].commands, [{ id: "build", name: "Build" }]);
  const commandResult = await fetch(`${base}/api/plugins/my-app/commands/build/run`, { method: "POST", headers });
  assert.equal(commandResult.status, 200);
  assert.equal(await readFile(path.join(botWorkspace, "build-result.txt"), "utf8"), "ok");
  const proxied = await (await fetch(`${base}/apps/my-app/`, { headers })).json() as { cwd: string };
  assert.equal(path.resolve(proxied.cwd), path.resolve(botWorkspace));
  const redirect = await fetch(`${base}/apps/my-app?x=1`, { headers, redirect: "manual" });
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get("location"), "/apps/my-app/?x=1");
  const response = await fetch(`${base}/apps/my-app/api?x=1`, { method: "POST", headers, body: JSON.stringify({ hello: true }) });
  assert.equal(response.status, 200);
  const result = await response.json() as { url: string; body: string; cookie: string; pid: number; base: string; botId: string; cwd: string };
  assert.equal(result.url, "/apps/my-app/api?x=1");
  assert.equal(result.body, '{"hello":true}');
  assert.equal(result.cookie, "app_cookie=ok");
  assert.equal(result.base, "/apps/my-app/");
  assert.equal(result.botId, String(bots.getBySlug("bot")!.id));
  assert.equal(path.resolve(result.cwd), path.resolve(botWorkspace));
  assert.equal((await fetch(`${base}/apps/missing/`, { headers })).status, 404);
  assert.equal((await fetch(`${base}/apps/my-app/`, { method: "POST", headers: { Cookie: cookie, Origin: "http://evil.example" } })).status, 403);

  const denied = new WebSocket(`ws://127.0.0.1:${address.port}/apps/my-app/ws`, { headers: { Origin: base } });
  await once(denied, "error");
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}/apps/my-app/ws`, { headers });
  const [message] = await once(socket, "message");
  assert.deepEqual(JSON.parse(String(message)), { url: "/apps/my-app/ws", cookie: "app_cookie=ok" });
  const closed = once(socket, "close");
  socket.close();
  await closed;
  const restarted = await fetch(`${base}/api/plugins/my-app/restart`, { method: "POST", headers });
  assert.equal(restarted.status, 200);
  const restartedStatus = (await restarted.json() as { plugins: Array<{ status: string }> }).plugins[0].status;
  assert.ok(restartedStatus === "starting" || restartedStatus === "running");
  assert.equal((await fetch(`${base}/api/auth/logout`, { method: "POST", headers })).status, 200);

  await pluginControlRequest(dataDir, "restart", "my-app");
  await waitFor(() => manager.list()[0]?.status === "running");
  await cli(["stop", "my-app"]);
  assert.equal(manager.list()[0].status, "stopped");
  await cli(["reload"]);
  assert.equal(manager.list()[0].status, "stopped");
  await cli(["start", "my-app"]);
  await waitFor(() => manager.list()[0]?.status === "running");
  await cli(["stop", "my-app"]);
});

test("starts registered apps after workspace setup and stops them with the parent", { timeout: 30000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-plugin-startup-"));
  // startup.js and hosted apps both resolve against the shared workspace.
  const workspace = path.join(dataDir, "workspace");
  await mkdir(workspace, { recursive: true });
  const port = await unusedPort();
  await writeFile(path.join(workspace, "startup.js"), `setTimeout(() => require("node:fs").writeFileSync("setup-done", ""), 250);`);
  await writeFile(path.join(workspace, "plugin.cjs"), `
const fs = require("node:fs");
if (!fs.existsSync("setup-done")) process.exit(5);
fs.writeFileSync("plugin-pid", String(process.pid));
setInterval(() => {}, 1000);
`);
  await writeFile(path.join(dataDir, "plugins.json"), JSON.stringify({
    plugins: [{ id: "startup-app", name: "Startup app", port: 4101, cwd: ".", command: [process.execPath, "plugin.cjs"] }],
  }));

  const entry = new URL("../server/index.ts", import.meta.url).href;
  const parent = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
    `process.on("message", () => { process.emit("SIGTERM"); process.disconnect(); }); await import(${JSON.stringify(entry)});`], {
    env: { ...process.env, DATA_DIR: dataDir, PORT: String(port), HOST: "127.0.0.1", LLM_BASE_URL: "", LLM_MODEL: "" },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let output = "";
  parent.stdout?.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  parent.stderr?.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  const exit = new Promise<void>((resolve) => parent.once("close", () => resolve()));
  let pid: number | undefined;
  t.after(async () => {
    if (parent.exitCode === null && parent.signalCode === null) {
      parent.send("shutdown");
      await exit;
    }
    if (pid) {
      try { process.kill(pid, 0); assert.fail(`Plugin ${pid} still running`); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
    await rm(dataDir, { recursive: true, force: true });
  });
  await waitFor(async () => {
    if (parent.exitCode !== null || parent.signalCode !== null) throw new Error(`Teacup exited early: ${output}`);
    try { pid = Number(await readFile(path.join(workspace, "plugin-pid"), "utf8")); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  }, 20000);
  const status = await pluginControlRequest(dataDir, "list") as { plugins: Array<{ id: string; status: string }> };
  assert.equal(status.plugins[0].id, "startup-app");
  assert.equal(status.plugins[0].status, "running");
  parent.send("shutdown");
  await exit;
  assert.equal(parent.exitCode, 0, output);
});

test("cleans up a process group when its leader exits", { skip: process.platform === "win32" }, async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-plugin-group-"));
  await mkdir(path.join(dataDir, "workspace"), { recursive: true });
  const script = `const {spawn}=require("node:child_process"); const child=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"inherit"}); child.on("spawn",()=>process.exit(0));`;
  await writeFile(path.join(dataDir, "plugins.json"), JSON.stringify({
    plugins: [{ id: "group", name: "Group", port: 4101, cwd: ".", command: [process.execPath, "-e", script] }],
  }));
  const manager = new PluginManager(dataDir, 3000);
  t.after(async () => { await manager.shutdown(); await rm(dataDir, { recursive: true, force: true }); });
  await manager.reload();
  await waitFor(() => manager.list()[0]?.status === "failed");
  assert.match(manager.list()[0].detail ?? "", /code 0/);
});
