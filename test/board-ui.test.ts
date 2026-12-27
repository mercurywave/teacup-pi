import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { columnTasks, dropPosition, filterSearchedTasks, filterTaggedTasks, paginatedColumnTasks, topColumnTasks } from "../client/board.js";
import { BoardStore } from "../server/board-store.js";

test("drop positions reorder tasks and insert into other columns", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-board-drag-"));
  const store = new BoardStore(dataDir);
  t.after(async () => { store.close(); await rm(dataDir, { recursive: true, force: true }); });
  const a = store.create(1, { title: "A" });
  const b = store.create(1, { title: "B" });
  const c = store.create(1, { title: "C" });
  const d = store.create(1, { title: "D", status: "staging" });
  const titles = (status: "ideas" | "staging" | "review") => columnTasks(store.list(1), status).map((task) => task.title);
  const move = (id: string, status: "ideas" | "staging" | "review", index: number) => {
    const tasks = store.list(1);
    const task = tasks.find((item) => item.id === id);
    assert.ok(task);
    const patch = dropPosition(tasks, task, status, index);
    assert.ok(patch);
    store.update(1, id, patch);
  };

  assert.equal(dropPosition(store.list(1), b, "ideas", 1), null);
  move(a.id, "ideas", 2);
  assert.deepEqual(titles("ideas"), ["B", "C", "A"]);
  move(a.id, "ideas", 0);
  assert.deepEqual(titles("ideas"), ["A", "B", "C"]);
  move(b.id, "staging", 0);
  assert.deepEqual(titles("staging"), ["B", "D"]);
  move(c.id, "staging", 2);
  assert.deepEqual(titles("staging"), ["B", "D", "C"]);
  move(d.id, "review", 0);
  assert.deepEqual(titles("review"), ["D"]);
});

test("board columns and status pages cap their task lists", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "teacup-board-limits-"));
  const store = new BoardStore(dataDir);
  t.after(async () => { store.close(); await rm(dataDir, { recursive: true, force: true }); });
  for (let i = 1; i <= 25; i++) store.create(1, { title: `Task ${i}`, status: "ideas" });
  const tasks = store.list(1);
  assert.equal(topColumnTasks(tasks, "ideas").length, 10);
  assert.equal(paginatedColumnTasks(tasks, "ideas", 1, 20).length, 20);
  assert.equal(paginatedColumnTasks(tasks, "ideas", 2, 20).length, 5);
});

test("runnable columns group high, unset, and low priority tasks", () => {
  const tasks = [
    { id: "1", status: "runnable" as const, position: 1, priority: "low" as const },
    { id: "2", status: "runnable" as const, position: 2, priority: null },
    { id: "3", status: "runnable" as const, position: 3, priority: "high" as const },
  ];
  assert.deepEqual(columnTasks(tasks, "runnable").map((task) => task.id), ["3", "2", "1"]);
});

test("board bucket tag filters include and exclude tags", () => {
  const tasks = [
    { id: "1", status: "review" as const, position: 1, tags: ["bug", "backend"] },
    { id: "2", status: "review" as const, position: 2, tags: ["feature"] },
    { id: "3", status: "done" as const, position: 1, tags: ["bug"] },
  ];
  assert.deepEqual(filterTaggedTasks(tasks, "review", ["bug"], []).map((task) => task.id), ["1"]);
  assert.deepEqual(filterTaggedTasks(tasks, "review", [], ["bug"]).map((task) => task.id), ["2"]);
  assert.deepEqual(filterTaggedTasks(tasks, "review", ["bug", "backend"], []).map((task) => task.id), ["1"]);
});

test("board bucket text search includes title, description, and comments", () => {
  const tasks = [
    { id: "1", title: "Fix login", description: "Handle expired sessions", comments: [{ body: "Check Safari" }] },
    { id: "2", title: "Add reports", description: "CSV export", comments: [{ body: "Needs pagination" }] },
  ];
  assert.deepEqual(filterSearchedTasks(tasks, "login").map((task) => task.id), ["1"]);
  assert.deepEqual(filterSearchedTasks(tasks, "expired").map((task) => task.id), ["1"]);
  assert.deepEqual(filterSearchedTasks(tasks, "safari").map((task) => task.id), ["1"]);
  assert.deepEqual(filterSearchedTasks(tasks, "pagination report").map((task) => task.id), ["2"]);
  assert.deepEqual(filterSearchedTasks(tasks, "  ").map((task) => task.id), ["1", "2"]);
});
