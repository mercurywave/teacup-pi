import { spawn } from "node:child_process";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { sharedWorkspace } from "./bots.js";
import { clearStartupFailure, writeStartupFailure } from "./startup-failure.js";

const OUTPUT_LIMIT = 16000;

/**
 * Runs the optional startup script from the shared workspace. Startup is application-level: one
 * script, run once per server start, for every bot.
 */
export async function runStartup(
  dataDir: string,
  broadcastStartupFailure: () => Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  const workspace = sharedWorkspace(dataDir);
  const script = path.join(workspace, "startup.js");
  // The startup failure is server-wide state, not per-bot state, so it stays at the data root.
  const recordFailure = (text: string) => writeStartupFailure(dataDir, text);
  const clearFailure = () => clearStartupFailure(dataDir);
  let failure: string;
  try {
    try {
      await lstat(script);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        if (signal.aborted) return;
        await clearFailure();
        await broadcastStartupFailure();
        return;
      }
      throw error;
    }
    if (signal.aborted) return;
    failure = await new Promise<string>((resolve) => {
      const child = spawn(process.execPath, [script], { cwd: workspace, stdio: ["ignore", "pipe", "pipe"], signal, killSignal: "SIGKILL" });
      let stdout = "";
      let stderr = "";
      let spawnError: Error | undefined;
      child.stdout.on("data", (chunk: Buffer) => {
        process.stdout.write(chunk);
        stdout = (stdout + chunk.toString()).slice(-OUTPUT_LIMIT);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        process.stderr.write(chunk);
        stderr = (stderr + chunk.toString()).slice(-OUTPUT_LIMIT);
      });
      child.on("error", (error) => { spawnError = error; });
      signal.addEventListener("abort", () => {
        child.stdout.destroy();
        child.stderr.destroy();
      }, { once: true });
      child.on("close", (code, childSignal) => {
        if (!spawnError && code === 0) {
          resolve("");
          return;
        }
        resolve([
          spawnError ? `Could not run startup.js: ${spawnError.message}` : `startup.js exited with ${childSignal ? `signal ${childSignal}` : `code ${code}`}.`,
          stdout && `Recent stdout:\n${stdout}`,
          stderr && `Recent stderr:\n${stderr}`,
        ].filter(Boolean).join("\n\n"));
      });
    });
  } catch (error) {
    failure = `Could not access or run startup.js: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (signal.aborted) return;
  if (!failure) {
    await clearFailure();
    await broadcastStartupFailure();
    return;
  }

  console.error("Startup script failed:", failure);
  await recordFailure(failure);
  await broadcastStartupFailure();
}
