import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { IMAGE_TYPES, MAX_IMAGE_BYTES, MAX_IMAGES, type ImageAttachment, type ModelSettings } from "../shared/protocol.js";
import { imageMimeType } from "./files.js";

export const boardStatuses = ["ideas", "staging", "runnable", "review", "done"] as const;
export type BoardStatus = typeof boardStatuses[number];
export type RunState = "idle" | "running" | "needs_input" | "interrupted";
export type TaskPriority = "high" | "low" | null;

interface TaskRow {
  id: string; bot_id: number; title: string; description: string; status: BoardStatus;
  position: number; run_state: RunState; error: string | null; created_at: string;
  updated_at: string; run_chat_id: number | null; revision: number; profile_id: string | null;
  auto_done: number; priority: TaskPriority;
}

export interface BoardProfile {
  id: string; name: string; model: string | null; thinkingLevel: ModelSettings["thinkingLevel"];
}

export interface BoardTask {
  id: string; botId: number; title: string; description: string; status: BoardStatus;
  position: number; runState: RunState; error: string | null; createdAt: string;
  updatedAt: string; runChatId: number | null; revision: number; profileId: string | null;
  autoDone: boolean; priority: TaskPriority;
  tags: string[];
  comments: Array<{ id: string; author: string; body: string; createdAt: string; images: ImageAttachment[] }>;
}

export interface QueueSettings {
  paused: boolean;
  concurrency: number;
  maxContinuations: number;
  timeoutHours: number;
}

function text(value: unknown, name: string, max: number, required = false): string {
  if (typeof value !== "string" || value.length > max || (required && !value.trim())) {
    throw new Error(`${name} must be ${required ? "nonempty text" : "text"} of at most ${max} characters`);
  }
  return value;
}

function status(value: unknown): BoardStatus {
  if (typeof value !== "string" || !(boardStatuses as readonly string[]).includes(value)) throw new Error("Invalid task status");
  return value as BoardStatus;
}

function tags(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("Tags must be a list of text strings");
  if (value.length > 50) throw new Error("A task can have at most 50 tags");
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") throw new Error("Tags must be a list of text strings");
    const tag = item.trim();
    if (!tag) continue;
    if (tag.length > 100) throw new Error("Each tag must be at most 100 characters");
    const key = tag.toLocaleLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(tag);
    }
  }
  return result;
}

function autoDone(value: unknown): boolean {
  if (typeof value !== "boolean") throw new Error("Auto-done must be true or false");
  return value;
}

function priority(value: unknown): TaskPriority {
  if (value === null || value === undefined || value === "unset") return null;
  if (value === "high" || value === "low") return value;
  throw new Error("Priority must be high, low, or unset");
}

function images(value: unknown): ImageAttachment[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_IMAGES) throw new Error(`A comment can have up to ${MAX_IMAGES} images`);
  let totalBytes = 0;
  return value.map((value) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Invalid image attachment");
    const image = value as Record<string, unknown>;
    if (image.type !== "image" || typeof image.mimeType !== "string"
      || !IMAGE_TYPES.some((type) => type === image.mimeType) || typeof image.data !== "string"
      || image.data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 || /[^A-Za-z0-9+/=]/.test(image.data)) {
      throw new Error("Invalid image attachment");
    }
    const bytes = Buffer.from(image.data, "base64");
    if (!bytes.length || bytes.length > MAX_IMAGE_BYTES || bytes.toString("base64") !== image.data
      || imageMimeType(bytes) !== image.mimeType) throw new Error("Invalid image attachment");
    totalBytes += bytes.length;
    if (totalBytes > MAX_IMAGE_BYTES) throw new Error(`Images are limited to ${MAX_IMAGE_BYTES / (1024 * 1024)} MiB total`);
    return { type: "image", mimeType: image.mimeType, data: image.data };
  });
}

export class BoardStore {
  private readonly db: DatabaseSync;

