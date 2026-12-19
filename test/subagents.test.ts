import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { readConfig } from "../server/config.js";
import { openDefaultHarness } from "./helpers.js";
import { createSubagentExtension } from "../server/subagents.js";

test("registers a foreground sub-agent tool", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-subagents-"));
  const { harness, bots, bot, close } = await openDefaultHarness(readConfig({ DATA_DIR: dataDir }));
  t.after(async () => {
    await harness.close(BACKGROUND_CONTEXT);
    close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const workspace = bots.paths(bot).workspace;
  const root = await harness.root(BACKGROUND_CONTEXT);
  const agent = await root.agent(BACKGROUND_CONTEXT);
  assert.ok(agent.tools.some((tool) => tool.name === "subagent"));
  assert.equal(agent.cwd, workspace);

  const extension = createSubagentExtension(workspace, () => {});
  assert.equal(extension.name, "teacup-subagents");
  assert.ok(extension.tools?.some((tool) => tool.name === "subagent"));
});
