import assert from "node:assert/strict";
import { createServer, get, type Server } from "node:http";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import WebSocket from "ws";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AssistantEntry, type ConversationId } from "@earendil-works/pi-durable";
import { createApp } from "../server/app.js";
import { Auth } from "../server/auth.js";
import { BotStore, DEFAULT_BOT_NAME, DEFAULT_BOT_SLUG, botDirectoryExists, type Bot } from "../server/bots.js";
import { RoutineManager } from "../server/routines.js";
import { readConfig } from "../server/config.js";
import { openDefaultHarness } from "./helpers.js";
import { ChatMetadataStore } from "../server/chat-metadata.js";
import { GitCredentialStore, gitTarget } from "../server/git-credentials.js";
import { ModelSettingsService, modelSettingsFor } from "../server/model-settings.js";
import { BoardManager } from "../server/board.js";
import type { ServerEvent, StatsSnapshot } from "../shared/protocol.js";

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

test("streams model thinking to the live conversation view before the response finishes", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-live-output-"));
  let releaseModel: (() => void) | undefined;
  const model = createServer(async (_req, res) => {
    const frame = (value: object) => `data: ${JSON.stringify(value)}\n\n`;
    const base = { id: "live-output", object: "chat.completion.chunk", created: 1, model: "mock" };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(frame({ ...base, choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "A looping thought" }, finish_reason: null }] }));
    await new Promise<void>((resolve) => { releaseModel = resolve; });
    res.write(frame({ ...base, choices: [{ index: 0, delta: { content: "Finished" }, finish_reason: null }] }));
    res.write(frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    res.end("data: [DONE]\n\n");
  });
  const modelPort = await listen(model);
  const config = readConfig({ DATA_DIR: dataDir, LLM_BASE_URL: `http://127.0.0.1:${modelPort}/v1`, LLM_MODEL: "mock" });
  const opened = await openDefaultHarness(config);
  const app = createApp(opened.harness, dataDir, { auth: new Auth(dataDir), dataDir, bots: opened.bots });
  const port = await listen(app.server);
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    releaseModel?.();
    for (const socket of app.sockets.clients) socket.terminate();
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
    await opened.harness.close(BACKGROUND_CONTEXT);
    app.closeChatMetadata();
    app.closeNotificationSettings();
    opened.close();
    await new Promise<void>((resolve) => model.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });
  const cookie = await pair(base, dataDir);
  const headers = { Cookie: cookie, Origin: base, "Content-Type": "application/json" };
  const created = await fetch(`${base}/api/sessions`, { method: "POST", headers });
  const { id } = await created.json() as { id: number };
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/live`, { headers: { Cookie: cookie, Origin: base } });
  const views: Array<Extract<ServerEvent, { type: "view" }>> = [];
  let replyReady = false;
  socket.on("message", (data) => {
    const event = JSON.parse(String(data)) as ServerEvent;
    if (event.type === "view") views.push(event);
    if (event.type === "reply-ready" && event.id === id) replyReady = true;
  });
  await once(socket, "open");
  socket.send(JSON.stringify({ open: id, botId: opened.bot.id }));
  await waitFor(() => views.length > 0, "live subscription");
  const sent = await fetch(`${base}/api/sessions/${id}/messages`, {
    method: "POST", headers, body: JSON.stringify({ content: "Hello", requestId: "live-output-1" }),
  });
  assert.equal(sent.status, 202);
  await waitFor(() => views.some((event) => (JSON.stringify(event.view.docs["pi.live"]?.generation) ?? "").includes("A looping thought")), "streamed thinking");
  assert.ok(releaseModel, "thinking arrived while the model response was still open");
  releaseModel();
  await waitFor(() => replyReady, "completed reply");
});

test("validates model configuration", () => {
  const unconfigured = readConfig({});
  assert.equal(unconfigured.baseUrl, "");
  assert.equal(unconfigured.model, "");
  assert.equal(readConfig({ LLM_BASE_URL: "http://localhost/v1" }).model, "");
  assert.throws(() => readConfig({ LLM_MODEL: "test" }), /LLM_BASE_URL is required/);
  assert.throws(() => readConfig({ LLM_BASE_URL: "file:///tmp", LLM_MODEL: "test" }), /HTTP/);
  assert.throws(() => readConfig({ LLM_BASE_URL: "http://localhost/v1", LLM_MODEL: "test", LLM_MAX_TOKENS: "99999" }), /smaller/);
  assert.equal(readConfig({ LLM_BASE_URL: "http://localhost/v1/", LLM_MODEL: "test" }).baseUrl, "http://localhost/v1");
});

test("compaction uses the configured output limit and can be retried after increasing it", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-compaction-"));
  const requests: Array<{ messages: Array<{ role: string; content: unknown }>; max_tokens?: number; max_completion_tokens?: number }> = [];
  let summaryFails = true;
  const model = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as typeof requests[number];
    requests.push(body);
    const isSummary = JSON.stringify(body.messages).includes("context summarization assistant");
    const frame = (value: object) => `data: ${JSON.stringify(value)}\n\n`;
    const base = { id: "compaction", object: "chat.completion.chunk", created: 1, model: "mock" };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(frame({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: isSummary ? "Summary" : "Done." }, finish_reason: null }] }));
    res.write(frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: isSummary && summaryFails ? "length" : "stop" }] }));
    res.end("data: [DONE]\n\n");
  });
  const port = await listen(model);
  const config = readConfig({ DATA_DIR: dataDir, LLM_BASE_URL: `http://127.0.0.1:${port}/v1`, LLM_MODEL: "mock", LLM_CONTEXT_WINDOW: "128000", LLM_MAX_TOKENS: "4096" });
  const opened = await openDefaultHarness(config);
  const { harness, bot } = opened;
  t.after(async () => {
    await harness.close(BACKGROUND_CONTEXT);
    opened.close();
    await new Promise<void>((resolve) => model.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });
  const conversation = await harness.createConversation({ ownership: { kind: "ownerless" } }, BACKGROUND_CONTEXT);
  for (const id of ["one", "two"]) {
    await conversation.submit({ type: "input", content: `${id} ${"a".repeat(132000)}`, requestId: id }, BACKGROUND_CONTEXT);
    await conversation.waitForIdle(BACKGROUND_CONTEXT);
  }
  const failed = await harness.waitForTask(await conversation.compact(undefined, BACKGROUND_CONTEXT), BACKGROUND_CONTEXT);
  assert.equal(failed.state.outcome.status, "failed");
  if (failed.state.outcome.status !== "failed") throw new Error("Expected compaction to fail");
  assert.match(failed.state.outcome.error.message, /Summarization hit the token limit/);
  assert.equal(requests.at(-1)?.max_tokens ?? requests.at(-1)?.max_completion_tokens, 4096);

  const settings = modelSettingsFor(harness);
  settings.set(0, { ...settings.get(0), maxTokens: 8192 }, [bot.id]);
  await conversation.configure({ model: settings.reference(bot.id), compaction: settings.effective(bot.id).compaction }, BACKGROUND_CONTEXT);
  summaryFails = false;
  const succeeded = await harness.waitForTask(await conversation.compact(undefined, BACKGROUND_CONTEXT), BACKGROUND_CONTEXT);
  assert.equal(succeeded.state.outcome.status, "completed");
  assert.equal(requests.at(-1)?.max_tokens ?? requests.at(-1)?.max_completion_tokens, 8192);
  const entries = await conversation.entries({}, 100, undefined, BACKGROUND_CONTEXT);
  assert.ok(entries.items.some((entry) => entry.kind === "pi.compaction"));
});

