import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

export const MAX_SOUL_LENGTH = 100000;

function soulPath(dataDir: string): string {
  return path.join(dataDir, "SOUL.md");
}

export async function initializeSoul(dataDir: string): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  try {
    await writeFile(soulPath(dataDir), "", { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

export function readSoul(dataDir: string): Promise<string> {
  return readFile(soulPath(dataDir), "utf8");
}

export async function writeSoul(dataDir: string, content: string): Promise<void> {
  const temporary = path.join(dataDir, `.SOUL.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, { flag: "wx" });
    await rename(temporary, soulPath(dataDir));
  } finally {
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}
