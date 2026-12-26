import path from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { Harness } from "@earendil-works/pi-durable";
import type { ChatMetadataStore } from "./chat-metadata.js";
import type { RoutineManager } from "./routines.js";
import { GitCredentialStore } from "./git-credentials.js";

/** The one bot Teacup ships with. Additional bots are supported by the backend, but not created here. */
export const DEFAULT_BOT_SLUG = "bot";
export const DEFAULT_BOT_NAME = "Bot";

export const MAX_BOT_NAME_LENGTH = 100;
export const MAX_BOT_SLUG_LENGTH = 64;

export interface Bot {
  id: number;
  slug: string;
  name: string;
  createdAt: string;
  avatarStyle?: "gaze" | "moods" | "sprouts" | "critters" | null;
  avatarSeed?: string | null;
}

export interface BotSummary extends Bot {
  chatCount: number;
  routineCount: number;
}

export interface BotPaths {
  /** Everything specific to this bot lives under it. */
  directory: string;
  soul: string;
  /** The bot's private scratch workspace: its notes, drafts, and experiments. */
  workspace: string;
  home: string;
  skills: string;
}

/**
 * The shared, application-level workspace. Checked-out repositories, hosted apps, and `startup.js`
 * live here, so they outlive any single bot and are reachable by every bot. This is deliberately
 * not derived from a bot: deleting a bot must never take shared code with it.
 */
export function sharedWorkspace(dataDir: string): string {
  return path.join(dataDir, "workspace");
}

interface BotRow {
  id: number;
  slug: string;
  name: string;
  created_at: string;
  avatar_style: string | null;
  avatar_seed: string | null;
}

function rowBot(row: BotRow): Bot {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    createdAt: row.created_at,
    avatarStyle: (row.avatar_style as Bot["avatarStyle"]) ?? null,
    avatarSeed: row.avatar_seed ?? null,
  };
}

const SELECT = "SELECT id, slug, name, created_at, avatar_style, avatar_seed FROM bots";
const AVATAR_STYLES = ["gaze", "moods", "sprouts", "critters"] as const;

/**
 * Owns the set of bots and the per-bot identity used across the server: the bot's directory, soul
 * file, workspace, home, and skills, plus the bot a chat or a routine belongs to.
 *
 * The store is the source of truth for bot ids. A slug is stable and unique, so a caller that only
 * knows a slug still resolves the same bot.
 */
