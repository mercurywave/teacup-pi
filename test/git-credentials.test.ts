import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { configure } from "@earendil-works/pi-durable";
import { BotStore } from "../server/bots.js";
import { ChatMetadataStore } from "../server/chat-metadata.js";
import { readConfig } from "../server/config.js";
import { GitCredentialStore, gitShellEnv, gitTarget } from "../server/git-credentials.js";
import { modelSettingsFor } from "../server/model-settings.js";
import { openDefaultHarness } from "./helpers.js";

const exec = promisify(execFile);

test("Git uses bot credentials, global fallback, and path precedence without exposing tokens", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-git-"));
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const auth = req.headers.authorization;
    if (auth) seen.push(Buffer.from(auth.slice(6), "base64").toString());
    if (auth !== `Basic ${Buffer.from("bot:bot-token").toString("base64")}`
      && auth !== `Basic ${Buffer.from("global:global-token").toString("base64")}`) {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="git"' });
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/x-git-upload-pack-advertisement" });
    res.end("001e# service=git-upload-pack\n00000000");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const store = new GitCredentialStore(dataDir);
  store.set(0, { ...gitTarget(base), username: "global", password: "global-token" });
  store.set(0, { ...gitTarget(`${base}/team`), username: "global", password: "global-token" });
  store.set(1, { ...gitTarget(base), username: "bot", password: "bot-token" });
  const run = (botId: number | undefined, url = `${base}/team/repo.git`) => exec("git", ["ls-remote", url], {
    env: { ...process.env, ...gitShellEnv(dataDir, botId) },
  });
  const first = await run(1);
  assert.doesNotMatch(first.stdout + first.stderr, /bot-token|global-token/);
  assert.equal(seen.at(-1), "bot:bot-token");
  await run(2);
  assert.equal(seen.at(-1), "global:global-token");
  assert.equal(store.find(2, gitTarget(`${base}/team/repo.git`))?.path, "team");
  assert.equal(store.find(2, gitTarget(`${base}/teammate/repo.git`))?.path, "");
  assert.equal(store.find(1, gitTarget(`https://127.0.0.1:${address.port}/team`)), undefined);
  assert.equal(store.find(1, gitTarget(base), "global"), undefined);
  store.set(1, { ...gitTarget(base), username: "bot", password: "wrong-token" });
  const start = seen.length;
  await assert.rejects(run(1));
  assert.deepEqual(seen.slice(start), ["bot:wrong-token"]);
  await assert.rejects(run(undefined), /No bot identity/);
  store.close();
});

