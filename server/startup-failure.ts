import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

const FAILURE_FILE = ".startup-failed";

function failurePath(dataDir: string): string {
  return path.join(dataDir, FAILURE_FILE);
}

export async function initializeStartupFailure(dataDir: string): Promise<void> {
  await mkdir(dataDir, { recursive: true });
}

export async function readStartupFailure(dataDir: string): Promise<string | null> {
  try {
    return await readFile(failurePath(dataDir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function writeStartupFailure(dataDir: string, message: string): Promise<void> {
  await writeFile(failurePath(dataDir), message, "utf8");
}

export async function clearStartupFailure(dataDir: string): Promise<void> {
  try {
    await unlink(failurePath(dataDir));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}
