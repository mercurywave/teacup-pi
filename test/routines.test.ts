import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { readConfig } from "../server/config.js";
import { openHarness } from "../server/harness.js";
import { RoutineManager } from "../server/routines.js";

test("persists routines and registers exactly two routine tools", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-routines-"));
  const routines = await RoutineManager.open(dataDir);
  const harness = await openHarness(readConfig({ DATA_DIR: dataDir }), undefined, routines);
  routines.attachHarness(harness);
  routines.start();
  t.after(async () => {
    routines.close();
    await harness.close(BACKGROUND_CONTEXT);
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
  const routines = await RoutineManager.open(dataDir);
  t.after(() => {
    routines.close();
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
});
