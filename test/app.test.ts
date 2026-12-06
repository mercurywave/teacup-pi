import assert from "node:assert/strict";
import { createServer, get, type Server } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { test } from "node:test";
import WebSocket from "ws";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { createApp } from "../server/app.js";
import { Auth } from "../server/auth.js";
import { readConfig } from "../server/config.js";
import { openHarness } from "../server/harness.js";
import { ChatMetadataStore } from "../server/chat-metadata.js";
import type { ServerEvent } from "../shared/protocol.js";

async function listen(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test server address");
  return address.port;
}

async function waitFor(predicate: () => boolean, description: string) {
  const deadline = Date.now() + 15000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function pair(base: string, dataDir: string): Promise<string> {
  const { code } = JSON.parse(await readFile(path.join(dataDir, "config", "auth.json"), "utf8")) as { code: string };
  const response = await fetch(`${base}/api/auth/pair`, {
    method: "POST",
    headers: { Origin: base, "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
  });
  assert.equal(response.status, 200);
  const cookie = response.headers.get("set-cookie");
  assert.ok(cookie);
  return cookie.split(";")[0];
}

test("validates model configuration", () => {
  const unconfigured = readConfig({});
  assert.equal(unconfigured.baseUrl, "");
  assert.equal(unconfigured.model, "");
  assert.throws(() => readConfig({ LLM_BASE_URL: "http://localhost/v1" }), /must be set together/);
  assert.throws(() => readConfig({ LLM_BASE_URL: "file:///tmp", LLM_MODEL: "test" }), /HTTP/);
  assert.throws(() => readConfig({ LLM_BASE_URL: "http://localhost/v1", LLM_MODEL: "test", LLM_MAX_TOKENS: "99999" }), /smaller/);
  assert.equal(readConfig({ LLM_BASE_URL: "http://localhost/v1/", LLM_MODEL: "test" }).baseUrl, "http://localhost/v1");
});

test("starts the UI and chat storage without model configuration", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-unconfigured-"));
  const config = readConfig({ DATA_DIR: dataDir });
  const harness = await openHarness(config);
  const app = createApp(harness, dataDir, { auth: new Auth(dataDir), dataDir, llmConfigured: false });
  const port = await listen(app.server);
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
    await harness.close(BACKGROUND_CONTEXT);
    app.closeChatMetadata();
    await rm(dataDir, { recursive: true, force: true });
  });

  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, llmConfigured: false });
  const cookie = await pair(base, dataDir);
  const created = await fetch(`${base}/api/sessions`, { method: "POST", headers: { Origin: base, Cookie: cookie } });
  assert.equal(created.status, 201);
  const { id } = await created.json() as { id: number };
  const renamed = await fetch(`${base}/api/sessions/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Origin: base, Cookie: cookie },
    body: JSON.stringify({ title: "Project planning" }),
  });
  assert.equal(renamed.status, 200);
  assert.equal((await renamed.json() as { title: string }).title, "Project planning");
  const sessions = await fetch(`${base}/api/sessions`, { headers: { Origin: base, Cookie: cookie } });
  const listed = await sessions.json() as { ids: Array<{ id: number; title: string; createdAt: string; isRoutine: boolean }> };
  const chat = listed.ids.find((item) => item.id === id);
  assert.equal(chat?.title, "Project planning");
  assert.equal(typeof chat?.createdAt, "string");
  assert.equal(chat?.isRoutine, false);

  const metadataStore = new ChatMetadataStore(dataDir);
  metadataStore.markRoutine(id);
  const routineSessions = await fetch(`${base}/api/sessions`, { headers: { Origin: base, Cookie: cookie } });
  const routineListed = await routineSessions.json() as { ids: Array<{ id: number; isRoutine: boolean }> };
  assert.equal(routineListed.ids.find((item) => item.id === id)?.isRoutine, true);
  metadataStore.close();
  const message = await fetch(`${base}/api/sessions/${id}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base, Cookie: cookie },
    body: JSON.stringify({ content: "Hello", requestId: "unconfigured-1" }),
  });
  assert.equal(message.status, 503);
  assert.match((await message.json() as { error: string }).error, /LLM is not configured/);
});

