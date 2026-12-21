import path from "node:path";
import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { NotifyOnFinish } from "../shared/protocol.js";

export const NOTIFY_ON_FINISH_VALUES: readonly NotifyOnFinish[] = ["inherit", "on", "off"];

export interface NotificationSettings {
  /** The application-wide default every bot without a choice of its own follows. */
  global: NotifyOnFinish;
  /** Per-bot choices, keyed by bot id as text so the value crosses JSON. A bot absent follows the global setting. */
  bots: Record<string, NotifyOnFinish>;
}

const BOT_SCOPES: NotifyOnFinish[] = ["on", "off"];

function isScope(value: unknown): value is NotifyOnFinish {
  return typeof value === "string" && (NOTIFY_ON_FINISH_VALUES as readonly string[]).includes(value);
}

/**
 * The "notify when a reply is ready" preference, on a global and per-bot basis. A bot stores only
 * its own choice — `on`, `off`, or nothing to follow the global setting — so the global value is
 * the single source of truth until a bot opts out of it. Stored in its own database, like the
 * other configuration stores.
 */
export class NotificationSettingsStore {
  private db: DatabaseSync | undefined;

  constructor(dataDir: string) {
    mkdirSync(path.join(dataDir, "config"), { recursive: true });
    this.db = new DatabaseSync(path.join(dataDir, "config", "notification-settings.sqlite"));
    this.db?.exec(`
      CREATE TABLE IF NOT EXISTS notification_settings (
        scope TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `);
  }

  get(): NotificationSettings {
    const db = this.require();
    const settings: NotificationSettings = { global: "inherit", bots: {} };
    for (const row of db.prepare("SELECT scope, value FROM notification_settings").all() as Array<{ scope: string; value: string }>) {
      if (row.scope === "global") settings.global = isScope(row.value) ? row.value : "inherit";
      else if (/^[1-9]\d*$/.test(row.scope) && isScope(row.value)) settings.bots[row.scope] = row.value;
    }
    return settings;
  }

  /** The global default with every bot's choice of its own applied over it. */
  effective(botId: number): NotifyOnFinish {
    const settings = this.get();
    return settings.bots[String(botId)] ?? settings.global;
  }

  /**
   * Writes one scope's choice. The global scope accepts `inherit`, `on`, or `off`; a bot stores
   * only `on` or `off`, and `inherit` clears its row so it follows the global setting again.
   */
  set(scope: "global" | number, value: unknown): NotifyOnFinish {
    if (!isScope(value)) throw new Error("Notification preference must be inherit, on, or off");
    const db = this.require();
    if (scope === "global") {
      db.prepare("INSERT OR REPLACE INTO notification_settings (scope, value) VALUES ('global', ?)").run(value);
      return value;
    }
    if (!Number.isSafeInteger(scope) || scope <= 0) throw new Error("Bot not found");
    if (value === "inherit") {
      db.prepare("DELETE FROM notification_settings WHERE scope = ?").run(String(scope));
      return "inherit";
    }
    if (!BOT_SCOPES.includes(value)) throw new Error("A bot preference must be on, off, or inherit");
    db.prepare("INSERT OR REPLACE INTO notification_settings (scope, value) VALUES (?, ?)").run(String(scope), value);
    return value;
  }

  /**
   * Closes the database. Idempotent, and safe to leave un-called: the handle is released when it
   * closes anyway, so a test that removes its data directory afterwards never meets a locked file.
   */
  close(): void {
    try {
      this.db?.close();
    } catch {
      // Already closed; nothing to do.
    }
    this.db = undefined;
  }

  private require(): DatabaseSync {
    if (!this.db) throw new Error("Notification settings are closed");
    return this.db;
  }
}