test("discovers models and applies persistent global and bot overrides to existing chats", { timeout: 30000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-model-settings-"));
  const requests: Array<{ model: string; max_tokens?: number; max_completion_tokens?: number; reasoning_effort?: string }> = [];
  const discoveryPaths: string[] = [];
  let discoveryAvailable = true;
  const modelServer = createServer(async (req, res) => {
    if (req.method === "GET") {
      discoveryPaths.push(req.url ?? "");
      assert.equal(req.headers.authorization, "Bearer test-key");
      if (req.url === "/models" && discoveryAvailable) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "discovered" }, { id: "other" }] }));
      } else { res.writeHead(404); res.end(); }
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    const frame = (value: object) => `data: ${JSON.stringify(value)}\n\n`;
    const base = { id: "model-settings", object: "chat.completion.chunk", created: 1, model: "mock" };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(frame({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "Done." }, finish_reason: null }] }));
    res.write(frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    res.end("data: [DONE]\n\n");
  });
  const modelPort = await listen(modelServer);
  const config = readConfig({ DATA_DIR: dataDir, LLM_BASE_URL: `http://127.0.0.1:${modelPort}/v1`, LLM_API_KEY: "test-key" });
  const opened = await openDefaultHarness(config);
  const { harness, bots } = opened;
  const other = bots.create({ name: "Other" });
  const board = new BoardManager(dataDir, bots, harness);
  const app = createApp(harness, dataDir, { auth: new Auth(dataDir), dataDir, bots, board, llmConfigured: true });
  const port = await listen(app.server);
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
    await board.close();
    await harness.close(BACKGROUND_CONTEXT);
    app.closeChatMetadata();
    app.closeNotificationSettings();
    opened.close();
    await new Promise<void>((resolve) => modelServer.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });
  assert.equal((await fetch(`${base}/api/models`)).status, 401);
  const cookie = await pair(base, dataDir);
  const headers = { Cookie: cookie, Origin: base, "Content-Type": "application/json" };
  discoveryAvailable = false;
  const uncached = new ModelSettingsService(config);
  await assert.rejects(uncached.resolve(opened.bot.id), /Could not discover models/);
  uncached.close();
  discoveryAvailable = true;
  discoveryPaths.length = 0;
  assert.deepEqual(await (await fetch(`${base}/api/models`, { headers })).json(), { models: ["discovered", "other"] });
  assert.deepEqual(discoveryPaths, ["/v1/models", "/models"]);
  const cached = new ModelSettingsService(config);
  assert.equal(cached.reference(opened.bot.id)?.modelId, "discovered");
  cached.close();
  const put = (scope: number, settings: unknown) => fetch(`${base}/api/model-settings`, {
    method: "PUT", headers, body: JSON.stringify({ scope: String(scope), settings }),
  });
  const blank = { model: null, contextWindow: null, maxTokens: null, thinkingLevel: null, compactionPreset: null, codeModeEnabled: null };
  assert.equal((await put(9999, blank)).status, 404);
  assert.equal((await put(0, { ...blank, maxTokens: -1 })).status, 400);
  assert.equal((await put(0, { ...blank, thinkingLevel: "invalid" })).status, 400);
  assert.equal((await put(0, { ...blank, compactionPreset: "invalid" })).status, 400);
  assert.equal((await put(0, { ...blank, codeModeEnabled: "invalid" })).status, 400);
  const create = async (bot: number) => {
    const response = await fetch(`${base}/api/sessions?bot=${bot}`, { method: "POST", headers });
    assert.equal(response.status, 201);
    return (await response.json() as { id: number }).id;
  };
  const first = await create(opened.bot.id);
  const second = await create(other.id);
  const send = async (bot: number, id: number, requestId: string) => {
    const response = await fetch(`${base}/api/sessions/${id}/messages?bot=${bot}`, {
      method: "POST", headers, body: JSON.stringify({ content: "Hello", requestId }),
    });
    assert.equal(response.status, 202, await response.text());
    const conversation = await harness.conversation(id as ConversationId, BACKGROUND_CONTEXT);
    assert.ok(conversation);
    await conversation.waitForIdle(BACKGROUND_CONTEXT);
  };
  await send(opened.bot.id, first, "default");
  assert.equal(requests.at(-1)?.model, "discovered");
  const firstConversation = await harness.conversation(first as ConversationId, BACKGROUND_CONTEXT);
  assert.ok((await firstConversation?.agent(BACKGROUND_CONTEXT))?.tools.some((tool) => tool.name === "codemode"));
  assert.equal((await put(0, { model: "global", contextWindow: 16000, maxTokens: 1000, thinkingLevel: "medium", compactionPreset: "lean", codeModeEnabled: false })).status, 200);
  assert.equal((await put(other.id, { model: "bot-model", contextWindow: null, maxTokens: 500, thinkingLevel: "high", compactionPreset: "preserve", codeModeEnabled: null })).status, 200);
  assert.equal((await put(0, { model: "bad", contextWindow: 400, maxTokens: 100, thinkingLevel: null, compactionPreset: null })).status, 400);
  await send(opened.bot.id, first, "global");
  assert.equal(requests.at(-1)?.model, "global");
  assert.equal(requests.at(-1)?.max_tokens ?? requests.at(-1)?.max_completion_tokens, 1000);
  assert.equal(requests.at(-1)?.reasoning_effort, "medium");
  const profile = board.store.saveProfile(opened.bot.id, null, { name: "Careful", model: "profile-model", thinkingLevel: "high" });
  const inherited = board.store.saveProfile(opened.bot.id, null, { name: "Inherited", model: null, thinkingLevel: "low" });
  const chatProfile = (bot: number, id: number, profileId: unknown) => fetch(`${base}/api/sessions/${id}/profile?bot=${bot}`, {
    method: "PUT", headers, body: JSON.stringify({ profileId }),
  });
  assert.equal((await chatProfile(other.id, second, profile.id)).status, 400);
  assert.equal((await chatProfile(other.id, first, profile.id)).status, 404);
  assert.equal((await chatProfile(opened.bot.id, first, profile.id)).status, 200);
  const another = await create(opened.bot.id);
  const anotherSelection = await (await fetch(`${base}/api/sessions/${another}/profile?bot=${opened.bot.id}`, { headers })).json() as { profileId: string | null };
  assert.equal(anotherSelection.profileId, null);
  await send(opened.bot.id, another, "independent-chat");
  assert.equal(requests.at(-1)?.model, "global");
  assert.equal(requests.at(-1)?.reasoning_effort, "medium");
  const selection = await (await fetch(`${base}/api/sessions/${first}/profile?bot=${opened.bot.id}`, { headers })).json() as { profileId: string };
  assert.equal(selection.profileId, profile.id);
  await send(opened.bot.id, first, "profile");
  assert.equal(requests.at(-1)?.model, "profile-model");
  assert.equal(requests.at(-1)?.reasoning_effort, "high");
  assert.equal((await fetch(`${base}/api/board/profiles/${profile.id}?bot=${opened.bot.id}`, {
    method: "PUT", headers, body: JSON.stringify({ name: "Careful", model: "profile-model", thinkingLevel: "low" }),
  })).status, 200);
  assert.equal((await fetch(`${base}/api/sessions/${first}?bot=${opened.bot.id}`, {
    method: "PUT", headers, body: JSON.stringify({ title: "Renamed" }),
  })).status, 200);
  assert.equal((await firstConversation?.agent(BACKGROUND_CONTEXT))?.thinkingLevel, "high");
  await send(opened.bot.id, first, "profile-edited");
  assert.equal(requests.at(-1)?.reasoning_effort, "low");
  assert.equal((await chatProfile(opened.bot.id, first, inherited.id)).status, 200);
  await send(opened.bot.id, first, "profile-inherits");
  assert.equal(requests.at(-1)?.model, "global");
  assert.equal(requests.at(-1)?.reasoning_effort, "low");
  assert.equal((await chatProfile(opened.bot.id, first, null)).status, 200);
  assert.equal(board.store.chatProfile(opened.bot.id, first), undefined);
  assert.equal((await chatProfile(opened.bot.id, first, inherited.id)).status, 200);
  assert.equal((await fetch(`${base}/api/board/profiles/${inherited.id}?bot=${opened.bot.id}`, { method: "DELETE", headers })).status, 200);
  assert.equal(board.store.chatProfile(opened.bot.id, first), undefined);
  await send(opened.bot.id, first, "profile-deleted");
  assert.equal(requests.at(-1)?.model, "global");
  assert.equal(requests.at(-1)?.reasoning_effort, "medium");
  assert.ok(!(await firstConversation?.agent(BACKGROUND_CONTEXT))?.tools.some((tool) => tool.name === "codemode"));
  assert.deepEqual((await (await harness.conversation(first as ConversationId, BACKGROUND_CONTEXT))?.agent(BACKGROUND_CONTEXT))?.compaction, {
    enabled: true, reserveTokens: 4000, keepRecentTokens: 2400, backgroundTokens: 2400,
  });
  discoveryAvailable = false;
  assert.equal((await fetch(`${base}/api/models`, { headers })).status, 502);
  await send(other.id, second, "bot-override");
  assert.equal(requests.at(-1)?.model, "bot-model");
  assert.equal(requests.at(-1)?.max_tokens ?? requests.at(-1)?.max_completion_tokens, 500);
  assert.equal(requests.at(-1)?.reasoning_effort, "high");
  const secondConversation = await harness.conversation(second as ConversationId, BACKGROUND_CONTEXT);
  assert.ok(!(await secondConversation?.agent(BACKGROUND_CONTEXT))?.tools.some((tool) => tool.name === "codemode"));
  assert.deepEqual((await (await harness.conversation(second as ConversationId, BACKGROUND_CONTEXT))?.agent(BACKGROUND_CONTEXT))?.compaction, {
    enabled: true, reserveTokens: 2500, keepRecentTokens: 6400, backgroundTokens: 800,
  });
  const persisted = new ModelSettingsService(config);
  assert.deepEqual(persisted.get(other.id), { model: "bot-model", contextWindow: null, maxTokens: 500, thinkingLevel: "high", compactionPreset: "preserve", codeModeEnabled: null });
  assert.deepEqual(persisted.effective(other.id), {
    model: "bot-model",
    contextWindow: 16000,
    maxTokens: 500,
    thinkingLevel: "high",
    compactionPreset: "preserve",
    codeModeEnabled: false,
    compaction: { enabled: true, reserveTokens: 2500, keepRecentTokens: 6400, backgroundTokens: 800 },
  });
  assert.equal((await put(other.id, { model: "bot-model", contextWindow: null, maxTokens: 500, thinkingLevel: "high", compactionPreset: "preserve", codeModeEnabled: true })).status, 200);
  await send(other.id, second, "bot-code-mode-on");
  assert.ok((await secondConversation?.agent(BACKGROUND_CONTEXT))?.tools.some((tool) => tool.name === "codemode"));
  const ref = persisted.reference(other.id);
  assert.ok(ref);
  assert.equal(persisted.models.getModel(ref.provider, ref.modelId)?.contextWindow, 16000);
  assert.equal(persisted.models.getModel(ref.provider, ref.modelId)?.maxTokens, 500);
  persisted.close();
  assert.equal((await put(other.id, blank)).status, 200);
  await send(other.id, second, "inherited");
  assert.equal(requests.at(-1)?.model, "global");
  assert.equal(requests.at(-1)?.max_tokens ?? requests.at(-1)?.max_completion_tokens, 1000);
  assert.ok(!(await secondConversation?.agent(BACKGROUND_CONTEXT))?.tools.some((tool) => tool.name === "codemode"));
  assert.equal(requests.at(-1)?.reasoning_effort, "medium");
  const reopened = new ModelSettingsService(config);
  assert.equal(reopened.models.getModel(ref.provider, ref.modelId)?.maxTokens, 500);
  reopened.close();
});

