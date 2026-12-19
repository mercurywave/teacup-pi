import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

export interface GitTarget {
  protocol: "http" | "https";
  host: string;
  path: string;
}

export interface GitCredential extends GitTarget {
  username: string;
  password: string;
}

export function gitTarget(value: string): GitTarget {
  const url = new URL(value);
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.host
    || url.username || url.password || url.search || url.hash) {
    throw new Error("URL must be an HTTP(S) URL without credentials, query, or fragment");
  }
  const pathname = url.pathname.replace(/^\/+|\/+$/g, "");
  if (/[\r\n]/.test(pathname)) throw new Error("Invalid URL path");
  return { protocol: url.protocol.slice(0, -1) as GitTarget["protocol"], host: url.host.toLowerCase(), path: pathname };
}

function validateField(value: string, name: string): void {
  if (!value || /[\r\n\0]/.test(value)) throw new Error(`${name} must be nonempty and contain no newline or NUL`);
}

export class GitCredentialStore {
  private readonly db: DatabaseSync;

  constructor(dataDir: string) {
    const directory = path.join(dataDir, "config", "git-credentials");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    const file = path.join(directory, "credentials.sqlite");
    this.db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS credentials (
        bot_id INTEGER NOT NULL,
        protocol TEXT NOT NULL,
        host TEXT NOT NULL,
        path TEXT NOT NULL,
        username TEXT NOT NULL,
        password TEXT NOT NULL,
        PRIMARY KEY (bot_id, protocol, host, path)
      )
    `);
  }

  set(botId: number, credential: GitCredential): void {
    validateField(credential.username, "Username");
    validateField(credential.password, "Password or token");
    this.db.prepare(`
      INSERT INTO credentials (bot_id, protocol, host, path, username, password)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (bot_id, protocol, host, path) DO UPDATE SET username = excluded.username, password = excluded.password
    `).run(botId, credential.protocol, credential.host, credential.path, credential.username, credential.password);
  }

  list(botId: number): Array<GitTarget & { username: string }> {
    return this.db.prepare("SELECT protocol, host, path, username FROM credentials WHERE bot_id = ? ORDER BY protocol, host, path")
      .all(botId).map((row) => {
        if ((row.protocol !== "http" && row.protocol !== "https") || typeof row.host !== "string"
          || typeof row.path !== "string" || typeof row.username !== "string") {
          throw new Error("Invalid stored Git credential metadata");
        }
        return { protocol: row.protocol, host: row.host, path: row.path, username: row.username };
      });
  }

  remove(botId: number, target: GitTarget): boolean {
    return Number(this.db.prepare("DELETE FROM credentials WHERE bot_id = ? AND protocol = ? AND host = ? AND path = ?")
      .run(botId, target.protocol, target.host, target.path).changes) > 0;
  }

  deleteBot(botId: number): void {
    this.db.prepare("DELETE FROM credentials WHERE bot_id = ?").run(botId);
  }

  find(botId: number, target: GitTarget, username?: string): GitCredential | undefined {
    const rows = this.db.prepare(`
      SELECT protocol, host, path, username, password FROM credentials
      WHERE bot_id IN (?, 0) AND protocol = ? AND host = ?
      ORDER BY CASE WHEN bot_id = ? THEN 0 ELSE 1 END, length(path) DESC
    `).all(botId, target.protocol, target.host, botId).map((row): GitCredential => {
      if ((row.protocol !== "http" && row.protocol !== "https") || typeof row.host !== "string"
        || typeof row.path !== "string" || typeof row.username !== "string" || typeof row.password !== "string") {
        throw new Error("Invalid stored Git credential");
      }
      return { protocol: row.protocol, host: row.host, path: row.path, username: row.username, password: row.password };
    });
    const match = rows.find((row) => !row.path || target.path === row.path || target.path.startsWith(`${row.path}/`));
    if (!match || (username && match.username !== username)) return undefined;
    return match;
  }

  close(): void {
    this.db.close();
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function gitShellEnv(dataDir: string, botId: number | undefined): NodeJS.ProcessEnv {
  const development = import.meta.url.endsWith(".ts");
  const cli = fileURLToPath(new URL(`./git-credential-cli.${development ? "ts" : "js"}`, import.meta.url));
  const command = [process.execPath, ...(development ? ["--import", import.meta.resolve("tsx")] : []), cli, "helper"]
    .map(shellQuote).join(" ");
  return {
    DATA_DIR: dataDir,
    TEACUP_GIT_BOT_ID: botId === undefined ? "" : String(botId),
    GIT_ASKPASS: "",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_0: "credential.helper",
    GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "credential.helper",
    GIT_CONFIG_VALUE_1: `!${command}`,
    GIT_CONFIG_KEY_2: "credential.useHttpPath",
    GIT_CONFIG_VALUE_2: "true",
  };
}
