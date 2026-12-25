import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { BoardStore } from "../server/board-store.js";
import { BoardManager } from "../server/board.js";
import { openBoardControl, closeBoardControl } from "../server/board-control.js";
import { boardControlRequest } from "../server/board-control-client.js";
import { createApp } from "../server/app.js";
import { Auth } from "../server/auth.js";
import { BotStore } from "../server/bots.js";
import { ChatMetadataStore } from "../server/chat-metadata.js";
import { readConfig } from "../server/config.js";
import { openDefaultHarness } from "./helpers.js";

test("board tasks and queue settings persist, stay bot-scoped, and support ordering", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-board-store-"));
  let store = new BoardStore(dataDir);
  t.after(async () => { store.close(); await rm(dataDir, { recursive: true, force: true }); });
  const first = store.create(1, { title: "First", status: "runnable" });
  const second = store.create(1, { title: "Second", status: "runnable" });
  store.create(2, { title: "Other", status: "runnable" });
  assert.throws(() => store.get(2, first.id), /not found/);
  store.update(1, second.id, { position: first.position });
  assert.deepEqual(store.list(1).map((task) => task.title), ["Second", "First"]);
  store.setQueue({ paused: true, concurrency: 2, maxContinuations: 3, timeoutHours: 4 });
  store.setInstructions(1, "Use a branch");
  store.comment(1, first.id, "A decision");
  store.close();
  store = new BoardStore(dataDir);
  assert.deepEqual(store.queue(), { paused: true, concurrency: 2, maxContinuations: 3, timeoutHours: 4 });
  assert.equal(store.instructions(1), "Use a branch");
  assert.equal(store.instructions(2), "");
  assert.equal(store.get(1, first.id).comments[0].body, "A decision");
  assert.throws(() => store.setQueue({ concurrency: 0 }), /Concurrency/);
});

test("user comments resume only tasks needing input and resubmission is atomic", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-board-comment-"));
  const store = new BoardStore(dataDir);
  t.after(async () => { store.close(); await rm(dataDir, { recursive: true, force: true }); });
  const waiting = store.create(1, { title: "Waiting", status: "runnable" });
  const interrupted = store.create(1, { title: "Interrupted", status: "runnable" });
  const review = store.create(1, { title: "Review", status: "review" });
  store.setRun(1, waiting.id, "needs_input", "Question");
  store.setRun(1, interrupted.id, "interrupted", "Stopped");
  assert.equal(store.userComment(1, waiting.id, "Answer", false).runState, "idle");
  assert.equal(store.userComment(1, interrupted.id, "Note", false).runState, "interrupted");
  assert.equal(store.userComment(1, review.id, "Feedback", false).status, "review");
  assert.throws(() => store.userComment(1, review.id, " ", true), /Comment/);
  assert.equal(store.get(1, review.id).comments.length, 1);
  assert.throws(() => store.userComment(1, waiting.id, "Wrong status", true), /review/);
  assert.equal(store.get(1, waiting.id).comments.length, 1);
  const resubmitted = store.userComment(1, review.id, "Please revise", true);
  assert.equal(resubmitted.status, "runnable");
  assert.equal(resubmitted.comments.at(-1)?.body, "Please revise");
  assert.equal(store.next([waiting.id])?.id, review.id);
});

test("bulk board actions are ordered, bot-scoped, and leave running tasks alone", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-board-bulk-"));
  const store = new BoardStore(dataDir);
  t.after(async () => { store.close(); await rm(dataDir, { recursive: true, force: true }); });
  const queued = store.create(1, { title: "Queued", status: "runnable" });
  const waiting = store.create(1, { title: "Waiting", status: "runnable" });
  const interrupted = store.create(1, { title: "Interrupted", status: "runnable" });
  const running = store.create(1, { title: "Running", status: "runnable" });
  store.setRun(1, waiting.id, "needs_input", "Question");
  store.setRun(1, interrupted.id, "interrupted", "Stopped");
  store.setRun(1, running.id, "running", null);
  const first = store.create(1, { title: "First", status: "staging" });
  const second = store.create(1, { title: "Second", status: "staging" });
  const review = store.create(1, { title: "Review", status: "review" });
  const other = store.create(2, { title: "Other", status: "staging" });
  assert.equal(store.bulkAction(1, "resume-all"), 2);
  assert.equal(store.get(1, running.id).runState, "running");
  assert.equal(store.get(1, interrupted.id).runState, "idle");
  assert.equal(store.bulkAction(1, "run-all"), 2);
  assert.equal(store.bulkAction(1, "resubmit-all"), 1);
  assert.deepEqual(store.list(1).filter((task) => task.status === "runnable").map((task) => task.id),
    [queued.id, waiting.id, interrupted.id, running.id, first.id, second.id, review.id]);
  assert.equal(store.get(2, other.id).status, "staging");
  assert.throws(() => store.bulkAction(1, "unknown"), /Invalid/);
});

