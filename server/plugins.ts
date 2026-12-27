import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { PluginStatus } from "../shared/protocol.js";
import { BotStore, botDirectory, sharedWorkspace } from "./bots.js";

export interface Plugin {
  id: string;
  name: string;
  port: number;
  cwd: string;
  command: string[];
  commands?: PluginCommand[];
  /**
   * The bot this app belongs to, or undefined for an application-level app. A bot-bound app's
   * `cwd` resolves inside that bot's private workspace; an application-level app's resolves inside
   * the shared workspace.
   */
  bot?: string;
}

export interface PluginCommand {
  id: string;
  name: string;
  command: string[];
}

interface ProcessRecord {
  plugin: Plugin;
  child?: ChildProcess;
  status: PluginStatus["status"];
  detail?: string;
  output: string;
}

export function controlAddress(dataDir: string): string {
  if (process.platform === "win32") {
    const hash = createHash("sha256").update(path.resolve(dataDir)).digest("hex").slice(0, 24);
    return `\\\\.\\pipe\\teacup-plugins-${hash}`;
  }
  return path.join(dataDir, "config", "plugins.sock");
}

/**
 * Reads and validates the app registry. An app may name the bot it belongs to with `bot` (a slug);
 * such an app's `cwd` resolves inside that bot's private workspace. Without `bot` the app is
 * application-level and its `cwd` resolves inside the shared workspace.
 */
