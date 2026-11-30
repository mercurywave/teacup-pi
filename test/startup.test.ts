import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { readConfig } from "../server/config.js";
import { openHarness } from "../server/harness.js";
import { runStartup } from "../server/startup.js";

test("runs persistent startup code and opens a recovery chat on failure", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-startup-"));
  const requests: string[] = [];
  const model = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    requests.push(Buffer.concat(chunks).toString());
    const base = { id: "startup-test", object: "chat.completion.chunk", created: 1, model: "mock" };
    const frame = (value: object) => `data: ${JSON.stringify(value)}\n\n`;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(frame({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "Investigated." }, finish_reason: null }] }));
    res.write(frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    res.end("data: [DONE]\n\n");
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const address = model.address();
  assert.ok(address && typeof address !== "string");
  const config = readConfig({ DATA_DIR: dataDir, LLM_BASE_URL: `http://127.0.0.1:${address.port}/v1`, LLM_MODEL: "mock" });
  let harness = await openHarness(config);
  t.after(async () => {
    await harness.close(context);
    await new Promise<void>((resolve) => model.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });

  const workspace = path.join(dataDir, "workspace");
  const script = path.join(workspace, "startup.js");
  let notifications = 0;
  const notify = async () => { notifications++; };
  const run = () => runStartup(dataDir, harness, notify, new AbortController().signal);
  await run();
  assert.equal((await harness.commit((tx) => tx.scanConversations({}, 100), context)).items.length, 0);

  await writeFile(script, `require("node:fs").writeFileSync("started.txt", process.cwd());`);
  await run();
  assert.equal(await readFile(path.join(workspace, "started.txt"), "utf8"), workspace);
  assert.equal(notifications, 0);

  await writeFile(script, `console.log("setup output"); console.error("setup failed"); process.exit(7);`);
  await run();
  assert.equal(notifications, 1);
  const conversations = await harness.commit((tx) => tx.scanConversations({}, 100), context);
  assert.equal(conversations.items.length, 1);
  const conversation = await harness.conversation(conversations.items[0].id, context);
  assert.ok(conversation);
  await conversation.waitForIdle(context);
  assert.equal(requests.length, 1);
  assert.match(requests[0], /attempt to fix the error/);
  assert.match(requests[0], /explain what went wrong/);
  assert.match(requests[0], /code 7/);
  assert.match(requests[0], /setup output/);
  assert.match(requests[0], /setup failed/);

  await harness.close(context);
  harness = await openHarness(config);
  const restored = await harness.conversation(conversation.id, context);
  assert.ok(restored);
  const entries = await restored.entries({ order: "ascending" }, 100, undefined, context);
  assert.ok(entries.items.some((entry) => entry.model?.some((item) => item.role === "assistant"
    && item.content.some((part) => part.type === "text" && part.text === "Investigated."))));

  await writeFile(script, "const = ;");
  await run();
  assert.equal(notifications, 2);
  const afterSyntaxError = await harness.commit((tx) => tx.scanConversations({}, 100), context);
  assert.equal(afterSyntaxError.items.length, 2);
  const second = afterSyntaxError.items.find((item) => item.id !== conversation.id);
  assert.ok(second);
  const syntaxChat = await harness.conversation(second.id, context);
  assert.ok(syntaxChat);
  await syntaxChat.waitForIdle(context);
  assert.equal(requests.length, 2);
  assert.match(requests[1], /SyntaxError/);
});

test("shutdown aborts startup without creating a recovery chat", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-startup-abort-"));
  const harness = await openHarness(readConfig({ DATA_DIR: dataDir }));
  t.after(async () => {
    await harness.close(context);
    await rm(dataDir, { recursive: true, force: true });
  });
  const workspace = path.join(dataDir, "workspace");
  await writeFile(path.join(workspace, "startup.js"), `require("node:fs").writeFileSync("running", ""); setInterval(() => {}, 1000);`);
  const controller = new AbortController();
  const startup = runStartup(dataDir, harness, async () => { assert.fail("Unexpected recovery chat"); }, controller.signal);
  const deadline = Date.now() + 10000;
  for (;;) {
    try {
      await readFile(path.join(workspace, "running"));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  controller.abort();
  await startup;
  assert.equal((await harness.commit((tx) => tx.scanConversations({}, 100), context)).items.length, 0);
});
