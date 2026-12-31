#!/usr/bin/env node
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { IMAGE_TYPES, MAX_IMAGE_BYTES, MAX_IMAGES } from "../shared/protocol.js";
import { boardControlRequest } from "./board-control-client.js";
import { imageMimeType } from "./files.js";

const usage = "Usage: teacup-board list | get <id> | create <title> [description] [status] [tags JSON array] [priority] [images JSON array of workspace-relative paths] | update <id> <JSON object> | move <id> <ideas|staging|runnable|review|done> | transfer <id> <bot name> | comment <id> <body> | delete <id> | resume <id> | stop <id> | instructions [text]";
const statuses = ["ideas", "staging", "runnable", "review", "done"];
const priorities = ["high", "low", "unset"];

async function readImages(value: string | undefined): Promise<Array<{ type: "image"; mimeType: string; data: string }>> {
  if (value === undefined) return [];
  let paths: unknown;
  try { paths = JSON.parse(value); } catch { throw new Error("Images must be a JSON array of workspace-relative paths"); }
  if (!Array.isArray(paths) || paths.length > MAX_IMAGES || paths.some((item) => typeof item !== "string" || !item)) {
    throw new Error(`Images must be a list of up to ${MAX_IMAGES} workspace-relative paths`);
  }
  const root = await realpath(process.cwd());
  let totalBytes = 0;
  const images = [];
  for (const relativePath of paths as string[]) {
    const target = await realpath(path.resolve(root, relativePath));
    const relative = path.relative(root, target);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error("Image paths must point to files inside the workspace");
    }
    const file = await stat(target);
    if (!file.isFile()) throw new Error(`Not an image file: ${relativePath}`);
    if (file.size > MAX_IMAGE_BYTES - totalBytes) throw new Error(`Images are limited to ${MAX_IMAGE_BYTES / (1024 * 1024)} MiB total`);
    const bytes = await readFile(target);
    totalBytes += bytes.length;
    if (totalBytes > MAX_IMAGE_BYTES) throw new Error(`Images are limited to ${MAX_IMAGE_BYTES / (1024 * 1024)} MiB total`);
    const mimeType = imageMimeType(bytes);
    if (!mimeType || !IMAGE_TYPES.some((type) => type === mimeType)) throw new Error(`Not a supported image: ${relativePath}`);
    images.push({ type: "image" as const, mimeType, data: bytes.toString("base64") });
  }
  return images;
}

function taskId(value: string): string {
  if (!value) throw new Error("Task id is required");
  return value;
}

async function parseCommand(args: string[]): Promise<Record<string, unknown>> {
  const [action, ...values] = args;
  if (action === "list" && values.length === 0) return { action };
  if (action === "instructions" && values.length <= 1) {
    return values.length ? { action, instructions: values[0] } : { action };
  }
  if (action === "create" && values.length >= 1 && values.length <= 6) {
    const [title, description, status, tagsValue, priority, imagePaths] = values;
    if (status !== undefined && !statuses.includes(status)) throw new Error("Invalid task status");
    if (priority !== undefined && !priorities.includes(priority)) throw new Error("Invalid task priority");
    let taskTags: unknown;
    if (tagsValue !== undefined) {
      try { taskTags = JSON.parse(tagsValue); } catch { throw new Error("Tags must be a JSON array"); }
      if (!Array.isArray(taskTags)) throw new Error("Tags must be a JSON array");
    }
    const images = await readImages(imagePaths);
    return { action, title, ...(description !== undefined && { description }), ...(status !== undefined && { status }), ...(taskTags !== undefined && { tags: taskTags }), ...(priority !== undefined && { priority: priority === "unset" ? null : priority }), ...(images.length ? { images } : {}) };
  }
  if (action === "update" && values.length === 2) {
    const id = taskId(values[0]);
    let update: unknown;
    try { update = JSON.parse(values[1]); }
    catch { throw new Error("Update must be a JSON object"); }
    if (typeof update !== "object" || update === null || Array.isArray(update)
      || Object.keys(update).length === 0 || Object.keys(update).some((key) => !["title", "description", "status", "position", "tags", "autoDone", "priority"].includes(key))) {
      throw new Error("Update must be a non-empty JSON object with only title, description, status, position, tags, autoDone, or priority");
    }
    return { action, id, patch: update };
  }
  if (action === "move" && values.length === 2) {
    if (!statuses.includes(values[1])) throw new Error("Invalid task status");
    return { action, id: taskId(values[0]), status: values[1] };
  }
  if (action === "transfer" && values.length === 2) {
    if (!values[1].trim()) throw new Error("Bot name is required");
    return { action, id: taskId(values[0]), botName: values[1].trim() };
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
  const input = { ...await parseCommand(process.argv.slice(2)), botId };
  const result = await boardControlRequest(path.resolve(process.env.DATA_DIR || "./data"), input);
  console.log(JSON.stringify(result, null, 2));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