test("pairs once, protects HTTP and WebSockets, and persists and revokes sessions", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-auth-"));
  const harness = await openHarness(readConfig({ DATA_DIR: dataDir }));
  const auth = new Auth(dataDir);
  const app = createApp(harness, dataDir, { auth, dataDir, allowedHosts: ["teacup.example"] });
  const port = await listen(app.server);
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    for (const socket of app.sockets.clients) socket.terminate();
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
    await harness.close(BACKGROUND_CONTEXT);
    app.closeChatMetadata();
    await rm(dataDir, { recursive: true, force: true });
  });
  assert.equal((await fetch(`${base}/api/sessions`)).status, 401);
  const rejectSocket = (headers: Record<string, string>) => new Promise<void>((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/live`, { headers });
    socket.once("open", () => { socket.terminate(); reject(new Error("Unexpected WebSocket access")); });
    socket.once("error", () => resolve());
  });
  await rejectSocket({ Origin: base });
  const initial = JSON.parse(await readFile(path.join(dataDir, "config", "auth.json"), "utf8")) as { code: string };
  const cookie = await pair(base, dataDir);
  assert.equal((await fetch(`${base}/api/auth/pair`, {
    method: "POST", headers: { Origin: base, "Content-Type": "application/json" }, body: JSON.stringify({ code: initial.code }),
  })).status, 401);
  const stored = await readFile(path.join(dataDir, "config", "auth.json"), "utf8");
  assert.ok(!stored.includes(cookie.split("=")[1]));
  const reloaded = new Auth(dataDir);
  assert.ok(reloaded.session({ headers: { cookie } } as import("node:http").IncomingMessage));
  assert.equal((await fetch(`${base}/api/sessions`, { headers: { Cookie: cookie } })).status, 200);
  assert.equal((await fetch(`${base}/api/sessions`, { method: "POST", headers: { Cookie: cookie } })).status, 403);
  assert.equal((await fetch(`${base}/api/sessions`, { method: "POST", headers: { Cookie: cookie, Origin: "http://evil.example" } })).status, 403);
  const withHost = (host: string) => new Promise<number | undefined>((resolve, reject) => {
    get(`${base}/api/sessions`, { headers: { Cookie: cookie, Host: `${host}:${port}` } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    }).on("error", reject);
  });
  assert.equal(await withHost("192.168.1.10"), 200);
  assert.equal(await withHost("teacup.example"), 200);
  assert.equal(await withHost("evil.example"), 403);
  await rejectSocket({ Origin: "http://evil.example", Cookie: cookie });
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/live`, { headers: { Origin: base, Cookie: cookie } });
  await once(socket, "open");
  const closed = once(socket, "close");
  assert.equal((await fetch(`${base}/api/auth/logout`, { method: "POST", headers: { Origin: base, Cookie: cookie } })).status, 200);
  await closed;
  assert.equal((await fetch(`${base}/api/sessions`, { headers: { Cookie: cookie } })).status, 401);
  assert.equal(new Auth(dataDir).session({ headers: { cookie } } as import("node:http").IncomingMessage), undefined);

  const next = JSON.parse(await readFile(path.join(dataDir, "config", "auth.json"), "utf8")) as { code: string };
  const httpsPair = await fetch(`${base}/api/auth/pair`, {
    method: "POST", headers: { Origin: `https://127.0.0.1:${port}`, "Content-Type": "application/json" },
    body: JSON.stringify({ code: next.code }),
  });
  assert.equal(httpsPair.status, 200);
  assert.match(httpsPair.headers.get("set-cookie") ?? "", /; Secure/);
  for (let i = 0; i < 10; i++) {
    assert.equal((await fetch(`${base}/api/auth/pair`, {
      method: "POST", headers: { Origin: base, "Content-Type": "application/json" }, body: JSON.stringify({ code: "wrong" }),
    })).status, 401);
  }
  assert.equal((await fetch(`${base}/api/auth/pair`, {
    method: "POST", headers: { Origin: base, "Content-Type": "application/json" }, body: JSON.stringify({ code: "wrong" }),
  })).status, 429);
});

