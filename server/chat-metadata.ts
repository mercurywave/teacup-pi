import path from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export interface ChatMetadata {
  conversationId: number;
  botId: number;
  title: string;
  createdAt: string;
  isRoutine: boolean;
  isTask: boolean;
  isPinned: boolean;
}

export function formatChatTitle(createdAt: string, timezone?: string): string {
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return "Chat";
  return date.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    ...(timezone ? { timeZone: timezone } : {}),
  });
}

interface ChatRow {
  conversation_id: number;
  bot_id: number;
  title: string;
  created_at: string;
  is_routine: number;
  is_task: number;
  is_pinned: number;
}

function rowMetadata(row: ChatRow): ChatMetadata {
  return {
    conversationId: row.conversation_id,
    botId: row.bot_id,
    title: row.title,
    createdAt: row.created_at,
    isRoutine: row.is_routine === 1,
    isTask: row.is_task === 1,
    isPinned: row.is_pinned === 1,
  };
}

/**
 * Titles, creation times, and routine flags for chat threads, keyed by conversation id and owned by
 * a bot. Every chat belongs to exactly one bot, which is what makes the thread list per-bot.
 */
export class ChatMetadataStore {
  private readonly db: DatabaseSync;
  private readonly timezoneDbPath: string;

  constructor(dataDir: string) {
    mkdirSync(path.join(dataDir, "config"), { recursive: true });
    this.timezoneDbPath = path.join(dataDir, "config", "timezone-settings.sqlite");
    this.db = new DatabaseSync(path.join(dataDir, "config", "chat-metadata.sqlite"));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS chat_metadata (
        conversation_id INTEGER PRIMARY KEY,
        bot_id INTEGER NOT NULL DEFAULT 1,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        is_routine INTEGER NOT NULL DEFAULT 0,
        is_pinned INTEGER NOT NULL DEFAULT 0
      )
    `);
    const columnsForTitle = this.db.prepare("PRAGMA table_info(chat_metadata)").all() as Array<{ name: string }>;
    if (!columnsForTitle.some((column) => column.name === "title_is_auto")) {
      this.db.exec("ALTER TABLE chat_metadata ADD COLUMN title_is_auto INTEGER NOT NULL DEFAULT 0");
    }
    // Databases created before the bot pivot have a chat_metadata table without bot_id; assign
    // every pre-existing chat to the default bot so they stay visible in its thread list.
    const columns = this.db.prepare("PRAGMA table_info(chat_metadata)").all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "is_routine")) {
      this.db.exec("ALTER TABLE chat_metadata ADD COLUMN is_routine INTEGER NOT NULL DEFAULT 0");
    }
    if (!columns.some((column) => column.name === "bot_id")) {
      this.db.exec("ALTER TABLE chat_metadata ADD COLUMN bot_id INTEGER NOT NULL DEFAULT 1");
    }
    if (!columns.some((column) => column.name === "is_task")) {
      this.db.exec("ALTER TABLE chat_metadata ADD COLUMN is_task INTEGER NOT NULL DEFAULT 0");
    }
    if (!columns.some((column) => column.name === "is_pinned")) {
      this.db.exec("ALTER TABLE chat_metadata ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0");
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS chat_metadata_bot ON chat_metadata (bot_id)");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS child_conversation_bots (
        conversation_id INTEGER PRIMARY KEY,
        bot_id INTEGER NOT NULL
      )
    `);
  }

  /**
   * Reads the metadata for a chat, or creates it for the given bot. An existing chat is returned
   * unchanged: a bot is assigned once, when its thread is first recorded.
   */
  ensure(conversationId: number, botId: number, createdAt?: string): ChatMetadata {
    const existing = this.get(conversationId);
    if (existing) return existing;
    const timestamp = createdAt ?? new Date().toISOString();
    const title = formatChatTitle(timestamp, this.currentTimezone());
    this.db.prepare(`
      INSERT INTO chat_metadata (conversation_id, bot_id, title, created_at, updated_at, is_routine, title_is_auto)
      VALUES (?, ?, ?, ?, ?, 0, 1)
    `).run(conversationId, botId, title, timestamp, timestamp);
    return { conversationId, botId, title, createdAt: timestamp, isRoutine: false, isTask: false, isPinned: false };
  }

  setTimezone(timezone: string): void {
    const rows = this.db.prepare("SELECT conversation_id, created_at FROM chat_metadata WHERE title_is_auto = 1")
      .all() as Array<{ conversation_id: number; created_at: string }>;
    const update = this.db.prepare("UPDATE chat_metadata SET title = ?, updated_at = ? WHERE conversation_id = ?");
    const now = new Date().toISOString();
    for (const row of rows) update.run(formatChatTitle(row.created_at, timezone), now, row.conversation_id);
  }

  private currentTimezone(): string | undefined {
    if (!existsSync(this.timezoneDbPath)) return undefined;
    try {
      const db = new DatabaseSync(this.timezoneDbPath, { readOnly: true });
      try {
        const row = db.prepare("SELECT timezone FROM timezone_setting WHERE id = 1").get() as { timezone: string } | undefined;
        return row?.timezone;
      } finally {
        db.close();
      }
    } catch {
      return undefined;
    }
  }

  get(conversationId: number): ChatMetadata | undefined {
    const row = this.db.prepare(
      "SELECT conversation_id, bot_id, title, created_at, is_routine, is_task, is_pinned FROM chat_metadata WHERE conversation_id = ?",
    ).get(conversationId) as ChatRow | undefined;
    return row ? rowMetadata(row) : undefined;
  }

  botIdForConversation(conversationId: number): number | undefined {
    const root = this.get(conversationId);
    if (root) return root.botId;
    const child = this.db.prepare("SELECT bot_id FROM child_conversation_bots WHERE conversation_id = ?")
      .get(conversationId) as { bot_id: number } | undefined;
    return child?.bot_id;
  }

  associateChild(parentId: number, childId: number): void {
    const botId = this.botIdForConversation(parentId);
    if (botId === undefined) throw new Error(`No bot is associated with conversation ${parentId}`);
    const existing = this.botIdForConversation(childId);
    if (existing !== undefined && existing !== botId) throw new Error(`Conversation ${childId} belongs to another bot`);
    this.db.prepare("INSERT OR IGNORE INTO child_conversation_bots (conversation_id, bot_id) VALUES (?, ?)")
      .run(childId, botId);
  }

  /** Chats of one bot, newest first. */
  list(botId: number): ChatMetadata[] {
    const rows = this.db.prepare(
      "SELECT conversation_id, bot_id, title, created_at, is_routine, is_task, is_pinned FROM chat_metadata WHERE bot_id = ? ORDER BY conversation_id DESC",
    ).all(botId) as unknown as ChatRow[];
    return rows.map(rowMetadata);
  }

  setPinned(conversationId: number, botId: number, isPinned: boolean): ChatMetadata {
    const metadata = this.get(conversationId);
    if (!metadata || metadata.botId !== botId) throw new Error("Chat not found");
    this.db.prepare("UPDATE chat_metadata SET is_pinned = ?, updated_at = ? WHERE conversation_id = ?")
      .run(isPinned ? 1 : 0, new Date().toISOString(), conversationId);
    return { ...metadata, isPinned };
  }

  markRoutine(conversationId: number, botId: number, createdAt?: string): ChatMetadata {
    const metadata = this.ensure(conversationId, botId, createdAt);
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE chat_metadata
      SET is_routine = 1, updated_at = ?
      WHERE conversation_id = ?
    `).run(now, conversationId);
    return { ...metadata, isRoutine: true };
  }

  markTask(conversationId: number, botId: number): ChatMetadata {
    const metadata = this.ensure(conversationId, botId);
    this.db.prepare("UPDATE chat_metadata SET is_task = 1, updated_at = ? WHERE conversation_id = ?")
      .run(new Date().toISOString(), conversationId);
    return { ...metadata, isTask: true };
  }

  setTitle(conversationId: number, title: string): ChatMetadata {
    const metadata = this.get(conversationId);
    if (!metadata) throw new Error("Chat not found");
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE chat_metadata
      SET title = ?, title_is_auto = 0, updated_at = ?
      WHERE conversation_id = ?
    `).run(title, now, conversationId);
    return { ...metadata, title };
  }

  /**
   * Removes every chat-metadata row of a bot. Called when a bot is deleted; the transcripts in the
   * shared harness database are left in place, unreachable because no bot owns them anymore.
   */
  deleteBot(botId: number): number {
    this.db.prepare("DELETE FROM child_conversation_bots WHERE bot_id = ?").run(botId);
    return Number(this.db.prepare("DELETE FROM chat_metadata WHERE bot_id = ?").run(botId).changes);
  }

  /** Conversation ids owned by a bot, used to scope harness work to one bot. */
  conversationIds(botId: number): number[] {
    const rows = this.db.prepare("SELECT conversation_id FROM chat_metadata WHERE bot_id = ?").all(botId) as Array<{ conversation_id: number }>;
    return rows.map((row) => row.conversation_id);
  }

  /** Chats per bot, for the bot list counts. */
  counts(): Map<number, number> {
    const counts = new Map<number, number>();
    for (const row of this.db.prepare("SELECT bot_id, COUNT(*) AS count FROM chat_metadata WHERE is_task = 0 GROUP BY bot_id").all() as Array<{ bot_id: number; count: number }>) {
      counts.set(row.bot_id, row.count);
    }
    return counts;
  }

  close(): void {
    this.db.close();
  }
}