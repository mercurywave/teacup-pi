import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { readConfig } from "../server/config.js";
import { BotStore } from "../server/bots.js";
import { openDefaultHarness } from "./helpers.js";
import { RoutineManager } from "../server/routines.js";

test("persists routines and registers exactly two routine tools", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-routines-"));
  // One bot store for the whole test: two stores on one database would keep it locked on Windows.
  const bots = new BotStore(dataDir);
  const bot = bots.ensureDefault();
  const routines = await RoutineManager.open(dataDir, bots);
  const { harness, close } = await openDefaultHarness(readConfig({ DATA_DIR: dataDir }), { routines, bots });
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
