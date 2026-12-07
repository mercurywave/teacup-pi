import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readStartupFailure } from "../server/startup-failure.js";
import { runStartup } from "../server/startup.js";

test("persists startup failures and clears them after a successful run", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-startup-"));
  t.after(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });

  const workspace = path.join(dataDir, "workspace");
  await mkdir(workspace, { recursive: true });
  const script = path.join(workspace, "startup.js");
  let broadcasts = 0;
  const broadcast = async () => { broadcasts++; };
  const run = () => runStartup(dataDir, broadcast, new AbortController().signal);

  await run();
  assert.equal(await readStartupFailure(dataDir), null);
  assert.equal(broadcasts, 1);

  await writeFile(script, `require("node:fs").writeFileSync("started.txt", process.cwd());`);
  await run();
  assert.equal(await readFile(path.join(workspace, "started.txt"), "utf8"), workspace);
  assert.equal(await readStartupFailure(dataDir), null);
  assert.equal(broadcasts, 2);

  await writeFile(script, `console.log("setup output"); console.error("setup failed"); process.exit(7);`);
  await run();
  let failure = await readStartupFailure(dataDir);
  assert.ok(failure);
  assert.match(failure, /code 7/);
  assert.match(failure, /setup output/);
  assert.match(failure, /setup failed/);
  assert.equal(broadcasts, 3);

  await run();
  failure = await readStartupFailure(dataDir);
  assert.ok(failure);
  assert.match(failure, /code 7/);
  assert.equal(broadcasts, 4);

  await writeFile(script, `process.exit(0);`);
  await run();
  assert.equal(await readStartupFailure(dataDir), null);
  assert.equal(broadcasts, 5);
});

test("shutdown aborts startup without persisting a failure", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-startup-abort-"));
  t.after(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });
  const workspace = path.join(dataDir, "workspace");
  await mkdir(workspace, { recursive: true });
  await writeFile(path.join(workspace, "startup.js"), `require("node:fs").writeFileSync("running", ""); setInterval(() => {}, 1000);`);
  const controller = new AbortController();
  const startup = runStartup(dataDir, async () => { assert.fail("Unexpected startup broadcast"); }, controller.signal);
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
  assert.equal(await readStartupFailure(dataDir), null);
});