export class BotStore {
  private readonly db: DatabaseSync;
  private readonly dataDir: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    mkdirSync(path.join(dataDir, "config"), { recursive: true });
    this.db = new DatabaseSync(path.join(dataDir, "config", "bots.sqlite"));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL
      )
    `);
    const columns = this.db.prepare("PRAGMA table_info(bots)").all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "avatar_style")) {
      this.db.exec("ALTER TABLE bots ADD COLUMN avatar_style TEXT");
    }
    if (!columns.some((column) => column.name === "avatar_seed")) {
      this.db.exec("ALTER TABLE bots ADD COLUMN avatar_seed TEXT");
    }
  }

  /** Creates the default bot on first run and returns it. Safe to call on every start. */
  ensureDefault(): Bot {
    const existing = this.db.prepare(`${SELECT} WHERE slug = ?`).get(DEFAULT_BOT_SLUG) as BotRow | undefined;
    if (existing) return rowBot(existing);
    this.db.prepare("INSERT INTO bots (slug, name, created_at) VALUES (?, ?, ?)")
      .run(DEFAULT_BOT_SLUG, DEFAULT_BOT_NAME, new Date().toISOString());
    return this.getBySlug(DEFAULT_BOT_SLUG)!;
  }

  list(): Bot[] {
    const rows = this.db.prepare(`${SELECT} ORDER BY id ASC`).all() as unknown as BotRow[];
    return rows.map(rowBot);
  }

  get(id: number): Bot | undefined {
    const row = this.db.prepare(`${SELECT} WHERE id = ?`).get(id) as BotRow | undefined;
    return row ? rowBot(row) : undefined;
  }

  getBySlug(slug: string): Bot | undefined {
    const row = this.db.prepare(`${SELECT} WHERE slug = ?`).get(slug) as BotRow | undefined;
    return row ? rowBot(row) : undefined;
  }

  resolveName(name: string): Bot | undefined {
    const expected = name.trim().toLocaleLowerCase();
    if (!expected) return undefined;
    const matches = this.list().filter((bot) => bot.name.trim().toLocaleLowerCase() === expected);
    if (matches.length > 1) throw new Error(`Bot name "${name.trim()}" is ambiguous`);
    return matches[0];
  }

  /** Resolves a bot by id or slug, treating an unusable value as no bot rather than an error. */
  resolve(idOrSlug: string | number | undefined): Bot | undefined {
    if (idOrSlug === undefined || idOrSlug === null || idOrSlug === "") return undefined;
    if (typeof idOrSlug === "number") {
      return Number.isSafeInteger(idOrSlug) && idOrSlug > 0 ? this.get(idOrSlug) : undefined;
    }
    // A numeric reference that names no bot is a missing bot; it is not a slug, because a slug can
    // never start with a digit.
    if (/^\d+$/.test(idOrSlug)) return this.get(Number(idOrSlug));
    return this.getBySlug(idOrSlug);
  }

  create(input: { name: string; slug?: string; avatarStyle?: Bot["avatarStyle"]; avatarSeed?: string | null }): Bot {
    const name = validateName(input.name);
    const slug = input.slug === undefined ? slugify(name) : validateSlug(input.slug);
    if (this.getBySlug(slug)) throw new Error(`Bot slug ${slug} is already in use`);
    const avatar = validateAvatar(input.avatarStyle, input.avatarSeed);
    this.db.prepare("INSERT INTO bots (slug, name, created_at, avatar_style, avatar_seed) VALUES (?, ?, ?, ?, ?)")
      .run(slug, name, new Date().toISOString(), avatar.style, avatar.seed);
    return this.getBySlug(slug)!;
  }

  /**
   * Renames a bot. The slug is deliberately immutable: a bot's directory is derived from it
   * (`paths`), so changing it would silently orphan the soul, workspace, home, and skills.
   */
  update(id: number, patch: { name?: string; slug?: string; avatarStyle?: Bot["avatarStyle"]; avatarSeed?: string | null }): Bot {
    const current = this.get(id);
    if (!current) throw new Error("Bot not found");
    const name = patch.name === undefined ? current.name : validateName(patch.name);
    const slug = patch.slug === undefined ? current.slug : validateSlug(patch.slug);
    if (slug !== current.slug) throw new Error("A bot's slug cannot be changed after it is created");
    const avatar = patch.avatarStyle === undefined
      ? { style: current.avatarStyle ?? null, seed: current.avatarSeed ?? null }
      : validateAvatar(patch.avatarStyle, patch.avatarSeed);
    this.db.prepare("UPDATE bots SET name = ?, avatar_style = ?, avatar_seed = ? WHERE id = ?").run(name, avatar.style, avatar.seed, id);
    return this.get(id)!;
  }

  /**
   * Removes a bot completely: its row, the chat metadata and routines that point at it (their cron
   * jobs are stopped), and its directory with the soul, private workspace, home, and skills. The
   * shared workspace and the harness database are never touched. Ids are never reused, so a new bot
   * can never inherit a deleted bot's data.
   */
  delete(id: number, dependencies: { chatMetadata: ChatMetadataStore; routines?: RoutineManager }): boolean {
    const bot = this.get(id);
    if (!bot) return false;
    if (bot.slug === DEFAULT_BOT_SLUG) throw new Error("The default bot cannot be deleted");
    const credentials = new GitCredentialStore(this.dataDir);
    try {
      credentials.deleteBot(bot.id);
    } finally {
      credentials.close();
    }
    dependencies.chatMetadata.deleteBot(id);
    dependencies.routines?.deleteForBot(id);
    this.db.prepare("DELETE FROM bots WHERE id = ?").run(id);
    return true;
  }

  /**
   * Bots with the counts the bot list needs. Chat and routine counts are supplied by the caller so
   * this store does not need to open, or own, their databases.
   */
  summaries(counts: { chats: Map<number, number>; routines: Map<number, number> }): BotSummary[] {
    return this.list().map((bot) => ({
      ...bot,
      chatCount: counts.chats.get(bot.id) ?? 0,
      routineCount: counts.routines.get(bot.id) ?? 0,
    }));
  }

  /** Per-bot directories. The shared workspace is not part of this; see `sharedWorkspace`. */
  paths(bot: Bot): BotPaths {
    const directory = botDirectory(this.dataDir, bot.slug);
    return {
      directory,
      soul: path.join(directory, "SOUL.md"),
      workspace: path.join(directory, "workspace"),
      home: path.join(directory, "home"),
      skills: path.join(directory, "skills"),
    };
  }

  close(): void {
    this.db.close();
  }
}

/** The directory a bot owns, derived from its slug so paths stay stable across restarts. */
export function botDirectory(dataDir: string, slug: string): string {
  return path.join(dataDir, "bots", slug);
}

/** Whether a bot's directory is on disk. Used to verify deletion cleaned it up. */
export function botDirectoryExists(directory: string): boolean {
  return existsSync(directory);
}

function validateAvatar(
  style: "gaze" | "moods" | "sprouts" | "critters" | null | undefined,
  seed: string | null | undefined,
): { style: "gaze" | "moods" | "sprouts" | "critters" | null; seed: string | null } {
  if (style === undefined || style === null) return { style: null, seed: null };
  if (!(AVATAR_STYLES as readonly string[]).includes(style)) {
    throw new Error("Avatar style must be gaze, moods, sprouts, or critters");
  }
  if (seed !== undefined && seed !== null && (typeof seed !== "string" || !seed.trim() || seed.length > 200)) {
    throw new Error("Avatar seed must be text between 1 and 200 characters");
  }
  return { style, seed: typeof seed === "string" && seed.trim() ? seed.trim() : randomUUID() };
}

function validateName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new Error("Bot name is required");
  if (trimmed.length > MAX_BOT_NAME_LENGTH) throw new Error(`Bot name must be no longer than ${MAX_BOT_NAME_LENGTH} characters`);
  return trimmed;
}

function validateSlug(slug: string): string {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > MAX_BOT_SLUG_LENGTH) {
    throw new Error(`Bot slug must be lowercase letters, digits, and single hyphens (at most ${MAX_BOT_SLUG_LENGTH} characters)`);
  }
  return slug;
}

function slugify(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, MAX_BOT_SLUG_LENGTH);
  if (!slug) throw new Error("Bot name must contain letters or digits");
  return validateSlug(slug);
}