export async function readPlugins(dataDir: string, serverPort: number, bots?: BotStore): Promise<Plugin[]> {
  const shared = sharedWorkspace(dataDir);
  const file = path.join(dataDir, "plugins.json");
  let contents: string;
  try {
    contents = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(contents);
  } catch (error) {
    throw new Error(`Invalid ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof value !== "object" || value === null || !("plugins" in value) || !Array.isArray(value.plugins)) {
    throw new Error("Registry must be an object with a plugins array");
  }
  const ids = new Set<string>();
  const ports = new Set<number>([serverPort]);
  const plugins: Plugin[] = [];
  for (const [index, item] of value.plugins.entries()) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) throw new Error(`Plugin ${index + 1} must be an object`);
    const { id, name, port, cwd, command, bot: botRef } = item as Record<string, unknown>;
    if (typeof id !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || id.length > 64 || ids.has(id)) {
      throw new Error(`Plugin ${index + 1} has an invalid or duplicate id`);
    }
    if (typeof name !== "string" || !name.trim() || name.length > 100) throw new Error(`${id}: name must be nonempty text (at most 100 characters)`);
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535 || ports.has(port)) {
      throw new Error(`${id}: port must be unique, valid, and different from Teacup's port`);
    }
    if (typeof cwd !== "string" || !cwd || path.isAbsolute(cwd)) throw new Error(`${id}: cwd must be relative to the workspace`);
    let bot: string | undefined;
    if (botRef !== undefined && botRef !== null && botRef !== "") {
      if (typeof botRef !== "string") throw new Error(`${id}: bot must be a bot slug or omitted`);
      if (!bots?.getBySlug(botRef)) throw new Error(`${id}: unknown bot ${botRef}`);
      bot = botRef;
    }
    // A bot-bound app lives in its bot's private workspace; an application-level app lives in the
    // shared one. Either way the cwd must stay inside the workspace it resolves against.
    const root = bot && bots ? path.join(botDirectory(dataDir, bot), "workspace") : shared;
    const resolved = path.resolve(root, cwd);
    const relative = path.relative(root, resolved);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error(`${id}: cwd must be inside the workspace`);
    try {
      if (!(await stat(resolved)).isDirectory()) throw new Error("not a directory");
    } catch (error) {
      throw new Error(`${id}: cannot access cwd ${cwd}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!Array.isArray(command) || command.length === 0 || !command.every((arg: unknown) => typeof arg === "string" && !arg.includes("\0")) || !command[0]) {
      throw new Error(`${id}: command must be a nonempty array of strings`);
    }
    let commands: PluginCommand[] | undefined;
    const rawCommands = item.commands ?? item.actions;
    if (rawCommands !== undefined) {
      const commandEntries: Array<{ id?: unknown; name: unknown; command: unknown }> = [];
      if (Array.isArray(rawCommands)) {
        for (const entry of rawCommands) {
          if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
            throw new Error(`${id}: commands must be an array of objects`);
          }
          const record = entry as Record<string, unknown>;
          commandEntries.push({ id: record.id, name: record.name ?? record.label, command: record.command });
        }
      } else if (typeof rawCommands === "object" && rawCommands !== null) {
        for (const [commandId, commandValue] of Object.entries(rawCommands as Record<string, unknown>)) {
          if (Array.isArray(commandValue)) {
            commandEntries.push({ id: commandId, name: commandId, command: commandValue });
          } else if (typeof commandValue === "object" && commandValue !== null) {
            const commandRecord = commandValue as Record<string, unknown>;
            commandEntries.push({ id: commandId, name: commandRecord.name ?? commandRecord.label ?? commandId, command: commandRecord.command });
          } else {
            commandEntries.push({ id: commandId, name: commandId, command: commandValue });
          }
        }
      } else {
        throw new Error(`${id}: commands must be an array or object`);
      }
      const commandIds = new Set<string>();
      commands = [];
      for (const [index, entry] of commandEntries.entries()) {
        const commandIdValue = entry.id;
        let commandId: string;
        if (commandIdValue === undefined) {
          commandId = typeof entry.name === "string"
            ? entry.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64)
            : "";
        } else {
          commandId = typeof commandIdValue === "string" ? commandIdValue.trim() : "";
        }
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(commandId) || commandId.length > 64 || commandIds.has(commandId)) {
          throw new Error(`${id}: command ${index + 1} has an invalid or duplicate id`);
        }
        if (typeof entry.name !== "string" || !entry.name.trim() || entry.name.trim().length > 100) {
          throw new Error(`${id}: command ${commandId} name must be nonempty text (at most 100 characters)`);
        }
        if (!Array.isArray(entry.command) || entry.command.length === 0
          || !entry.command.every((arg: unknown) => typeof arg === "string" && !arg.includes("\0"))
          || !entry.command[0]) {
          throw new Error(`${id}: command ${commandId} must be a nonempty array of strings`);
        }
        commandIds.add(commandId);
        commands.push({ id: commandId, name: entry.name.trim(), command: entry.command as string[] });
      }
    }
    ids.add(id);
    ports.add(port);
    plugins.push({ id, name, port, cwd, command, ...(bot ? { bot } : {}), ...(commands?.length ? { commands } : {}) });
  }
  return plugins;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class PluginManager {
  private readonly records = new Map<string, ProcessRecord>();
  private operations: Promise<void> = Promise.resolve();
  private closing = false;
  registryError: string | undefined;

  constructor(private readonly dataDir: string, private readonly serverPort: number, private readonly bots?: BotStore) {}

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operations.then(operation);
    this.operations = result.then(() => undefined, () => undefined);
    return result;
  }

  list(): PluginStatus[] {
    return [...this.records.values()].map(({ plugin, status, detail }) => ({
      id: plugin.id, name: plugin.name, status,
      ...(plugin.bot ? { bot: plugin.bot } : {}),
      ...(plugin.commands?.length ? { commands: plugin.commands.map(({ id, name }) => ({ id, name })) } : {}),
      ...(detail ? { detail } : {}),
    }));
  }

  target(id: string): number | undefined {
    const record = this.records.get(id);
    return record?.status === "running" ? record.plugin.port : undefined;
  }

  reload(): Promise<void> {
    return this.enqueue(async () => {
      if (this.closing) throw new Error("Plugin supervisor is shutting down");
      let plugins: Plugin[];
      try {
        // The shared workspace exists before the first reload, so an app's cwd can be checked.
        await mkdir(sharedWorkspace(this.dataDir), { recursive: true });
        plugins = await readPlugins(this.dataDir, this.serverPort, this.bots);
        this.registryError = undefined;
      } catch (error) {
        this.registryError = errorText(error);
        throw error;
      }
      const desired = new Map(plugins.map((plugin) => [plugin.id, plugin]));
      for (const [id, record] of this.records) {
        const next = desired.get(id);
        if (!next || JSON.stringify(next) !== JSON.stringify(record.plugin)) {
          await this.stopRecord(record);
          this.records.delete(id);
        }
      }
      for (const plugin of plugins) {
        if (!this.records.has(plugin.id)) {
          const record: ProcessRecord = { plugin, status: "stopped", output: "" };
          this.records.set(plugin.id, record);
          this.startRecord(record);
        }
      }
    });
  }

  command(action: "start" | "stop" | "restart", id: string): Promise<void> {
    return this.enqueue(async () => {
      if (this.closing) throw new Error("Plugin supervisor is shutting down");
      const record = this.records.get(id);
      if (!record) throw new Error(`Unknown plugin: ${id}`);
      if (action !== "start") await this.stopRecord(record);
      if (action !== "stop") this.startRecord(record);
    });
  }

  runCommand(id: string, commandId: string): Promise<{ output: string; exitCode: number }> {
    return this.enqueue(async () => {
      if (this.closing) throw new Error("Plugin supervisor is shutting down");
      const record = this.records.get(id);
      if (!record) throw new Error(`Unknown plugin: ${id}`);
      const command = record.plugin.commands?.find((item) => item.id === commandId);
      if (!command) throw new Error(`Unknown command ${commandId} for plugin: ${id}`);
      const bot = record.plugin.bot && this.bots ? this.bots.getBySlug(record.plugin.bot) : undefined;
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOST: "127.0.0.1",
        PORT: String(record.plugin.port),
        TEACUP_APP_BASE_PATH: `/apps/${id}/`,
        ...(bot ? { TEACUP_GIT_BOT_ID: String(bot.id) } : {}),
      };
      if (!bot) delete env.TEACUP_GIT_BOT_ID;
      delete env.LLM_API_KEY;
      const workspace = record.plugin.bot && this.bots
        ? path.join(botDirectory(this.dataDir, record.plugin.bot), "workspace")
        : sharedWorkspace(this.dataDir);
      return await new Promise<{ output: string; exitCode: number }>((resolve, reject) => {
        const child = spawn(command.command[0], command.command.slice(1), {
          cwd: path.resolve(workspace, record.plugin.cwd),
          env,
          stdio: ["ignore", "pipe", "pipe"],
          detached: false,
        });
        let output = "";
        const append = (chunk: Buffer) => { output = (output + chunk.toString()).slice(-16000); };
        child.stdout?.on("data", append);
        child.stderr?.on("data", append);
        child.once("error", (error) => reject(error));
        child.once("close", (code, signal) => {
          const exitCode = code ?? (signal ? 128 : 1);
          if (exitCode !== 0) {
            reject(new Error(`${command.name} failed${signal ? ` with signal ${signal}` : ` with exit code ${exitCode}`}${output ? `:\n${output}` : ""}`));
            return;
          }
          resolve({ output, exitCode });
        });
      });
    });
  }

  logs(id: string): string {
    const record = this.records.get(id);
    if (!record) throw new Error(`Unknown plugin: ${id}`);
    return record.output;
  }

  private startRecord(record: ProcessRecord): void {
    if (record.child) throw new Error(`${record.plugin.id} is already running`);
    const { command, cwd, id } = record.plugin;
    const bot = record.plugin.bot && this.bots ? this.bots.getBySlug(record.plugin.bot) : undefined;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(record.plugin.port),
      TEACUP_APP_BASE_PATH: `/apps/${id}/`,
      ...(bot ? { TEACUP_GIT_BOT_ID: String(bot.id) } : {}),
    };
    if (!bot) delete env.TEACUP_GIT_BOT_ID;
    delete env.LLM_API_KEY;
    const workspace = record.plugin.bot && this.bots
      ? path.join(botDirectory(this.dataDir, record.plugin.bot), "workspace")
      : sharedWorkspace(this.dataDir);
    const child = spawn(command[0], command.slice(1), {
      cwd: path.resolve(workspace, cwd),
      env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32",
    });
    record.child = child;
    record.status = "starting";
    record.detail = undefined;
    const append = (chunk: Buffer) => { record.output = (record.output + chunk.toString()).slice(-16000); };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.once("spawn", () => { if (record.child === child) record.status = "running"; });
    child.once("error", (error) => { record.detail = errorText(error); });
    child.once("exit", () => {
      if (record.child === child) this.killGroup(child, "SIGKILL");
    });
    child.once("close", (code, signal) => {
      if (record.child !== child) return;
      this.killGroup(child, "SIGKILL");
      record.child = undefined;
      record.status = "failed";
      record.detail ||= `Exited with ${signal ? `signal ${signal}` : `code ${code}`}`;
      console.error(`Plugin ${id} failed: ${record.detail}`);
    });
  }

  private killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
    if (!child.pid) return;
    try {
      if (process.platform === "win32") child.kill(signal);
      else process.kill(-child.pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") console.error("Could not signal plugin process:", error);
    }
  }

  private async stopRecord(record: ProcessRecord): Promise<void> {
    const child = record.child;
    if (child) {
      record.child = undefined;
      const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
      this.killGroup(child, "SIGTERM");
      const timer = setTimeout(() => this.killGroup(child, "SIGKILL"), 2000);
      await closed;
      clearTimeout(timer);
      this.killGroup(child, "SIGKILL");
    }
    record.status = "stopped";
    record.detail = undefined;
  }

  shutdown(): Promise<void> {
    this.closing = true;
    return this.enqueue(async () => {
      await Promise.all([...this.records.values()].map((record) => this.stopRecord(record)));
    });
  }
}
