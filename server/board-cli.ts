#!/usr/bin/env node
import path from "node:path";
import { boardControlRequest } from "./board-control-client.js";

const usage = "Usage: teacup-board list | get <id> | create <title> [description] [status] | update <id> <JSON object> | move <id> <ideas|staging|runnable|review|done> | comment <id> <body> | delete <id> | resume <id> | stop <id> | instructions [text]";
const statuses = ["ideas", "staging", "runnable", "review", "done"];

function taskId(value: string): string {
  if (!value) throw new Error("Task id is required");
  return value;
}

function parseCommand(args: string[]): Record<string, unknown> {
  const [action, ...values] = args;
  if (action === "list" && values.length === 0) return { action };
  if (action === "instructions" && values.length <= 1) {
    return values.length ? { action, instructions: values[0] } : { action };
  }
  if (action === "create" && values.length >= 1 && values.length <= 3) {
    const [title, description, status] = values;
    if (status !== undefined && !statuses.includes(status)) throw new Error("Invalid task status");
    return { action, title, ...(description !== undefined && { description }), ...(status !== undefined && { status }) };
  }
  if (action === "update" && values.length === 2) {
    const id = taskId(values[0]);
    let update: unknown;
    try { update = JSON.parse(values[1]); }
    catch { throw new Error("Update must be a JSON object"); }
    if (typeof update !== "object" || update === null || Array.isArray(update)
      || Object.keys(update).length === 0 || Object.keys(update).some((key) => !["title", "description", "status", "position"].includes(key))) {
      throw new Error("Update must be a non-empty JSON object with only title, description, status, or position");
    }
    return { action, id, patch: update };
  }
  if (action === "move" && values.length === 2) {
    if (!statuses.includes(values[1])) throw new Error("Invalid task status");
    return { action, id: taskId(values[0]), status: values[1] };
  }
  if (action === "comment" && values.length === 2) return { action, id: taskId(values[0]), body: values[1] };
  if (action && ["get", "delete", "resume", "stop"].includes(action) && values.length === 1) {
    return { action, id: taskId(values[0]) };
  }
  throw new Error(usage);
}

async function main(): Promise<void> {
  const identity = process.env.TEACUP_GIT_BOT_ID ?? "";
  const botId = Number(identity);
  if (!/^[0-9]+$/.test(identity) || !Number.isSafeInteger(botId) || botId <= 0) {
    throw new Error("No bot identity is available for the board");
  }
  const input = { ...parseCommand(process.argv.slice(2)), botId };
  const result = await boardControlRequest(path.resolve(process.env.DATA_DIR || "./data"), input);
  console.log(JSON.stringify(result, null, 2));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
