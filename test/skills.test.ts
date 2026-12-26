import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { readConfig } from "../server/config.js";
import { openDefaultHarness } from "./helpers.js";
import { listBotSkills, skillBody } from "../server/skills.js";

test("lists effective bot and built-in skill content", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-skill-browser-"));
  const builtInSkillsDir = path.join(dataDir, "built-in");
  const botSkillsDir = path.join(dataDir, "bot", "skills");
  await mkdir(path.join(builtInSkillsDir, "review-code"), { recursive: true });
  await mkdir(path.join(botSkillsDir, "my-workflow"), { recursive: true });
  await mkdir(path.join(botSkillsDir, "review-code"), { recursive: true });
  await writeFile(path.join(builtInSkillsDir, "review-code", "SKILL.md"), "---\nname: review-code\ndescription: Built-in review.\n---\n\n# Review\n\nCheck regressions.\n");
  await writeFile(path.join(botSkillsDir, "my-workflow", "SKILL.md"), "---\nname: my-workflow\ndescription: A bot workflow.\ndisable-model-invocation: true\n---\n\n## Steps\n\nDo the thing.\n");
  await writeFile(path.join(botSkillsDir, "review-code", "SKILL.md"), "---\nname: review-code\ndescription: Bot review.\n---\n\n# Bot review\n\nFollow bot conventions.\n");
  t.after(async () => { await rm(dataDir, { recursive: true, force: true }); });

  const skills = await listBotSkills({
    directory: path.join(dataDir, "bot"),
    soul: path.join(dataDir, "bot", "SOUL.md"),
    workspace: path.join(dataDir, "bot", "workspace"),
    home: path.join(dataDir, "bot", "home"),
    skills: botSkillsDir,
  }, builtInSkillsDir);

  assert.deepEqual(skills.map((skill) => skill.name), ["my-workflow", "review-code"]);
  assert.equal(skills[0].source, "bot");
  assert.equal(skills[0].disableModelInvocation, true);
  assert.match(skills[0].content, /Do the thing/);
  assert.doesNotMatch(skills[0].content, /^---/);
  assert.equal(skills[1].source, "bot");
  assert.match(skills[1].description, /Bot review/);
  assert.match(skills[1].content, /Follow bot conventions/);
  assert.equal(skillBody("Plain instructions"), "Plain instructions");
});

test("discovers persistent skills and lets the model read them in existing chats", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-skills-"));
  const builtInSkillsDir = path.join(dataDir, "built-in-skills");
  await mkdir(builtInSkillsDir);
  let fileToRead = "";
  const bodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
  let requestSkill = false;
  const model = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as typeof bodies[number];
    bodies.push(body);
    const read = requestSkill && body.messages.at(-1)?.role !== "tool";
    if (read) requestSkill = false;
    const delta = read
      ? { role: "assistant", tool_calls: [{ index: 0, id: "skill-read", type: "function", function: { name: "read", arguments: JSON.stringify({ path: fileToRead }) } }] }
      : { role: "assistant", content: "Done." };
    const base = { id: "skill-test", object: "chat.completion.chunk", created: 1, model: "mock" };
    const frame = (value: object) => `data: ${JSON.stringify(value)}\n\n`;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(frame({ ...base, choices: [{ index: 0, delta, finish_reason: null }] }));
    res.write(frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: read ? "tool_calls" : "stop" }] }));
    res.end("data: [DONE]\n\n");
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const address = model.address();
  assert.ok(address && typeof address !== "string");
  const config = readConfig({ DATA_DIR: dataDir, LLM_BASE_URL: `http://127.0.0.1:${address.port}/v1`, LLM_MODEL: "mock" });
  let opened = await openDefaultHarness(config, builtInSkillsDir);
  const skillDir = path.join(opened.bots.paths(opened.bot).skills, "review-code");
  const skillFile = path.join(skillDir, "SKILL.md");
  fileToRead = skillFile;
  let harness = opened.harness;
  t.after(async () => {
    await harness.close(BACKGROUND_CONTEXT);
    opened.close();
    await new Promise<void>((resolve) => model.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });
  let conversation = await harness.createConversation({ ownership: { kind: "ownerless" } }, BACKGROUND_CONTEXT);
  const send = async (id: string) => {
    await conversation.submit({ type: "input", content: "Review this", requestId: id }, BACKGROUND_CONTEXT);
    await conversation.waitForIdle(BACKGROUND_CONTEXT);
  };
  const system = (index: number) => JSON.stringify(bodies[index].messages.filter((message) => message.role === "system"));

  await send("skills-empty");
  assert.doesNotMatch(system(0), /available_skills/);

  await mkdir(skillDir);
  await writeFile(skillFile, "---\nname: review-code\ndescription: Review code carefully.\n---\n\nCheck for subtle regressions.\n");
  requestSkill = true;
  await send("skills-added");
  assert.match(system(1), /review-code/);
  assert.match(system(1), /Review code carefully/);
  assert.ok(system(1).includes(JSON.stringify(skillFile).slice(1, -1)));
  assert.doesNotMatch(system(1), /Check for subtle regressions/);
  assert.match(JSON.stringify(bodies[2].messages.filter((message) => message.role === "tool")), /Check for subtle regressions/);

  await writeFile(skillFile, "---\nname: review-code\ndescription: Inspect changed code.\n---\n\nNew instructions.\n");
  await send("skills-edited");
  assert.match(system(3), /Inspect changed code/);
  assert.doesNotMatch(system(3), /Review code carefully/);

  const id = conversation.id;
  await harness.close(BACKGROUND_CONTEXT);
  opened = await openDefaultHarness(config, builtInSkillsDir);
  harness = opened.harness;
  const restored = await harness.conversation(id, BACKGROUND_CONTEXT);
  assert.ok(restored);
  conversation = restored;
  await send("skills-restarted");
  assert.match(system(4), /Inspect changed code/);

  await writeFile(skillFile, "---\nname: review-code\ndescription: Inspect changed code.\ndisable-model-invocation: true\n---\n\nHidden instructions.\n");
  await send("skills-disabled");
  assert.doesNotMatch(system(5), /available_skills/);

  await rm(skillFile);
  await send("skills-removed");
  assert.doesNotMatch(system(6), /available_skills/);

  const builtInDir = path.join(builtInSkillsDir, "review-code");
  const builtInFile = path.join(builtInDir, "SKILL.md");
  await mkdir(builtInDir);
  await writeFile(builtInFile, "---\nname: review-code\ndescription: Built-in review.\n---\n\nBuilt-in instructions.\n");
  fileToRead = builtInFile;
  requestSkill = true;
  await send("built-in-added");
  assert.match(system(7), /Built-in review/);
  assert.ok(system(7).includes(JSON.stringify(builtInFile).slice(1, -1)));
  assert.match(JSON.stringify(bodies[8].messages.filter((message) => message.role === "tool")), /Built-in instructions/);

  const otherSkillDir = path.join(opened.bots.paths(opened.bot).skills, "other-skill");
  await mkdir(otherSkillDir);
  await writeFile(path.join(otherSkillDir, "SKILL.md"), "---\nname: other-skill\ndescription: Another volume skill.\n---\n\nOther instructions.\n");
  await writeFile(skillFile, "---\nname: review-code\ndescription: Volume override.\n---\n\nVolume instructions.\n");
  await send("volume-overrides");
  assert.match(system(9), /Volume override/);
  assert.match(system(9), /Another volume skill/);
  assert.doesNotMatch(system(9), /Built-in review/);
  assert.ok(system(9).includes(JSON.stringify(skillFile).slice(1, -1)));

  await writeFile(skillFile, "---\nname: review-code\ndescription: Volume override.\ndisable-model-invocation: true\n---\n\nHidden instructions.\n");
  await send("volume-disabled");
  assert.match(system(10), /Another volume skill/);
  assert.doesNotMatch(system(10), /review-code|Built-in review|Volume override/);
  await rm(skillFile);
  await send("built-in-restored");
  assert.match(system(11), /Built-in review/);
  assert.match(system(11), /Another volume skill/);
});

