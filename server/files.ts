import { constants } from "node:fs";
import { open, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { MAX_IMAGE_BYTES } from "../shared/protocol.js";

/**
 * Workspace access for the file browser: bounded, rooted listing and preview, plus upload of files
 * dropped from the desktop.
 *
 * Everything here is bounded and rooted: a listing stops at `MAX_TREE_ENTRIES` entries and
 * `MAX_TREE_DEPTH` levels, and a file is only ever read or written from inside the root it was
 * asked for. Writes are uploads only — nothing here edits or deletes, so browsing can never change
 * what an agent finds beyond adding what the user chose to drop in.
 */

/** The most entries a listing returns before it is reported as truncated. */
export const MAX_TREE_ENTRIES = 2000;
/** How deep a directory walk goes before it stops descending. */
export const MAX_TREE_DEPTH = 12;
/** The most a single preview returns. A larger file is clipped, not refused. */
export const MAX_FILE_BYTES = 512 * 1024;
/** The longest relative path accepted, so a pathological query cannot stall a walk. */
export const MAX_PATH_LENGTH = 1024;
/** The most a single upload writes. A larger drop is refused, not clipped. */
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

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

export function imageMimeType(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii"))) return "image/gif";
  if (bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return undefined;
}

/** Reads a bounded image from a bot workspace, without following links outside it. */
export async function readWorkspaceImage(root: string, relative: string): Promise<{ data: Buffer; mimeType: string }> {
  const base = await realpath(root);
  const resolved = resolveInside(base, relative);
  const target = await realpath(resolved);
  resolveInside(base, path.relative(base, target));
  const handle = await open(target, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
  try {
    // On Linux, check the opened file itself, not just the path checked before open.
    if (process.platform === "linux") {
      const opened = await realpath(`/proc/self/fd/${handle.fd}`);
      resolveInside(base, path.relative(base, opened));
    } else {
      const current = await realpath(target);
      resolveInside(base, path.relative(base, current));
      const [openedStats, currentStats] = await Promise.all([handle.stat(), stat(current)]);
      if (openedStats.dev !== currentStats.dev || openedStats.ino !== currentStats.ino) {
        throw new FileError("The image changed while it was being opened");
      }
    }
    const stats = await handle.stat();
    if (!stats.isFile()) throw new FileError("That is not an image file");
    if (stats.size > MAX_IMAGE_BYTES) throw new FileError("Images are limited to 5 MiB");
    const buffer = Buffer.alloc(stats.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > MAX_IMAGE_BYTES) throw new FileError("Images are limited to 5 MiB");
    if (length > stats.size) throw new FileError("The image changed while it was being read");
    const data = buffer.subarray(0, length);
    const mimeType = imageMimeType(data);
    if (!mimeType) throw new FileError("Only JPEG, PNG, GIF and WebP images can be shown");
    return { data, mimeType };
  } finally {
    await handle.close();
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
 * The last name of a dropped file. A browser may include a directory prefix in `webkitRelativePath`,
 * so only the final segment is ever used; anything the platform forbids in a name is replaced with
 * an underscore, and a name that is only separators becomes "upload".
 */
export function safeUploadName(value: unknown): string {
  const raw = typeof value === "string" && value.length ? value : "";
  const name = raw.split(/[/\\]/).pop()!.replace(/[\u0000-\u001f<>:"|?*]/g, "_").replace(/^[.\s]+|[.\s]+$/g, "").trim();
  return name.length ? name.slice(0, 255) : "upload";
}

/**
 * The upload destination for one dropped file: a fresh name inside the root, never a path the
 * caller supplied. A name that is already taken gains ` (2)`, ` (3)`, and so on, so a drop never
 * overwrites what an agent — or an earlier drop — already placed there. Only the file's own name
 * is used, so a folder dropped from the desktop lands its contents directly in the workspace.
 */
export async function uniqueUploadPath(root: string, name: string): Promise<string> {
  const base = path.resolve(root);
  const safe = safeUploadName(name);
  const { ext, name: stem } = path.parse(safe);
  if (!stem) return resolveInside(base, safe);
  // The first duplicate is ` (2)`; each later one takes the next free number, so a drop never
  // collides with a name an earlier drop or an agent already used.
  for (let attempt = 2; ; attempt++) {
    const candidate = attempt === 2 ? safe : `${stem} (${attempt})${ext}`;
    try {
      await stat(resolveInside(base, candidate));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return resolveInside(base, candidate);
      throw error;
    }
  }
}

/**
 * Writes one upload into a root. The bytes arrive already parsed into a buffer — a dropped file
 * that exceeds `MAX_UPLOAD_BYTES` is refused rather than clipped — and the write is atomic: a
 * failed or aborted upload leaves no partial file behind.
 */
export async function saveUpload(root: string, name: string, data: Buffer): Promise<FileEntry> {
  if (data.length > MAX_UPLOAD_BYTES) {
    throw new FileError(`Uploads are limited to ${MAX_UPLOAD_BYTES / (1024 * 1024)} MiB each`);
  }
  const target = await uniqueUploadPath(root, name);
  const temporary = `${target}.${process.pid}.${Date.now()}.upload`;
  try {
    await writeFile(temporary, data);
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  const stats = await stat(target);
  return {
    name: path.basename(target),
    path: path.relative(path.resolve(root), target).split(path.sep).join("/"),
    type: "file",
    size: stats.size,
    modifiedAt: stats.mtime.toISOString(),
  };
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