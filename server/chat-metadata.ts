import path from "node:path";
import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export interface ChatMetadata {
  title: string;
  createdAt: string;
  isRoutine: boolean;
}

export function formatChatTitle(createdAt: string): string {
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return "Chat";
  return date.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export class ChatMetadataStore {
  private readonly db: DatabaseSync;

  constructor(dataDir: string) {
    mkdirSync(path.join(dataDir, "config"), { recursive: true });
    this.db = new DatabaseSync(path.join(dataDir, "config", "chat-metadata.sqlite"));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS chat_metadata (
        conversation_id INTEGER PRIMARY KEY,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        is_routine INTEGER NOT NULL DEFAULT 0
      )
    `);
    const columns = this.db.prepare("PRAGMA table_info(chat_metadata)").all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "is_routine")) {
      this.db.exec("ALTER TABLE chat_metadata ADD COLUMN is_routine INTEGER NOT NULL DEFAULT 0");
    }
  }

  ensure(conversationId: number, createdAt?: string): ChatMetadata {
    const existing = this.db.prepare(
      "SELECT title, created_at AS createdAt, is_routine AS isRoutine FROM chat_metadata WHERE conversation_id = ?",
    ).get(conversationId) as { title: string; createdAt: string; isRoutine: number } | undefined;
    if (existing) return { ...existing, isRoutine: existing.isRoutine === 1 };

    const timestamp = createdAt ?? new Date().toISOString();
    const title = formatChatTitle(timestamp);
    this.db.prepare(`
      INSERT INTO chat_metadata (conversation_id, title, created_at, updated_at, is_routine)
      VALUES (?, ?, ?, ?, 0)
    `).run(conversationId, title, timestamp, timestamp);
    return { title, createdAt: timestamp, isRoutine: false };
  }

  markRoutine(conversationId: number, createdAt?: string): ChatMetadata {
    const metadata = this.ensure(conversationId, createdAt);
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE chat_metadata
      SET is_routine = 1, updated_at = ?
      WHERE conversation_id = ?
    `).run(now, conversationId);
    return { ...metadata, isRoutine: true };
  }

  setTitle(conversationId: number, title: string): ChatMetadata {
    const metadata = this.ensure(conversationId);
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE chat_metadata
      SET title = ?, updated_at = ?
      WHERE conversation_id = ?
    `).run(title, now, conversationId);
    return { ...metadata, title };
  }

  close(): void {
    this.db.close();
  }
}