test("global queue pauses across bots and continues an incomplete task in the same conversation", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-board-run-"));
  let requests = 0;
  let active = 0;
  let maxActive = 0;
  const bodies: string[] = [];
  const model = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    bodies.push(Buffer.concat(chunks).toString());
    requests++;
    const request = requests;
    active++;
    maxActive = Math.max(active, maxActive);
    await new Promise((resolve) => setTimeout(resolve, 40));
    const content = request === 1 ? "Still working." : request === 6
      ? 'TEACUP_TASK_OUTCOME: {"status":"needs_input","summary":"Which approach?"}'
      : 'TEACUP_TASK_OUTCOME: {"status":"review","summary":"Finished and checked."}';
    const base = { id: "board", object: "chat.completion.chunk", created: 1, model: "mock" };
    const frame = (value: object) => `data: ${JSON.stringify(value)}\n\n`;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(frame({ ...base, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] }));
    res.write(frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    res.end("data: [DONE]\n\n");
    active--;
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const address = model.address();
  assert.ok(address && typeof address !== "string");
  const bots = new BotStore(dataDir);
  const firstBot = bots.ensureDefault();
  const secondBot = bots.create({ name: "Other" });
  const config = readConfig({ DATA_DIR: dataDir, LLM_BASE_URL: `http://127.0.0.1:${address.port}/v1`, LLM_MODEL: "mock" });
  const opened = await openDefaultHarness(config, undefined, { bots });
  const board = new BoardManager(dataDir, bots, opened.harness);
  t.after(async () => {
    await board.close();
    await opened.harness.close(BACKGROUND_CONTEXT);
    opened.close();
    await new Promise<void>((resolve) => model.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });
  board.store.setQueue({ paused: true });
  const first = board.store.create(firstBot.id, { title: "First task", status: "runnable" });
  const second = board.store.create(secondBot.id, { title: "Second task", status: "runnable" });
  await board.start();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(requests, 0);
  board.store.setQueue({ paused: false });
  board.kick();
  const deadline = Date.now() + 8000;
  while ((board.store.get(firstBot.id, first.id).status !== "review" || board.store.get(secondBot.id, second.id).status !== "review") && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(board.store.get(firstBot.id, first.id).status, "review");
  assert.equal(board.store.get(secondBot.id, second.id).status, "review");
  assert.equal(requests, 3);
  assert.equal(maxActive, 1);
  assert.match(bodies[1], /Still working/);
  const completed = board.store.get(firstBot.id, first.id);
  assert.equal(completed.comments[0].body, "Finished and checked.");
  assert.ok(completed.runChatId);
  const metadata = new ChatMetadataStore(dataDir);
  try { assert.equal(metadata.get(completed.runChatId)?.isTask, true); } finally { metadata.close(); }
  board.store.setQueue({ concurrency: 2 });
  const third = board.store.create(firstBot.id, { title: "Third task", status: "runnable" });
  const fourth = board.store.create(secondBot.id, { title: "Fourth task", status: "runnable" });
  board.kick();
  const parallelDeadline = Date.now() + 8000;
  while ((board.store.get(firstBot.id, third.id).status !== "review" || board.store.get(secondBot.id, fourth.id).status !== "review") && Date.now() < parallelDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(board.store.get(firstBot.id, third.id).status, "review");
  assert.equal(board.store.get(secondBot.id, fourth.id).status, "review");
  assert.equal(maxActive, 2);
  const fifth = board.store.create(firstBot.id, { title: "Needs an answer", status: "runnable" });
  board.kick();
  const inputDeadline = Date.now() + 8000;
  while (board.store.get(firstBot.id, fifth.id).runState !== "needs_input" && Date.now() < inputDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(board.store.get(firstBot.id, fifth.id).runState, "needs_input");
  board.comment(firstBot.id, fifth.id, "Use approach A", false);
  const resumeDeadline = Date.now() + 8000;
  while (board.store.get(firstBot.id, fifth.id).status !== "review" && Date.now() < resumeDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(board.store.get(firstBot.id, fifth.id).status, "review");
  assert.match(bodies[6], /Use approach A/);
});

test("a timed-out run is continued once and then requires attention", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-board-timeout-"));
  let requests = 0;
  const model = createServer((_req, res) => {
    requests++;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.flushHeaders();
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const address = model.address();
  assert.ok(address && typeof address !== "string");
  const config = readConfig({ DATA_DIR: dataDir, LLM_BASE_URL: `http://127.0.0.1:${address.port}/v1`, LLM_MODEL: "mock" });
  const opened = await openDefaultHarness(config);
  const board = new BoardManager(dataDir, opened.bots, opened.harness);
  t.after(async () => {
    await board.close();
    await opened.harness.close(BACKGROUND_CONTEXT);
    opened.close();
    model.closeAllConnections();
    await new Promise<void>((resolve) => model.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });
  board.store.setQueue({ timeoutHours: 0.0001 });
  const task = board.store.create(opened.bot.id, { title: "Slow", status: "runnable" });
  await board.start();
  const deadline = Date.now() + 8000;
  while (board.store.get(opened.bot.id, task.id).runState !== "needs_input" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const result = board.store.get(opened.bot.id, task.id);
  assert.equal(result.runState, "needs_input");
  assert.match(result.error ?? "", /timed out twice/);
  assert.equal(requests, 2);
});

test("the board HTTP and CLI control surfaces share bot-scoped tasks and hide task chats", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-board-api-"));
  const opened = await openDefaultHarness(readConfig({ DATA_DIR: dataDir }));
  const other = opened.bots.create({ name: "Other" });
  const board = new BoardManager(dataDir, opened.bots, opened.harness);
  board.store.setQueue({ paused: true });
  const control = await openBoardControl(dataDir, board, opened.bots);
  await board.start();
  const app = createApp(opened.harness, dataDir, {
    auth: new Auth(dataDir), dataDir, bots: opened.bots, board,
  });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const address = app.server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
    await closeBoardControl(control, dataDir);
    await board.close();
    await opened.harness.close(BACKGROUND_CONTEXT);
    app.closeChatMetadata();
    app.closeNotificationSettings();
    opened.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const { code } = JSON.parse(await readFile(path.join(dataDir, "config", "auth.json"), "utf8")) as { code: string };
  const paired = await fetch(`${base}/api/auth/pair`, {
    method: "POST", headers: { Origin: base, "Content-Type": "application/json" }, body: JSON.stringify({ code }),
  });
  assert.equal(paired.status, 200);
  const cookie = paired.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie);
  const headers = { Origin: base, Cookie: cookie, "Content-Type": "application/json" };
  const task = await boardControlRequest(dataDir, { botId: opened.bot.id, action: "create", title: "From CLI" }) as { id: string };
  const moved = await fetch(`${base}/api/board/tasks/${task.id}?bot=${opened.bot.id}`, {
    method: "PUT", headers, body: JSON.stringify({ status: "runnable" }),
  });
  assert.equal(moved.status, 200);
  const listed = await fetch(`${base}/api/board?bot=${opened.bot.id}`, { headers });
  const data = await listed.json() as { tasks: Array<{ id: string; status: string }>; queue: { paused: boolean } };
  assert.equal(data.tasks[0].status, "runnable");
  assert.equal(data.queue.paused, true);
  board.store.setRun(opened.bot.id, task.id, "needs_input", "Question");
  const comment = await fetch(`${base}/api/board/tasks/${task.id}/comments?bot=${opened.bot.id}`, {
    method: "POST", headers, body: JSON.stringify({ body: "Answer" }),
  });
  assert.equal(comment.status, 200);
  assert.equal(board.store.get(opened.bot.id, task.id).runState, "idle");
  const review = board.store.create(opened.bot.id, { title: "Review", status: "review" });
  const resubmitted = await fetch(`${base}/api/board/tasks/${review.id}/comments?bot=${opened.bot.id}`, {
    method: "POST", headers, body: JSON.stringify({ body: "Revise", resubmit: true }),
  });
  assert.equal(resubmitted.status, 200);
  assert.equal(board.store.get(opened.bot.id, review.id).status, "runnable");
  const staged = board.store.create(opened.bot.id, { title: "Staged", status: "staging" });
  const bulk = await fetch(`${base}/api/board/actions?bot=${opened.bot.id}`, {
    method: "POST", headers, body: JSON.stringify({ action: "run-all" }),
  });
  assert.deepEqual(await bulk.json(), { count: 1 });
  assert.equal(board.store.get(opened.bot.id, staged.id).status, "runnable");
  const wrongBot = await fetch(`${base}/api/board/tasks/${task.id}?bot=${other.id}`, {
    method: "PUT", headers, body: JSON.stringify({ title: "Wrong bot" }),
  });
  assert.equal(wrongBot.status, 400);
  await assert.rejects(boardControlRequest(dataDir, { botId: other.id, action: "get", id: task.id }), /not found/);
  const hidden = await opened.harness.createConversation({ ownership: { kind: "ownerless" } }, BACKGROUND_CONTEXT);
  app.chatMetadata.markTask(hidden.id, opened.bot.id);
  const sessions = await fetch(`${base}/api/sessions?bot=${opened.bot.id}`, { headers });
  const chats = await sessions.json() as { ids: Array<{ id: number }> };
  assert.ok(!chats.ids.some((chat) => chat.id === hidden.id));
});
