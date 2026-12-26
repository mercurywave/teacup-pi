import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { readConfig } from "../server/config.js";
import { BotStore } from "../server/bots.js";
import { openDefaultHarness } from "./helpers.js";
import { RoutineManager } from "../server/routines.js";
import { ChatMetadataStore } from "../server/chat-metadata.js";
import { BoardStore } from "../server/board-store.js";

test("persists routines and registers exactly two routine tools", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-routines-"));
  // One bot store for the whole test: two stores on one database would keep it locked on Windows.
  const bots = new BotStore(dataDir);
  const bot = bots.ensureDefault();
  const routines = await RoutineManager.open(dataDir, bots);
  const { harness, close } = await openDefaultHarness(readConfig({ DATA_DIR: dataDir }), { routines });
  routines.attachHarness(harness);
  routines.start();
  t.after(async () => {
    routines.close();
    await harness.close(BACKGROUND_CONTEXT);
    close();
    bots.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const root = await harness.root(BACKGROUND_CONTEXT);
  const agent = await root.agent(BACKGROUND_CONTEXT);
  assert.ok(agent.tools.some((tool) => tool.name === "list_routines"));
  const manage = agent.tools.find((tool) => tool.name === "manage_routine");
  assert.ok(manage);
  assert.equal((manage.parameters as { type?: string }).type, "object");

  const created = routines.create({
    name: "Morning review",
    prompt: "Review today's workspace changes.",
    schedule: "0 9 * * *",
    timezone: "UTC",
  });
  assert.equal(created.enabled, true);
  assert.ok(created.nextRunAt);
  assert.equal(created.botId, bot.id);

  const updated = routines.update(created.id, {
    name: "Afternoon review",
    prompt: "Review today's workspace changes and report risks.",
    enabled: false,
  });
  assert.equal(updated.name, "Afternoon review");
  assert.equal(updated.enabled, false);
  assert.equal(updated.nextRunAt, null);
  assert.equal(routines.list().length, 1);

  assert.equal(routines.delete(created.id), true);
  assert.equal(routines.delete(created.id), false);
  assert.equal(routines.list().length, 0);
});

test("validates routine schedules and timezones", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-routines-validation-"));
  const bots = new BotStore(dataDir);
  bots.ensureDefault();
  const routines = await RoutineManager.open(dataDir, bots);
  t.after(() => {
    routines.close();
    bots.close();
    void rm(dataDir, { recursive: true, force: true });
  });

  assert.throws(() => routines.create({
    name: "Bad timezone",
    prompt: "Do work",
    schedule: "0 9 * * *",
    timezone: "Not/AZone",
  }), /Unknown timezone/);
  assert.throws(() => routines.create({
    name: "Bad schedule",
    prompt: "Do work",
    schedule: "definitely not cron",
  }), /Invalid schedule/);
  assert.throws(() => routines.create({ botId: 999, name: "Missing bot", prompt: "Do work", schedule: "0 9 * * *" }), /Bot not found/);
});

test("keeps each bot's routines separate", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-routines-bots-"));
  const bots = new BotStore(dataDir);
  const bot = bots.ensureDefault();
  const other = bots.create({ name: "Helper" });
  const routines = await RoutineManager.open(dataDir, bots);
  t.after(() => {
    routines.close();
    bots.close();
    void rm(dataDir, { recursive: true, force: true });
  });

  routines.create({ name: "Default job", prompt: "Default", schedule: "0 9 * * *" });
  routines.create({ botId: other.id, name: "Helper job", prompt: "Helper", schedule: "0 8 * * *" });
  assert.deepEqual(routines.list().map((routine) => routine.name).sort(), ["Default job", "Helper job"]);
  assert.deepEqual(routines.list(bot.id).map((routine) => routine.name), ["Default job"]);
  assert.deepEqual(routines.list(other.id).map((routine) => routine.name), ["Helper job"]);
  assert.deepEqual(Object.fromEntries([...routines.counts()].map(([id, count]) => [bots.get(id)!.slug, count])), { bot: 1, helper: 1 });
  assert.equal(routines.delete(routines.list(other.id)[0].id), true);
  assert.deepEqual(routines.list(other.id), []);
  assert.deepEqual(routines.list(bot.id).map((routine) => routine.name), ["Default job"]);
});

