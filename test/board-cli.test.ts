import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { boardControlAddress, boardControlRequest } from "../server/board-control-client.js";

const exec = promisify(execFile);

test("board CLI sends bot-scoped requests and reports errors", { timeout: 60_000 }, async (t) => {
  const dataDir = path.resolve(`board-cli-test-${randomUUID()}`);
  await mkdir(path.join(dataDir, "config"), { recursive: true });
  const imageData = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aXcAAAAASUVORK5CYII=", "base64");
  await writeFile(path.join(dataDir, "task.png"), imageData);
  const requests: unknown[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += String(chunk);
    const input = JSON.parse(body);
    requests.push(input);
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/");
    assert.equal(req.headers["content-type"], "application/json");
    res.setHeader("content-type", "application/json");
    if (input.action === "delete") {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: "Cannot delete task" }));
    } else res.end(JSON.stringify({ ok: true, input }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(boardControlAddress(dataDir), resolve);
  });
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });
  const cli = (args: string[], identity = "42") => exec(process.execPath, ["--import", "tsx", "server/board-cli.ts", ...args], {
    cwd: process.cwd(), env: { ...process.env, DATA_DIR: dataDir, TEACUP_GIT_BOT_ID: identity },
  });
  const id = "b9e8ca00-bc2d-4c7a-89a6-a856bb664b73";
  const cases: Array<[string[], Record<string, unknown>]> = [
    [["list"], { action: "list" }],
    [["create", "Title", "Description", "staging"], { action: "create", title: "Title", description: "Description", status: "staging" }],
    [["create", "Tagged", "Description", "ideas", '["bug","backend"]'], { action: "create", title: "Tagged", description: "Description", status: "ideas", tags: ["bug", "backend"] }],
    [["create", "With image", "", "ideas", "[]", "unset", JSON.stringify([path.relative(process.cwd(), path.join(dataDir, "task.png"))])], {
      action: "create", title: "With image", description: "", status: "ideas", tags: [], priority: null,
      images: [{ type: "image", mimeType: "image/png", data: imageData.toString("base64") }],
    }],
    [["update", id, '{"title":"New","position":1.5}'], { action: "update", id, patch: { title: "New", position: 1.5 } }],
    [["transfer", id, "Helper Bot"], { action: "transfer", id, botName: "Helper Bot" }],
  ];
  for (const [args, expected] of cases) {
    const { stdout } = await cli(args);
    assert.deepEqual(JSON.parse(stdout), { ok: true, input: { ...expected, botId: 42 } });
  }
  await assert.rejects(cli(["delete", id]), /Cannot delete task/);
  await assert.rejects(boardControlRequest(dataDir, { action: "delete", botId: 42, id }), /Cannot delete task/);
  const count = requests.length;
  for (const [args, identity] of [
    [["list"], ""],
    [["update", id, '{"botId":7}'], "42"],
  ] as Array<[string[], string]>) {
    await assert.rejects(cli(args, identity));
  }
  assert.equal(requests.length, count);
});