test("starts the UI and chat storage without model configuration", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-unconfigured-"));
  const config = readConfig({ DATA_DIR: dataDir });
  const { harness, bots } = await openDefaultHarness(config);
  const app = createApp(harness, dataDir, { auth: new Auth(dataDir), dataDir, bots, llmConfigured: false });
  const port = await listen(app.server);
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
    await harness.close(BACKGROUND_CONTEXT);
    app.closeChatMetadata();
    app.closeNotificationSettings();
    bots.close();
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
  const listed = await sessions.json() as { ids: Array<{ id: number; botId: number; title: string; createdAt: string; isRoutine: boolean; isPinned: boolean }> };
  const chat = listed.ids.find((item) => item.id === id);
  assert.equal(chat?.title, "Project planning");
  assert.equal(typeof chat?.createdAt, "string");
  assert.equal(chat?.isRoutine, false);
  assert.equal(chat?.isPinned, false);
  assert.equal(chat?.botId, bots.ensureDefault().id);
  const pinHeaders = { "Content-Type": "application/json", Origin: base, Cookie: cookie };
  assert.equal((await fetch(`${base}/api/sessions/${id}/pin`, {
    method: "PUT", headers: pinHeaders, body: JSON.stringify({ pinned: "yes" }),
  })).status, 400);
  const pinned = await fetch(`${base}/api/sessions/${id}/pin`, {
    method: "PUT", headers: pinHeaders, body: JSON.stringify({ pinned: true }),
  });
  assert.equal(pinned.status, 200);
  assert.deepEqual(await pinned.json(), { id, botId: bots.ensureDefault().id, isPinned: true });
  const botList = await (await fetch(`${base}/api/bots`, { headers: { Origin: base, Cookie: cookie } })).json() as {
    bots: Array<{ id: number; pinnedChats: Array<{ id: number; botId: number; createdAt: string; title: string; isRoutine: boolean; isPinned: boolean }> }>;
  };
  assert.deepEqual(botList.bots.find((bot) => bot.id === bots.ensureDefault().id)?.pinnedChats, [
    { id, botId: bots.ensureDefault().id, createdAt: chat?.createdAt, title: "Project planning", isRoutine: false, isPinned: true },
  ]);

  const metadataStore = new ChatMetadataStore(dataDir);
  metadataStore.markRoutine(id, bots.ensureDefault().id);
  const routineSessions = await fetch(`${base}/api/sessions`, { headers: { Origin: base, Cookie: cookie } });
  const routineListed = await routineSessions.json() as { ids: Array<{ id: number; botId: number; createdAt: string; title: string; isRoutine: boolean; isPinned: boolean }> };
  assert.deepEqual(routineListed.ids.find((item) => item.id === id), {
    id, botId: bots.ensureDefault().id, createdAt: chat?.createdAt, title: "Project planning", isRoutine: true, isPinned: true,
  });
  const unpinned = await fetch(`${base}/api/sessions/${id}/pin`, {
    method: "PUT", headers: pinHeaders, body: JSON.stringify({ pinned: false }),
  });
  assert.equal(unpinned.status, 200);
  const afterUnpin = await fetch(`${base}/api/sessions`, { headers: { Origin: base, Cookie: cookie } });
  assert.equal(((await afterUnpin.json()) as { ids: Array<{ id: number; isPinned: boolean }> }).ids.find((item) => item.id === id)?.isPinned, false);
  metadataStore.close();
  const message = await fetch(`${base}/api/sessions/${id}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base, Cookie: cookie },
    body: JSON.stringify({ content: "Hello", requestId: "unconfigured-1" }),
  });
  assert.equal(message.status, 503);
  assert.match((await message.json() as { error: string }).error, /LLM is not configured/);
});

test("manages global and bot Git credentials through the authenticated settings API", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-git-settings-"));
  const opened = await openDefaultHarness(readConfig({ DATA_DIR: dataDir }));
  const { harness, bots } = opened;
  const other = bots.create({ name: "Other", slug: "other" });
  const app = createApp(harness, dataDir, { auth: new Auth(dataDir), dataDir, bots });
  const port = await listen(app.server);
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
    await harness.close(BACKGROUND_CONTEXT);
    app.closeChatMetadata();
    app.closeNotificationSettings();
    opened.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  assert.equal((await fetch(`${base}/api/git-credentials?scope=0`)).status, 401);
  const cookie = await pair(base, dataDir);
  const headers = { Origin: base, Cookie: cookie, "Content-Type": "application/json" };
  const call = (method: string, body: unknown) => fetch(`${base}/api/git-credentials`, {
    method, headers, body: JSON.stringify(body),
  });
  const list = (scope: string) => fetch(`${base}/api/git-credentials?scope=${scope}`, { headers });
  const target = "http://forgejo:3000/team";
  assert.equal((await call("PUT", { scope: "0", url: target, username: "shared", password: "global-secret" })).status, 200);
  assert.equal((await call("PUT", { scope: String(other.id), url: target, username: "bot", password: "bot-secret" })).status, 200);
  const response = await list(String(other.id));
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { credentials: [{ protocol: "http", host: "forgejo:3000", path: "team", username: "bot" }] });
  assert.doesNotMatch(await (await list("0")).text(), /global-secret|bot-secret/);
  assert.deepEqual(await (await list(String(opened.bot.id))).json(), { credentials: [] });
  assert.equal((await call("PUT", { scope: String(other.id), url: target, username: "new", password: "replacement" })).status, 200);
  const store = new GitCredentialStore(dataDir);
  assert.equal(store.find(other.id, gitTarget(target))?.password, "replacement");
  assert.equal(store.find(opened.bot.id, gitTarget(target))?.password, "global-secret");
  store.close();
  assert.equal((await call("PUT", { scope: "999999", url: target, username: "x", password: "x" })).status, 404);
  assert.equal((await call("PUT", { scope: "0", url: "http://user:secret@forgejo", username: "x", password: "x" })).status, 400);
  assert.equal((await call("PUT", { scope: "0", url: target, username: "x", password: "bad\nvalue" })).status, 400);
  assert.equal((await call("DELETE", { scope: String(other.id), url: target })).status, 200);
  assert.equal((await call("DELETE", { scope: String(other.id), url: target })).status, 404);
  assert.deepEqual(await (await list(String(other.id))).json(), { credentials: [] });
  assert.equal((await list("invalid")).status, 400);
  assert.equal((await fetch(`${base}/api/git-credentials`, {
    method: "PUT", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: "{}",
  })).status, 403);
});

test("approves temporary five-digit device pairing requests", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-device-pairing-"));
  t.after(async () => { await rm(dataDir, { recursive: true, force: true }); });
  const auth = new Auth(dataDir);
  const request = auth.createPairRequest("Chrome on Android");
  assert.match(request.pin, /^\d{5}$/);
  assert.equal(auth.pendingPairRequests().length, 1);
  assert.equal(auth.pendingPairRequests()[0]?.label, "Chrome on Android");
  assert.equal(auth.pairRequestStatus(request.id, "wrong"), "invalid");
  assert.equal(auth.pairRequestStatus(request.id, request.secret), "pending");
  assert.equal(auth.approvePairRequest(request.id), "approved");
  const paired = auth.pairRequestStatus(request.id, request.secret);
  assert.notEqual(paired, "pending");
  assert.notEqual(paired, "expired");
  assert.notEqual(paired, "invalid");
  if (typeof paired === "object") {
    assert.ok(auth.session({ headers: { cookie: `teacup_session=${paired.token}` } } as import("node:http").IncomingMessage));
  }
  assert.equal(auth.pendingPairRequests().length, 0);
});

test("pairs once, protects HTTP and WebSockets, and persists and revokes sessions", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-auth-"));
  const { harness, bots } = await openDefaultHarness(readConfig({ DATA_DIR: dataDir }));
  const auth = new Auth(dataDir);
  const app = createApp(harness, dataDir, { auth, dataDir, bots, allowedHosts: ["teacup.example"] });
  const port = await listen(app.server);
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    for (const socket of app.sockets.clients) socket.terminate();
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
    await harness.close(BACKGROUND_CONTEXT);
    app.closeChatMetadata();
    app.closeNotificationSettings();
    bots.close();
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

test("keeps live connections active and terminates an unresponsive peer", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-heartbeat-"));
  const { harness, bots } = await openDefaultHarness(readConfig({ DATA_DIR: dataDir }));
  const app = createApp(harness, dataDir, { auth: new Auth(dataDir), dataDir, bots });
  const port = await listen(app.server);
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    t.mock.timers.reset();
    for (const socket of app.sockets.clients) socket.terminate();
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
    await harness.close(BACKGROUND_CONTEXT);
    app.closeChatMetadata();
    app.closeNotificationSettings();
    bots.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const cookie = await pair(base, dataDir);
  t.mock.timers.enable({ apis: ["setInterval"] });
  const healthy = new WebSocket(`ws://127.0.0.1:${port}/api/live`, { headers: { Origin: base, Cookie: cookie } });
  await once(healthy, "open");
  const healthyServerSocket = [...app.sockets.clients][0];
  assert.ok(healthyServerSocket);
  const silent = new WebSocket(`ws://127.0.0.1:${port}/api/live`, { headers: { Origin: base, Cookie: cookie }, autoPong: false });
  await once(silent, "open");
  let pings = 0;
  healthy.on("ping", () => { pings++; });
  const firstPing = once(healthy, "ping");
  const firstPong = once(healthyServerSocket, "pong");
  const silentPing = once(silent, "ping");
  t.mock.timers.tick(24_999);
  assert.equal(pings, 0);
  t.mock.timers.tick(1);
  await Promise.all([firstPing, firstPong, silentPing]);
  const secondPing = once(healthy, "ping");
  const secondPong = once(healthyServerSocket, "pong");
  const silentClosed = once(silent, "close");
  t.mock.timers.tick(25_000);
  await Promise.all([secondPing, secondPong, silentClosed]);
  assert.equal(pings, 2);
  assert.equal(healthy.readyState, WebSocket.OPEN);
  healthy.close();
  await once(healthy, "close");
  t.mock.timers.tick(25_000);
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
  let opened = await openDefaultHarness(config);
  let harness = opened.harness;
  const bots = opened.bots;
  const soulFile = path.join(bots.paths(opened.bot).directory, "SOUL.md");
  const app = createApp(harness, dataDir, { auth: new Auth(dataDir), dataDir, bots });
  const port = await listen(app.server);
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    if (app.server.listening) await new Promise<void>((resolve) => app.server.close(() => resolve()));
    await harness.close(BACKGROUND_CONTEXT);
    app.closeChatMetadata();
    app.closeNotificationSettings();
    opened.close();
    await new Promise<void>((resolve) => model.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });
  assert.equal(await readFile(soulFile, "utf8"), "");
  assert.equal((await fetch(`${base}/api/soul`)).status, 401);
  const cookie = await pair(base, dataDir);
  const headers = { Cookie: cookie, Origin: base, "Content-Type": "application/json" };
  const putSoul = (content: unknown) => fetch(`${base}/api/soul`, {
    method: "PUT", headers, body: JSON.stringify({ content }),
  });
  assert.deepEqual(await (await fetch(`${base}/api/soul`, { headers })).json(), { botId: bots.ensureDefault().id, content: "" });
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
  assert.equal(await readFile(soulFile, "utf8"), "# Soul\nBe delightfully concise.");
  await send("soul-2");
  await writeFile(soulFile, "Be patient.", "utf8");
  await send("soul-3");
  assert.equal((await putSoul("")).status, 200);
  await send("soul-4");
  const system = (index: number) => JSON.stringify(bodies[index].messages.filter((item) => item.role === "system"));
  assert.match(system(0), new RegExp(DEFAULT_BOT_NAME));
  assert.match(system(0), /!\[Screenshot\]\(\.\/screenshots\/example\.png\)/);
  assert.doesNotMatch(system(0), /<soul>/);
  assert.match(system(1), /Be delightfully concise/);
  assert.match(system(2), /Be patient/);
  assert.doesNotMatch(system(2), /Be delightfully concise/);
  assert.doesNotMatch(system(3), /<soul>/);

  assert.equal((await putSoul("Persist after restart.")).status, 200);
  await new Promise<void>((resolve) => app.server.close(() => resolve()));
  await harness.close(BACKGROUND_CONTEXT);
  opened = await openDefaultHarness(config);
  harness = opened.harness;
  assert.equal(await readFile(soulFile, "utf8"), "Persist after restart.");
  const restored = await harness.conversation(id as ConversationId, BACKGROUND_CONTEXT);
  assert.ok(restored);
  await restored.submit({ type: "input", content: "Hello again", requestId: "soul-5" }, BACKGROUND_CONTEXT);
  await restored.waitForIdle(BACKGROUND_CONTEXT);
  assert.match(system(4), /Persist after restart/);
  assert.match(system(4), /!\[Screenshot\]\(\.\/screenshots\/example\.png\)/);
});

