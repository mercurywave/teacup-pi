import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";

/**
 * Read-only access to a workspace directory for the file browser.
 *
 * Everything here is bounded and rooted: a listing stops at `MAX_TREE_ENTRIES` entries and
 * `MAX_TREE_DEPTH` levels, and a file is only ever read from inside the root it was asked for.
 * Nothing in this module writes, so the browser can never change what an agent finds.
 */

/** The most entries a listing returns before it is reported as truncated. */
export const MAX_TREE_ENTRIES = 2000;
/** How deep a directory walk goes before it stops descending. */
export const MAX_TREE_DEPTH = 12;
/** The most a single preview returns. A larger file is clipped, not refused. */
export const MAX_FILE_BYTES = 512 * 1024;
/** The longest relative path accepted, so a pathological query cannot stall a walk. */
export const MAX_PATH_LENGTH = 1024;

export interface FileEntry {
  /** The name alone, so a row can be rendered without splitting a path. */
  name: string;
  /** Slash-separated path relative to the workspace root. */
  path: string;
  type: "directory" | "file";
  size: number;
  modifiedAt: string;
}

export interface FileTree {
  /** The workspace this tree describes, as the server sees it. */
  directory: string;
  entries: FileEntry[];
  /** True when the walk stopped early because a limit was reached. */
  truncated: boolean;
}

export interface FileContent {
  path: string;
  content: string;
  size: number;
  modifiedAt: string;
  /** True when the file is larger than `MAX_FILE_BYTES` and only its prefix was read. */
  truncated: boolean;
}

/** An error the browser should show as-is, rather than a server fault. */
export class FileError extends Error {
  readonly status: number;
  constructor(reason: string, status = 400) {
    super(reason);
    this.status = status;
  }
}

/**
 * Whether a relative path must be refused before it reaches the filesystem: an empty or oversized
 * value, a NUL byte, an absolute path, a Windows drive or UNC share, or any `..` segment. Checked
 * on the raw string so a rejected path never touches the disk.
 */
export function unsafeRelativePath(value: unknown): boolean {
  if (typeof value !== "string") return true;
  if (!value.length || value.length > MAX_PATH_LENGTH) return true;
  if (value.includes("\0")) return true;
  if (path.isAbsolute(value) || /^[a-zA-Z]:/.test(value) || value.startsWith("\\\\")) return true;
  // Backslashes are separators for the purposes of escaping a root, on every platform.
  return value.split(/[/\\]/).includes("..");
}

/** Resolves a relative path inside a root, refusing anything that would leave the root. */
export function resolveInside(root: string, relative: string): string {
  const base = path.resolve(root);
  const resolved = path.resolve(base, relative);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) throw new FileError("That file is outside the workspace");
  return resolved;
}

/**
 * Names skipped while walking a workspace. Dot files are kept — a bot's own configuration is worth
 * seeing — and only dependency and version-control trees are dropped, because either one alone can
 * outgrow the listing limits and hide everything else.
 */
const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git", ".svn", ".hg"]);

interface DirectoryEntry {
  name: string;
  type: "directory" | "file";
  size: number;
  modifiedAt: string;
}

/**
 * Lists one directory. A name that cannot be stat'd — a broken symlink, a file removed while the
 * listing was in flight — is reported as a zero-byte file rather than failing the walk, since one
 * unreadable entry should not hide the rest of the workspace.
 */
async function listDirectory(directory: string): Promise<DirectoryEntry[]> {
  const entries: DirectoryEntry[] = [];
  for (const name of await readdir(directory)) {
    if (SKIPPED_DIRECTORIES.has(name)) continue;
    try {
      const stats = await stat(path.join(directory, name));
      entries.push({
        name,
        type: stats.isDirectory() ? "directory" : "file",
        size: stats.isFile() ? stats.size : 0,
        modifiedAt: stats.mtime.toISOString(),
      });
    } catch {
      entries.push({ name, type: "file", size: 0, modifiedAt: new Date(0).toISOString() });
    }
  }
  // Directories first, then files, each alphabetically, so the tree reads like a file manager.
  return entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "directory" ? -1 : 1));
}

/**
 * Walks a workspace into a flat list of entries, each carrying its relative path. The client builds
 * the tree from that list, so one request renders the whole browser.
 */
export async function listWorkspace(root: string): Promise<FileTree> {
  const directory = path.resolve(root);
  const entries: FileEntry[] = [];
  let truncated = false;
  const queue: Array<{ absolute: string; relative: string; depth: number }> = [{ absolute: directory, relative: "", depth: 0 }];
  while (queue.length && !truncated) {
    const { absolute, relative, depth } = queue.shift()!;
    let children: DirectoryEntry[];
    try {
      children = await listDirectory(absolute);
    } catch (error) {
      // A workspace that does not exist yet is an empty workspace, not a failure: a bot can be
      // opened before its first chat has created anything.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
      throw error;
    }
    for (const child of children) {
      if (entries.length >= MAX_TREE_ENTRIES) { truncated = true; break; }
      const childRelative = relative ? `${relative}/${child.name}` : child.name;
      entries.push({ name: child.name, path: childRelative, type: child.type, size: child.size, modifiedAt: child.modifiedAt });
      if (child.type === "directory" && depth + 1 < MAX_TREE_DEPTH) {
        queue.push({ absolute: path.join(absolute, child.name), relative: childRelative, depth: depth + 1 });
      }
    }
  }
  return { directory, entries, truncated };
}

/**
 * Reads a file as text for preview. A directory, or a file holding a NUL byte, is a 400 with a
 * reason the browser can show. A large file is read up to the limit and reported as truncated.
 */
export async function readWorkspaceFile(root: string, relative: string): Promise<FileContent> {
  const target = resolveInside(path.resolve(root), relative);
  const handle = await open(target, "r");
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new FileError(stats.isDirectory() ? "That is a directory, not a file" : "That file cannot be previewed");
    }
    const buffer = Buffer.alloc(Math.min(stats.size, MAX_FILE_BYTES) + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const read = buffer.subarray(0, bytesRead);
    if (read.includes(0)) throw new FileError("That file is binary and cannot be shown as text");
    return {
      path: relative,
      content: read.toString("utf8"),
      size: stats.size,
      modifiedAt: stats.mtime.toISOString(),
      truncated: stats.size > bytesRead,
    };
  } finally {
    await handle.close();
  }
}