test("CLI manages metadata and stdin secrets; bot deletion removes its credentials", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-git-cli-"));
  t.after(async () => { await rm(dataDir, { recursive: true, force: true }); });
  const bots = new BotStore(dataDir);
  bots.ensureDefault();
  const bot = bots.create({ name: "Other", slug: "other" });
  const metadata = new ChatMetadataStore(dataDir);
  metadata.ensure(10, bot.id);
  metadata.associateChild(10, 11);
  metadata.associateChild(11, 12);
  assert.equal(metadata.botIdForConversation(12), bot.id);
  assert.throws(() => metadata.associateChild(99, 13), /No bot/);
  const cli = async (args: string[], input = "") => {
    const child = spawn(process.execPath, ["--import", "tsx", "server/git-credential-cli.ts", ...args], {
      cwd: process.cwd(), env: { ...process.env, DATA_DIR: dataDir }, stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.stdin.end(input);
    const [code] = await once(child, "close");
    return { code, stdout, stderr };
  };
  const target = "http://forgejo:3000/team";
  assert.equal((await cli(["set", "--bot", "other", target, "bot"], "my-secret\n")).code, 0);
  const listing = await cli(["list", "--bot", "other"]);
  assert.equal(listing.code, 0);
  assert.match(listing.stdout, /forgejo:3000/);
  assert.doesNotMatch(listing.stdout + listing.stderr, /my-secret/);
  assert.equal((await cli(["set", "--global", target, "shared"], "global-secret")).code, 0);
  assert.equal((await cli(["remove", "--global", target])).code, 0);
  assert.notEqual((await cli(["remove", "--global", target])).code, 0);
  const store = new GitCredentialStore(dataDir);
  assert.equal(store.find(bot.id, gitTarget(target))?.password, "my-secret");
  bots.delete(bot.id, { chatMetadata: metadata });
  assert.equal(store.find(bot.id, gitTarget(target)), undefined);
  assert.equal(metadata.botIdForConversation(12), undefined);
  store.close();
  metadata.close();
  bots.close();
});

test("harness supplies the owning bot's credential to its shell and subagent", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-git-harness-"));
  const seen: string[] = [];
  const forge = createServer((req, res) => {
    const auth = req.headers.authorization;
    if (!auth) {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="git"' }).end();
      return;
    }
    seen.push(Buffer.from(auth.slice(6), "base64").toString());
    res.writeHead(200, { "Content-Type": "application/x-git-upload-pack-advertisement" });
    res.end("001e# service=git-upload-pack\n00000000");
  });
  forge.listen(0, "127.0.0.1");
  await once(forge, "listening");
  const address = forge.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/repo.git`;
  const modelBodies: string[] = [];
  const model = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const text = Buffer.concat(chunks).toString();
    modelBodies.push(text);
    const body = JSON.parse(text) as { messages: Array<{ role: string; content: unknown }> };
    const hasResult = body.messages.at(-1)?.role === "tool";
    const isChild = text.includes("foreground sub-agent");
    const delegate = !isChild && text.includes("delegate this");
    const call = delegate
      ? { name: "subagent", arguments: JSON.stringify({ task: "run git" }) }
      : { name: "bash", arguments: JSON.stringify({ command: `git ls-remote ${url}` }) };
    const delta = hasResult
      ? { role: "assistant", content: "Done." }
      : { role: "assistant", tool_calls: [{ index: 0, id: "call_git", type: "function", function: call }] };
    const base = { id: "git-test", object: "chat.completion.chunk", created: 1, model: "mock" };
    const frame = (value: object) => `data: ${JSON.stringify(value)}\n\n`;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(frame({ ...base, choices: [{ index: 0, delta, finish_reason: null }] }));
    res.write(frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: hasResult ? "stop" : "tool_calls" }] }));
    res.end("data: [DONE]\n\n");
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const modelAddress = model.address();
  assert.ok(modelAddress && typeof modelAddress !== "string");
  const config = readConfig({ DATA_DIR: dataDir, LLM_BASE_URL: `http://127.0.0.1:${modelAddress.port}/v1`, LLM_MODEL: "mock" });
  const opened = await openDefaultHarness(config);
  const { harness, bots } = opened;
  const other = bots.create({ name: "Other", slug: "other" });
  const otherWorkspace = bots.paths(other).workspace;
  await mkdir(otherWorkspace, { recursive: true });
  const metadata = new ChatMetadataStore(dataDir);
  const credentials = new GitCredentialStore(dataDir);
  credentials.set(0, { ...gitTarget(url), username: "shared", password: "shared-secret" });
  credentials.set(other.id, { ...gitTarget(url), username: "other", password: "other-secret" });
  credentials.close();
  t.after(async () => {
    await harness.close(BACKGROUND_CONTEXT);
    metadata.close();
    opened.close();
    await new Promise<void>((resolve) => model.close(() => resolve()));
    await new Promise<void>((resolve) => forge.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });
  const root = await harness.createConversation({ ownership: { kind: "ownerless" } }, BACKGROUND_CONTEXT);
  metadata.ensure(root.id, opened.bot.id);
  await (await root.submit({ type: "input", content: "run git", requestId: "root" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
  assert.equal(seen.at(-1), "shared:shared-secret");

  const second = await harness.createConversation({ ownership: { kind: "ownerless" } }, BACKGROUND_CONTEXT);
  const settings = modelSettingsFor(harness);
  settings.set(other.id, {
    model: "other-model",
    contextWindow: 16000,
    maxTokens: 500,
    thinkingLevel: null,
    compactionPreset: null,
  }, [opened.bot.id, other.id]);
  const modelRef = settings.reference(other.id);
  assert.ok(modelRef);
  await harness.commit((tx) => configure(tx, second.id, { cwd: otherWorkspace, model: modelRef }), BACKGROUND_CONTEXT);
  metadata.ensure(second.id, other.id);
  await (await second.submit({ type: "input", content: "delegate this", requestId: "child" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
  assert.equal(seen.at(-1), "other:other-secret");
  const childBody = modelBodies.find((body) => body.includes("foreground sub-agent"));
  assert.ok(childBody);
  assert.equal((JSON.parse(childBody) as { model: string }).model, "other-model");
  assert.doesNotMatch(modelBodies.join("\n"), /shared-secret|other-secret/);
});