test("persists the soul and applies changes to system prompts in existing chats", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-soul-"));
  const bodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
  const model = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    bodies.push(JSON.parse(Buffer.concat(chunks).toString()));
    const base = { id: "soul-test", object: "chat.completion.chunk", created: 1, model: "mock" };
    const frame = (value: object) => `data: ${JSON.stringify(value)}\n\n`;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(frame({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "Done." }, finish_reason: null }] }));
    res.write(frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    res.end("data: [DONE]\n\n");
  });
  const modelPort = await listen(model);
  const config = readConfig({ DATA_DIR: dataDir, LLM_BASE_URL: `http://127.0.0.1:${modelPort}/v1`, LLM_MODEL: "mock" });
  let harness = await openHarness(config);
  const app = createApp(harness, dataDir, { auth: new Auth(dataDir), dataDir });
  const port = await listen(app.server);
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    if (app.server.listening) await new Promise<void>((resolve) => app.server.close(() => resolve()));
    await harness.close(BACKGROUND_CONTEXT);
    app.closeChatMetadata();
    await new Promise<void>((resolve) => model.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });
  assert.equal(await readFile(path.join(dataDir, "SOUL.md"), "utf8"), "");
  assert.equal((await fetch(`${base}/api/soul`)).status, 401);
  const cookie = await pair(base, dataDir);
  const headers = { Cookie: cookie, Origin: base, "Content-Type": "application/json" };
  const putSoul = (content: unknown) => fetch(`${base}/api/soul`, {
    method: "PUT", headers, body: JSON.stringify({ content }),
  });
  assert.deepEqual(await (await fetch(`${base}/api/soul`, { headers })).json(), { content: "" });
  assert.equal((await putSoul(42)).status, 400);
  assert.equal((await putSoul("x".repeat(100001))).status, 400);
  assert.equal((await fetch(`${base}/api/soul`, { method: "PUT", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify({ content: "bad" }) })).status, 403);
  const created = await fetch(`${base}/api/sessions`, { method: "POST", headers });
  const { id } = await created.json() as { id: number };
  const conversation = await harness.conversation(id as ConversationId, BACKGROUND_CONTEXT);
  assert.ok(conversation);
  const send = async (requestId: string) => {
    const response = await fetch(`${base}/api/sessions/${id}/messages`, {
      method: "POST", headers, body: JSON.stringify({ content: "Hello", requestId }),
    });
    assert.equal(response.status, 202);
    await conversation.waitForIdle(BACKGROUND_CONTEXT);
  };
  await send("soul-1");
  assert.equal((await putSoul("# Soul\nBe delightfully concise.")).status, 200);
  assert.equal(await readFile(path.join(dataDir, "SOUL.md"), "utf8"), "# Soul\nBe delightfully concise.");
  await send("soul-2");
  await writeFile(path.join(dataDir, "SOUL.md"), "Be patient.", "utf8");
  await send("soul-3");
  assert.equal((await putSoul("")).status, 200);
  await send("soul-4");
  const system = (index: number) => JSON.stringify(bodies[index].messages.filter((item) => item.role === "system"));
  assert.match(system(0), /software development assistant/);
  assert.doesNotMatch(system(0), /<soul>/);
  assert.match(system(1), /Be delightfully concise/);
  assert.match(system(2), /Be patient/);
  assert.doesNotMatch(system(2), /Be delightfully concise/);
  assert.doesNotMatch(system(3), /<soul>/);

  assert.equal((await putSoul("Persist after restart.")).status, 200);
  await new Promise<void>((resolve) => app.server.close(() => resolve()));
  await harness.close(BACKGROUND_CONTEXT);
  harness = await openHarness(config);
  assert.equal(await readFile(path.join(dataDir, "SOUL.md"), "utf8"), "Persist after restart.");
  const restored = await harness.conversation(id as ConversationId, BACKGROUND_CONTEXT);
  assert.ok(restored);
  await restored.submit({ type: "input", content: "Hello again", requestId: "soul-5" }, BACKGROUND_CONTEXT);
  await restored.waitForIdle(BACKGROUND_CONTEXT);
  assert.match(system(4), /Persist after restart/);
});