test("routine tools use the calling conversation's bot", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-routine-tools-"));
  let call: { name: string; arguments: string };
  let result = "";
  const model = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as { messages: Array<{ role: string; content: unknown }> };
    const last = body.messages.at(-1);
    const hasResult = last?.role === "tool";
    if (hasResult) result = JSON.stringify(last.content);
    const delta = hasResult
      ? { role: "assistant", content: "Done." }
      : { role: "assistant", tool_calls: [{ index: 0, id: "routine-call", type: "function", function: call }] };
    const base = { id: "routine-tools", object: "chat.completion.chunk", created: 1, model: "mock" };
    const frame = (value: object) => `data: ${JSON.stringify(value)}\n\n`;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(frame({ ...base, choices: [{ index: 0, delta, finish_reason: null }] }));
    res.write(frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: hasResult ? "stop" : "tool_calls" }] }));
    res.end("data: [DONE]\n\n");
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const address = model.address();
  assert.ok(address && typeof address !== "string");
  const bots = new BotStore(dataDir);
  const defaultBot = bots.ensureDefault();
  const other = bots.create({ name: "Other" });
  const routines = await RoutineManager.open(dataDir, bots);
  const metadata = new ChatMetadataStore(dataDir);
  const config = readConfig({ DATA_DIR: dataDir, LLM_BASE_URL: `http://127.0.0.1:${address.port}/v1`, LLM_MODEL: "mock" });
  const opened = await openDefaultHarness(config, { routines }, { bots });
  t.after(async () => {
    await opened.harness.close(BACKGROUND_CONTEXT);
    routines.close();
    metadata.close();
    opened.close();
    await new Promise<void>((resolve) => model.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });

  const defaultRoutine = routines.create({ botId: defaultBot.id, name: "Default only", prompt: "Default", schedule: "0 9 * * *", enabled: false });
  const parent = await opened.harness.createConversation({ ownership: { kind: "ownerless" } }, BACKGROUND_CONTEXT);
  metadata.ensure(parent.id, other.id);
  async function invoke(name: string, args: object, owner: "other" | "child" | "unknown") {
    const conversation = await opened.harness.createConversation({ ownership: { kind: "ownerless" } }, BACKGROUND_CONTEXT);
    if (owner === "other") metadata.ensure(conversation.id, other.id);
    if (owner === "child") metadata.associateChild(parent.id, conversation.id);
    call = { name, arguments: JSON.stringify(args) };
    result = "";
    const submission = await conversation.submit({ type: "input", content: "Use the requested tool.", requestId: "test" }, BACKGROUND_CONTEXT);
    assert.equal((await submission.wait(BACKGROUND_CONTEXT)).status, "done");
    return { conversationId: conversation.id, result };
  }

  const created = await invoke("manage_routine", {
    action: "create", name: "Other job", prompt: "Work", schedule: "0 8 * * *", enabled: false,
  }, "other");
  const otherRoutine = routines.list(other.id)[0];
  assert.ok(otherRoutine);
  assert.equal(otherRoutine.sourceConversationId, created.conversationId);
  assert.match(created.result, /Created routine/);
  assert.deepEqual(routines.list(defaultBot.id).map((routine) => routine.name), ["Default only"]);
  const listed = await invoke("list_routines", {}, "child");
  assert.match(listed.result, /Other job/);
  assert.doesNotMatch(listed.result, /Default only/);
  for (const action of ["update", "delete"]) {
    const denied = await invoke("manage_routine", { action, id: defaultRoutine.id, name: "Changed" }, "other");
    assert.match(denied.result, /Routine not found/);
  }
  assert.equal(routines.get(defaultRoutine.id)?.name, "Default only");
  const updated = await invoke("manage_routine", { action: "update", id: otherRoutine.id, name: "Changed" }, "child");
  assert.match(updated.result, /Updated routine/);
  assert.equal(routines.get(otherRoutine.id)?.name, "Changed");
  const missingOwner = await invoke("list_routines", {}, "unknown");
  assert.match(missingOwner.result, /No bot is associated with conversation/);
  const missingCreator = await invoke("manage_routine", {
    action: "create", name: "Unowned", prompt: "Work", schedule: "0 9 * * *",
  }, "unknown");
  assert.match(missingCreator.result, /No bot is associated with conversation/);
  assert.equal(routines.list().length, 2);
  const deleted = await invoke("manage_routine", { action: "delete", id: otherRoutine.id }, "other");
  assert.match(deleted.result, /Deleted routine/);
  assert.equal(routines.get(otherRoutine.id), undefined);
});

test("routine runs create runnable automatically completing tasks", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-routine-model-"));
  const bots = new BotStore(dataDir);
  bots.ensureDefault();
  const other = bots.create({ name: "Other" });
  const routines = await RoutineManager.open(dataDir, bots);
  const boardStore = new BoardStore(dataDir);
  routines.attachTaskStore(boardStore);
  const config = readConfig({ DATA_DIR: dataDir });
  const opened = await openDefaultHarness(config, { routines }, { bots });
  routines.attachHarness(opened.harness);
  const routine = routines.create({ botId: other.id, name: "Run", prompt: "Hello", schedule: "* * * * * *" });
  routines.start();
  t.after(async () => {
    boardStore.close();
    routines.close();
    await opened.harness.close(BACKGROUND_CONTEXT);
    opened.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const deadline = Date.now() + 7000;
  while (routines.get(routine.id)?.lastStatus !== "done" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(routines.get(routine.id)?.lastStatus, "done");
  const task = boardStore.list(other.id)[0];
  assert.equal(task.title, "Run");
  assert.equal(task.description, "Hello");
  assert.equal(task.status, "runnable");
  assert.deepEqual(task.tags, ["routine", "Run"]);
  assert.equal(task.autoDone, true);
});