  constructor(dataDir: string) {
    mkdirSync(path.join(dataDir, "config"), { recursive: true });
    this.db = new DatabaseSync(path.join(dataDir, "config", "board.sqlite"));
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, bot_id INTEGER NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL,
        status TEXT NOT NULL, position REAL NOT NULL, run_state TEXT NOT NULL DEFAULT 'idle',
        error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, run_chat_id INTEGER,
        revision INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS tasks_bot ON tasks(bot_id, status, position);
      CREATE TABLE IF NOT EXISTS task_comments (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL, author TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL,
        images TEXT NOT NULL DEFAULT '[]'
      );
      CREATE INDEX IF NOT EXISTS task_comments_task ON task_comments(task_id, created_at);
      CREATE TABLE IF NOT EXISTS board_instructions (bot_id INTEGER PRIMARY KEY, instructions TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS board_queue (
        id INTEGER PRIMARY KEY CHECK(id = 1), paused INTEGER NOT NULL, concurrency INTEGER NOT NULL,
        max_continuations INTEGER NOT NULL, timeout_hours REAL NOT NULL
      );
      INSERT OR IGNORE INTO board_queue VALUES (1, 0, 1, 1, 6);
      CREATE TABLE IF NOT EXISTS board_profiles (
        id TEXT PRIMARY KEY, bot_id INTEGER NOT NULL, name TEXT NOT NULL, model TEXT, thinking_level TEXT
      );
      CREATE TABLE IF NOT EXISTS board_queue_profiles (bot_id INTEGER PRIMARY KEY, profile_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS chat_profiles (conversation_id INTEGER PRIMARY KEY, bot_id INTEGER NOT NULL, profile_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS task_tags (
        task_id TEXT NOT NULL, tag TEXT NOT NULL, PRIMARY KEY(task_id, tag),
        FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS task_tags_tag ON task_tags(tag);
    `);
    const columns = this.db.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "profile_id")) this.db.exec("ALTER TABLE tasks ADD COLUMN profile_id TEXT");
    if (!columns.some((column) => column.name === "auto_done")) this.db.exec("ALTER TABLE tasks ADD COLUMN auto_done INTEGER NOT NULL DEFAULT 0");
    if (!columns.some((column) => column.name === "priority")) this.db.exec("ALTER TABLE tasks ADD COLUMN priority TEXT");
    const commentColumns = this.db.prepare("PRAGMA table_info(task_comments)").all() as Array<{ name: string }>;
    if (!commentColumns.some((column) => column.name === "images")) this.db.exec("ALTER TABLE task_comments ADD COLUMN images TEXT NOT NULL DEFAULT '[]'");
  }

  private fromRow(row: TaskRow): BoardTask {
    const comments = (this.db.prepare("SELECT id, author, body, created_at AS createdAt, images FROM task_comments WHERE task_id = ? ORDER BY rowid")
      .all(row.id) as unknown as Array<Omit<BoardTask["comments"][number], "images"> & { images: string }>)
      .map((comment) => ({ ...comment, images: JSON.parse(comment.images) as ImageAttachment[] }));
    const tags = (this.db.prepare("SELECT tag FROM task_tags WHERE task_id = ? ORDER BY tag COLLATE NOCASE")
      .all(row.id) as unknown as Array<{ tag: string }>).map((item) => item.tag);
    return {
      id: row.id, botId: row.bot_id, title: row.title, description: row.description,
      status: row.status, position: row.position, runState: row.run_state, error: row.error,
      createdAt: row.created_at, updatedAt: row.updated_at, runChatId: row.run_chat_id,
      revision: row.revision, profileId: row.profile_id, autoDone: row.auto_done === 1,
      priority: row.priority === "high" || row.priority === "low" ? row.priority : null, tags, comments,
    };
  }

  private replaceTags(taskId: string, values: string[]): void {
    this.db.prepare("DELETE FROM task_tags WHERE task_id = ?").run(taskId);
    const insert = this.db.prepare("INSERT INTO task_tags (task_id, tag) VALUES (?, ?)");
    for (const tag of values) insert.run(taskId, tag);
  }

  get(botId: number, id: string): BoardTask {
    const row = this.db.prepare("SELECT * FROM tasks WHERE bot_id = ? AND id = ?").get(botId, id) as unknown as TaskRow | undefined;
    if (!row) throw new Error("Task not found");
    return this.fromRow(row);
  }

  list(botId: number): BoardTask[] {
    return (this.db.prepare("SELECT * FROM tasks WHERE bot_id = ? ORDER BY position, created_at, id")
      .all(botId) as unknown as TaskRow[]).map((row) => this.fromRow(row));
  }

  create(botId: number, input: Record<string, unknown>): BoardTask {
    const id = randomUUID();
    const title = text(input.title, "Title", 200, true).trim();
    const description = text(input.description ?? "", "Description", 100000);
    const column = status(input.status ?? "ideas");
    const profileId = this.validateProfileId(botId, input.profileId ?? null);
    const shouldAutoDone = input.autoDone === undefined ? false : autoDone(input.autoDone);
    const taskPriority = input.priority === undefined ? null : priority(input.priority);
    const taskTags = input.tags === undefined ? [] : tags(input.tags);
    const taskImages = images(input.images);
    const now = new Date().toISOString();
    const row = this.db.prepare("SELECT COALESCE(MAX(position), 0) + 1 AS position FROM tasks WHERE bot_id = ? AND status = ?")
      .get(botId, column) as { position: number };
    this.db.prepare("INSERT INTO tasks (id, bot_id, title, description, status, position, created_at, updated_at, profile_id, auto_done, priority) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, botId, title, description, column, row.position, now, now, profileId, shouldAutoDone ? 1 : 0, taskPriority);
    this.replaceTags(id, taskTags);
    if (taskImages.length) {
      this.db.prepare("INSERT INTO task_comments (id, task_id, author, body, created_at, images) VALUES (?, ?, ?, ?, ?, ?)")
        .run(randomUUID(), id, "user", "", now, JSON.stringify(taskImages));
    }
    return this.get(botId, id);
  }

  update(botId: number, id: string, patch: Record<string, unknown>): BoardTask {
    const task = this.get(botId, id);
    const title = patch.title === undefined ? task.title : text(patch.title, "Title", 200, true).trim();
    const description = patch.description === undefined ? task.description : text(patch.description, "Description", 100000);
    const column = patch.status === undefined ? task.status : status(patch.status);
    const profileId = patch.profileId === undefined ? task.profileId : this.validateProfileId(botId, patch.profileId);
    const shouldAutoDone = patch.autoDone === undefined ? task.autoDone : autoDone(patch.autoDone);
    const taskPriority = patch.priority === undefined ? task.priority : priority(patch.priority);
    const taskTags = patch.tags === undefined ? task.tags : tags(patch.tags);
    if (task.runState === "running" && column !== task.status) throw new Error("Stop the task before moving it");
    let position = task.position;
    let order: string[] | undefined;
    if (patch.position !== undefined) {
      if (typeof patch.position !== "number" || !Number.isFinite(patch.position)) throw new Error("Position must be a number");
      position = patch.position;
      const rows = this.db.prepare("SELECT id, position FROM tasks WHERE bot_id = ? AND status = ? AND id != ? ORDER BY position, created_at, id")
        .all(botId, column, id) as unknown as Array<{ id: string; position: number }>;
      const after = column === task.status && position > task.position;
      const index = rows.findIndex((row) => after ? row.position > position : row.position >= position);
      order = rows.map((row) => row.id);
      order.splice(index < 0 ? order.length : index, 0, id);
    } else if (column !== task.status) {
      const row = this.db.prepare("SELECT COALESCE(MAX(position), 0) + 1 AS position FROM tasks WHERE bot_id = ? AND status = ?")
        .get(botId, column) as { position: number };
      position = row.position;
    }
    const state = column !== task.status ? "idle" : task.runState;
    const tagsChanged = taskTags.length !== task.tags.length || taskTags.some((tag, index) => tag !== task.tags[index]);
    const revision = task.revision + (title !== task.title || description !== task.description || profileId !== task.profileId || shouldAutoDone !== task.autoDone || taskPriority !== task.priority || tagsChanged ? 1 : 0);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(`UPDATE tasks SET title = ?, description = ?, status = ?, position = ?, run_state = ?,
        error = ?, updated_at = ?, revision = ?, profile_id = ?, auto_done = ?, priority = ? WHERE id = ?`)
        .run(title, description, column, position, state, column !== task.status ? null : task.error, new Date().toISOString(), revision, profileId, shouldAutoDone ? 1 : 0, taskPriority, id);
      if (order) {
        const reorder = this.db.prepare("UPDATE tasks SET position = ? WHERE id = ?");
        order.forEach((taskId, index) => reorder.run(index + 1, taskId));
      }
      this.replaceTags(id, taskTags);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.get(botId, id);
  }

  comment(botId: number, id: string, body: unknown, author = "user", imageValue?: unknown): BoardTask {
    this.get(botId, id);
    const attachments = images(imageValue);
    const content = text(body ?? "", "Comment", 100000, attachments.length === 0);
    this.db.prepare("INSERT INTO task_comments (id, task_id, author, body, created_at, images) VALUES (?, ?, ?, ?, ?, ?)")
      .run(randomUUID(), id, author, content, new Date().toISOString(), JSON.stringify(attachments));
    return this.get(botId, id);
  }

  userComment(botId: number, id: string, body: unknown, resubmit: boolean, imageValue?: unknown): BoardTask {
    const task = this.get(botId, id);
    const attachments = images(imageValue);
    const content = text(body ?? "", "Comment", 100000, attachments.length === 0);
    if (resubmit && task.status !== "review") throw new Error("Only review tasks can be resubmitted");
    if (resubmit && task.runState === "running") throw new Error("Stop the task before moving it");
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("INSERT INTO task_comments (id, task_id, author, body, created_at, images) VALUES (?, ?, ?, ?, ?, ?)")
        .run(randomUUID(), id, "user", content, now, JSON.stringify(attachments));
      if (resubmit) {
        this.db.prepare(`UPDATE tasks SET status = 'runnable', run_state = 'idle', error = NULL, updated_at = ?,
          position = (SELECT COALESCE(MAX(position), 0) + 1 FROM tasks WHERE bot_id = ? AND status = 'runnable') WHERE id = ?`)
          .run(now, botId, id);
      } else if (task.status === "runnable" && task.runState === "needs_input") {
        this.db.prepare("UPDATE tasks SET run_state = 'idle', error = NULL, updated_at = ? WHERE id = ?").run(now, id);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.get(botId, id);
  }

  bulkAction(botId: number, action: unknown): number {
    if (action !== "run-all" && action !== "resubmit-all" && action !== "resume-all"
      && action !== "stage-all" && action !== "complete-all") throw new Error("Invalid board action");
    const source = action === "run-all" ? "staging"
      : action === "resubmit-all" || action === "complete-all" ? "review"
        : action === "stage-all" ? "ideas" : "runnable";
    const tasks = this.list(botId).filter((task) => task.status === source &&
      (action === "resume-all" ? task.runState === "needs_input" || task.runState === "interrupted" : task.runState !== "running"));
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const now = new Date().toISOString();
      const resume = this.db.prepare("UPDATE tasks SET run_state = 'idle', error = NULL, updated_at = ? WHERE id = ?");
      const move = this.db.prepare(`UPDATE tasks SET status = 'runnable', run_state = 'idle', error = NULL, updated_at = ?,
        position = (SELECT COALESCE(MAX(position), 0) + 1 FROM tasks WHERE bot_id = ? AND status = 'runnable') WHERE id = ?`);
      const stage = this.db.prepare(`UPDATE tasks SET status = 'staging', run_state = 'idle', error = NULL, updated_at = ?,
        position = (SELECT COALESCE(MAX(position), 0) + 1 FROM tasks WHERE bot_id = ? AND status = 'staging') WHERE id = ?`);
      const complete = this.db.prepare(`UPDATE tasks SET status = 'done', run_state = 'idle', error = NULL, updated_at = ?,
        position = (SELECT COALESCE(MAX(position), 0) + 1 FROM tasks WHERE bot_id = ? AND status = 'done') WHERE id = ?`);
      for (const task of tasks) {
        if (action === "resume-all") resume.run(now, task.id);
        else if (action === "stage-all") stage.run(now, botId, task.id);
        else if (action === "complete-all") complete.run(now, botId, task.id);
        else move.run(now, botId, task.id);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return tasks.length;
  }

  delete(botId: number, id: string): void {
    if (this.get(botId, id).runState === "running") throw new Error("Stop the task before deleting it");
    this.db.prepare("DELETE FROM task_tags WHERE task_id = ?").run(id);
    this.db.prepare("DELETE FROM task_comments WHERE task_id = ?").run(id);
    this.db.prepare("DELETE FROM tasks WHERE bot_id = ? AND id = ?").run(botId, id);
  }

  transfer(botId: number, id: string, targetBotId: number): BoardTask {
    const task = this.get(botId, id);
    if (task.botId === targetBotId) return task;
    if (task.runState === "running") throw new Error("Stop the task before transferring it");
    const now = new Date().toISOString();
    const row = this.db.prepare("SELECT COALESCE(MAX(position), 0) + 1 AS position FROM tasks WHERE bot_id = ? AND status = ?")
      .get(targetBotId, task.status) as { position: number };
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(`UPDATE tasks SET bot_id = ?, position = ?, run_state = 'idle', error = NULL,
        run_chat_id = NULL, updated_at = ?, revision = revision + 1, profile_id = NULL
        WHERE bot_id = ? AND id = ?`)
        .run(targetBotId, row.position, now, botId, id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.get(targetBotId, id);
  }

  deleteBot(botId: number): void {
    this.db.prepare("DELETE FROM task_tags WHERE task_id IN (SELECT id FROM tasks WHERE bot_id = ?)").run(botId);
    this.db.prepare("DELETE FROM task_comments WHERE task_id IN (SELECT id FROM tasks WHERE bot_id = ?)").run(botId);
    this.db.prepare("DELETE FROM tasks WHERE bot_id = ?").run(botId);
    this.db.prepare("DELETE FROM board_instructions WHERE bot_id = ?").run(botId);
    this.db.prepare("DELETE FROM board_queue_profiles WHERE bot_id = ?").run(botId);
    this.db.prepare("DELETE FROM chat_profiles WHERE bot_id = ?").run(botId);
    this.db.prepare("DELETE FROM board_profiles WHERE bot_id = ?").run(botId);
  }

  profiles(botId: number): BoardProfile[] {
    return this.db.prepare("SELECT id, name, model, thinking_level AS thinkingLevel FROM board_profiles WHERE bot_id = ? ORDER BY name, id")
      .all(botId) as unknown as BoardProfile[];
  }

  private validateProfileId(botId: number, value: unknown): string | null {
    if (value === null) return null;
    if (typeof value !== "string" || !this.db.prepare("SELECT 1 FROM board_profiles WHERE bot_id = ? AND id = ?").get(botId, value)) {
      throw new Error("Profile not found for this bot");
    }
    return value;
  }

  saveProfile(botId: number, id: string | null, input: Record<string, unknown>): BoardProfile {
    if (id !== null) this.validateProfileId(botId, id);
    const name = text(input.name, "Profile name", 100, true).trim();
    const model = input.model === null || input.model === "" ? null : text(input.model, "Model", 512, true).trim();
    const thinking = input.thinkingLevel;
    if (thinking !== null && (typeof thinking !== "string" || !["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(thinking))) {
      throw new Error("Invalid thinking level");
    }
    const profileId = id ?? randomUUID();
    this.db.prepare(`INSERT INTO board_profiles (id, bot_id, name, model, thinking_level) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, model = excluded.model, thinking_level = excluded.thinking_level`)
      .run(profileId, botId, name, model, thinking as string | null);
    return this.profiles(botId).find((profile) => profile.id === profileId)!;
  }

  deleteProfile(botId: number, id: string): void {
    this.validateProfileId(botId, id);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("UPDATE tasks SET profile_id = NULL, revision = revision + 1 WHERE bot_id = ? AND profile_id = ?").run(botId, id);
      this.db.prepare("DELETE FROM board_queue_profiles WHERE bot_id = ? AND profile_id = ?").run(botId, id);
      this.db.prepare("DELETE FROM chat_profiles WHERE bot_id = ? AND profile_id = ?").run(botId, id);
      this.db.prepare("DELETE FROM board_profiles WHERE bot_id = ? AND id = ?").run(botId, id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  queueProfile(botId: number): string | null {
    const row = this.db.prepare("SELECT profile_id FROM board_queue_profiles WHERE bot_id = ?").get(botId) as { profile_id: string } | undefined;
    return row?.profile_id ?? null;
  }

  setQueueProfile(botId: number, value: unknown): string | null {
    const id = this.validateProfileId(botId, value);
    if (id === null) this.db.prepare("DELETE FROM board_queue_profiles WHERE bot_id = ?").run(botId);
    else this.db.prepare("INSERT INTO board_queue_profiles VALUES (?, ?) ON CONFLICT(bot_id) DO UPDATE SET profile_id = excluded.profile_id").run(botId, id);
    return id;
  }

  chatProfile(botId: number, conversationId: number): BoardProfile | undefined {
    const row = this.db.prepare("SELECT profile_id FROM chat_profiles WHERE bot_id = ? AND conversation_id = ?")
      .get(botId, conversationId) as { profile_id: string } | undefined;
    if (!row) return undefined;
    const profile = this.profiles(botId).find((item) => item.id === row.profile_id);
    if (!profile) throw new Error("Assigned profile not found for this bot");
    return profile;
  }

  setChatProfile(botId: number, conversationId: number, value: unknown): string | null {
    const id = this.validateProfileId(botId, value);
    if (id === null) this.db.prepare("DELETE FROM chat_profiles WHERE bot_id = ? AND conversation_id = ?").run(botId, conversationId);
    else this.db.prepare(`INSERT INTO chat_profiles (conversation_id, bot_id, profile_id) VALUES (?, ?, ?)
      ON CONFLICT(conversation_id) DO UPDATE SET bot_id = excluded.bot_id, profile_id = excluded.profile_id`)
      .run(conversationId, botId, id);
    return id;
  }

  taskProfile(task: BoardTask): BoardProfile | undefined {
    const id = task.profileId ?? this.queueProfile(task.botId);
    if (id === null) return undefined;
    const profile = this.profiles(task.botId).find((item) => item.id === id);
    if (!profile) throw new Error("Assigned profile not found for this bot");
    return profile;
  }

  instructions(botId: number): string {
    const row = this.db.prepare("SELECT instructions FROM board_instructions WHERE bot_id = ?").get(botId) as { instructions: string } | undefined;
    return row?.instructions ?? "";
  }

  setInstructions(botId: number, value: unknown): string {
    const instructions = text(value, "Instructions", 100000);
    this.db.prepare("INSERT INTO board_instructions VALUES (?, ?) ON CONFLICT(bot_id) DO UPDATE SET instructions = excluded.instructions")
      .run(botId, instructions);
    return instructions;
  }

  queue(): QueueSettings {
    const row = this.db.prepare("SELECT * FROM board_queue WHERE id = 1").get() as {
      paused: number; concurrency: number; max_continuations: number; timeout_hours: number;
    };
    return { paused: row.paused === 1, concurrency: row.concurrency, maxContinuations: row.max_continuations, timeoutHours: row.timeout_hours };
  }

  setQueue(patch: Record<string, unknown>): QueueSettings {
    const current = this.queue();
    const paused = patch.paused ?? current.paused;
    const concurrency = patch.concurrency ?? current.concurrency;
    const maxContinuations = patch.maxContinuations ?? current.maxContinuations;
    const timeoutHours = patch.timeoutHours ?? current.timeoutHours;
    if (typeof paused !== "boolean") throw new Error("Paused must be true or false");
    if (!Number.isSafeInteger(concurrency) || typeof concurrency !== "number" || concurrency < 1 || concurrency > 16) throw new Error("Concurrency must be between 1 and 16");
    if (!Number.isSafeInteger(maxContinuations) || typeof maxContinuations !== "number" || maxContinuations < 0 || maxContinuations > 10) throw new Error("Continuations must be between 0 and 10");
    if (typeof timeoutHours !== "number" || !Number.isFinite(timeoutHours) || timeoutHours < 0.0001 || timeoutHours > 168) throw new Error("Timeout must be between 0.0001 and 168 hours");
    this.db.prepare("UPDATE board_queue SET paused = ?, concurrency = ?, max_continuations = ?, timeout_hours = ? WHERE id = 1")
      .run(paused ? 1 : 0, concurrency, maxContinuations, timeoutHours);
    return this.queue();
  }

  next(excludedIds: readonly string[] = []): BoardTask | undefined {
    const rows = this.db.prepare(`SELECT * FROM tasks WHERE status = 'runnable' AND run_state = 'idle'
      ORDER BY CASE priority WHEN 'high' THEN 0 WHEN 'low' THEN 2 ELSE 1 END, position, created_at, id`)
      .all() as unknown as TaskRow[];
    const row = rows.find((item) => !excludedIds.includes(item.id));
    return row ? this.fromRow(row) : undefined;
  }

  running(): BoardTask[] {
    return (this.db.prepare("SELECT * FROM tasks WHERE run_state = 'running'").all() as unknown as TaskRow[]).map((row) => this.fromRow(row));
  }

  setRun(botId: number, id: string, state: RunState, error: string | null, chatId?: number): BoardTask {
    this.get(botId, id);
    this.db.prepare("UPDATE tasks SET run_state = ?, error = ?, run_chat_id = COALESCE(?, run_chat_id), updated_at = ? WHERE id = ?")
      .run(state, error, chatId ?? null, new Date().toISOString(), id);
    return this.get(botId, id);
  }

  finish(botId: number, id: string, revision: number, summary: string): BoardTask {
    const task = this.get(botId, id);
    this.comment(botId, id, summary, "agent");
    if (task.revision !== revision) return this.setRun(botId, id, "needs_input",
      "Task details changed while the agent was working. Its result was added as a comment, but the task remains in Runnable. Review the task and result, then move it to Review or resume it.");
    const column = task.autoDone ? "done" : "review";
    this.db.prepare(`UPDATE tasks SET status = ?, run_state = 'idle', error = NULL, updated_at = ?,
      position = (SELECT COALESCE(MAX(position), 0) + 1 FROM tasks WHERE bot_id = ? AND status = ?) WHERE id = ?`)
      .run(column, new Date().toISOString(), botId, column, id);
    return this.get(botId, id);
  }

  close(): void { this.db.close(); }
}