test("sends image attachments to the model and persists them in chat history", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-images-"));
  const bodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
  const model = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    bodies.push(JSON.parse(Buffer.concat(chunks).toString()));
    const frame = (value: object) => `data: ${JSON.stringify(value)}\n\n`;
    const base = { id: "image-test", object: "chat.completion.chunk", created: 1, model: "mock" };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(frame({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "Seen." }, finish_reason: null }] }));
    res.write(frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    res.end("data: [DONE]\n\n");
  });
  const modelPort = await listen(model);
  const config = readConfig({ DATA_DIR: dataDir, LLM_BASE_URL: `http://127.0.0.1:${modelPort}/v1`, LLM_MODEL: "mock" });
  let harness = await openHarness(config);
  const app = createApp(harness, dataDir, { auth: new Auth(dataDir), dataDir });
  const port = await listen(app.server);
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    if (app.server.listening) await new Promise<void>((resolve) => app.server.close(() => resolve()));
    await harness.close(BACKGROUND_CONTEXT);
    app.closeChatMetadata();
    await new Promise<void>((resolve) => model.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });
  const cookie = await pair(base, dataDir);
  const headers = { Cookie: cookie, Origin: base, "Content-Type": "application/json" };
  const created = await fetch(`${base}/api/sessions`, { method: "POST", headers });
  const { id } = await created.json() as { id: number };
  const send = (body: object, authHeaders = headers) => fetch(`${base}/api/sessions/${id}/messages`, {
    method: "POST", headers: authHeaders, body: JSON.stringify(body),
  });
  const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aX8AAAAASUVORK5CYII=";
  const image = { type: "image", mimeType: "image/png", data };
  const input = { content: "", requestId: "image-1", images: [image] };
  assert.equal((await send(input, { ...headers, Cookie: "" })).status, 401);
  assert.equal((await send({ ...input, images: [{ ...image, mimeType: "image/jpeg" }] })).status, 400);
  assert.equal((await send({ ...input, images: [{ ...image, data: "not-base64" }] })).status, 400);
  assert.equal((await send({ ...input, images: Array(5).fill(image) })).status, 400);
  const oversized = Buffer.alloc(5 * 1024 * 1024 + 1);
  Buffer.from(data, "base64").copy(oversized);
  assert.equal((await send({ ...input, images: [{ ...image, data: oversized.toString("base64") }] })).status, 400);
  assert.equal((await send({ ...input, images: [] })).status, 400);
  const first = await send(input);
  assert.equal(first.status, 202);
  assert.deepEqual(await (await send(input)).json(), await first.json());
  const conversation = await harness.conversation(id as ConversationId, BACKGROUND_CONTEXT);
  assert.ok(conversation);
  await conversation.waitForIdle(BACKGROUND_CONTEXT);
  assert.deepEqual(bodies[0].messages.find((item) => item.role === "user")?.content, [
    { type: "image_url", image_url: { url: `data:image/png;base64,${data}` } },
  ]);
  await new Promise<void>((resolve) => app.server.close(() => resolve()));
  await harness.close(BACKGROUND_CONTEXT);
  harness = await openHarness(config);
  const restored = await harness.conversation(id as ConversationId, BACKGROUND_CONTEXT);
  assert.ok(restored);
  const entries = await restored.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT);
  const userMessages = entries.items.flatMap((entry) => entry.model ?? []).filter((item) => item.role === "user");
  assert.equal(userMessages.length, 1);
  assert.deepEqual(userMessages[0].content, [image]);
  await restored.submit({ type: "input", content: "What did I attach?", requestId: "image-2" }, BACKGROUND_CONTEXT);
  await restored.waitForIdle(BACKGROUND_CONTEXT);
  assert.deepEqual(bodies[1].messages.find((item) => item.role === "user")?.content, [
    { type: "image_url", image_url: { url: `data:image/png;base64,${data}` } },
  ]);
});