test("serves bounded images from the selected bot workspace", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-workspace-image-"));
  const { harness, bots } = await openDefaultHarness(readConfig({ DATA_DIR: dataDir }));
  const app = createApp(harness, dataDir, { auth: new Auth(dataDir), dataDir, bots });
  const base = `http://127.0.0.1:${await listen(app.server)}`;
  t.after(async () => {
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
    await harness.close(BACKGROUND_CONTEXT);
    app.closeChatMetadata();
    app.closeNotificationSettings();
    bots.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const workspace = bots.paths(bots.ensureDefault()).workspace;
  const other = bots.create({ name: "Other" });
  const otherWorkspace = bots.paths(other).workspace;
  await mkdir(path.join(workspace, "screenshots"), { recursive: true });
  await mkdir(otherWorkspace, { recursive: true });
  await mkdir(path.join(dataDir, "workspace"), { recursive: true });
  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aXcAAAAASUVORK5CYII=", "base64");
  await writeFile(path.join(workspace, "screenshots", "test image.png"), image);
  await writeFile(path.join(otherWorkspace, "other.png"), image);
  await writeFile(path.join(dataDir, "workspace", "shared.png"), image);
  await writeFile(path.join(workspace, "not-image.png"), "<svg></svg>");
  await writeFile(path.join(workspace, "large.png"), Buffer.alloc(5 * 1024 * 1024 + 1));
  assert.equal((await fetch(`${base}/api/files/image?path=test.png`)).status, 401);
  const headers = { Cookie: await pair(base, dataDir), Origin: base };
  const getImage = (target: string, bot?: number, scope?: string) => fetch(`${base}/api/files/image?${new URLSearchParams({ path: target, ...(bot ? { bot: String(bot) } : {}), ...(scope ? { scope } : {}) })}`, { headers });
  const response = await getImage("./screenshots/test image.png");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/png");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.match(response.headers.get("cache-control") ?? "", /no-store/);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), image);
  assert.equal((await getImage("other.png", other.id)).status, 200);
  const sharedImage = await getImage("shared.png", undefined, "shared");
  assert.equal(sharedImage.status, 200);
  assert.deepEqual(Buffer.from(await sharedImage.arrayBuffer()), image);
  assert.equal((await getImage("other.png")).status, 404);
  assert.equal((await getImage("screenshots/test image.png", other.id)).status, 404);
  for (const target of ["../other.png", "/etc/passwd", "C:\\outside.png", "not-image.png", "large.png", "screenshots"]) {
    assert.equal((await getImage(target)).status, 400, target);
  }
  assert.equal((await getImage("missing.png")).status, 404);
  try {
    await symlink(otherWorkspace, path.join(workspace, "outside"), process.platform === "win32" ? "junction" : "dir");
    assert.equal((await getImage("outside/other.png")).status, 400);
  } catch (error) {
    if (!["EPERM", "EACCES", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    t.diagnostic("Symlink creation is unavailable on this host");
  }
});

test("browses workspace files read-only and refuses to leave the workspace", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-files-"));
  const config = readConfig({ DATA_DIR: dataDir });
  const { harness, bots } = await openDefaultHarness(config);
  const app = createApp(harness, dataDir, { auth: new Auth(dataDir), dataDir, bots });
  const port = await listen(app.server);
  const base = `http://127.0.0.1:${port}`;
  const other = bots.create({ name: "Second" });
  t.after(async () => {
    if (app.server.listening) await new Promise<void>((resolve) => app.server.close(() => resolve()));
    await harness.close(BACKGROUND_CONTEXT);
    app.closeChatMetadata();
    app.closeNotificationSettings();
    bots.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  // Browsing needs a paired browser.
  assert.equal((await fetch(`${base}/api/files`)).status, 401);
  const cookie = await pair(base, dataDir);
  const headers = { Cookie: cookie, Origin: base };
  const agent = bots.ensureDefault();
  const workspace = bots.paths(agent).workspace;
  // A freshly opened workspace is empty rather than an error.
  assert.deepEqual(await (await fetch(`${base}/api/files`, { headers })).json(), { directory: workspace, entries: [], truncated: false });

  await mkdir(path.join(workspace, "notes", "deep"), { recursive: true });
  await writeFile(path.join(workspace, "notes", "plan.md"), "# Plan\nShip it.\n", "utf8");
  await writeFile(path.join(workspace, "notes", "deep", "nested.txt"), "nested", "utf8");
  await writeFile(path.join(workspace, "binary.bin"), Buffer.from([0, 1, 2]), "utf8");
  await mkdir(path.join(workspace, "node_modules"), { recursive: true });
  await writeFile(path.join(workspace, "node_modules", "ignored.txt"), "noise", "utf8");

  const tree = await (await fetch(`${base}/api/files`, { headers })).json() as {
    directory: string; entries: Array<{ name: string; path: string; type: string; size: number }>; truncated: boolean;
  };
  assert.equal(tree.directory, workspace);
  assert.equal(tree.truncated, false);
  // Dependency trees are dropped. Entries arrive in walk order — each directory's own contents
  // grouped together, directories before files within it — and the client nests that into a tree.
  assert.deepEqual(tree.entries.map((entry) => entry.path), ["notes", "binary.bin", "notes/deep", "notes/plan.md", "notes/deep/nested.txt"]);
  assert.deepEqual(tree.entries.map((entry) => entry.type), ["directory", "file", "directory", "file", "file"]);

  const read = (query: string) => fetch(`${base}/api/files/content?${query}`, { headers });
  const preview = await (await read(`path=${encodeURIComponent("notes/plan.md")}`)).json() as Record<string, unknown>;
  assert.equal(preview.path, "notes/plan.md");
  // The trailing newline keeps the file's bytes the same on every platform, whatever Git does to the
  // line endings of this source file.
  assert.equal(preview.content, "# Plan\nShip it.\n");
  assert.equal(preview.size, 16);
  assert.equal(preview.truncated, false);
  assert.match(String(preview.modifiedAt), /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
  // Nothing escapes the workspace, however it is spelled.
  for (const target of ["../SOUL.md", "notes/../../SOUL.md", "/etc/passwd", "C:\\Windows\\win.ini"]) {
    assert.equal((await read(`path=${target}`)).status, 400, target);
  }
  assert.equal((await read("")).status, 400);
  assert.equal((await read(`path=${encodeURIComponent("notes")}`)).status, 400);
  assert.equal((await read(`path=${encodeURIComponent("binary.bin")}`)).status, 400);
  assert.equal((await read(`path=${encodeURIComponent("missing.txt")}`)).status, 404);

  // The shared workspace is a separate root, so a bot's files are never listed under it.
  await mkdir(path.join(dataDir, "workspace", "repos"), { recursive: true });
  await writeFile(path.join(dataDir, "workspace", "startup.js"), "// startup", "utf8");
  const shared = await (await fetch(`${base}/api/files?scope=shared`, { headers })).json() as { directory: string; entries: Array<{ path: string }> };
  assert.equal(shared.directory, path.join(dataDir, "workspace"));
  assert.deepEqual(shared.entries.map((entry) => entry.path), ["repos", "startup.js"]);
  // The shared workspace is its own root: the same relative path means a different file than it did
  // a moment ago under the bot's workspace.
  assert.equal((await (await read(`path=${encodeURIComponent("startup.js")}&scope=shared`)).json() as { content: string }).content, "// startup");
  assert.equal((await read(`path=${encodeURIComponent("notes/plan.md")}&scope=shared`)).status, 404);
  assert.equal((await fetch(`${base}/api/files?scope=nonsense`, { headers })).status, 400);

  // Each bot's workspace is its own; the second bot's is empty until it works.
  assert.deepEqual(await (await fetch(`${base}/api/files?bot=${other.id}`, { headers })).json(), { directory: bots.paths(other).workspace, entries: [], truncated: false });
  assert.equal((await fetch(`${base}/api/files?bot=nope`, { headers })).status, 404);
});

test("reviews Git status only in the shared or selected bot workspace", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-git-review-"));
  const config = readConfig({ DATA_DIR: dataDir });
  const { harness, bots } = await openDefaultHarness(config);
  const app = createApp(harness, dataDir, { auth: new Auth(dataDir), dataDir, bots });
  const base = `http://127.0.0.1:${await listen(app.server)}`;
  const agent = bots.ensureDefault();
  const other = bots.create({ name: "Other" });
  const sharedRepo = path.join(dataDir, "workspace", "shared-project");
  const agentRepo = bots.paths(agent).workspace;
  const otherRepo = path.join(bots.paths(other).workspace, "private-project");

  async function initRepository(directory: string, ahead = false) {
    await mkdir(directory, { recursive: true });
    execFileSync("git", ["init", "--quiet", directory]);
    execFileSync("git", ["-C", directory, "config", "user.name", "Teacup Test"]);
    execFileSync("git", ["-C", directory, "config", "user.email", "teacup-test@example.invalid"]);
    await writeFile(path.join(directory, "tracked.txt"), "before\n");
    execFileSync("git", ["-C", directory, "add", "tracked.txt"]);
    execFileSync("git", ["-C", directory, "commit", "--quiet", "-m", "initial"]);
    if (ahead) {
      const remote = `${directory}-remote.git`;
      execFileSync("git", ["init", "--bare", "--quiet", remote]);
      execFileSync("git", ["-C", directory, "remote", "add", "origin", remote]);
      execFileSync("git", ["-C", directory, "push", "--quiet", "--set-upstream", "origin", "HEAD"]);
      await writeFile(path.join(directory, "ahead.txt"), "ahead\n");
      execFileSync("git", ["-C", directory, "add", "ahead.txt"]);
      execFileSync("git", ["-C", directory, "commit", "--quiet", "-m", "ahead"]);
    }
    await writeFile(path.join(directory, "tracked.txt"), "after\n");
    await writeFile(path.join(directory, "untracked.txt"), "new\n");
  }

  t.after(async () => {
    if (app.server.listening) await new Promise<void>((resolve) => app.server.close(() => resolve()));
    await harness.close(BACKGROUND_CONTEXT);
    app.closeChatMetadata();
    app.closeNotificationSettings();
    bots.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  assert.equal((await fetch(`${base}/api/git/status`)).status, 401);
  const cookie = await pair(base, dataDir);
  const headers = { Cookie: cookie, Origin: base };
  await initRepository(sharedRepo, true);
  await initRepository(agentRepo);
  await initRepository(otherRepo);

  const shared = await (await fetch(`${base}/api/git/status?scope=shared`, { headers })).json() as {
    repositories: Array<{ path: string; ahead: number; files: Array<{ path: string; kind: string }> }>;
  };
  assert.deepEqual(shared.repositories.map((repository) => repository.path), ["shared-project"]);
  assert.equal(shared.repositories[0].ahead, 1);
  assert.deepEqual(shared.repositories[0].files.map((file) => `${file.path}:${file.kind}`).sort(), ["tracked.txt:modified", "untracked.txt:untracked"]);

  const agentStatus = await (await fetch(`${base}/api/git/status?scope=agent&bot=${agent.id}`, { headers })).json() as {
    repositories: Array<{ path: string; files: Array<{ path: string; kind: string }> }>;
  };
  assert.deepEqual(agentStatus.repositories.map((repository) => repository.path), ["."]);
  assert.deepEqual(agentStatus.repositories[0].files.map((file) => file.kind).sort(), ["modified", "untracked"]);

  const otherStatus = await (await fetch(`${base}/api/git/status?scope=agent&bot=${other.id}`, { headers })).json() as {
    repositories: Array<{ path: string }>;
  };
  assert.deepEqual(otherStatus.repositories.map((repository) => repository.path), ["private-project"]);
});

test("uploads dropped files into the workspace without replacing what is there", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-upload-"));
  const config = readConfig({ DATA_DIR: dataDir });
  const { harness, bots } = await openDefaultHarness(config);
  const app = createApp(harness, dataDir, { auth: new Auth(dataDir), dataDir, bots });
  const port = await listen(app.server);
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    if (app.server.listening) await new Promise<void>((resolve) => app.server.close(() => resolve()));
    await harness.close(BACKGROUND_CONTEXT);
    app.closeChatMetadata();
    app.closeNotificationSettings();
    bots.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  assert.equal((await fetch(`${base}/api/files/upload`, { method: "POST", headers: { Origin: base } })).status, 401);
  const cookie = await pair(base, dataDir);
  const headers = { Cookie: cookie, Origin: base };
  const workspace = bots.paths(bots.ensureDefault()).workspace;

  // A multipart body built by hand, so the parser is exercised the way a browser sends one: the
  // boundary, a part per dropped file, and a closing boundary. The CRLF before each delimiter
  // belongs to the delimiter, not the file, so each file's own trailing newline is written before
  // it. One name carries a folder prefix the way a folder drop does, and one carries characters a
  // filesystem would refuse.
  const body = [
    "--teacup-boundary\r\n",
    'Content-Disposition: form-data; name="files"; filename="notes.txt"\r\n',
    "Content-Type: text/plain\r\n\r\n",
    "first drop\n",
    "\r\n--teacup-boundary\r\n",
    'Content-Disposition: form-data; name="files"; filename="project/readme.md"\r\n',
    "Content-Type: text/markdown\r\n\r\n",
    "# From a folder\n",
    "\r\n--teacup-boundary\r\n",
    'Content-Disposition: form-data; name="files"; filename="../escape.txt"\r\n',
    "Content-Type: text/plain\r\n\r\n",
    "stays inside\n",
    "\r\n--teacup-boundary--\r\n",
  ].join("");
  const upload = (payload: string, type = "multipart/form-data; boundary=teacup-boundary") =>
    fetch(`${base}/api/files/upload`, { method: "POST", headers: { ...headers, "Content-Type": type }, body: payload });

  const result = await upload(body);
  assert.equal(result.status, 200, await result.clone().text());
  const { entries } = await result.json() as { entries: Array<{ name: string; path: string }> };
  // Each dropped file's own name is used — a folder prefix never becomes a path — and every file
  // lands directly in the workspace.
  assert.deepEqual(entries.map((entry) => entry.path), ["notes.txt", "readme.md", "escape.txt"]);
  assert.equal(await readFile(path.join(workspace, "notes.txt"), "utf8"), "first drop\n");
  assert.equal(await readFile(path.join(workspace, "readme.md"), "utf8"), "# From a folder\n");
  assert.equal(await readFile(path.join(workspace, "escape.txt"), "utf8"), "stays inside\n");
  // The upload appears in the listing like any other file.
  const tree = await (await fetch(`${base}/api/files`, { headers })).json() as { entries: Array<{ path: string }> };
  assert.deepEqual(tree.entries.map((entry) => entry.path).sort(), ["escape.txt", "notes.txt", "readme.md"]);

  // A second drop of the same name adds a sibling rather than replacing the first. Suffixes count
  // every copy of the name, so they continue from whatever is already in the workspace.
  const second = await upload(body);
  assert.equal(second.status, 200, await second.clone().text());
  const secondEntries = (await second.json() as { entries: Array<{ path: string }> }).entries;
  assert.deepEqual(secondEntries.map((entry) => entry.path), ["notes (3).txt", "readme (3).md", "escape (3).txt"]);
  assert.equal(await readFile(path.join(workspace, "notes (3).txt"), "utf8"), "first drop\n");
  assert.equal(await readFile(path.join(workspace, "notes.txt"), "utf8"), "first drop\n");

  // Without a boundary — or without any parts — the request is refused, and a body cut off before
  // its closing boundary leaves nothing behind.
  assert.equal((await upload(body, "text/plain")).status, 400);
  // An empty body carries no parts at all; the upload is accepted having saved nothing.
  assert.deepEqual(await (await upload("")).json(), { ok: true, entries: [] });
  const truncated = await upload("--teacup-boundary\r\nContent-Disposition: form-data; name=\"files\"; filename=\"partial.txt\"\r\n\r\nnot finished\r\n--teacup-boun");
  assert.equal(truncated.status, 400);
  assert.equal(await readFile(path.join(workspace, "partial.txt"), "utf8").then(() => "present", () => "absent"), "absent");

  // Uploads respect the scope: a drop on the shared workspace lands there, not in the agent's.
  const sharedResult = await fetch(`${base}/api/files/upload?scope=shared`, { method: "POST", headers: { ...headers, "Content-Type": "multipart/form-data; boundary=teacup-boundary" }, body });
  assert.equal(sharedResult.status, 200);
  assert.equal(await readFile(path.join(dataDir, "workspace", "notes.txt"), "utf8"), "first drop\n");
  // The agent's workspace gained the second drop's files but nothing from the shared one.
  const after = await (await fetch(`${base}/api/files`, { headers })).json() as { entries: Array<{ path: string }> };
  // Sorting is by code point, and a space sorts before every letter, so each " (n)" sibling comes
  // before its un-suffixed original.
  assert.deepEqual(after.entries.map((entry) => entry.path).sort(), ["escape (3).txt", "escape.txt", "notes (3).txt", "notes.txt", "readme (3).md", "readme.md"]);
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
  let opened = await openDefaultHarness(config);
  let harness = opened.harness;
  const bots = opened.bots;
  const app = createApp(harness, dataDir, { auth: new Auth(dataDir), dataDir, bots });
  const port = await listen(app.server);
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    if (app.server.listening) await new Promise<void>((resolve) => app.server.close(() => resolve()));
    await harness.close(BACKGROUND_CONTEXT);
    app.closeChatMetadata();
    app.closeNotificationSettings();
    opened.close();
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
  opened = await openDefaultHarness(config);
  harness = opened.harness;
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
  let opened = await openDefaultHarness(config);
  let harness = opened.harness;
  const bots = opened.bots;
  const workspace = bots.paths(opened.bot).workspace;
  const app = createApp(harness, dataDir, { auth: new Auth(dataDir), dataDir, bots });
  const port = await listen(app.server);
  const base = `http://127.0.0.1:${port}`;
  const sockets: WebSocket[] = [];
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    if (app.server.listening) await new Promise<void>((resolve) => app.server.close(() => resolve()));
    await harness.close(BACKGROUND_CONTEXT);
    app.closeChatMetadata();
    app.closeNotificationSettings();
    opened.close();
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
  assert.equal(await readFile(path.join(workspace, "hello.txt"), "utf8"), "hello workspace");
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
  opened = await openDefaultHarness(config);
  harness = opened.harness;
  const restored = await harness.conversation(id as ConversationId, BACKGROUND_CONTEXT);
  assert.ok(restored);
  const entries = await restored.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT);
  assert.equal(entries.items.filter((entry) => entry.model?.some((item) => item.role === "user")).length, 1);
  assert.ok(entries.items.some((entry) => entry.model?.some((item) => item.role === "toolResult")));
  assert.ok(entries.items.some((entry) => entry.model?.some((item) => item.role === "assistant" && item.content.some((part) => part.type === "text" && part.text.includes("File written")))));
});

test("resumes a model request interrupted by shutdown", async (t) => {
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
  let opened = await openDefaultHarness(config);
  let harness = opened.harness;
  t.after(async () => {
    await harness.close(BACKGROUND_CONTEXT);
    opened.close();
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
  opened = await openDefaultHarness(config);
  harness = opened.harness;
  const restored = await harness.conversation(conversation.id, BACKGROUND_CONTEXT);
  assert.ok(restored);
  await restored.waitForIdle(BACKGROUND_CONTEXT);
  const entries = await restored.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT);
  assert.ok(requests >= 3);
  assert.equal(entries.items.filter((entry) => entry.model?.some((item) => item.role === "user")).length, 2);
  assert.ok(entries.items.some((entry) => entry.model?.some((item) => item.role === "assistant" && item.content.some((part) => part.type === "text" && part.text === "Resumed successfully."))));
});

test("creates the default bot, keeps per-bot state apart, and reports the bot set", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-bots-"));
  const config = readConfig({ DATA_DIR: dataDir });
  const { harness, bots, bot, close } = await openDefaultHarness(config);
  const routines = await RoutineManager.open(dataDir, bots);
  const app = createApp(harness, dataDir, { auth: new Auth(dataDir), dataDir, bots, routines });
  const port = await listen(app.server);
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    if (app.server.listening) {
      const closed = once(app.server, "close");
      app.server.close();
      app.server.closeAllConnections();
      await closed;
    }
    await harness.close(BACKGROUND_CONTEXT);
    app.closeChatMetadata();
    app.closeNotificationSettings();
    routines.close();
    close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const cookie = await pair(base, dataDir);
  const headers = { Cookie: cookie, Origin: base, "Content-Type": "application/json" };

  // Routines belong to a bot, so each bot's routine list is separate.
  const defaultRoutine = routines.create({ name: "Default daily", prompt: "Review", schedule: "0 9 * * *" });
  assert.equal(defaultRoutine.botId, bot.id);
  assert.deepEqual((await (await fetch(`${base}/api/routines`, { headers })).json() as { routines: Array<{ id: string }> }).routines.map((item) => item.id), [defaultRoutine.id]);

  // The default bot exists on first open and is stable across store instances.
  assert.deepEqual(bots.list().map(({ slug, name }) => ({ slug, name })), [{ slug: DEFAULT_BOT_SLUG, name: DEFAULT_BOT_NAME }]);
  // A second store on the same file sees the same default bot, and reopening does not create one.
  const reopened = new BotStore(dataDir);
  try {
    assert.equal(reopened.ensureDefault().id, bot.id);
    assert.equal(reopened.list().length, 1);
  } finally {
    reopened.close();
  }
  assert.equal(bots.ensureDefault().id, bot.id);

  const listed = await (await fetch(`${base}/api/bots`, { headers })).json() as { bots: Array<{ id: number; slug: string; name: string }>; activeBotId: number };
  assert.deepEqual(listed.bots.map((item) => item.slug), [DEFAULT_BOT_SLUG]);
  assert.equal(listed.activeBotId, bot.id);

  // Each bot has its own soul file and its own thread list.
  assert.deepEqual(await (await fetch(`${base}/api/soul`, { headers })).json(), { botId: bot.id, content: "" });
  // An unusable bot reference is a missing bot, not a silent fallback to the default one.
  assert.equal((await fetch(`${base}/api/soul?bot=nope`, { headers })).status, 404);
  assert.equal((await fetch(`${base}/api/soul?bot=0`, { headers })).status, 404);
  assert.equal((await fetch(`${base}/api/soul?bot=${DEFAULT_BOT_SLUG}`, { headers })).status, 200);
  assert.equal((await fetch(`${base}/api/soul`, {
    method: "PUT", headers, body: JSON.stringify({ content: "Default soul" }),
  })).status, 200);

  const second = await fetch(`${base}/api/bots`, {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Helper", avatarStyle: "gaze", avatarSeed: "teacup" }),
  });
  assert.equal(second.status, 201);
  const helper = await second.json() as Bot;
  assert.equal(helper.slug, "helper");
  assert.equal(helper.avatarStyle, "gaze");
  assert.equal(helper.avatarSeed, "teacup");
  assert.equal((await fetch(`${base}/api/bots`, {
    method: "POST", headers, body: JSON.stringify({ name: "Duplicate", slug: "helper" }),
  })).status, 400);
  assert.equal((await fetch(`${base}/api/bots`, { method: "POST", headers, body: JSON.stringify({ name: "  " }) })).status, 400);

  assert.deepEqual(await (await fetch(`${base}/api/soul?bot=${helper.id}`, { headers })).json(), { botId: helper.id, content: "" });
  assert.equal((await fetch(`${base}/api/soul`, {
    method: "PUT", headers, body: JSON.stringify({ content: "Helper soul", bot: helper.slug }),
  })).status, 200);
  assert.deepEqual(await (await fetch(`${base}/api/soul`, { headers })).json(), { botId: bot.id, content: "Default soul" });

  const defaultChat = await (await fetch(`${base}/api/sessions`, { method: "POST", headers })).json() as { id: number; botId: number };
  assert.equal(defaultChat.botId, bot.id);
  const helperChat = await (await fetch(`${base}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ bot: helper.id }) })).json() as { id: number; botId: number };
  assert.equal(helperChat.botId, helper.id);
  const timestamp = Date.now();
  const assistantResponse = (modelName: string, outputTokens: number, at = timestamp) => ({
    role: "assistant" as const,
    content: modelName === "model-a"
      ? [{ type: "text" as const, text: "Done" }, { type: "toolCall" as const, id: "tool-1", name: "read", arguments: {} }]
      : [{ type: "text" as const, text: "Done" }],
    api: "openai-completions",
    provider: "openai",
    model: modelName,
    timestamp: at,
    durationMs: 1250,
    stopReason: "stop" as const,
    usage: {
      input: 80,
      output: outputTokens,
      cacheRead: 10,
      cacheWrite: 0,
      totalTokens: 80 + outputTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 },
    },
  });
  await harness.commit(async (tx) => {
    await tx.appendEntry(AssistantEntry, defaultChat.id as ConversationId, { model: [assistantResponse("model-a", 20)] });
    await tx.appendEntry(AssistantEntry, defaultChat.id as ConversationId, { model: [assistantResponse("model-c", 30, timestamp - 10 * 86_400_000)] });
    await tx.appendEntry(AssistantEntry, helperChat.id as ConversationId, { model: [assistantResponse("model-b", 15)] });
  }, BACKGROUND_CONTEXT);
  assert.equal((await fetch(`${base}/api/stats`)).status, 401);
  const allStats = await (await fetch(`${base}/api/stats`, { headers })).json() as StatsSnapshot;
  assert.equal(allStats.periods["30d"].totals.responses, 3);
  assert.equal(allStats.periods["30d"].totals.totalTokens, 305);
  assert.equal(allStats.periods["30d"].totals.conversations, 2);
  assert.equal(allStats.periods["30d"].totals.toolCalls, 1);
  assert.equal(allStats.periods["30d"].totals.catalogEstimatedCost, 0.003);
  assert.equal(allStats.periods["7d"].totals.responses, 2);
  assert.equal(allStats.periods["30d"].models.length, 3);
  const helperStats = await (await fetch(`${base}/api/stats?bot=${helper.id}`, { headers })).json() as StatsSnapshot;
  assert.equal(helperStats.periods["30d"].totals.responses, 1);
  assert.equal(helperStats.periods["30d"].totals.totalTokens, 95);
  assert.deepEqual(helperStats.periods["30d"].bots.map((item) => item.botId), [helper.id]);

  const defaultList = await (await fetch(`${base}/api/sessions`, { headers })).json() as { ids: Array<{ id: number; botId: number }> };
  assert.deepEqual(defaultList.ids.map((chat) => chat.id), [defaultChat.id]);
  const helperList = await (await fetch(`${base}/api/sessions?bot=${helper.id}`, { headers })).json() as { ids: Array<{ id: number }> };
  assert.deepEqual(helperList.ids.map((chat) => chat.id), [helperChat.id]);

  // A chat is only reachable through the bot that owns it. Stopping stays idempotent.
  assert.equal((await fetch(`${base}/api/sessions/${helperChat.id}/stop`, { method: "POST", headers })).status, 200);
  assert.equal((await fetch(`${base}/api/sessions/${helperChat.id}`, {
    method: "PUT", headers, body: JSON.stringify({ title: "Stolen" }),
  })).status, 404);
  assert.equal((await fetch(`${base}/api/sessions/${helperChat.id}/pin`, {
    method: "PUT", headers, body: JSON.stringify({ pinned: true }),
  })).status, 404);
  assert.equal((await fetch(`${base}/api/sessions/${helperChat.id}/pin`, {
    method: "PUT", headers, body: JSON.stringify({ pinned: true, bot: helper.id }),
  })).status, 200);
  assert.equal((await fetch(`${base}/api/sessions/${helperChat.id}/stop`, {
    method: "POST", headers, body: JSON.stringify({ bot: helper.id }),
  })).status, 200);

  const helperRoutine = routines.create({ botId: helper.id, name: "Helper daily", prompt: "Tidy", schedule: "0 8 * * *" });
  assert.equal(helperRoutine.botId, helper.id);
  assert.deepEqual((await (await fetch(`${base}/api/routines?bot=${helper.id}`, { headers })).json() as { routines: Array<{ id: string }> }).routines.map((item) => item.id), [helperRoutine.id]);

  const after = await (await fetch(`${base}/api/bots`, { headers })).json() as { bots: Array<{ slug: string; chatCount: number; routineCount: number }> };
  assert.deepEqual(Object.fromEntries(after.bots.map((item) => [item.slug, item.chatCount])), { bot: 1, helper: 1 });
  assert.deepEqual(Object.fromEntries(after.bots.map((item) => [item.slug, item.routineCount])), { bot: 1, helper: 1 });

  // Renaming works, but the slug is fixed: re-slugging would orphan the bot's directory.
  const renamed = await fetch(`${base}/api/bots/${helper.id}`, {
    method: "PUT", headers, body: JSON.stringify({ name: "Assistant", avatarStyle: "moods", avatarSeed: "new-look" }),
  });
  const renamedBot = await renamed.json() as { name: string; avatarStyle: string; avatarSeed: string };
  assert.equal(renamedBot.name, "Assistant");
  assert.equal(renamedBot.avatarStyle, "moods");
  assert.equal(renamedBot.avatarSeed, "new-look");
  const reSlug = await fetch(`${base}/api/bots/${helper.id}`, {
    method: "PUT", headers, body: JSON.stringify({ slug: "assistant" }),
  });
  assert.equal(reSlug.status, 400);
  assert.equal((await fetch(`${base}/api/bots/${helper.id}`, { headers })).status, 200);

  // Deleting a bot removes it completely: the directory, its chat metadata, and its routines.
  assert.ok(botDirectoryExists(bots.paths(helper).directory));
  assert.equal((await fetch(`${base}/api/bots/${bot.id}`, { method: "DELETE", headers })).status, 400);
  assert.equal((await fetch(`${base}/api/bots/${helper.id}`, { method: "DELETE", headers })).status, 200);
  assert.equal((await fetch(`${base}/api/bots/${helper.id}`, { headers })).status, 404);
  assert.ok(!botDirectoryExists(bots.paths(helper).directory));
  assert.equal(bots.get(helper.id), undefined);
  assert.equal(app.chatMetadata.get(helperChat.id), undefined);
  assert.equal(routines.get(helperRoutine.id), undefined);
  const remaining = await (await fetch(`${base}/api/bots`, { headers })).json() as { bots: Array<{ id: number; chatCount: number; routineCount: number }> };
  assert.deepEqual(remaining.bots.map(({ id }) => id), [bot.id]);
});

test("announces finished replies of user chats and manages notification preferences", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-notify-"));
  let holdModel = false;
  let modelWaiting = false;
  let releaseModel: (() => void) | undefined;
  const model = createServer(async (_req, res) => {
    if (holdModel) {
      holdModel = false;
      modelWaiting = true;
      await new Promise<void>((resolve) => { releaseModel = resolve; });
    }
    const frame = (value: object) => `data: ${JSON.stringify(value)}\n\n`;
    const base = { id: "notify-test", object: "chat.completion.chunk", created: 1, model: "mock" };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(frame({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "Done." }, finish_reason: null }] }));
    res.write(frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    res.end("data: [DONE]\n\n");
  });
  const modelPort = await listen(model);
  const config = readConfig({ DATA_DIR: dataDir, LLM_BASE_URL: `http://127.0.0.1:${modelPort}/v1`, LLM_MODEL: "mock" });
  const opened = await openDefaultHarness(config);
  const { harness, bots } = opened;
  const app = createApp(harness, dataDir, { auth: new Auth(dataDir), dataDir, bots });
  const port = await listen(app.server);
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    releaseModel?.();
    for (const socket of app.sockets.clients) socket.terminate();
    if (app.server.listening) await new Promise<void>((resolve) => app.server.close(() => resolve()));
    await harness.close(BACKGROUND_CONTEXT);
    app.closeChatMetadata();
    app.closeNotificationSettings();
    // Windows keeps a deleted file locked until its handle is released, so give the stores a
    // moment before the data directory is removed.
    await new Promise((resolve) => setTimeout(resolve, 100));
    opened.close();
    await new Promise<void>((resolve) => model.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });
  assert.equal((await fetch(`${base}/api/notification-settings?scope=0`)).status, 401);
  const cookie = await pair(base, dataDir);
  const headers = { Cookie: cookie, Origin: base, "Content-Type": "application/json" };

  // The preferences start on the default, and only valid values are accepted.
  assert.deepEqual(await (await fetch(`${base}/api/notification-settings?scope=0`, { headers })).json(), {
    settings: { global: "inherit", bots: {} }, effective: "inherit",
  });
  assert.equal((await fetch(`${base}/api/notification-settings?scope=9999`, { headers })).status, 404);
  assert.equal((await fetch(`${base}/api/notification-settings`, {
    method: "PUT", headers, body: JSON.stringify({ scope: "0", value: "maybe" }),
  })).status, 400);
  assert.equal((await fetch(`${base}/api/notification-settings`, {
    method: "PUT", headers, body: JSON.stringify({ scope: String(opened.bot.id), value: "maybe" }),
  })).status, 400);
  // A bot pins its own choice; `inherit` hands the decision back to the global setting.
  assert.deepEqual(await (await fetch(`${base}/api/notification-settings`, {
    method: "PUT", headers, body: JSON.stringify({ scope: String(opened.bot.id), value: "off" }),
  })).json(), { scope: opened.bot.id, value: "off" });
  assert.deepEqual(await (await fetch(`${base}/api/notification-settings?scope=${opened.bot.id}`, { headers })).json(), {
    settings: { global: "inherit", bots: { [String(opened.bot.id)]: "off" } }, effective: "off",
  });
  assert.deepEqual(await (await fetch(`${base}/api/notification-settings`, {
    method: "PUT", headers, body: JSON.stringify({ scope: String(opened.bot.id), value: "inherit" }),
  })).json(), { scope: opened.bot.id, value: "inherit" });
  assert.deepEqual(await (await fetch(`${base}/api/notification-settings?scope=${opened.bot.id}`, { headers })).json(), {
    settings: { global: "inherit", bots: {} }, effective: "inherit",
  });
  assert.deepEqual(await (await fetch(`${base}/api/notification-settings`, {
    method: "PUT", headers, body: JSON.stringify({ scope: "0", value: "off" }),
  })).json(), { scope: 0, value: "off" });
  assert.deepEqual(await (await fetch(`${base}/api/notification-settings?scope=${opened.bot.id}`, { headers })).json(), {
    settings: { global: "off", bots: {} }, effective: "off",
  });

  // A live browser follows the chat and receives a reply-ready announcement for a user message.
  const created = await fetch(`${base}/api/sessions`, { method: "POST", headers });
  const { id } = await created.json() as { id: number };
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/live`, { headers: { Cookie: cookie, Origin: base } });
  // Only the announcements are counted: the live view streams a revision per progress commit.
  const announcements: Array<Extract<ServerEvent, { type: "reply-ready" }>> = [];
  const announced = new Promise<void>((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error("No reply-ready announcement arrived")), 15000);
    socket.on("message", (data) => {
      const event = JSON.parse(String(data)) as ServerEvent;
      if (event.type === "reply-ready") { announcements.push(event); clearTimeout(deadline); resolve(); }
    });
    socket.on("error", reject);
  });
  await new Promise<void>((resolve) => socket.once("open", resolve));
  socket.send(JSON.stringify({ open: id, botId: opened.bot.id }));
  const sent = await fetch(`${base}/api/sessions/${id}/messages`, {
    method: "POST", headers, body: JSON.stringify({ content: "Hello", requestId: "notify-1" }),
  });
  assert.equal(sent.status, 202);
  await announced;
  const ready = announcements[0];
  assert.equal(ready.id, id);
  assert.equal(ready.botId, opened.bot.id);
  assert.equal(ready.body, "Done.");

  // Steers during one run are coalesced into a single announcement after the run becomes idle.
  holdModel = true;
  const first = await fetch(`${base}/api/sessions/${id}/messages`, {
    method: "POST", headers, body: JSON.stringify({ content: "Work on this", requestId: "notify-steer-1" }),
  });
  assert.equal(first.status, 202);
  await waitFor(() => modelWaiting, "held model response");
  const steer = await fetch(`${base}/api/sessions/${id}/messages`, {
    method: "POST", headers, body: JSON.stringify({ content: "Also do this", requestId: "notify-steer-2" }),
  });
  assert.equal(steer.status, 202);
  const retry = await fetch(`${base}/api/sessions/${id}/messages`, {
    method: "POST", headers, body: JSON.stringify({ content: "Also do this", requestId: "notify-steer-2" }),
  });
  assert.equal(retry.status, 202);
  assert.deepEqual(await retry.json(), await steer.json());
  assert.equal(announcements.length, 1, "announced while the model was still working");
  assert.ok(releaseModel);
  releaseModel();
  await waitFor(() => announcements.length >= 2, "steered reply announcement");
  const conversation = await harness.conversation(id as ConversationId, BACKGROUND_CONTEXT);
  assert.ok(conversation);
  await conversation.waitForIdle(BACKGROUND_CONTEXT);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(announcements.length, 2, "one run produced multiple announcements");
  assert.equal(announcements[1].body, "Done.");

  // A chat marked as a routine's never announces, even for a message submitted through the API.
  app.chatMetadata.markRoutine(id, opened.bot.id);
  const before = announcements.length;
  const resent = await fetch(`${base}/api/sessions/${id}/messages`, {
    method: "POST", headers, body: JSON.stringify({ content: "Hello again", requestId: "notify-2" }),
  });
  assert.equal(resent.status, 202);
  await conversation.waitForIdle(BACKGROUND_CONTEXT);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(announcements.length, before, "a routine chat announced a reply");
  socket.close();
});

test("keeps the shared workspace apart from each bot's private workspace", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-workspaces-"));
  const config = readConfig({ DATA_DIR: dataDir });
  const { harness, bots, bot, close } = await openDefaultHarness(config);
  const shared = path.join(dataDir, "workspace");
  t.after(async () => {
    await harness.close(BACKGROUND_CONTEXT);
    close();
    await rm(dataDir, { recursive: true, force: true });
  });

  // Both workspaces exist from the start, so shared work has somewhere to go before any chat runs.
  const helper = bots.create({ name: "Helper" });
  assert.equal(bots.paths(bot).workspace, path.join(dataDir, "bots", DEFAULT_BOT_SLUG, "workspace"));
  assert.equal(bots.paths(helper).workspace, path.join(dataDir, "bots", helper.slug, "workspace"));
  assert.notEqual(bots.paths(bot).workspace, shared);
  await mkdir(shared, { recursive: true });
  await writeFile(path.join(shared, "startup.js"), "");
  await writeFile(path.join(bots.paths(bot).workspace, "notes.txt"), "private");

  // Deleting a bot removes its own directory and leaves shared code and other bots' files alone.
  await rm(bots.paths(helper).directory, { recursive: true, force: true });
  const chatMetadata = new ChatMetadataStore(dataDir);
  try {
    assert.equal(bots.delete(helper.id, { chatMetadata }), true);
  } finally {
    chatMetadata.close();
  }
  assert.equal(await readFile(path.join(shared, "startup.js"), "utf8"), "");
  assert.equal(await readFile(path.join(bots.paths(bot).workspace, "notes.txt"), "utf8"), "private");
  assert.equal(bots.get(helper.id), undefined);
});
