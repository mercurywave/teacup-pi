import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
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
import { modelSettingsFor } from "../server/model-settings.js";
import { openHarness } from "../server/harness.js";

test("board tasks and queue settings persist, stay bot-scoped, and support ordering", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-board-store-"));
  let store = new BoardStore(dataDir);
  t.after(async () => { store.close(); await rm(dataDir, { recursive: true, force: true }); });
  const first = store.create(1, { title: "First", status: "runnable", autoDone: true });
  const second = store.create(1, { title: "Second", status: "runnable" });
  store.update(1, first.id, { tags: ["backend", "urgent", "Backend"] });
  store.create(2, { title: "Other", status: "runnable" });
  assert.throws(() => store.get(2, first.id), /not found/);
  const transferred = store.transfer(1, first.id, 2);
  assert.equal(transferred.botId, 2);
  assert.equal(transferred.status, "runnable");
  assert.equal(store.get(2, first.id).title, "First");
  assert.throws(() => store.get(1, first.id), /not found/);
  store.setRun(2, first.id, "running", null);
  assert.throws(() => store.transfer(2, first.id, 1), /Stop the task/);
  store.update(1, second.id, { position: first.position });
  assert.deepEqual(store.list(1).map((task) => task.title), ["Second"]);
  store.setQueue({ paused: true, concurrency: 2, maxContinuations: 3, timeoutHours: 4 });
  store.setInstructions(1, "Use a branch");
  store.setRun(2, first.id, "idle", null);
  store.comment(2, first.id, "A decision");
  store.close();
  store = new BoardStore(dataDir);
  assert.deepEqual(store.queue(), { paused: true, concurrency: 2, maxContinuations: 3, timeoutHours: 4 });
  assert.equal(store.instructions(1), "Use a branch");
  assert.equal(store.instructions(2), "");
  assert.equal(store.get(2, first.id).comments[0].body, "A decision");
  assert.deepEqual(store.get(2, first.id).tags, ["backend", "urgent"]);
  assert.equal(store.get(2, first.id).autoDone, true);
  assert.throws(() => store.setQueue({ concurrency: 0 }), /Concurrency/);
});

test("task priority controls runnable selection and persists", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-board-priority-"));
  const store = new BoardStore(dataDir);
  t.after(async () => { store.close(); await rm(dataDir, { recursive: true, force: true }); });

  const low = store.create(1, { title: "Low", status: "runnable", priority: "low" });
  const unset = store.create(1, { title: "Unset", status: "runnable" });
  const high = store.create(1, { title: "High", status: "runnable", priority: "high" });

  assert.equal(store.next()?.id, high.id);
  store.setRun(1, high.id, "running", null);
  assert.equal(store.next()?.id, unset.id);
  store.setRun(1, unset.id, "running", null);
  assert.equal(store.next()?.id, low.id);
  assert.equal(store.get(1, high.id).priority, "high");
  assert.equal(store.get(1, unset.id).priority, null);
  assert.equal(store.get(1, low.id).priority, "low");
  assert.throws(() => store.update(1, low.id, { priority: "urgent" }), /Priority/);
  store.update(1, low.id, { priority: null });
  assert.equal(store.get(1, low.id).priority, null);
});

test("task edits during a run preserve the outcome comment and require review", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-board-conflict-"));
  const store = new BoardStore(dataDir);
  t.after(async () => { store.close(); await rm(dataDir, { recursive: true, force: true }); });
  const task = store.create(1, { title: "Task", status: "runnable" });
  store.setRun(1, task.id, "running", null);
  store.update(1, task.id, { tags: ["updated"] });

  const result = store.finish(1, task.id, task.revision, "Finished and checked.");

  assert.equal(result.status, "runnable");
  assert.equal(result.runState, "needs_input");
  assert.match(result.error ?? "", /result was added as a comment.*move it to Review or resume it/);
  assert.equal(result.comments.length, 1);
  assert.equal(result.comments[0].body, "Finished and checked.");
});

test("automatically done tasks finish in Done", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-board-auto-done-"));
  const store = new BoardStore(dataDir);
  t.after(async () => { store.close(); await rm(dataDir, { recursive: true, force: true }); });
  const task = store.create(1, { title: "Routine task", status: "runnable", tags: ["routine", "Daily"], autoDone: true });

  store.setRun(1, task.id, "running", null);
  const result = store.finish(1, task.id, task.revision, "Finished and checked.");

  assert.equal(result.status, "done");
  assert.equal(result.runState, "idle");
  assert.equal(result.autoDone, true);
  assert.equal(result.comments[0].body, "Finished and checked.");
});