test("synchronizes chats, runs coding tools, deduplicates messages and survives reopening SQLite", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-test-"));
  const bodies: Array<Record<string, unknown>> = [];
  const model = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
    bodies.push(body);
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const hasToolResult = messages.some((item: { role?: string }) => item.role === "tool");
    const delta = hasToolResult
      ? { role: "assistant", content: "File written successfully." }
      : { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "write", arguments: JSON.stringify({ path: "hello.txt", content: "hello workspace" }) } }] };
    const frame = (value: object) => `data: ${JSON.stringify(value)}\n\n`;
    const base = { id: "chatcmpl-test", object: "chat.completion.chunk", created: 1, model: "mock" };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(frame({ ...base, choices: [{ index: 0, delta, finish_reason: null }] }));
    res.write(frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: hasToolResult ? "stop" : "tool_calls" }] }));
    res.end("data: [DONE]\n\n");
  });
  const modelPort = await listen(model);
  const config = readConfig({
    DATA_DIR: dataDir,
    LLM_BASE_URL: `http://127.0.0.1:${modelPort}/v1`,
    LLM_MODEL: "mock",
    LLM_API_KEY: "test-key",
  });
  let harness = await openHarness(config);
  const app = createApp(harness, dataDir, { auth: new Auth(dataDir), dataDir });
  const port = await listen(app.server);
  const base = `http://127.0.0.1:${port}`;
  const sockets: WebSocket[] = [];
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    if (app.server.listening) await new Promise<void>((resolve) => app.server.close(() => resolve()));
    await harness.close(BACKGROUND_CONTEXT);
    app.closeChatMetadata();
    await new Promise<void>((resolve) => model.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });
  const cookie = await pair(base, dataDir);
  async function connect() {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/live`, { headers: { Origin: base, Cookie: cookie } });
    sockets.push(socket);
    const events: ServerEvent[] = [];
    socket.on("message", (data) => events.push(JSON.parse(data.toString()) as ServerEvent));
    await once(socket, "open");
    return { socket, events };
  }
  const first = await connect();
  const second = await connect();
  const created = await fetch(`${base}/api/sessions`, { method: "POST", headers: { Origin: base, Cookie: cookie } });
  assert.equal(created.status, 201);
  const { id } = await created.json() as { id: number };
  await waitFor(() => [first, second].every(({ events }) => events.some((event) => event.type === "sessions"
    && event.ids.some((chat) => chat.id === id && typeof chat.createdAt === "string"))), "both session lists");
  first.socket.send(JSON.stringify({ open: id }));
  second.socket.send(JSON.stringify({ open: id }));
  await waitFor(() => first.events.some((event) => event.type === "view" && event.id === id)
    && second.events.some((event) => event.type === "view" && event.id === id), "both chat views");
  const send = () => fetch(`${base}/api/sessions/${id}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base, Cookie: cookie },
    body: JSON.stringify({ content: "Write a file", requestId: "test-request-1" }),
  });
  const a = await send();
  const b = await send();
  assert.equal(a.status, 202);
  assert.deepEqual(await a.json(), await b.json());
  const conversation = await harness.conversation(id as ConversationId, BACKGROUND_CONTEXT);
  assert.ok(conversation);
  await conversation.waitForIdle(BACKGROUND_CONTEXT);
  await waitFor(() => [first, second].every(({ events }) => events.some((event) => event.type === "view"
    && event.view.entries.some((entry) => entry.model?.some((item) => item.role === "assistant" && item.content.some((part) => part.type === "text" && part.text.includes("File written")))))), "both completed views");
  assert.equal(await readFile(path.join(dataDir, "workspace", "hello.txt"), "utf8"), "hello workspace");
  assert.ok(Array.isArray(bodies[0].tools) && bodies[0].tools.length >= 4);
  assert.equal(bodies.length, 2);
  assert.equal((await fetch(`${base}/api/sessions`, { headers: { Origin: "http://evil.example" } })).status, 403);
  const spoofedHostStatus = await new Promise<number | undefined>((resolve, reject) => {
    get(`${base}/api/sessions`, { headers: { Host: "evil.example" } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    }).on("error", reject);
  });
  assert.equal(spoofedHostStatus, 403);

  for (const socket of sockets) socket.terminate();
  await new Promise<void>((resolve) => app.server.close(() => resolve()));
  await harness.close(BACKGROUND_CONTEXT);
  harness = await openHarness(config);
  const restored = await harness.conversation(id as ConversationId, BACKGROUND_CONTEXT);
  assert.ok(restored);
  const entries = await restored.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT);
  assert.equal(entries.items.filter((entry) => entry.model?.some((item) => item.role === "user")).length, 1);
  assert.ok(entries.items.some((entry) => entry.model?.some((item) => item.role === "toolResult")));
  assert.ok(entries.items.some((entry) => entry.model?.some((item) => item.role === "assistant" && item.content.some((part) => part.type === "text" && part.text.includes("File written")))));
});

