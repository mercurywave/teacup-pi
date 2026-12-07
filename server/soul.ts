import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

export const MAX_SOUL_LENGTH = 100000;

/** Each bot owns its own soul file inside its bot directory. */
export function soulPath(botDirectory: string): string {
  return path.join(botDirectory, "SOUL.md");
}

/** Creates the bot's directory and an empty soul file when the bot has none yet. */
export async function initializeSoul(botDirectory: string): Promise<void> {
  await mkdir(botDirectory, { recursive: true });
  try {
    await writeFile(soulPath(botDirectory), "", { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

/**
 * Reads a bot's soul. A bot that has never been used has no directory yet, which reads as an empty
 * soul rather than an error, so a new bot is editable before its first chat.
 */
export async function readSoul(botDirectory: string): Promise<string> {
  try {
    return await readFile(soulPath(botDirectory), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return "";
  }
}

export async function writeSoul(botDirectory: string, content: string): Promise<void> {
  await mkdir(botDirectory, { recursive: true });
  const temporary = path.join(botDirectory, `.SOUL.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, { flag: "wx" });
    await rename(temporary, soulPath(botDirectory));
  } finally {
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}