test("profiles persist per bot, validate references, and clear assignments when deleted", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-board-profiles-"));
  let store = new BoardStore(dataDir);
  t.after(async () => { store.close(); await rm(dataDir, { recursive: true, force: true }); });
  const queue = store.saveProfile(1, null, { name: "Queue", model: "queue-model", thinkingLevel: "high" });
  const taskProfile = store.saveProfile(1, null, { name: "Task", model: null, thinkingLevel: null });
  assert.throws(() => store.saveProfile(1, null, { name: "Bad", model: null, thinkingLevel: "invalid" }), /thinking/);
  assert.throws(() => store.setQueueProfile(2, queue.id), /Profile/);
  assert.throws(() => store.create(2, { title: "Wrong bot", profileId: queue.id }), /Profile/);
  store.setQueueProfile(1, queue.id);
  const task = store.create(1, { title: "Task", profileId: taskProfile.id });
  assert.equal(store.taskProfile(task)?.id, taskProfile.id);
  store.close();
  store = new BoardStore(dataDir);
  assert.equal(store.queueProfile(1), queue.id);
  assert.equal(store.get(1, task.id).profileId, taskProfile.id);
  assert.equal(store.taskProfile(store.update(1, task.id, { profileId: null }))?.id, queue.id);
  store.update(1, task.id, { profileId: taskProfile.id });
  store.deleteProfile(1, taskProfile.id);
  assert.equal(store.get(1, task.id).profileId, null);
  assert.equal(store.taskProfile(store.get(1, task.id))?.id, queue.id);
  store.deleteProfile(1, queue.id);
  assert.equal(store.queueProfile(1), null);
});

test("existing boards migrate without changing tasks", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-board-migration-"));
  const store = new BoardStore(dataDir);
  const task = store.create(1, { title: "Existing" });
  store.close();
  const db = new DatabaseSync(path.join(dataDir, "config", "board.sqlite"));
  db.exec("ALTER TABLE tasks DROP COLUMN profile_id");
  db.close();
  const migrated = new BoardStore(dataDir);
  t.after(async () => { migrated.close(); await rm(dataDir, { recursive: true, force: true }); });
  assert.equal(migrated.get(1, task.id).profileId, null);
  assert.equal(migrated.queueProfile(1), null);
  assert.deepEqual(migrated.profiles(1), []);
});

