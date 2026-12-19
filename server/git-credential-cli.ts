#!/usr/bin/env node
import path from "node:path";
import { BotStore } from "./bots.js";
import { GitCredentialStore, gitTarget } from "./git-credentials.js";

const usage = "Usage: teacup-git-credentials set --global|--bot <slug> <url> <username> (token on stdin) | list --global|--bot <slug> | remove --global|--bot <slug> <url>";

async function stdin(): Promise<string> {
  let value = "";
  for await (const chunk of process.stdin) {
    value += String(chunk);
    if (value.length > 65536) throw new Error("Input is too large");
  }
  return value;
}

async function helper(dataDir: string, action: string | undefined): Promise<void> {
  if (!action || !["get", "store", "erase"].includes(action)) throw new Error("Unknown Git credential helper action");
  if (action !== "get") return;
  const botId = Number(process.env.TEACUP_GIT_BOT_ID);
  if (!Number.isSafeInteger(botId) || botId <= 0) throw new Error("No bot identity is available for Git credentials");
  const fields = new Map<string, string>();
  for (const line of (await stdin()).split("\n")) {
    if (!line) break;
    const separator = line.indexOf("=");
    if (separator > 0) fields.set(line.slice(0, separator), line.slice(separator + 1).replace(/\r$/, ""));
  }
  const protocol = fields.get("protocol");
  const host = fields.get("host");
  if ((protocol !== "http" && protocol !== "https") || !host) return;
  const target = gitTarget(`${protocol}://${host}/${fields.get("path") ?? ""}`);
  const store = new GitCredentialStore(dataDir);
  try {
    const credential = store.find(botId, target, fields.get("username"));
    if (credential) process.stdout.write(`username=${credential.username}\npassword=${credential.password}\n\n`);
  } finally {
    store.close();
  }
}

async function main(): Promise<void> {
  const [action, ...args] = process.argv.slice(2);
  const dataDir = path.resolve(process.env.DATA_DIR || "./data");
  if (action === "helper") {
    if (args.length !== 1) throw new Error("Expected a Git credential helper action");
    await helper(dataDir, args[0]);
    return;
  }
  const scope = args.shift();
  let botId: number;
  if (scope === "--global") {
    botId = 0;
  } else if (scope === "--bot") {
    const name = args.shift();
    if (!name) throw new Error(usage);
    const bots = new BotStore(dataDir);
    try {
      const bot = bots.resolve(name);
      if (!bot) throw new Error("Bot not found");
      botId = bot.id;
    } finally {
      bots.close();
    }
  } else {
    throw new Error(usage);
  }
  if (action === "set" && args.length === 2) {
    const target = gitTarget(args[0]);
    const password = (await stdin()).replace(/\r?\n$/, "");
    const store = new GitCredentialStore(dataDir);
    try {
      store.set(botId, { ...target, username: args[1], password });
    } finally {
      store.close();
    }
    console.log("Credential saved.");
  } else if (action === "list" && args.length === 0) {
    const store = new GitCredentialStore(dataDir);
    try {
      console.log(JSON.stringify(store.list(botId), null, 2));
    } finally {
      store.close();
    }
  } else if (action === "remove" && args.length === 1) {
    const target = gitTarget(args[0]);
    const store = new GitCredentialStore(dataDir);
    try {
      if (!store.remove(botId, target)) throw new Error("Credential not found");
    } finally {
      store.close();
    }
    console.log("Credential removed.");
  } else {
    throw new Error(usage);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