test("resumes a model request interrupted by shutdown", { timeout: 30000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-restart-"));
  let requests = 0;
  const model = createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume the request */ }
    requests++;
    if (requests === 1) return;
    const frame = (value: object) => `data: ${JSON.stringify(value)}\n\n`;
    const base = { id: "chatcmpl-resume", object: "chat.completion.chunk", created: 1, model: "mock" };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(frame({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "Resumed successfully." }, finish_reason: null }] }));
    res.write(frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    res.end("data: [DONE]\n\n");
  });
  const port = await listen(model);
  const config = readConfig({ DATA_DIR: dataDir, LLM_BASE_URL: `http://127.0.0.1:${port}/v1`, LLM_MODEL: "mock" });
  let harness = await openHarness(config);
  t.after(async () => {
    await harness.close(BACKGROUND_CONTEXT);
    model.closeAllConnections();
    await new Promise<void>((resolve) => model.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });
  const conversation = await harness.createConversation({ ownership: { kind: "ownerless" } }, BACKGROUND_CONTEXT);
  await conversation.submit({ type: "input", content: "Continue after restart", requestId: "restart-1" }, BACKGROUND_CONTEXT);
  await waitFor(() => requests === 1, "first model request");
  await conversation.submit({ type: "input", content: "Steering message", requestId: "restart-2", whenBusy: "steer" }, BACKGROUND_CONTEXT);
  const watch = await conversation.watch(BACKGROUND_CONTEXT, { min: 100, max: 200 });
  const inbox = watch.value.docs["pi.inbox"] as { items?: Array<{ mode?: string; content?: unknown }> } | undefined;
  assert.ok(inbox?.items?.some((item) => item.mode === "steer" && item.content === "Steering message"));
  await watch.stop();
  await harness.close(BACKGROUND_CONTEXT);
  harness = await openHarness(config);
  const restored = await harness.conversation(conversation.id, BACKGROUND_CONTEXT);
  assert.ok(restored);
  await restored.waitForIdle(BACKGROUND_CONTEXT);
  const entries = await restored.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT);
  assert.ok(requests >= 3);
  assert.equal(entries.items.filter((entry) => entry.model?.some((item) => item.role === "user")).length, 2);
  assert.ok(entries.items.some((entry) => entry.model?.some((item) => item.role === "assistant" && item.content.some((part) => part.type === "text" && part.text === "Resumed successfully."))));
});