test("chat profiles are restored when the harness reopens", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-chat-profile-"));
  const config = readConfig({ DATA_DIR: dataDir, LLM_BASE_URL: "http://127.0.0.1:12345/v1", LLM_MODEL: "default-model" });
  const opened = await openDefaultHarness(config);
  let harness = opened.harness;
  const store = new BoardStore(dataDir);
  const metadata = new ChatMetadataStore(dataDir);
  t.after(async () => {
    metadata.close();
    store.close();
    await harness.close(BACKGROUND_CONTEXT);
    opened.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const chat = await harness.createConversation({ ownership: { kind: "ownerless" } }, BACKGROUND_CONTEXT);
  metadata.ensure(chat.id, opened.bot.id);
  const profile = store.saveProfile(opened.bot.id, null, { name: "Careful", model: "profile-model", thinkingLevel: "high" });
  store.setChatProfile(opened.bot.id, chat.id, profile.id);
  await harness.close(BACKGROUND_CONTEXT);
  harness = await openHarness(config, opened.bot, opened.bots.paths(opened.bot));
  const restored = await harness.conversation(chat.id, BACKGROUND_CONTEXT);
  const agent = await restored?.agent(BACKGROUND_CONTEXT);
  assert.equal(agent?.model?.modelId, "profile-model");
  assert.equal(agent?.thinkingLevel, "high");
  store.deleteProfile(opened.bot.id, profile.id);
  assert.equal(store.chatProfile(opened.bot.id, chat.id), undefined);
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

test("task and comment images persist as user attachments", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-board-images-"));
  let store = new BoardStore(dataDir);
  t.after(async () => { store.close(); await rm(dataDir, { recursive: true, force: true }); });
  const image = {
    type: "image" as const,
    mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aXcAAAAASUVORK5CYII=",
  };
  const task = store.create(1, { title: "Image task", images: [image] });
  assert.equal(task.comments[0].author, "user");
  assert.deepEqual(task.comments[0].images, [image]);
  assert.deepEqual(store.userComment(1, task.id, "", false, [image]).comments[1].images, [image]);
  assert.throws(() => store.userComment(1, task.id, "", false), /Comment/);
  assert.throws(() => store.create(1, { title: "Invalid image", images: [{ ...image, mimeType: "image/jpeg" }] }), /Invalid image/);

  store.close();
  store = new BoardStore(dataDir);
  assert.deepEqual(store.get(1, task.id).comments.map((comment) => comment.images), [[image], [image]]);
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
  const idea = store.create(1, { title: "Idea", status: "ideas" });
  const reviewToComplete = store.create(1, { title: "Review to complete", status: "review" });
  const secondReviewToComplete = store.create(1, { title: "Second review to complete", status: "review" });
  const other = store.create(2, { title: "Other", status: "staging" });
  assert.equal(store.bulkAction(1, "resume-all"), 2);
  assert.equal(store.get(1, running.id).runState, "running");
  assert.equal(store.get(1, interrupted.id).runState, "idle");
  assert.equal(store.bulkAction(1, "stage-all"), 1);
  assert.equal(store.get(1, idea.id).status, "staging");
  assert.equal(store.bulkAction(1, "run-all"), 3);
  assert.equal(store.bulkAction(1, "complete-all"), 2);
  assert.equal(store.get(1, reviewToComplete.id).status, "done");
  assert.equal(store.get(1, secondReviewToComplete.id).status, "done");
  const reviewToResubmit = store.create(1, { title: "Review to resubmit", status: "review" });
  assert.equal(store.bulkAction(1, "resubmit-all"), 1);
  assert.deepEqual(store.list(1).filter((task) => task.status === "runnable").map((task) => task.id),
    [queued.id, waiting.id, interrupted.id, running.id, first.id, second.id, idea.id, reviewToResubmit.id]);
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
      : request === 2
        ? 'TEACUP_TASK_OUTCOME: {"status":"review","summary":"Finished and checked. ![Screenshot](./screenshots/result.png)"}'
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
  const modelSettings = modelSettingsFor(opened.harness);
  modelSettings.set(firstBot.id, { model: null, contextWindow: null, maxTokens: null, thinkingLevel: "low", compactionPreset: null, codeModeEnabled: null }, [firstBot.id, secondBot.id]);
  const queueProfile = board.store.saveProfile(firstBot.id, null, { name: "Queue", model: "queue-model", thinkingLevel: "high" });
  const taskProfile = board.store.saveProfile(firstBot.id, null, { name: "Task", model: "task-model", thinkingLevel: null });
  board.store.setQueueProfile(firstBot.id, queueProfile.id);
  t.after(async () => {
    await board.close();
    await opened.harness.close(BACKGROUND_CONTEXT);
    opened.close();
    await new Promise<void>((resolve) => model.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });
  board.store.setQueue({ paused: true });
  const taskImage = {
    type: "image",
    mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aXcAAAAASUVORK5CYII=",
  };
  const first = board.store.create(firstBot.id, { title: "First task", status: "runnable", profileId: taskProfile.id, images: [taskImage] });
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
  assert.equal(JSON.parse(bodies[0]).model, "task-model");
  assert.ok(bodies[0].includes(taskImage.data));
  assert.equal(JSON.parse(bodies[0]).reasoning_effort, "low");
  assert.match(bodies[0], /do not call teacup-board comment, update, or move/);
  assert.match(bodies[0], /Your summary will be posted as a task comment/);
  assert.match(bodies[0], /Do not include images unless the task explicitly requests one/);
  assert.doesNotMatch(bodies[0], /teacup-board update .*tags array/);
  assert.equal(JSON.parse(bodies[2]).model, "mock");
  assert.match(bodies[1], /Still working/);
  const completed = board.store.get(firstBot.id, first.id);
  assert.deepEqual(completed.comments[0].images, [taskImage]);
  assert.equal(completed.comments[1].body, "Finished and checked. ![Screenshot](./screenshots/result.png)");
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
  assert.ok(bodies.slice(3, 5).some((body) => {
    const request = JSON.parse(body);
    return request.model === "queue-model" && request.reasoning_effort === "high";
  }));
  const inheritProfile = board.store.saveProfile(firstBot.id, null, { name: "Inherited model", model: null, thinkingLevel: "max" });
  const fifth = board.store.create(firstBot.id, { title: "Needs an answer", status: "runnable", profileId: inheritProfile.id });
  board.kick();
  const inputDeadline = Date.now() + 8000;
  while (board.store.get(firstBot.id, fifth.id).runState !== "needs_input" && Date.now() < inputDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(board.store.get(firstBot.id, fifth.id).runState, "needs_input");
  assert.equal(JSON.parse(bodies[5]).model, "mock");
  assert.equal(JSON.parse(bodies[5]).reasoning_effort, "max");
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
  const createdProfile = await fetch(`${base}/api/board/profiles?bot=${opened.bot.id}`, {
    method: "POST", headers, body: JSON.stringify({ name: "Careful", model: "model-a", thinkingLevel: "high" }),
  });
  assert.equal(createdProfile.status, 200);
  const profile = await createdProfile.json() as { id: string };
  const listedProfiles = await fetch(`${base}/api/board/profiles?bot=${opened.bot.id}`, { headers });
  assert.deepEqual((await listedProfiles.json() as { profiles: Array<{ id: string }> }).profiles.map((item) => item.id), [profile.id]);
  const otherProfiles = await fetch(`${base}/api/board/profiles?bot=${other.id}`, { headers });
  assert.deepEqual(await otherProfiles.json(), { profiles: [] });
  const defaultProfile = await fetch(`${base}/api/board/queue-profile?bot=${opened.bot.id}`, {
    method: "PUT", headers, body: JSON.stringify({ profileId: profile.id }),
  });
  assert.equal(defaultProfile.status, 200);
  const wrongProfile = await fetch(`${base}/api/board/queue-profile?bot=${other.id}`, {
    method: "PUT", headers, body: JSON.stringify({ profileId: profile.id }),
  });
  assert.equal(wrongProfile.status, 400);
  const task = await boardControlRequest(dataDir, { botId: opened.bot.id, action: "create", title: "From CLI" }) as { id: string };
  const wrongStatus = await fetch(`${base}/api/board/tasks/${task.id}/chat?bot=${opened.bot.id}`, {
    method: "POST", headers,
  });
  assert.equal(wrongStatus.status, 400);
  const moved = await fetch(`${base}/api/board/tasks/${task.id}?bot=${opened.bot.id}`, {
    method: "PUT", headers, body: JSON.stringify({ status: "runnable", profileId: profile.id }),
  });
  assert.equal(moved.status, 200);
  const listed = await fetch(`${base}/api/board?bot=${opened.bot.id}`, { headers });
  const data = await listed.json() as { tasks: Array<{ id: string; status: string; profileId: string }>; queue: { paused: boolean }; queueProfileId: string; profiles: Array<{ id: string }> };
  assert.equal(data.tasks[0].status, "runnable");
  assert.equal(data.tasks[0].profileId, profile.id);
  assert.equal(data.queueProfileId, profile.id);
  assert.equal(data.profiles[0].id, profile.id);
  assert.equal(data.queue.paused, true);
  const deletedProfile = await fetch(`${base}/api/board/profiles/${profile.id}?bot=${opened.bot.id}`, { method: "DELETE", headers });
  assert.equal(deletedProfile.status, 200);
  assert.equal(board.store.get(opened.bot.id, task.id).profileId, null);
  board.store.setRun(opened.bot.id, task.id, "needs_input", "Question");
  const comment = await fetch(`${base}/api/board/tasks/${task.id}/comments?bot=${opened.bot.id}`, {
    method: "POST", headers, body: JSON.stringify({
      body: "", images: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aXcAAAAASUVORK5CYII=" }],
    }),
  });
  assert.equal(comment.status, 200);
  assert.equal(board.store.get(opened.bot.id, task.id).comments.at(-1)?.images.length, 1);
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
  const transferable = board.store.create(opened.bot.id, { title: "Transfer me", status: "review" });
  const transferred = await boardControlRequest(dataDir, {
    botId: opened.bot.id,
    action: "transfer",
    id: transferable.id,
    botName: other.name,
  }) as { botId: number; status: string };
  assert.equal(transferred.botId, other.id);
  assert.equal(transferred.status, "review");
  assert.equal(board.store.get(other.id, transferable.id).title, "Transfer me");
  await assert.rejects(boardControlRequest(dataDir, {
    botId: opened.bot.id,
    action: "transfer",
    id: transferable.id,
    botName: other.name,
  }), /not found/);
  const hidden = await opened.harness.createConversation({ ownership: { kind: "ownerless" } }, BACKGROUND_CONTEXT);
  app.chatMetadata.markTask(hidden.id, opened.bot.id);
  const sessions = await fetch(`${base}/api/sessions?bot=${opened.bot.id}`, { headers });
  const chats = await sessions.json() as { ids: Array<{ id: number }> };
  assert.ok(!chats.ids.some((chat) => chat.id === hidden.id));
});
