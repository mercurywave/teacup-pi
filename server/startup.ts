import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";

const OUTPUT_LIMIT = 16000;

export async function runStartup(
  dataDir: string,
  harness: Harness,
  notifySessions: () => Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  const workspace = path.join(dataDir, "workspace");
  const script = path.join(workspace, "startup.js");
  let failure: string;
  try {
    try {
      await lstat(script);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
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
  if (!failure || signal.aborted) return;

  console.error("Startup script failed:", failure);
  const conversation = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
  try {
    await conversation.submit({
      type: "input",
      content: `The workspace startup script (${script}) failed while Teacup was starting. Please investigate and attempt to fix the error, then explain what went wrong and what you changed. The script runs on every server start.\n\n${failure}`,
      requestId: randomUUID(),
    }, context);
  } finally {
    await notifySessions();
  }
}
