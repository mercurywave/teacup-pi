import path from "node:path";
import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export interface TimezoneSetting {
  timezone: string;
  source: "default" | "environment" | "stored";
}

export function validateTimezone(timezone: string): string {
  const value = timezone.trim();
  if (!value) throw new Error("Timezone is required");
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
  } catch {
    throw new Error("Timezone must be a valid IANA time zone");
  }
  return value;
}

export class TimezoneSettingsStore {
  private db: DatabaseSync | undefined;

  constructor(private readonly dataDir: string, private readonly fallback: string = "UTC", private readonly fallbackIsEnvironment: boolean = false) {
    mkdirSync(path.join(dataDir, "config"), { recursive: true });
    this.db = new DatabaseSync(path.join(dataDir, "config", "timezone-settings.sqlite"));
    this.db.exec("CREATE TABLE IF NOT EXISTS timezone_setting (id INTEGER PRIMARY KEY CHECK (id = 1), timezone TEXT NOT NULL)");
  }

  get(): TimezoneSetting {
    const row = this.require().prepare("SELECT timezone FROM timezone_setting WHERE id = 1").get() as { timezone: string } | undefined;
    if (row) {
      try { return { timezone: validateTimezone(row.timezone), source: "stored" }; }
      catch { /* Fall through to the configured default. */ }
    }
    const timezone = validateTimezone(this.fallback);
    return { timezone, source: this.fallbackIsEnvironment ? "environment" : "default" };
  }

  set(timezone: unknown): TimezoneSetting {
    if (typeof timezone !== "string") throw new Error("Timezone is required");
    const value = validateTimezone(timezone);
    this.require().prepare("INSERT OR REPLACE INTO timezone_setting (id, timezone) VALUES (1, ?)").run(value);
    return { timezone: value, source: "stored" };
  }

  close(): void {
    try { this.db?.close(); } catch { /* Already closed. */ }
    this.db = undefined;
  }

  private require(): DatabaseSync {
    if (!this.db) throw new Error("Timezone settings are closed");
    return this.db;
  }
}
