import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { GitFileChange, GitRepositoryStatus, GitReviewSnapshot } from "../shared/protocol.js";

const execFileAsync = promisify(execFile);
const MAX_REPOSITORIES = 100;
const MAX_GIT_OUTPUT_BYTES = 4 * 1024 * 1024;
const IGNORED_DIRECTORIES = new Set([".git", ".hg", ".svn", "node_modules"]);

async function hasGitMetadata(directory: string): Promise<boolean> {
  try {
    await lstat(path.join(directory, ".git"));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function git(directory: string, args: string[]): Promise<string> {
  const result = await execFileAsync("git", args, {
    cwd: directory,
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: MAX_GIT_OUTPUT_BYTES,
    windowsHide: true,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
  });
  return result.stdout;
}

function fileKind(status: string): GitFileChange["kind"] {
  if (status === "??") return "untracked";
  if (status.includes("U")) return "conflict";
  if (status.includes("R")) return "renamed";
  if (status.includes("C")) return "copied";
  if (status.includes("D")) return "deleted";
  if (status.includes("A")) return "added";
  return "modified";
}

function parseStatus(output: string): Pick<GitRepositoryStatus, "branch" | "upstream" | "ahead" | "behind" | "files"> {
  let branch: string | null = null;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  const files: GitFileChange[] = [];
  const records = output.split("\0");

  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    if (!record) continue;
    if (record.startsWith("# branch.head ")) {
      const value = record.slice("# branch.head ".length);
      branch = value === "(detached)" ? "Detached HEAD" : value;
    } else if (record.startsWith("# branch.upstream ")) {
      upstream = record.slice("# branch.upstream ".length);
    } else if (record.startsWith("# branch.ab ")) {
      const match = /^# branch\.ab \+(\d+) -(\d+)$/.exec(record);
      if (match) {
        ahead = Number(match[1]);
        behind = Number(match[2]);
      }
    } else if (record.startsWith("? ")) {
      files.push({ path: record.slice(2), status: "??", kind: "untracked" });
    } else if (record.startsWith("1 ") || record.startsWith("2 ")) {
      const renamed = record.startsWith("2 ");
      const fields = record.split(" ");
      const status = fields[1];
      const filePath = fields.slice(renamed ? 9 : 8).join(" ");
      if (filePath) files.push({ path: filePath, status, kind: fileKind(status) });
      if (renamed) index++;
    } else if (record.startsWith("u ")) {
      const fields = record.split(" ");
      const filePath = fields.slice(10).join(" ");
      if (filePath) files.push({ path: filePath, status: fields[1], kind: "conflict" });
    }
  }
  return { branch, upstream, ahead, behind, files };
}

async function inspectRepository(root: string, directory: string): Promise<GitRepositoryStatus> {
  const relative = path.relative(root, directory).split(path.sep).join("/") || ".";
  const repository: GitRepositoryStatus = {
    name: path.basename(directory),
    path: relative,
    branch: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    files: [],
  };
  try {
    Object.assign(repository, parseStatus(await git(directory, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal"])));
  } catch (error) {
    repository.error = error instanceof Error ? error.message : String(error);
  }
  return repository;
}

export async function listGitRepositories(root: string): Promise<GitReviewSnapshot> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { generatedAt: new Date().toISOString(), repositories: [], truncated: false };
    }
    throw error;
  }

  const candidates: string[] = [];
  if (await hasGitMetadata(root)) candidates.push(root);

  let truncated = false;
  for (const entry of entries) {
    if (!entry.isDirectory() || IGNORED_DIRECTORIES.has(entry.name)) continue;
    const directory = path.join(root, entry.name);
    if (!await hasGitMetadata(directory)) continue;
    if (candidates.length >= MAX_REPOSITORIES) {
      truncated = true;
      break;
    }
    candidates.push(directory);
  }

  const repositories: GitRepositoryStatus[] = [];
  for (let index = 0; index < candidates.length; index += 4) {
    const batch = candidates.slice(index, index + 4);
    repositories.push(...await Promise.all(batch.map((directory) => inspectRepository(root, directory))));
  }
  repositories.sort((a, b) => a.path.localeCompare(b.path));
  return { generatedAt: new Date().toISOString(), repositories, truncated };
}