test("advertises built-in skills and lets the agent read a skill and screenshot", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-built-in-skill-"));
  const skillFile = path.resolve("skills", "install-dependencies", "SKILL.md");
  const screenshot = path.join(dataDir, "screenshot.png");
  const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aXcAAAAASUVORK5CYII=";
  await writeFile(screenshot, Buffer.from(image, "base64"));
  const bodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
  const model = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    bodies.push(JSON.parse(Buffer.concat(chunks).toString()));
    const read = bodies.length <= 2;
    const delta = read
      ? { role: "assistant", tool_calls: [{ index: 0, id: `read-${bodies.length}`, type: "function", function: { name: "read", arguments: JSON.stringify({ path: bodies.length === 1 ? skillFile : screenshot }) } }] }
      : { role: "assistant", content: "Done." };
    const base = { id: "dependency-skill-test", object: "chat.completion.chunk", created: 1, model: "mock" };
    const frame = (value: object) => `data: ${JSON.stringify(value)}\n\n`;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(frame({ ...base, choices: [{ index: 0, delta, finish_reason: null }] }));
    res.write(frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: read ? "tool_calls" : "stop" }] }));
    res.end("data: [DONE]\n\n");
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const address = model.address();
  assert.ok(address && typeof address !== "string");
  const opened = await openDefaultHarness(readConfig({ DATA_DIR: dataDir, LLM_BASE_URL: `http://127.0.0.1:${address.port}/v1`, LLM_MODEL: "mock" }));
  const harness = opened.harness;
  t.after(async () => {
    await harness.close(BACKGROUND_CONTEXT);
    opened.close();
    await new Promise<void>((resolve) => model.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });
  const conversation = await harness.createConversation({ ownership: { kind: "ownerless" } }, BACKGROUND_CONTEXT);
  await conversation.submit({ type: "input", content: "Install the dependencies", requestId: "built-in-dependencies" }, BACKGROUND_CONTEXT);
  await conversation.waitForIdle(BACKGROUND_CONTEXT);
  assert.equal(bodies.length, 3);
  const system = JSON.stringify(bodies[0].messages.filter((message) => message.role === "system"));
  assert.match(system, /install-dependencies/);
  assert.match(system, /host-apps/);
  assert.match(system, /kanban/);
  assert.match(system, /kanban-app-integration/);
  assert.match(system, /browser/);
  assert.match(system, /ticket/);
  assert.match(system, /skill-writing/);
  assert.ok(system.includes(JSON.stringify(skillFile).slice(1, -1)));
  const result = JSON.stringify(bodies[1].messages.filter((message) => message.role === "tool"));
  assert.match(result, /startup\.js/);
  assert.match(result, /idempotent/);
  assert.ok(JSON.stringify(bodies[2].messages).includes(image));
});
