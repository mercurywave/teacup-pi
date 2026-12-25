import { randomUUID } from "node:crypto";
import path from "node:path";
import { mkdir } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { configure, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { bool, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { Cron } from "croner";
import { sharedWorkspace, type Bot, type BotStore } from "./bots.js";
import { ChatMetadataStore } from "./chat-metadata.js";
import { readSoul } from "./soul.js";
import { codeModeExtensionFor, modelSettingsFor } from "./model-settings.js";

export interface Routine {
  id: string;
  botId: number;
  name: string;
  prompt: string;
  schedule: string;
  timezone: string;
  enabled: boolean;
  sourceConversationId: number | null;
  createdAt: string;
  updatedAt: string;
  lastRunAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
  nextRunAt: string | null;
  lastChatId: number | null;
}

interface RoutineRow {
  id: string;
  bot_id: number;
  name: string;
  prompt: string;
  schedule: string;
  timezone: string;
  enabled: number;
  source_conversation_id: number | null;
  created_at: string;
  updated_at: string;
  last_run_at: string | null;
  last_status: string | null;
  last_error: string | null;
  next_run_at: string | null;
  last_chat_id: number | null;
}

function rowRoutine(row: RoutineRow): Routine {
  return {
    id: row.id,
    botId: row.bot_id,
    name: row.name,
    prompt: row.prompt,
    schedule: row.schedule,
    timezone: row.timezone,
    enabled: row.enabled === 1,
    sourceConversationId: row.source_conversation_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastRunAt: row.last_run_at,
    lastStatus: row.last_status,
    lastError: row.last_error,
    nextRunAt: row.next_run_at,
    lastChatId: row.last_chat_id,
  };
}

function validateText(value: string, name: string, maxLength: number): void {
  if (!value.trim()) throw new Error(`${name} is required`);
  if (value.length > maxLength) throw new Error(`${name} must be no longer than ${maxLength} characters`);
}

function validateTimezone(timezone: string): void {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
  } catch {
    throw new Error(`Unknown timezone: ${timezone}`);
  }
}

function nextRun(schedule: string, timezone: string): Date | null {
  try {
    const cron = new Cron(schedule, { timezone, paused: true });
    return cron.nextRun();
  } catch (error) {
    throw new Error(`Invalid schedule: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Scheduled routines, owned by bots. Each routine belongs to one bot, and a run creates a new chat
 * thread in that bot's thread list. Cron jobs are keyed by routine id, so jobs across bots never
 * collide, and every job resolves its bot at run time.
 */
export class RoutineManager {
  private readonly db: DatabaseSync;
  private readonly chatMetadata: ChatMetadataStore;
  private readonly bots: BotStore;
  private readonly dataDir: string;
  private harness?: Harness;
  private readonly jobs = new Map<string, Cron>();
  private readonly running = new Set<string>();
  private onRun?: (botId: number) => void;

  constructor(dataDir: string, bots: BotStore) {
    this.dataDir = dataDir;
    this.bots = bots;
    this.db = new DatabaseSync(path.join(dataDir, "config", "routines.sqlite"));
    this.chatMetadata = new ChatMetadataStore(dataDir);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS routines (
        id TEXT PRIMARY KEY,
        bot_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        prompt TEXT NOT NULL,
        schedule TEXT NOT NULL,
        timezone TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        source_conversation_id INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_run_at TEXT,
        last_status TEXT,
        last_error TEXT,
        next_run_at TEXT,
        last_chat_id INTEGER
      )
    `);
    const columns = this.db.prepare("PRAGMA table_info(routines)").all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "bot_id")) {
      this.db.exec("ALTER TABLE routines ADD COLUMN bot_id INTEGER NOT NULL DEFAULT 1");
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS routines_bot ON routines (bot_id)");
  }

  static async open(dataDir: string, bots: BotStore): Promise<RoutineManager> {
    await mkdir(path.join(dataDir, "config"), { recursive: true });
    return new RoutineManager(dataDir, bots);
  }

  attachHarness(harness: Harness): void {
    this.harness = harness;
  }

  setOnRun(onRun: (botId: number) => void): void {
    this.onRun = onRun;
  }

  start(): void {
    this.refreshJobs();
  }

  close(): void {
    for (const job of this.jobs.values()) job.stop();
    this.jobs.clear();
    this.db.close();
    this.chatMetadata.close();
  }

  list(botId?: number): Routine[] {
    const rows = (botId === undefined
      ? this.db.prepare("SELECT * FROM routines ORDER BY created_at DESC").all()
      : this.db.prepare("SELECT * FROM routines WHERE bot_id = ? ORDER BY created_at DESC").all(botId)) as unknown as RoutineRow[];
    return rows.map(rowRoutine);
  }

  get(id: string): Routine | undefined {
    const row = this.db.prepare("SELECT * FROM routines WHERE id = ?").get(id) as unknown as RoutineRow | undefined;
    return row ? rowRoutine(row) : undefined;
  }

  create(input: {
    botId?: number;
    name: string;
    prompt: string;
    schedule: string;
    timezone?: string;
    enabled?: boolean;
    sourceConversationId?: number;
  }): Routine {
    const bot = this.requireBot(input.botId);
    validateText(input.name, "Name", 100);
    validateText(input.prompt, "Prompt", 100000);
    validateText(input.schedule, "Schedule", 200);
    const timezone = input.timezone?.trim() || "UTC";
    validateTimezone(timezone);
    const next = nextRun(input.schedule, timezone);
    if (!next) throw new Error("Schedule does not have a future occurrence");
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO routines (
        id, bot_id, name, prompt, schedule, timezone, enabled, source_conversation_id,
        created_at, updated_at, last_run_at, last_status, last_error, next_run_at, last_chat_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, NULL)
    `).run(
      id,
      bot.id,
      input.name.trim(),
      input.prompt,
      input.schedule.trim(),
      timezone,
      input.enabled === false ? 0 : 1,
      input.sourceConversationId ?? null,
      now,
      now,
      input.enabled === false ? null : next.toISOString(),
    );
    this.refreshJobs();
    return this.get(id)!;
  }

  update(id: string, patch: {
    name?: string;
    prompt?: string;
    schedule?: string;
    timezone?: string;
    enabled?: boolean;
  }): Routine {
    const current = this.get(id);
    if (!current) throw new Error("Routine not found");
    const name = patch.name === undefined ? current.name : patch.name.trim();
    const prompt = patch.prompt === undefined ? current.prompt : patch.prompt;
    const schedule = patch.schedule === undefined ? current.schedule : patch.schedule.trim();
    const timezone = patch.timezone === undefined ? current.timezone : patch.timezone.trim();
    const enabled = patch.enabled === undefined ? current.enabled : patch.enabled;
    validateText(name, "Name", 100);
    validateText(prompt, "Prompt", 100000);
    validateText(schedule, "Schedule", 200);
    validateTimezone(timezone);
    const next = enabled ? nextRun(schedule, timezone) : null;
    if (enabled && !next) throw new Error("Schedule does not have a future occurrence");
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE routines
      SET name = ?, prompt = ?, schedule = ?, timezone = ?, enabled = ?, updated_at = ?, next_run_at = ?
      WHERE id = ?
    `).run(name, prompt, schedule, timezone, enabled ? 1 : 0, now, next?.toISOString() ?? null, id);
    this.refreshJobs();
    return this.get(id)!;
  }

  delete(id: string): boolean {
    const result = this.db.prepare("DELETE FROM routines WHERE id = ?").run(id);
    this.refreshJobs();
    return result.changes === 1;
  }

  /**
   * Removes every routine of a bot and stops its cron jobs. Called when a bot is deleted; without
   * this, the jobs would keep firing against a bot that no longer exists.
   */
  deleteForBot(botId: number): number {
    const result = this.db.prepare("DELETE FROM routines WHERE bot_id = ?").run(botId);
    this.refreshJobs();
    return Number(result.changes);
  }

  /** Routines per bot, for the bot list counts. */
  counts(): Map<number, number> {
    const counts = new Map<number, number>();
    for (const row of this.db.prepare("SELECT bot_id, COUNT(*) AS count FROM routines GROUP BY bot_id").all() as Array<{ bot_id: number; count: number }>) {
      counts.set(row.bot_id, row.count);
    }
    return counts;
  }

  private requireBot(botId: number | undefined): Bot {
    const bot = botId === undefined ? this.bots.ensureDefault() : this.bots.get(botId);
    if (!bot) throw new Error("Bot not found");
    return bot;
  }

  private refreshJobs(): void {
    for (const [id, job] of this.jobs) {
      job.stop();
      this.jobs.delete(id);
    }
    for (const routine of this.list()) {
      if (!routine.enabled) continue;
      const job = new Cron(routine.schedule, { timezone: routine.timezone, name: routine.id }, () => {
        void this.execute(routine.id);
      });
      this.jobs.set(routine.id, job);
      const next = job.nextRun();
      if (next) {
        this.db.prepare("UPDATE routines SET next_run_at = ? WHERE id = ?").run(next.toISOString(), routine.id);
      }
    }
  }

  private async execute(id: string): Promise<void> {
    if (this.running.has(id)) return;
    const routine = this.get(id);
    const harness = this.harness;
    if (!routine?.enabled || !harness) return;
    const bot = this.bots.get(routine.botId);
    if (!bot) {
      // Routine rows of a deleted bot are removed when the bot is deleted, so a missing bot here
      // means data was removed out of band. Drop the routine rather than firing it forever.
      console.error(`Routine ${routine.id} references missing bot ${routine.botId}; deleting it.`);
      this.delete(routine.id);
      return;
    }
    this.running.add(id);
    const now = new Date();
    let chatId: number | undefined;
    try {
      const conversation = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
      chatId = conversation.id;
      const paths = this.bots.paths(bot);
      const soul = await readSoul(paths.directory);
      const modelSettings = modelSettingsFor(harness);
      const settings = modelSettings.effective(bot.id);
      const model = await modelSettings.resolve(bot.id);
      await harness.commit(async (tx) => configure(tx, conversation.id, {
        model,
        cwd: paths.workspace,
        thinkingLevel: settings.thinkingLevel,
        compaction: settings.compaction,
        extensions: settings.codeModeEnabled ? null : { remove: [codeModeExtensionFor(harness)] },
        instructions: `You are ${bot.name}, a personal assistant running in a Docker container.
Your bot name is "${bot.name}" and your bot slug is "${bot.slug}". Always use both identity fields correctly.
Your working directory is ${paths.workspace}. Name that exact directory when explaining where you work.
Shared projects live in ${sharedWorkspace(this.dataDir)}. Use shared work only when the user asks for it.

${soul ? `# Soul\n${soul}` : ""}`.trimEnd(),
      }), context);
      this.chatMetadata.markRoutine(chatId, bot.id, now.toISOString());
      this.onRun?.(bot.id);
      const submission = await conversation.submit({
        type: "input",
        content: routine.prompt,
        requestId: `routine:${routine.id}:${now.toISOString()}`,
      }, context);
      this.db.prepare(`
        UPDATE routines
        SET last_run_at = ?, last_status = ?, last_error = NULL, last_chat_id = ?
        WHERE id = ?
      `).run(now.toISOString(), "started", chatId, id);
      const settled = await submission.wait(context);
      this.db.prepare(`
        UPDATE routines
        SET last_status = ?, last_error = ?
        WHERE id = ?
      `).run(settled.status === "done" ? "done" : "failed", settled.status === "done" ? null : String(settled.status), id);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.error(`Routine ${routine.id} failed:`, error);
      this.db.prepare(`
        UPDATE routines
        SET last_run_at = ?, last_status = ?, last_error = ?, last_chat_id = ?
        WHERE id = ?
      `).run(now.toISOString(), "failed", detail, chatId ?? null, id);
    } finally {
      this.running.delete(id);
      const refreshed = this.get(id);
      if (refetchedJobNext(refreshed)) {
        const job = this.jobs.get(id);
        const next = job?.nextRun();
        if (next) this.db.prepare("UPDATE routines SET next_run_at = ? WHERE id = ?").run(next.toISOString(), id);
      }
    }
  }

  /** The shared harness resolves routine ownership from each tool call's conversation. */
  extension(): import("@earendil-works/pi-durable").Extension {
    const botForConversation = (conversationId: number): Bot => {
      const botId = this.chatMetadata.botIdForConversation(conversationId);
      if (botId === undefined) throw new Error(`No bot is associated with conversation ${conversationId}`);
      return this.requireBot(botId);
    };
    const ListRoutines = defineTool({
      name: "list_routines",
      description: "List all scheduled routines for the current bot and their current status.",
      parameters: obj({}),
      replay: "safe",
      execute: async (_args, api) => {
        try {
          const bot = botForConversation(api.conversationId);
          return { output: [{ type: "text" as const, text: JSON.stringify(this.list(bot.id), null, 2) }] };
        } catch (error) {
          return {
            output: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }],
            isError: true,
          };
        }
      },
    });
    const ManageRoutine = defineTool({
      name: "manage_routine",
      description: "Create, update, enable, disable, or delete a scheduled routine for the current bot. Use action=create with name/prompt/schedule, action=update with id and changed fields, or action=delete with id.",
      parameters: obj({
        action: oneOf(["create", "update", "delete"]),
        id: opt(str({ minLength: 1, maxLength: 100 })),
        name: opt(str({ minLength: 1, maxLength: 100 })),
        prompt: opt(str({ minLength: 1, maxLength: 100000 })),
        schedule: opt(str({ minLength: 1, maxLength: 200 })),
        timezone: opt(str({ maxLength: 100 })),
        enabled: opt(bool()),
      }),
      replay: "safe",
      execute: async (args, api) => {
        try {
          const bot = botForConversation(api.conversationId);
          if (args.action === "create") {
            if (!args.name || !args.prompt || !args.schedule) {
              throw new Error("Create requires name, prompt, and schedule");
            }
            const routine = this.create({
              botId: bot.id,
              name: args.name,
              prompt: args.prompt,
              schedule: args.schedule,
              timezone: args.timezone,
              enabled: args.enabled,
              sourceConversationId: api.conversationId,
            });
            return { output: [{ type: "text" as const, text: `Created routine ${routine.id}: ${routine.name}` }] };
          }
          if (args.action === "update") {
            if (!args.id) throw new Error("Update requires id");
            if (this.get(args.id)?.botId !== bot.id) throw new Error("Routine not found");
            const routine = this.update(args.id, {
              name: args.name,
              prompt: args.prompt,
              schedule: args.schedule,
              timezone: args.timezone,
              enabled: args.enabled,
            });
            return { output: [{ type: "text" as const, text: `Updated routine ${routine.id}: ${routine.name}` }] };
          }
          if (!args.id) throw new Error("Delete requires id");
          if (this.get(args.id)?.botId !== bot.id) throw new Error("Routine not found");
          const deleted = this.delete(args.id);
          return {
            output: [{ type: "text" as const, text: deleted ? `Deleted routine ${args.id}` : "Routine not found" }],
            isError: !deleted,
          };
        } catch (error) {
          return {
            output: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }],
            isError: true,
          };
        }
      },
    });
    return defineExtension({
      name: "teacup-routines",
      tools: [ListRoutines, ManageRoutine],
    });
  }
}

function refetchedJobNext(routine: Routine | undefined): routine is Routine {
  return routine?.enabled === true;
}