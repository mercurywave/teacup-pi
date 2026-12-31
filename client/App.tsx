import React, { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import type { EntryRecord } from "@earendil-works/pi-durable";
import ReactMarkdown from "react-markdown";
import { ChevronRight, File as FileIcon } from "lucide-react";
import remarkGfm from "remark-gfm";
import {
  Activity,
  ArrowLeft,
  ArrowRight,
  ArrowDown,
  ArrowUp,
  BarChart3,
  Bot as BotIcon,
  BookOpen,
  CalendarClock,
  Columns3,
  Check,
  ChevronDown,
  Coins,
  Cpu,
  History,
  Dices,
  FileText,
  Folder,
  FolderOpen,
  GripVertical,
  LoaderCircle,
  MessageCircle,
  Lightbulb,
  Pin,
  Moon,
  Paperclip,
  PanelsTopLeft,
  Pencil,
  Plus,
  Settings,
  Copy,
  RotateCcw,
  Send,
  Sparkles,
  Square,
  ExternalLink,
  MoreHorizontal,
  Sun,
  Trash2,
  Timer,
  UserRound,
  Wrench,
  X,
  GitBranch,
  RefreshCw,
} from "lucide-react";
import { IMAGE_TYPES, MAX_IMAGE_BYTES, MAX_IMAGES, type BotList, type BotSkill, type BotSummary, type ChatSummary, type EffectiveModelSettings, type FileContent, type FileEntry, type FileTree, type GitReviewSnapshot, type HistoryPage, type ImageAttachment, type ModelSettings, type NotifyOnFinish, type PluginStatus, type Routine, type ServerEvent, type StatsRange, type StatsSnapshot, type StatsTotals } from "../shared/protocol.js";
import { NavLink, botHref, chatHref, navigate, parseRoute, routeHref, useRoute } from "./routing.js";
import { replyNotification, runNotificationInOneTab } from "./notifications.js";
import { columnTasks, dropPosition, filterSearchedTasks, filterTaggedTasks, paginatedColumnTasks, topColumnTasks, type BoardStatus } from "./board.js";

interface Snapshot {
  id: number;
  entries: EntryRecord[];
  hasMore: boolean;
  live: unknown;
  inbox: unknown;
}
interface DraftImage extends ImageAttachment { name: string; size: number }
interface PendingMessage { id: string; chatId: number; content: string; images: DraftImage[] }
interface ContextUsage { tokens: number; contextWindow: number; percent: number }
type AvatarStyle = "gaze" | "moods" | "sprouts" | "critters";

function diceBearUrl(bot: Pick<BotSummary, "avatarStyle" | "avatarSeed">): string | null {
  if (!bot.avatarStyle || !bot.avatarSeed) return null;
  return `https://api.dicebear.com/11.x/${encodeURIComponent(bot.avatarStyle)}/svg?seed=${encodeURIComponent(bot.avatarSeed)}`;
}

function BotAvatar({ bot, size = "medium" }: { bot: BotSummary; size?: "small" | "medium" }) {
  const url = diceBearUrl(bot);
  if (!url) return null;
  return <img className={`bot-avatar bot-avatar-${size}`} src={url} alt="" />;
}

/** Message avatar for the active bot: its configured name and dicebear avatar, with a generic fallback. */
function AssistantAvatar({ bot }: { bot?: BotSummary }) {
  const url = bot ? diceBearUrl(bot) : null;
  if (url) return <img className="bot-avatar bot-avatar-message" src={url} alt="" />;
  return <Sparkles size={16} />;
}

function readImage(file: File): Promise<DraftImage> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.onload = () => {
      if (typeof reader.result !== "string" || !reader.result.includes(",")) {
        reject(new Error(`Could not read ${file.name}`));
        return;
      }
      resolve({ type: "image", mimeType: file.type, data: reader.result.slice(reader.result.indexOf(",") + 1), name: file.name, size: file.size });
    };
    reader.readAsDataURL(file);
  });
}

function imagePayload(images: DraftImage[]): ImageAttachment[] {
  return images.map(({ type, mimeType, data }) => ({ type, mimeType, data }));
}

function BoardImageComposer({ images, onChange, disabled, onError, onReadingChange, compact = false, children }: {
  images: DraftImage[];
  onChange: (images: DraftImage[]) => void;
  disabled: boolean;
  onError: (message: string) => void;
  onReadingChange?: (reading: boolean) => void;
  compact?: boolean;
  children: React.ReactNode;
}) {
  const [reading, setReading] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  async function attach(files: FileList | readonly File[] | null) {
    if (!files?.length) return;
    const selected = Array.from(files);
    if (images.length + selected.length > MAX_IMAGES
      || images.reduce((total, image) => total + image.size, 0) + selected.reduce((total, file) => total + file.size, 0) > MAX_IMAGE_BYTES
      || selected.some((file) => !IMAGE_TYPES.some((type) => type === file.type) || !file.size)) {
      onError("Choose up to 4 JPEG, PNG, GIF or WebP images, 5 MiB total.");
      return;
    }
    setReading(true);
    onReadingChange?.(true);
    onError("");
    try { onChange([...images, ...await Promise.all(selected.map(readImage))]); }
    catch (failure) { onError(failure instanceof Error ? failure.message : "Could not read images"); }
    finally { setReading(false); onReadingChange?.(false); }
  }

  return <div className={`board-image-composer${compact ? " board-image-composer-compact" : ""}`}
    onPaste={(event) => {
      const files = Array.from(event.clipboardData.items)
        .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
        .map((item) => item.getAsFile())
        .filter((file): file is File => file !== null);
      if (files.length) { event.preventDefault(); void attach(files); }
    }}
    onDragOver={(event) => {
      if (event.dataTransfer.types.includes("Files")) event.preventDefault();
    }}
    onDrop={(event) => {
      if (!event.dataTransfer.files.length) return;
      event.preventDefault();
      void attach(event.dataTransfer.files);
    }}>
    {children}
    {images.length > 0 && <div className="board-image-thumbnails">{images.map((image, index) => <div className="board-image-thumbnail" key={`${image.name}-${index}`}>
      <img src={`data:${image.mimeType};base64,${image.data}`} alt={image.name} />
      <button type="button" aria-label={`Remove ${image.name}`} disabled={disabled || reading} onClick={() => onChange(images.filter((_, imageIndex) => imageIndex !== index))}><X size={12} /></button>
    </div>)}</div>}
    <input ref={input} type="file" accept={IMAGE_TYPES.join(",")} multiple hidden disabled={disabled || reading || images.length >= MAX_IMAGES}
      onChange={(event) => { void attach(event.target.files); event.target.value = ""; }} />
    <div className="board-image-actions">
      <button type="button" disabled={disabled || reading || images.length >= MAX_IMAGES} onClick={() => input.current?.click()}><Paperclip size={13} /> Attach images</button>
      <span>{reading ? "Reading images…" : "Paste or drop images here"}</span>
    </div>
  </div>;
}

function chatLabel(chat: ChatSummary): string {
  if (chat.title?.trim()) return chat.title;
  if (!chat.createdAt) return `Chat ${chat.id}`;
  const date = new Date(chat.createdAt);
  if (Number.isNaN(date.getTime())) return `Chat ${chat.id}`;
  const now = new Date();
  const time = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (date.toDateString() === now.toDateString()) return time;
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString(undefined, sameYear ? { month: "short", day: "numeric" } : { year: "numeric", month: "short", day: "numeric" }) + `, ${time}`;
}

// The bot's slug lives in the URL, not in storage: a tab shows the bot its address names, so two
// tabs can follow different bots and a link or refresh lands on the right one.

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : {};
}
function text(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.map((part: unknown) => {
    const item = record(part);
    return item.type === "text" && typeof item.text === "string" ? item.text : "";
  }).filter(Boolean).join("\n");
}

function normalizeTags(values: readonly string[]): string[] {
  const seen = new Set<string>();
  return values.map((tag) => tag.trim()).filter((tag) => {
    const key = tag.toLocaleLowerCase();
    if (!tag || tag.length > 50 || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 50);
}

function sameTags(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((tag, index) => tag.toLocaleLowerCase() === right[index].toLocaleLowerCase());
}

function TagEditor({ tags, onChange, disabled }: {
  tags: string[];
  onChange: (tags: string[]) => void;
  disabled: boolean;
}) {
  const [draft, setDraft] = useState("");

  const addDraft = () => {
    if (!draft.trim()) return;
    onChange(normalizeTags([...tags, ...draft.split(/[,;\n]/)]));
    setDraft("");
  };

  const editDraft = (value: string) => {
    if (/[,;\n]/.test(value)) {
      const pieces = value.split(/[,;\n]/);
      onChange(normalizeTags([...tags, ...pieces.slice(0, -1)]));
      setDraft(pieces.at(-1) ?? "");
    } else {
      setDraft(value);
    }
  };

  return <div className="board-tag-editor" aria-label="Task tags">
    <div className="board-tag-pills">
      {tags.map((tag) => <span className="board-tag board-tag-editable" key={tag.toLocaleLowerCase()}>
        <span>{tag}</span>
        <button type="button" disabled={disabled} aria-label={`Remove tag ${tag}`} onClick={() => onChange(tags.filter((item) => item.toLocaleLowerCase() !== tag.toLocaleLowerCase()))}>
          <X size={12} />
        </button>
      </span>)}
    </div>
    <input
      disabled={disabled}
      value={draft}
      placeholder={tags.length ? "Add another tag" : "Type a tag"}
      onChange={(event) => editDraft(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === ",") {
          event.preventDefault();
          addDraft();
        } else if (event.key === "Backspace" && !draft && tags.length) {
          event.preventDefault();
          onChange(tags.slice(0, -1));
        }
      }}
      onBlur={addDraft}
    />
  </div>;
}
function mergeEntries(old: EntryRecord[], next: readonly EntryRecord[]): EntryRecord[] {
  const entries = new Map(old.map((entry) => [entry.id, entry]));
  for (const entry of next) entries.set(entry.id, entry);
  return [...entries.values()].sort((a, b) => a.id - b.id);
}
async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, options);
  const body: unknown = await response.json();
  if (!response.ok) {
    const error = record(body).error;
    throw new Error(typeof error === "string" ? error : `Request failed (${response.status})`);
  }
  return body as T;
}
const post = <T,>(url: string, body?: unknown) => request<T>(url, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body ?? {}),
});
const put = <T,>(url: string, body?: unknown) => request<T>(url, {
  method: "PUT",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body ?? {}),
});

interface BoardTask {
  id: string;
  botId: number;
  title: string;
  description: string;
  tags: string[];
  status: BoardStatus;
  position: number;
  runState: "idle" | "running" | "needs_input" | "interrupted";
  error: string | null;
  createdAt: string;
  updatedAt: string;
  comments: { id: string; author: string; body: string; createdAt: string; images: ImageAttachment[] }[];
  runChatId: number | null;
  profileId: string | null;
  autoDone: boolean;
  priority: "high" | "low" | null;
}
interface BoardProfile { id: string; name: string; model: string | null; thinkingLevel: ModelSettings["thinkingLevel"] }

function ChatProfileSelector({ botId, chatId, disabled, revision, onSaving }: {
  botId: number; chatId: number; disabled: boolean; revision: number;
  onSaving: (botId: number, chatId: number, saving: boolean) => void;
}) {
  const [data, setData] = useState<{ profiles: BoardProfile[]; profileId: string | null } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const url = `/api/sessions/${chatId}/profile?bot=${botId}`;
  useEffect(() => {
    let active = true;
    void request<{ profiles: BoardProfile[]; profileId: string | null }>(url)
      .then((result) => {
        if (!Array.isArray(result.profiles) || (result.profileId !== null && typeof result.profileId !== "string")) {
          throw new Error("Invalid profile response");
        }
        if (active) { setData(result); setError(""); }
      })
      .catch((failure: unknown) => { if (active) setError(failure instanceof Error ? failure.message : "Could not load profiles"); });
    return () => { active = false; };
  }, [url, revision]);

  async function change(profileId: string | null) {
    setSaving(true);
    onSaving(botId, chatId, true);
    setError("");
    try {
      const result = await request<{ profileId: string | null }>(url, {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ profileId }),
      });
      setData((current) => current && { ...current, profileId: result.profileId });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not change profile");
    } finally {
      setSaving(false);
      onSaving(botId, chatId, false);
    }
  }

  return <span className="chat-profile">
    <select aria-label="Chat model profile" title="Model profile for this chat" className={data?.profileId === null ? "is-default" : undefined} value={data?.profileId ?? ""}
      disabled={!data || disabled || saving} onChange={(event) => void change(event.target.value || null)}>
      <option value="">{data ? "Default" : error ? "Profiles unavailable" : "Loading profiles…"}</option>
      {data?.profiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
    </select>
    {error && <span className="chat-profile-error" role="alert">{error}</span>}
  </span>;
}
interface BoardQueue {
  paused: boolean;
  concurrency: number;
  maxContinuations: number;
  timeoutHours: number;
}
interface BoardData { tasks: BoardTask[]; instructions: string; queue: BoardQueue; profiles: BoardProfile[]; queueProfileId: string | null }
const boardStatuses: { id: BoardStatus; label: string }[] = [
  { id: "ideas", label: "Ideas" }, { id: "staging", label: "Staging" },
  { id: "runnable", label: "Runnable" }, { id: "review", label: "Review" }, { id: "done", label: "Done" },
];

interface BoardColumnAction {
  id: string;
  label: string;
  count: number;
  confirm: boolean;
}

function BoardColumnMenu({ label, actions, disabled, onAction }: {
  label: string; actions: BoardColumnAction[]; disabled: boolean; onAction: (action: BoardColumnAction) => void;
}) {
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!position) return;
    (menu.current?.querySelector<HTMLButtonElement>("button:not(:disabled)") ?? menu.current)?.focus();
    const close = (event: MouseEvent) => {
      if (!menu.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) setPosition(null);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") { setPosition(null); trigger.current?.focus(); }
    };
    const dismiss = () => setPosition(null);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", key);
    window.addEventListener("resize", dismiss);
    window.addEventListener("scroll", dismiss, true);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", key);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("scroll", dismiss, true);
    };
  }, [position]);
  return <>
    <button ref={trigger} type="button" className="board-column-menu-trigger" aria-label={`${label} actions`} aria-expanded={!!position} aria-haspopup="menu" onClick={(event) => {
      const rect = event.currentTarget.getBoundingClientRect();
      setPosition(position ? null : { top: rect.bottom + 4, left: Math.max(8, Math.min(rect.left, window.innerWidth - 168)) });
    }}><MoreHorizontal size={16} /></button>
    {position && createPortal(<div ref={menu} className="board-column-menu" role="menu" tabIndex={-1} style={position}>
      {actions.length ? actions.map((action) => <button key={action.id} type="button" role="menuitem" disabled={disabled || action.count === 0} onClick={() => { setPosition(null); trigger.current?.focus(); onAction(action); }}>{action.label}</button>)
        : <span>No actions yet</span>}
    </div>, document.body)}
  </>;
}

async function boardRequest<T>(url: string, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const raw = await response.text();
  let result: unknown;
  try { result = raw ? JSON.parse(raw) : undefined; } catch { result = undefined; }
  if (!response.ok) {
    const message = record(result).error;
    throw new Error(typeof message === "string" ? message : `Request failed (${response.status})`);
  }
  return result as T;
}

function BoardStatusPage({ bot, status }: { bot: BotSummary; status: BoardStatus }) {
  const query = `?bot=${encodeURIComponent(bot.id)}`;
  const statusInfo = boardStatuses.find((item) => item.id === status)!;
  const [data, setData] = useState<BoardData | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [commentDrafts, setCommentDrafts] = useState<Record<string, string>>({});
  const [commentImageDrafts, setCommentImageDrafts] = useState<Record<string, DraftImage[]>>({});
  const [commentImageReading, setCommentImageReading] = useState<Record<string, boolean>>({});
  const [transcripts, setTranscripts] = useState<Record<string, string>>({});
  const [openTranscripts, setOpenTranscripts] = useState<Set<string>>(() => new Set());
  const transcriptRequests = useRef(new Set<string>());
  const [nextReview, setNextReview] = useState<string | null>(null);
  const [includeTags, setIncludeTags] = useState<string[]>([]);
  const [excludeTags, setExcludeTags] = useState<string[]>([]);
  const [searchText, setSearchText] = useState("");
  const [tagPickerOpen, setTagPickerOpen] = useState(false);
  const [tagSearch, setTagSearch] = useState("");
  const tagPickerRef = useRef<HTMLDivElement | null>(null);
  const pageSize = 20;
  const requestedPage = Math.max(1, Number(new URLSearchParams(location.search).get("page") ?? "1") || 1);

  async function load() {
    try {
      setData(await boardRequest<BoardData>(`/api/board${query}`));
      setError("");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not load tasks");
    }
  }

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const result = await boardRequest<BoardData>(`/api/board${query}`);
        if (active) setData(result);
      } catch (failure) {
        if (active) setError(failure instanceof Error ? failure.message : "Could not load tasks");
      }
    })();
    const timer = setInterval(() => void load(), 5000);
    return () => { active = false; clearInterval(timer); };
  }, [bot.id]);

  async function mutate(url: string, method: string, body?: unknown) {
    setBusy(true);
    setError("");
    try {
      await boardRequest(url, method, body);
      await load();
      return true;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Board request failed");
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function chatWithTask(task: BoardTask, draft?: { title: string; description: string; profileId: string; tags: string[]; autoDone: boolean; priority: "high" | "low" | null }) {
    if (busy || task.status !== "ideas" || task.runState === "running") return;
    setBusy(true);
    setError("");
    try {
      const result = await boardRequest<{ id: number }>(
        `/api/board/tasks/${encodeURIComponent(task.id)}/chat${query}`,
        "POST",
        draft ? { title: draft.title, description: draft.description, profileId: draft.profileId || null, tags: draft.tags, autoDone: draft.autoDone, priority: draft.priority } : undefined,
      );
      navigate(chatHref(bot.slug, result.id));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not create chat");
    } finally {
      setBusy(false);
    }
  }

  function toggleTranscript(task: BoardTask) {
    if (openTranscripts.has(task.id)) {
      setOpenTranscripts((current) => {
        const next = new Set(current);
        next.delete(task.id);
        return next;
      });
      return;
    }
    setOpenTranscripts((current) => new Set(current).add(task.id));
    if (transcriptRequests.current.has(task.id)) return;
    transcriptRequests.current.add(task.id);
    void (async () => {
      try {
        const result = await boardRequest<{ text: string }>(`/api/board/tasks/${encodeURIComponent(task.id)}/transcript${query}`);
        setTranscripts((current) => ({ ...current, [task.id]: result.text || "No transcript yet." }));
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : "Could not load transcript");
        setOpenTranscripts((current) => {
          const next = new Set(current);
          next.delete(task.id);
          return next;
        });
      } finally {
        transcriptRequests.current.delete(task.id);
      }
    })();
  }

  const bucketTasks = data ? columnTasks(data.tasks, status) : [];
  const availableTags = [...new Set(bucketTasks.flatMap((task) => task.tags))].sort((a, b) => a.localeCompare(b));
  const matchingTags = availableTags.filter((tag) => tag.toLocaleLowerCase().includes(tagSearch.trim().toLocaleLowerCase()));
  const taggedTasks = data ? filterTaggedTasks(data.tasks, status, includeTags, excludeTags) : [];
  const tasks = filterSearchedTasks(taggedTasks, searchText);
  const activeTagFilterCount = includeTags.length + excludeTags.length;
  const pageCount = Math.max(1, Math.ceil(tasks.length / pageSize));
  const page = Math.min(requestedPage, pageCount);
  const visibleTasks = tasks.slice((page - 1) * pageSize, page * pageSize);
  const toggleTagFilter = (tag: string, mode: "include" | "exclude") => {
    if (page !== 1) setPage(1);
    if (mode === "include") {
      if (includeTags.includes(tag)) setIncludeTags((current) => current.filter((item) => item !== tag));
      else {
        setIncludeTags((current) => current.includes(tag) ? current : [...current, tag]);
        setExcludeTags((current) => current.filter((item) => item !== tag));
      }
    } else if (excludeTags.includes(tag)) setExcludeTags((current) => current.filter((item) => item !== tag));
    else {
      setExcludeTags((current) => current.includes(tag) ? current : [...current, tag]);
      setIncludeTags((current) => current.filter((item) => item !== tag));
    }
  };
  useEffect(() => {
    if (!tagPickerOpen) return;
    const close = (event: MouseEvent) => {
      if (!tagPickerRef.current?.contains(event.target as Node)) setTagPickerOpen(false);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setTagPickerOpen(false); };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", onKey);
    };
  }, [tagPickerOpen]);
  useEffect(() => {
    if (!nextReview) return;
    const card = document.getElementById(`board-status-task-${nextReview}`);
    if (card) { card.focus(); card.scrollIntoView({ block: "start" }); setNextReview(null); }
  }, [nextReview, data, page]);
  const setPage = (next: number) => {
    const url = `${location.pathname}${next === 1 ? "" : `?page=${next}`}`;
    navigate(url);
  };

  return <main className="main board-main">
    <header><NavLink to={botHref(bot.slug, "board")} className="header-icon" title="Back to board" ariaLabel="Back to board"><ArrowLeft size={16} /></NavLink><strong>{bot.name} board · {statusInfo.label}</strong></header>
    <div className="board-page board-status-page">
      {error && <div className="error" role="alert">{error}<button type="button" onClick={() => setError("")} aria-label="Dismiss error"><X size={16} /></button></div>}
      {!data ? <p className="muted">Loading tasks…</p> : <>
        <section className="board-task-search" aria-label="Task search">
          <label>Search tasks
            <input type="search" value={searchText} placeholder="Search title, description, or comments" onChange={(event) => {
              setSearchText(event.target.value);
              if (page !== 1) setPage(1);
            }} />
          </label>
        </section>
        {availableTags.length > 0 && <section className="board-tag-filters" aria-label="Tag filters">
          <div className="board-tag-filter-toolbar">
            <div ref={tagPickerRef} className="board-tag-filter-menu">
              <button type="button" className="board-tag-filter-toggle" aria-expanded={tagPickerOpen} aria-controls="board-tag-filter-picker" onClick={() => setTagPickerOpen((open) => !open)}>
                Filter tags{activeTagFilterCount > 0 && <span className="board-tag-filter-count">{activeTagFilterCount}</span>}<ChevronDown size={15} aria-hidden="true" />
              </button>
              <div id="board-tag-filter-picker" className="board-tag-picker" hidden={!tagPickerOpen}>
                <label className="board-tag-filter-search">Search tags
                  <input type="search" value={tagSearch} placeholder="Type a tag name" onChange={(event) => setTagSearch(event.target.value)} onKeyDown={(event) => {
                    if (event.key === "Escape") setTagPickerOpen(false);
                  }} />
                </label>
                <div className="board-tag-picker-list" aria-label="Available tags">
                  {matchingTags.length === 0 ? <p className="muted">No matching tags.</p> : matchingTags.map((tag) => <div className="board-tag-picker-row" key={tag}>
                    <span className="board-tag">{tag}</span>
                    <div className="board-tag-picker-actions">
                      <button type="button" className={`board-tag-filter-action is-include${includeTags.includes(tag) ? " is-active" : ""}`} aria-pressed={includeTags.includes(tag)} onClick={() => toggleTagFilter(tag, "include")}>Include</button>
                      <button type="button" className={`board-tag-filter-action is-exclude${excludeTags.includes(tag) ? " is-active" : ""}`} aria-pressed={excludeTags.includes(tag)} onClick={() => toggleTagFilter(tag, "exclude")}>Exclude</button>
                    </div>
                  </div>)}
                </div>
              </div>
            </div>
            {activeTagFilterCount > 0 && <button type="button" className="board-tag-filter-clear" onClick={() => { setIncludeTags([]); setExcludeTags([]); if (page !== 1) setPage(1); }}>Clear all</button>}
          </div>
          {activeTagFilterCount > 0 && <div className="board-tag-filter-chips" aria-label="Active tag filters">
            {includeTags.map((tag) => <button type="button" className="board-tag-filter-chip is-include" key={`include-${tag}`} aria-label={`Remove included tag filter ${tag}`} onClick={() => { setIncludeTags((current) => current.filter((item) => item !== tag)); if (page !== 1) setPage(1); }}>
              <span>Include</span> {tag}<X size={13} aria-hidden="true" />
            </button>)}
            {excludeTags.map((tag) => <button type="button" className="board-tag-filter-chip is-exclude" key={`exclude-${tag}`} aria-label={`Remove excluded tag filter ${tag}`} onClick={() => { setExcludeTags((current) => current.filter((item) => item !== tag)); if (page !== 1) setPage(1); }}>
              <span>Exclude</span> {tag}<X size={13} aria-hidden="true" />
            </button>)}
          </div>}
        </section>}
        <div className="board-status-list">
          {visibleTasks.map((task) => <article className="board-detail board-status-card" key={task.id} id={`board-status-task-${task.id}`} tabIndex={-1}>
            <div className="board-status-card-heading">
              <div><h2>{task.title}</h2><p className="muted">{task.description || "No description."}</p></div>
              <div className="board-status-card-controls">
                <div className="board-status-card-status"><span>Status</span>
                  <select value={task.status} disabled={busy} onChange={(event) => void mutate(`/api/board/tasks/${encodeURIComponent(task.id)}${query}`, "PUT", { status: event.target.value })}>
                    {boardStatuses.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
                  </select>
                </div>
                <label className="board-status-card-priority">Priority
                  <select value={task.priority ?? ""} disabled={busy} onChange={(event) => void mutate(`/api/board/tasks/${encodeURIComponent(task.id)}${query}`, "PUT", { priority: event.target.value || null })}>
                    <option value=""></option>
                    <option value="high">High</option>
                    <option value="low">Low</option>
                  </select>
                </label>
                <label className="board-status-card-auto-done">
                  <input type="checkbox" checked={task.autoDone} disabled={busy} onChange={(event) => void mutate(`/api/board/tasks/${encodeURIComponent(task.id)}${query}`, "PUT", { autoDone: event.target.checked })} />
                  Automatically move to Done
                </label>
                <div className="board-status-card-quick-actions" aria-label="Task actions">
                  {task.status === "ideas" && <button type="button" className="board-chat-action" title="Create a main chat from this idea and delete the task" aria-label="Create a main chat from this idea and delete the task" disabled={busy || task.runState === "running"} onClick={() => void chatWithTask(task)}><Send size={13} /><span>Chat</span></button>}
                  {task.status === "ideas" && <button type="button" disabled={busy || task.runState === "running"} onClick={() => void mutate(`/api/board/tasks/${encodeURIComponent(task.id)}${query}`, "PUT", { status: "staging" })}>Stage</button>}
                  {task.status === "staging" && <button type="button" disabled={busy || task.runState === "running"} onClick={() => void mutate(`/api/board/tasks/${encodeURIComponent(task.id)}${query}`, "PUT", { status: "runnable" })}>Run</button>}
                  {task.status === "runnable" && (task.runState === "needs_input" || task.runState === "interrupted") && <button type="button" disabled={busy} onClick={() => void mutate(`/api/board/tasks/${encodeURIComponent(task.id)}/resume${query}`, "POST")}>Resume</button>}
                  {task.status === "review" && <>
                    <button type="button" disabled={busy || task.runState === "running"} onClick={() => void mutate(`/api/board/tasks/${encodeURIComponent(task.id)}${query}`, "PUT", { status: "done" })}>Done</button>
                    <button type="button" disabled={busy || task.runState === "running"} onClick={() => void mutate(`/api/board/tasks/${encodeURIComponent(task.id)}${query}`, "PUT", { status: "runnable" })}>Resubmit</button>
                  </>}
                </div>
              </div>
            </div>
            {task.tags.length > 0 && <div className="board-tags" aria-label="Tags">{task.tags.map((tag) => <span className="board-tag" key={tag}>{tag}</span>)}</div>}
            <dl className="board-task-meta">
              <div><dt>Run state</dt><dd>{task.runState.replace("_", " ")}</dd></div>
              <div><dt>Created</dt><dd>{new Date(task.createdAt).toLocaleString()}</dd></div>
              <div><dt>Updated</dt><dd>{new Date(task.updatedAt).toLocaleString()}</dd></div>
              {task.runChatId !== null && <div><dt>Run chat</dt><dd>{task.runChatId}</dd></div>}
            </dl>
            {task.error && <p className="board-task-error">{task.error}</p>}
            {task.runState === "running" && <button type="button" disabled={busy} onClick={() => void mutate(`/api/board/tasks/${encodeURIComponent(task.id)}/stop${query}`, "POST")}>Stop</button>}
            {(task.runState === "needs_input" || task.runState === "interrupted") && <button type="button" disabled={busy} onClick={() => void mutate(`/api/board/tasks/${encodeURIComponent(task.id)}/resume${query}`, "POST")}>Resume</button>}
            <div className="board-status-card-actions"><button type="button" disabled={busy} aria-expanded={openTranscripts.has(task.id)} onClick={() => toggleTranscript(task)}>{openTranscripts.has(task.id) ? "Hide transcript" : "View transcript"}</button>
              {status === "review" && <button type="button" disabled={busy || commentImageReading[task.id]} onClick={() => {
                  if (((commentDrafts[task.id] ?? "").trim() || commentImageDrafts[task.id]?.length) && !window.confirm("Discard your comment draft?")) return;
                const index = tasks.findIndex((item) => item.id === task.id);
                const next = tasks[index + 1];
                void mutate(`/api/board/tasks/${encodeURIComponent(task.id)}${query}`, "PUT", { status: "done" }).then((ok) => {
                  if (!ok) return;
                  setCommentDrafts((current) => ({ ...current, [task.id]: "" }));
                    setCommentImageDrafts((current) => ({ ...current, [task.id]: [] }));
                  if (next) { setNextReview(next.id); setPage(Math.floor(index / pageSize) + 1); }
                });
              }}>Done and Next</button>}</div>
            {openTranscripts.has(task.id) && transcripts[task.id] !== undefined && <pre className="board-transcript">{transcripts[task.id]}</pre>}
            <h3>Comments</h3>
            {!task.comments.length ? <p className="muted">No comments yet.</p> : <ul className="board-comments">{task.comments.map((item) => <li key={item.id}><strong>{item.author}</strong> <time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString()}</time><BoardCommentBody body={item.body} images={item.images} botId={bot.id} /></li>)}</ul>}
            <form className="board-form board-status-comment" onSubmit={(event) => {
              event.preventDefault();
              const body = commentDrafts[task.id] ?? "";
              const images = commentImageDrafts[task.id] ?? [];
              if (commentImageReading[task.id] || (!body.trim() && !images.length)) return;
              const submitter = (event.nativeEvent as SubmitEvent).submitter;
              const resubmit = submitter instanceof HTMLButtonElement && submitter.value === "resubmit";
              void mutate(`/api/board/tasks/${encodeURIComponent(task.id)}/comments${query}`, "POST", { body, images: imagePayload(images), resubmit }).then((ok) => {
                if (ok) {
                  setCommentDrafts((current) => ({ ...current, [task.id]: "" }));
                  setCommentImageDrafts((current) => ({ ...current, [task.id]: [] }));
                }
              });
            }}>
              <BoardImageComposer images={commentImageDrafts[task.id] ?? []} onChange={(images) => setCommentImageDrafts((current) => ({ ...current, [task.id]: images }))} disabled={busy} onError={setError}
                onReadingChange={(reading) => setCommentImageReading((current) => ({ ...current, [task.id]: reading }))}>
                <label>Add comment<textarea rows={3} disabled={busy} value={commentDrafts[task.id] ?? ""} onChange={(event) => setCommentDrafts((current) => ({ ...current, [task.id]: event.target.value }))} /></label>
              </BoardImageComposer>
              <div className="board-actions"><button type="submit" disabled={busy || commentImageReading[task.id] || (!(commentDrafts[task.id] ?? "").trim() && !(commentImageDrafts[task.id]?.length))}>Post comment</button>
                {task.status === "review" && <button type="submit" value="resubmit" disabled={busy || commentImageReading[task.id] || (!(commentDrafts[task.id] ?? "").trim() && !(commentImageDrafts[task.id]?.length))}>Post comment and resubmit</button>}</div>
            </form>
          </article>)}
          {!visibleTasks.length && <p className="muted">{searchText.trim() || activeTagFilterCount > 0 ? "No tasks match the current filters." : "No tasks in this bucket."}</p>}
        </div>
        {tasks.length > pageSize && <nav className="board-pagination" aria-label="Task pages">
          <button type="button" disabled={page === 1} onClick={() => setPage(page - 1)}><ArrowLeft size={15} /> Previous</button>
          <span>Page {page} of {pageCount}</span>
          <button type="button" disabled={page === pageCount} onClick={() => setPage(page + 1)}>Next <ArrowRight size={15} /></button>
        </nav>}
      </>}
    </div>
  </main>;
}

function Board({ bot }: { bot: BotSummary }) {
  const query = `?bot=${encodeURIComponent(bot.id)}`;
  const [data, setData] = useState<BoardData | null>(null);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const requestId = useRef(0);
  const mounted = useRef(false);
  const [newTitle, setNewTitle] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [newTaskImages, setNewTaskImages] = useState<DraftImage[]>([]);
  const [newTaskImagesReading, setNewTaskImagesReading] = useState(false);
  const [newStatus, setNewStatus] = useState<BoardStatus>("ideas");
  const [newProfileId, setNewProfileId] = useState("");
  const [newTags, setNewTags] = useState<string[]>([]);
  const [newAutoDone, setNewAutoDone] = useState(false);
  const [newPriority, setNewPriority] = useState<"high" | "low" | null>(null);
  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [editing, setEditing] = useState<{ id: string; title: string; description: string; profileId: string; tags: string[]; autoDone: boolean; priority: "high" | "low" | null } | null>(null);
  const [taskSetupExpanded, setTaskSetupExpanded] = useState(false);
  const [comment, setComment] = useState("");
  const [commentImages, setCommentImages] = useState<DraftImage[]>([]);
  const [commentImagesReading, setCommentImagesReading] = useState(false);
  const [transcript, setTranscript] = useState<string | null>(null);
  const transcriptRequest = useRef(0);
  const taskPanelRef = useRef<HTMLElement>(null);
  const taskPanelTrigger = useRef<HTMLElement | null>(null);
  const [instructions, setInstructions] = useState<string | null>(null);
  const [queueDraft, setQueueDraft] = useState<{ concurrency: string; maxContinuations: string; timeoutHours: string } | null>(null);
  const [collapsedColumns, setCollapsedColumns] = useState<Set<BoardStatus>>(() => new Set(["staging", "done"]));
  const [drag, setDrag] = useState<{ id: string; status: BoardStatus; index: number; mode: "pointer" | "keyboard" } | null>(null);
  const dragRef = useRef(drag);
  const pointerStart = useRef<{ id: string; x: number; y: number; pointerId: number } | null>(null);
  const pointerValid = useRef(false);
  const pointerPoint = useRef<{ x: number; y: number } | null>(null);
  const columnsRef = useRef<HTMLDivElement>(null);
  const [dragAnnouncement, setDragAnnouncement] = useState("");

  function updateDrag(value: typeof drag) {
    dragRef.current = value;
    setDrag(value);
  }

  const load = useCallback(async () => {
    if (busyRef.current) return;
    const id = ++requestId.current;
    try {
      const result = await boardRequest<BoardData>(`/api/board?bot=${encodeURIComponent(bot.id)}`);
      if (mounted.current && id === requestId.current) { setData(result); setLoadError(""); }
    } catch (failure) {
      if (mounted.current && id === requestId.current) setLoadError(failure instanceof Error ? failure.message : "Could not load board");
    }
  }, [bot.id]);

  useEffect(() => {
    mounted.current = true;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      await load();
      if (active) timer = setTimeout(() => void refresh(), 5000);
    };
    void refresh();
    return () => { active = false; mounted.current = false; requestId.current++; clearTimeout(timer); };
  }, [load]);

  async function mutate(url: string, method: string, body?: unknown): Promise<boolean> {
    if (busyRef.current) return false;
    busyRef.current = true;
    requestId.current++;
    setBusy(true);
    setError("");
    let success = false;
    try {
      await boardRequest(url, method, body);
      success = true;
    } catch (failure) {
      if (mounted.current) setError(failure instanceof Error ? failure.message : "Board request failed");
    } finally {
      busyRef.current = false;
      if (mounted.current) { setBusy(false); void load(); }
    }
    return success && mounted.current;
  }

  async function chatWithTask(task: BoardTask, draft?: { title: string; description: string; profileId: string; tags: string[]; autoDone: boolean; priority: "high" | "low" | null }) {
    if (busyRef.current || task.status !== "ideas" || task.runState === "running") return;
    busyRef.current = true;
    requestId.current++;
    setBusy(true);
    setError("");
    try {
      const result = await boardRequest<{ id: number }>(
        `/api/board/tasks/${encodeURIComponent(task.id)}/chat${query}`,
        "POST",
        draft ? { title: draft.title, description: draft.description, profileId: draft.profileId || null, tags: draft.tags, autoDone: draft.autoDone, priority: draft.priority } : undefined,
      );
      navigate(chatHref(bot.slug, result.id));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not create chat");
    } finally {
      busyRef.current = false;
      if (mounted.current) { setBusy(false); void load(); }
    }
  }

  const taskUrl = (id: string) => `/api/board/tasks/${encodeURIComponent(id)}`;
  const selected = data?.tasks.find((task) => task.id === editing?.id);
  const taskPanelOpen = newTaskOpen || editing !== null;
  const queueValues = queueDraft ?? (data ? {
    concurrency: String(data.queue.concurrency),
    maxContinuations: String(data.queue.maxContinuations),
    timeoutHours: String(data.queue.timeoutHours),
  } : null);
  function dismissTaskPanel() {
    transcriptRequest.current++;
    setEditing(null);
    setNewTaskOpen(false);
    setTranscript(null);
    taskPanelTrigger.current?.focus();
  }
  function closeTaskPanel() {
    if (busy || newTaskImagesReading || commentImagesReading) return;
    if (editing && (editing.title !== selected?.title || editing.description !== selected?.description || editing.profileId !== (selected?.profileId ?? "") || editing.autoDone !== (selected?.autoDone ?? false) || editing.priority !== (selected?.priority ?? null) || !sameTags(editing.tags, selected?.tags ?? []) || comment.trim() || commentImages.length) &&
        !window.confirm("Discard your task draft and comment?")) return;
    dismissTaskPanel();
  }
  const openTask = (task: BoardTask, trigger: HTMLButtonElement) => {
    if (commentImagesReading) return;
    if (editing?.id === task.id) return;
    if (editing && editing.id !== task.id &&
        (editing.title !== selected?.title || editing.description !== selected?.description || editing.profileId !== (selected?.profileId ?? "") || editing.autoDone !== (selected?.autoDone ?? false) || editing.priority !== (selected?.priority ?? null) || !sameTags(editing.tags, selected?.tags ?? []) || comment.trim() || commentImages.length) &&
        !window.confirm("Discard your task draft and comment?")) return;
    taskPanelTrigger.current = trigger;
    transcriptRequest.current++;
    setNewTaskOpen(false);
    setEditing({ id: task.id, title: task.title, description: task.description, profileId: task.profileId ?? "", tags: [...task.tags], autoDone: task.autoDone, priority: task.priority });
    setTaskSetupExpanded(task.status === "ideas");
    setComment("");
    setCommentImages([]);
    setTranscript(null);
  };
  useEffect(() => {
    if (!taskPanelOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeTaskPanel();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = [...(taskPanelRef.current?.querySelectorAll<HTMLElement>(
        'a[href], button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), summary, [tabindex]:not([tabindex="-1"])',
      ) ?? [])].filter((element) => element.getClientRects().length > 0);
      if (!focusable.length) { event.preventDefault(); return; }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [taskPanelOpen, editing, selected, comment, commentImages, newTaskImagesReading, commentImagesReading, busy]);
  function finishDrag() {
    const current = dragRef.current;
    updateDrag(null);
    if (!current || !data) return;
    const task = data.tasks.find((item) => item.id === current.id);
    if (!task) { setDragAnnouncement("Task is no longer on the board."); return; }
    if (task.runState === "running" && current.status !== task.status) {
      setDragAnnouncement("Stop the task before moving it to another column.");
      return;
    }
    const changes = dropPosition(data.tasks, task, current.status, current.index);
    if (!changes) { setDragAnnouncement(`Cancelled moving ${task.title}.`); return; }
    const label = boardStatuses.find((status) => status.id === current.status)?.label;
    void mutate(`${taskUrl(task.id)}${query}`, "PUT", changes).then((ok) => {
      setDragAnnouncement(ok ? `Moved ${task.title} to ${label}, position ${current.index + 1}.` : `Could not move ${task.title}.`);
    });
  }
  function pointerTarget(point: { x: number; y: number }, task: BoardTask) {
    const column = document.elementFromPoint(point.x, point.y)?.closest<HTMLElement>("[data-board-column]");
    const status = boardStatuses.find((item) => item.id === column?.dataset.boardColumn)?.id;
    pointerValid.current = !!column && !!status && !(task.runState === "running" && status !== task.status);
    if (!column || !status || !pointerValid.current) return;
    const cards = Array.from(column.querySelectorAll<HTMLElement>("[data-board-task]"))
      .filter((card) => card.dataset.boardTask !== task.id);
    const index = collapsedColumns.has(status) ? -1 : cards.findIndex((card) => point.y < card.getBoundingClientRect().top + card.getBoundingClientRect().height / 2);
    const destination = index < 0 ? cards.length : index;
    if (dragRef.current?.id !== task.id || dragRef.current.status !== status || dragRef.current.index !== destination) {
      updateDrag({ id: task.id, status, index: destination, mode: "pointer" });
    }
  }
  function dragKeyDown(event: React.KeyboardEvent<HTMLButtonElement>, task: BoardTask) {
    const current = dragRef.current;
    if (!current) {
      if (event.key !== " " && event.key !== "Enter") return;
      event.preventDefault();
      const index = columnTasks(data?.tasks ?? [], task.status).findIndex((item) => item.id === task.id);
      updateDrag({ id: task.id, status: task.status, index, mode: "keyboard" });
      setDragAnnouncement(`Picked up ${task.title}. Use arrow keys to move, space or enter to drop, and escape to cancel.`);
      return;
    }
    if (current.id !== task.id || current.mode !== "keyboard") return;
    if (event.key === "Escape") {
      event.preventDefault(); updateDrag(null); setDragAnnouncement(`Cancelled moving ${task.title}.`); return;
    }
    if (event.key === " " || event.key === "Enter") { event.preventDefault(); finishDrag(); return; }
    if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) return;
    event.preventDefault();
    let status = current.status;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      const columnIndex = boardStatuses.findIndex((item) => item.id === status);
      const next = boardStatuses[columnIndex + (event.key === "ArrowRight" ? 1 : -1)];
      if (!next) return;
      if (task.runState === "running" && next.id !== task.status) {
        setDragAnnouncement("Stop the task before moving it to another column.");
        return;
      }
      status = next.id;
      setCollapsedColumns((current) => {
        if (!current.has(status)) return current;
        const expanded = new Set(current);
        expanded.delete(status);
        return expanded;
      });
    }
    const count = columnTasks(data?.tasks ?? [], status).filter((item) => item.id !== task.id).length;
    const index = Math.max(0, Math.min(count, current.index + (event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0)));
    updateDrag({ ...current, status, index });
    setDragAnnouncement(`${boardStatuses.find((item) => item.id === status)?.label}, position ${index + 1} of ${count + 1}.`);
  }
  async function showTranscript(id: string) {
    const request = ++transcriptRequest.current;
    setError("");
    try {
      const result = await boardRequest<{ text: string }>(`${taskUrl(id)}/transcript${query}`);
      if (mounted.current && request === transcriptRequest.current) setTranscript(result.text);
    } catch (failure) {
      if (mounted.current && request === transcriptRequest.current) setError(failure instanceof Error ? failure.message : "Could not load transcript");
    }
  }

  useEffect(() => {
    if (drag?.mode !== "pointer") return;
    let frame: number;
    const scroll = () => {
      const point = pointerPoint.current;
      const columns = columnsRef.current;
      const task = data?.tasks.find((item) => item.id === dragRef.current?.id);
      if (point && columns && task) {
        const bounds = columns.getBoundingClientRect();
        if (point.y >= bounds.top && point.y <= bounds.bottom) {
          const edge = 50;
          const amount = point.x < bounds.left + edge ? -12 : point.x > bounds.right - edge ? 12 : 0;
          if (amount) {
            columns.scrollLeft += amount;
            pointerTarget(point, task);
          }
        }
      }
      frame = requestAnimationFrame(scroll);
    };
    frame = requestAnimationFrame(scroll);
    return () => cancelAnimationFrame(frame);
  }, [drag?.mode, data]);

  return <main className="main board-main">
    <header><NavLink to={botHref(bot.slug)} className="header-icon" title="Back to chat" ariaLabel="Back to chat"><ArrowLeft size={16} /></NavLink><strong>{bot.name} board</strong></header>
    <div className="board-page">
      {loadError && <div className="error" role="alert">Could not refresh board: {loadError}</div>}
      {error && <div className="error" role="alert">{error}<button type="button" onClick={() => setError("")} aria-label="Dismiss error"><X size={16} /></button></div>}
      {!data ? <p className="muted">{loadError ? "Waiting to retry…" : "Loading board…"}</p> : <>
        <div className="board-toolbar"><details className="board-settings">
          <summary>Queue and board instructions</summary>
          <p>Queue scheduling settings apply globally. Pausing prevents new tasks from starting; running tasks continue until finished or stopped. Profiles and instructions apply to {bot.name}.</p>
          {queueValues && <form className="board-form board-queue-form" onSubmit={(event) => {
            event.preventDefault();
            const values = { concurrency: Number(queueValues.concurrency), maxContinuations: Number(queueValues.maxContinuations), timeoutHours: Number(queueValues.timeoutHours) };
            if (Object.values(values).some((value) => !Number.isFinite(value))) { setError("Enter valid queue settings."); return; }
            void mutate("/api/board/queue", "PUT", values).then((ok) => {
              if (ok) { setData((current) => current && { ...current, queue: { ...current.queue, ...values } }); setQueueDraft(null); }
            });
          }}>
            {([["concurrency", "Concurrency"], ["maxContinuations", "Maximum continuations"], ["timeoutHours", "Timeout (hours)"]] as const).map(([field, label]) =>
              <label key={field}>{label}<input type="number" step={field === "timeoutHours" ? "any" : "1"} min="0" required disabled={busy} value={queueValues[field]} onChange={(event) => setQueueDraft({ ...queueValues, [field]: event.target.value })} /></label>)}
            <button type="submit" disabled={busy || queueDraft === null}>Save queue settings</button>
          </form>}
          <div className="board-form"><label>Default queue profile for {bot.name}
            <select disabled={busy} value={data.queueProfileId ?? ""} onChange={(event) => {
              const profileId = event.target.value || null;
              void mutate(`/api/board/queue-profile${query}`, "PUT", { profileId }).then((ok) => {
                if (ok) setData((current) => current && { ...current, queueProfileId: profileId });
              });
            }}>
              <option value="">Use bot defaults</option>
              {(data.profiles ?? []).map((profile) => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
            </select>
          </label></div>
          <p>Manage profiles in <NavLink to={botHref(bot.slug, "settings")} className="board-settings-link">bot settings</NavLink>. A task profile replaces the queue profile.</p>
          <form className="board-form" onSubmit={(event) => {
            event.preventDefault();
            const value = instructions ?? data.instructions;
            void mutate(`/api/board/instructions${query}`, "PUT", { instructions: value }).then((ok) => {
              if (ok) { setData((current) => current && { ...current, instructions: value }); setInstructions(null); }
            });
          }}>
            <label>Instructions<textarea rows={4} disabled={busy} value={instructions ?? data.instructions} onChange={(event) => setInstructions(event.target.value)} /></label>
            <button type="submit" disabled={busy || instructions === null}>Save instructions</button>
          </form>
        </details>
        <button type="button" className={`board-queue-toggle${data.queue.paused ? " is-paused" : ""}`} role="switch" aria-label="Queue" aria-checked={!data.queue.paused} disabled={busy} onClick={() => {
          const paused = !data.queue.paused;
          void mutate("/api/board/queue", "PUT", { paused }).then((ok) => {
            if (ok) setData((current) => current && { ...current, queue: { ...current.queue, paused } });
          });
        }}><span className="board-queue-label">Queue <strong>{data.queue.paused ? "paused" : "active"}</strong></span><span className="board-switch-track" aria-hidden="true"><span /></span></button>
        <button type="button" disabled={busy} onClick={(event) => {
          taskPanelTrigger.current = event.currentTarget;
          setEditing(null);
          setNewTaskOpen(true);
        }}>New task</button></div>
        <div className="board-sr-only" role="status" aria-live="polite">{dragAnnouncement}</div>
        <div className="board-columns" ref={columnsRef} style={{ gridTemplateColumns: boardStatuses.map((status) => collapsedColumns.has(status.id) ? "60px" : "minmax(var(--board-column-width), 1fr)").join(" ") }}>
          {boardStatuses.map((status) => {
            const tasks = columnTasks(data.tasks, status.id);
            const displayedTasks = topColumnTasks(data.tasks, status.id);
            const visibleTasks = tasks.filter((task) => task.id !== drag?.id);
            const marker = drag?.status === status.id ? drag.index : -1;
            const collapsed = collapsedColumns.has(status.id);
            const actions: BoardColumnAction[] = status.id === "ideas"
              ? [{ id: "stage-all", label: "Stage All", count: tasks.filter((task) => task.runState !== "running").length, confirm: true }]
              : status.id === "staging"
                ? [{ id: "run-all", label: "Run All", count: tasks.filter((task) => task.runState !== "running").length, confirm: true }]
                : status.id === "review"
                  ? [
                    { id: "resubmit-all", label: "Resubmit All", count: tasks.filter((task) => task.runState !== "running").length, confirm: true },
                    { id: "complete-all", label: "Complete All", count: tasks.filter((task) => task.runState !== "running").length, confirm: true },
                  ]
                  : status.id === "runnable"
                    ? [{ id: "resume-all", label: "Resume All", count: tasks.filter((task) => task.runState === "needs_input" || task.runState === "interrupted").length, confirm: true }]
                    : [];
            return <section className={`board-column board-column-${status.id}${collapsed ? " is-collapsed" : ""}${marker >= 0 ? " is-drop-target" : ""}`} key={status.id} aria-label={`${status.label} tasks`} data-board-column={status.id}>
              <h2><button type="button" className="board-column-toggle" aria-expanded={!collapsed} aria-controls={`board-column-${status.id}`} aria-label={`${collapsed ? "Expand" : "Collapse"} ${status.label}, ${tasks.length} ${tasks.length === 1 ? "task" : "tasks"}`} disabled={!!drag} onClick={() => setCollapsedColumns((current) => {
                const next = new Set(current);
                if (next.has(status.id)) next.delete(status.id); else next.add(status.id);
                return next;
              })}><span className="board-column-dot" /><span className="board-column-name">{status.label}</span><span className="board-count">{tasks.length}</span></button>
              <NavLink to={routeHref({ page: "board-status", botSlug: bot.slug, boardStatus: status.id, chat: null, plugin: null, fileScope: "agent", filePath: null })} className="board-column-expand" title={`Open ${status.label} page`} ariaLabel={`Open ${status.label} page`}><ExternalLink size={14} /></NavLink>
              <BoardColumnMenu label={status.label} actions={actions} disabled={busy || !!drag} onAction={(action) => {
                if (!action.confirm || window.confirm(`${action.label} for ${action.count} ${action.count === 1 ? "task" : "tasks"}?`)) {
                  void mutate(`/api/board/actions${query}`, "POST", { action: action.id });
                }
              }} />
              <ChevronDown className="board-column-chevron" size={15} /></h2>
              <div className="board-card-list" id={`board-column-${status.id}`} hidden={collapsed}>
              {displayedTasks.map((task, index) => <React.Fragment key={task.id}>
                {task.id !== drag?.id && marker === tasks.slice(0, index).filter((item) => item.id !== drag?.id).length && <div className="board-drop-marker" />}
                <article className={`board-card${editing?.id === task.id ? " is-selected" : ""}${drag?.id === task.id ? " is-dragging" : ""}`} data-board-task={task.id}>
                <div className="board-card-top"><button type="button" className="board-task-title" disabled={busy} onClick={(event) => openTask(task, event.currentTarget)}>{task.title}</button>
                <button type="button" className="board-drag-handle" disabled={busy} aria-label={`Move ${task.title}`} aria-describedby="board-drag-help" aria-pressed={drag?.id === task.id && drag.mode === "keyboard"} onKeyDown={(event) => dragKeyDown(event, task)}
                  onBlur={() => {
                    if (dragRef.current?.id === task.id && dragRef.current.mode === "keyboard") {
                      updateDrag(null); setDragAnnouncement(`Cancelled moving ${task.title}.`);
                    }
                  }}
                  onPointerDown={(event) => {
                    if (event.button !== 0 || dragRef.current) return;
                    pointerStart.current = { id: task.id, x: event.clientX, y: event.clientY, pointerId: event.pointerId };
                    pointerPoint.current = { x: event.clientX, y: event.clientY };
                    pointerValid.current = false;
                    event.currentTarget.setPointerCapture(event.pointerId);
                  }}
                  onPointerMove={(event) => {
                    const start = pointerStart.current;
                    if (!start || start.id !== task.id || start.pointerId !== event.pointerId) return;
                    if (!dragRef.current && Math.hypot(event.clientX - start.x, event.clientY - start.y) < 5) return;
                    pointerPoint.current = { x: event.clientX, y: event.clientY };
                    pointerTarget(pointerPoint.current, task);
                  }}
                  onPointerUp={(event) => {
                    if (pointerStart.current?.pointerId !== event.pointerId) return;
                    pointerStart.current = null;
                    pointerPoint.current = null;
                    if (dragRef.current?.mode === "pointer") {
                      if (pointerValid.current) finishDrag();
                      else { updateDrag(null); setDragAnnouncement(`Cancelled moving ${task.title}.`); }
                    }
                  }}
                  onPointerCancel={() => { pointerStart.current = null; pointerPoint.current = null; updateDrag(null); setDragAnnouncement(`Cancelled moving ${task.title}.`); }}
                  onLostPointerCapture={() => {
                    if (pointerStart.current?.id === task.id) {
                      pointerStart.current = null; pointerPoint.current = null; updateDrag(null); setDragAnnouncement(`Cancelled moving ${task.title}.`);
                    }
                  }}>
                  <GripVertical size={17} />
                </button></div>
                {task.description && <p className="board-card-description">{task.description}</p>}
                {task.tags.length > 0 && <div className="board-tags" aria-label="Tags">{task.tags.map((tag) => <span className="board-tag" key={tag}>{tag}</span>)}</div>}
                {task.profileId && <p className="board-card-description">Profile: {(data.profiles ?? []).find((profile) => profile.id === task.profileId)?.name ?? "Unavailable"}</p>}
                <div className="board-card-footer"><div className="board-card-status-footer"><span className={`board-run-state board-run-state-${task.runState}`}><span />{task.runState.replace("_", " ")}</span>
                  {task.priority === "high" && <ArrowUp className="board-priority-icon board-priority-high" size={13} aria-label="High priority" />}
                  {task.priority === "low" && <ArrowDown className="board-priority-icon board-priority-low" size={13} aria-label="Low priority" />}
                </div>
                  {task.comments.length > 0 && <span className="board-comment-count" aria-label={`${task.comments.length} comments`}><MessageCircle size={13} />{task.comments.length}</span>}</div>
                {task.error && <p className="board-task-error">{task.error}</p>}
                {(task.runState === "running" || task.runState === "needs_input" || task.runState === "interrupted") && <div className="board-actions">
                  {task.runState === "running" && <button type="button" disabled={busy} onClick={() => void mutate(`${taskUrl(task.id)}/stop${query}`, "POST")}>Stop</button>}
                  {(task.runState === "needs_input" || task.runState === "interrupted") && <button type="button" disabled={busy} onClick={() => void mutate(`${taskUrl(task.id)}/resume${query}`, "POST")}>Resume</button>}
                </div>}
              </article></React.Fragment>)}
              {marker === visibleTasks.length && <div className="board-drop-marker" />}
              {!tasks.length && marker < 0 && <p className="board-empty">No tasks yet</p>}
              </div>
            </section>;
          })}
        </div>
        <p id="board-drag-help" className="board-sr-only">Press space or enter to pick up a task, use arrow keys to move it, then press space or enter to drop. Press escape to cancel.</p>
        {taskPanelOpen && <div className="board-task-panel-backdrop" onClick={(event) => {
          if (event.target === event.currentTarget) closeTaskPanel();
        }}>
          <section className="board-detail board-task-panel" role="dialog" aria-modal="true" aria-labelledby="board-task-panel-title" ref={taskPanelRef}>
            <div className="board-detail-heading"><h2 id="board-task-panel-title">{editing ? "Task details" : "New task"}</h2><button type="button" disabled={busy || newTaskImagesReading || commentImagesReading} onClick={closeTaskPanel}>Close</button></div>
            {newTaskOpen && <form className="board-form" onSubmit={(event) => {
              event.preventDefault();
              if (newTaskImagesReading) return;
              void mutate(`/api/board/tasks${query}`, "POST", { title: newTitle, description: newDescription, images: imagePayload(newTaskImages), status: newStatus, profileId: newProfileId || null, tags: normalizeTags(newTags), autoDone: newAutoDone, priority: newPriority }).then((ok) => {
                if (ok) { setNewTitle(""); setNewDescription(""); setNewTaskImages([]); setNewStatus("ideas"); setNewProfileId(""); setNewTags([]); setNewAutoDone(false); setNewPriority(null); }
              });
            }}>
              <label>Title<input autoFocus required disabled={busy} value={newTitle} onChange={(event) => setNewTitle(event.target.value)} /></label>
              <BoardImageComposer compact images={newTaskImages} onChange={setNewTaskImages} disabled={busy} onError={setError} onReadingChange={setNewTaskImagesReading}>
                <label>Description<textarea rows={3} disabled={busy} value={newDescription} onChange={(event) => setNewDescription(event.target.value)} /></label>
              </BoardImageComposer>
              <label>Tags<TagEditor tags={newTags} onChange={setNewTags} disabled={busy} /></label>
              <label>Status<select value={newStatus} disabled={busy} onChange={(event) => setNewStatus(event.target.value as BoardStatus)}>{boardStatuses.map((status) => <option key={status.id} value={status.id}>{status.label}</option>)}</select></label>
              <label>Priority<select value={newPriority ?? ""} disabled={busy} onChange={(event) => setNewPriority(event.target.value ? event.target.value as "high" | "low" : null)}><option value=""></option><option value="high">High</option><option value="low">Low</option></select></label>
              <label>Profile<select value={newProfileId} disabled={busy} onChange={(event) => setNewProfileId(event.target.value)}><option value="">Use queue profile</option>{(data.profiles ?? []).map((profile) => <option key={profile.id} value={profile.id}>{profile.name}</option>)}</select></label>
              <label className="board-checkbox-row"><input type="checkbox" checked={newAutoDone} disabled={busy} onChange={(event) => setNewAutoDone(event.target.checked)} /><span>Automatically move to Done</span></label>
              <button type="submit" disabled={busy || newTaskImagesReading || !newTitle.trim()}>Create task</button>
            </form>}
            {editing && <>
              {!selected && <p role="alert">This task is no longer on the board. Your draft is preserved below.</p>}
              <form className="board-form" onSubmit={(event) => {
                event.preventDefault();
                void mutate(`${taskUrl(editing.id)}${query}`, "PUT", { title: editing.title, description: editing.description, profileId: editing.profileId || null, tags: normalizeTags(editing.tags), autoDone: editing.autoDone, priority: editing.priority });
              }}>
                <details className="board-task-setup" open={taskSetupExpanded} onToggle={(event) => setTaskSetupExpanded(event.currentTarget.open)}>
                  <summary>Task setup</summary>
                  <div className="board-task-setup-fields">
                    <label>Title<input autoFocus={selected?.status === "ideas"} required disabled={busy} value={editing.title} onChange={(event) => setEditing({ ...editing, title: event.target.value })} /></label>
                    <label>Description<textarea rows={5} disabled={busy} value={editing.description} onChange={(event) => setEditing({ ...editing, description: event.target.value })} /></label>
                    <label>Tags<TagEditor tags={editing.tags} onChange={(tags) => setEditing({ ...editing, tags })} disabled={busy} /></label>
                    <label>Priority<select value={editing.priority ?? ""} disabled={busy} onChange={(event) => setEditing({ ...editing, priority: event.target.value ? event.target.value as "high" | "low" : null })}><option value=""></option><option value="high">High</option><option value="low">Low</option></select></label>
                    <label>Profile<select value={editing.profileId} disabled={busy} onChange={(event) => setEditing({ ...editing, profileId: event.target.value })}><option value="">Use queue profile</option>{(data.profiles ?? []).map((profile) => <option key={profile.id} value={profile.id}>{profile.name}</option>)}</select></label>
                    <label className="board-checkbox-row"><input type="checkbox" checked={editing.autoDone} disabled={busy} onChange={(event) => setEditing({ ...editing, autoDone: event.target.checked })} /><span>Automatically move to Done</span></label>
                    {selected?.status === "ideas" && <div className="board-task-chat-action"><button type="button" className="board-chat-action" title="Create a main chat from this idea and delete the task" aria-label="Create a main chat from this idea and delete the task" disabled={busy || selected.runState === "running" || !editing.title.trim()} onClick={() => void chatWithTask(selected, editing)}><Send size={13} /><span>Chat</span></button></div>}
                    <div className="board-actions"><button type="submit" disabled={busy || !selected || !editing.title.trim()}>Save task</button></div>
                  </div>
                </details>
                <div className="board-actions">
                  <button type="button" disabled={busy || !selected} onClick={() => { if (window.confirm(`Delete "${selected?.title}"?`)) void mutate(`${taskUrl(editing.id)}${query}`, "DELETE").then((ok) => { if (ok) dismissTaskPanel(); }); }}>Delete task</button>
                  <button type="button" disabled={busy || !selected} onClick={() => void showTranscript(editing.id)}>View transcript</button>
                  {selected?.status === "review" && <button type="button" disabled={busy} onClick={() => {
                    if ((editing.title !== selected.title || editing.description !== selected.description || editing.profileId !== (selected.profileId ?? "") || editing.autoDone !== selected.autoDone || !sameTags(editing.tags, selected.tags) || comment.trim() || commentImages.length) &&
                        !window.confirm("Discard your task draft and comment?")) return;
                    const tasks = columnTasks(data.tasks, "review");
                    const next = tasks[tasks.findIndex((task) => task.id === selected.id) + 1];
                    void mutate(`${taskUrl(editing.id)}${query}`, "PUT", { status: "done" }).then((ok) => {
                      if (!ok) return;
                      if (!next) { dismissTaskPanel(); return; }
                      transcriptRequest.current++;
                      setEditing({ id: next.id, title: next.title, description: next.description, profileId: next.profileId ?? "", tags: [...next.tags], autoDone: next.autoDone, priority: next.priority });
                      setTaskSetupExpanded(next.status === "ideas");
                      setComment("");
                      setCommentImages([]);
                      setTranscript(null);
                    });
                  }}>Done and Next</button>}</div>
              </form>
              {transcript !== null && <pre className="board-transcript">{transcript || "No transcript yet."}</pre>}
              <h3>Comments</h3>
              {!selected?.comments.length ? <p className="muted">No comments yet.</p> : <ul className="board-comments">{selected.comments.map((item) => <li key={item.id}><strong>{item.author}</strong> <time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString()}</time><BoardCommentBody body={item.body} images={item.images} botId={bot.id} /></li>)}</ul>}
              <form className="board-form" onSubmit={(event) => {
                event.preventDefault();
                if (commentImagesReading) return;
                const submitter = (event.nativeEvent as SubmitEvent).submitter;
                const resubmit = submitter instanceof HTMLButtonElement && submitter.value === "resubmit";
                void mutate(`${taskUrl(editing.id)}/comments${query}`, "POST", { body: comment, images: imagePayload(commentImages), resubmit }).then((ok) => {
                  if (ok) { setComment(""); setCommentImages([]); }
                });
              }}>
                <BoardImageComposer images={commentImages} onChange={setCommentImages} disabled={busy} onError={setError} onReadingChange={setCommentImagesReading}>
                  <label>Add comment<textarea autoFocus={Boolean(selected && selected.status !== "ideas")} rows={3} disabled={busy} value={comment} onChange={(event) => setComment(event.target.value)} /></label>
                </BoardImageComposer>
                <div className="board-actions"><button type="submit" disabled={busy || commentImagesReading || !selected || (!comment.trim() && !commentImages.length)}>Post comment</button>
                    {selected?.status === "review" && <button type="submit" value="resubmit" disabled={busy || commentImagesReading || (!comment.trim() && !commentImages.length)}>Post comment and resubmit</button>}</div>
              </form>
            </>}
          </section>
        </div>}
      </>}
    </div>
  </main>;
}

/**
 * Which workspace the file browser shows. An agent's own working directory, or the shared workspace
 * that outlives any single bot. Held in view state so the two entry points can share one page.
 */
type FileScope = "agent" | "shared";

function isFileImage(path: string): boolean {
  return /\.(?:jpe?g|png|gif|webp)$/i.test(path);
}

function fileImageUrl(path: string, scope: FileScope, botId?: number): string {
  const params = new URLSearchParams({ path });
  if (scope === "shared") params.set("scope", "shared");
  else if (botId !== undefined) params.set("bot", String(botId));
  return `/api/files/image?${params}`;
}

function markdownImageUrl(src: string, filePath: string, scope: FileScope, botId?: number): string | undefined {
  if (/^(?:[a-z][a-z\d+.-]*:|\/|#|\?)/i.test(src)) return src;
  let relative: string;
  try {
    relative = decodeURIComponent(src).split(/[?#]/, 1)[0].replace(/\\/g, "/");
  } catch {
    return undefined;
  }
  const segments = filePath.split("/").slice(0, -1);
  for (const segment of relative.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (!segments.length) return undefined;
      segments.pop();
    } else {
      segments.push(segment);
    }
  }
  return segments.length ? fileImageUrl(segments.join("/"), scope, botId) : undefined;
}

/**
 * A workspace listing rebuilt into a tree. The server returns a flat list with each entry's
 * relative path; nesting it here keeps the walk out of the render.
 */
interface FileTreeNode extends FileEntry {
  children: FileTreeNode[];
}

function buildFileTree(entries: FileEntry[]): FileTreeNode[] {
  const nodes = new Map<string, FileTreeNode>();
  for (const entry of entries) nodes.set(entry.path, { ...entry, children: [] });
  const roots: FileTreeNode[] = [];
  for (const entry of entries) {
    const separator = entry.path.lastIndexOf("/");
    const parent = separator === -1 ? undefined : nodes.get(entry.path.slice(0, separator));
    if (parent) parent.children.push(nodes.get(entry.path)!);
    else roots.push(nodes.get(entry.path)!);
  }
  return roots;
}

/**
 * Copies text to the clipboard, returning whether it landed there. The async clipboard API needs a
 * secure context, which a local or LAN address over plain HTTP is not, so the deprecated selection
 * fallback runs first when the modern one is missing or refuses — otherwise the button would do
 * nothing at all on the setups Teacup is usually opened from.
 */
async function copyText(value: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // Fall through to the selection approach.
  }
  const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const field = document.createElement("textarea");
  field.value = value;
  field.setAttribute("readonly", "");
  // Off-screen rather than hidden, so the selection still takes in browsers that refuse to copy
  // from a `display: none` element.
  field.style.cssText = "position:fixed;top:0;left:-9999px;opacity:0";
  document.body.append(field);
  field.select();
  let copied = false;
  try {
    copied = document.execCommand("copy");
  } catch {
    copied = false;
  }
  field.remove();
  previous?.focus();
  return copied;
}

/**
 * A small icon button that copies a path and confirms it in place. The label is the confirmation:
 * it flips to "Copied" for a moment, or to "Failed" when the browser refused, so the button never
 * has to be trusted blindly. The timer is cleared on unmount so a fast navigation cannot set state
 * on a row that is gone.
 */
function CopyPathButton({ path, label = "Copy path" }: { path: string; label?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const copy = async () => {
    if (await copyText(path)) setState("copied");
    else setState("failed");
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setState("idle"), 1600);
  };
  return <button type="button" className={`file-copy${state === "idle" ? "" : ` file-copy-${state}`}`}
    title={state === "copied" ? "Copied" : state === "failed" ? "Could not copy" : label}
    aria-label={state === "copied" ? "Path copied" : label}
    onClick={(event) => { event.stopPropagation(); void copy(); }}>
    {state === "copied" ? <Check size={13} /> : state === "failed" ? <X size={13} /> : <Copy size={13} />}
    <span>{state === "copied" ? "Copied" : state === "failed" ? "Failed" : label}</span>
  </button>;
}

interface PageHeaderBreadcrumb {
  label: string;
  href?: string;
  onClick?: () => void;
}

function PageHeader({ title, breadcrumbs, leading, summary, actions, className = "" }: {
  title?: React.ReactNode;
  breadcrumbs?: readonly PageHeaderBreadcrumb[];
  leading?: React.ReactNode;
  summary?: React.ReactNode;
  actions?: React.ReactNode;
  className?: string;
}) {
  return <header className={`page-header${className ? ` ${className}` : ""}`}>
    {leading}
    <div className="page-header-content">
      {breadcrumbs?.length ? <nav className="page-header-breadcrumbs" aria-label="Breadcrumb">
        <ol>{breadcrumbs.map((crumb, index) => <li key={`${crumb.label}-${index}`}>
          {index > 0 && <span className="page-header-separator" aria-hidden="true">/</span>}
          {crumb.href && index < breadcrumbs.length - 1
            ? <NavLink to={crumb.href} className="page-header-crumb" onClick={crumb.onClick}>{crumb.label}</NavLink>
            : <span className="page-header-crumb" aria-current="page">{crumb.label}</span>}
        </li>)}</ol>
      </nav> : <strong className="page-header-title">{title}</strong>}
      {summary && <div className="page-header-summary">{summary}</div>}
    </div>
    {actions && <div className="page-header-actions">{actions}</div>}
  </header>;
}

/**
 * Joins a workspace root and one of the relative paths the server lists. The separator is taken from
 * the root the server sent, so a Windows root does not end up with a POSIX join in the middle.
 */
function joinWorkspacePath(directory: string, relative: string): string {
  if (!relative) return directory;
  const separator = directory.includes("\\") && !directory.includes("/") ? "\\" : "/";
  return `${directory.replace(/[\\/]+$/, "")}${separator}${relative}`;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/**
 * Uploads dropped files and folders into one workspace. Each entry's own name is sent — the folder
 * a drop came from is not — so a folder's contents land directly in the workspace, matching what
 * the server does. The request streams every file in one multipart body; the server saves each
 * under a fresh name, so nothing already there is replaced.
 */
async function uploadToWorkspace(query: string, files: File[]): Promise<void> {
  const body = new FormData();
  for (const file of files) body.append("files", file, file.name);
  const response = await fetch(`/api/files/upload?${query}`, { method: "POST", body });
  const payload: unknown = await response.json();
  if (!response.ok) {
    const error = record(payload).error;
    throw new Error(typeof error === "string" ? error : `Upload failed (${response.status})`);
  }
}

type ThemeMode = "light" | "dark";

function getInitialTheme(): ThemeMode {
  const stored = localStorage.getItem("teacup-theme");
  if (stored === "light" || stored === "dark") return stored;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

const STATS_RANGES: Array<{ value: StatsRange; label: string }> = [
  { value: "7d", label: "7 days" },
  { value: "30d", label: "30 days" },
  { value: "90d", label: "90 days" },
];

function formatStatsCost(value: number, responses: number): string {
  return responses ? `$${value.toFixed(value < 0.01 ? 4 : 2)}` : "—";
}

function GitReviewPage({ bot }: { bot?: Pick<BotSummary, "id" | "name" | "slug"> }) {
  const [snapshot, setSnapshot] = useState<GitReviewSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    const query = bot ? `?scope=agent&bot=${encodeURIComponent(bot.id)}` : "?scope=shared";
    void request<GitReviewSnapshot>(`/api/git/status${query}`)
      .then((result) => { if (active) setSnapshot(result); })
      .catch((failure: unknown) => { if (active) setError(failure instanceof Error ? failure.message : "Could not load Git status"); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [bot?.id, reload]);

  const repositories = snapshot?.repositories ?? [];
  const changedFiles = repositories.reduce((total, repository) => total + repository.files.length, 0);
  const aheadCommits = repositories.reduce((total, repository) => total + repository.ahead, 0);

  return <main className="main git-main">
    <header>
      <NavLink to={botHref(bot?.slug)} className="header-icon" title="Back to chat" ariaLabel="Back to chat"><ArrowLeft size={16} /></NavLink>
      <strong>{bot ? `${bot.name} Git review` : "Shared Git review"}</strong>
    </header>
    <div className="git-page">
      <div className="git-heading">
        <div>
          <span className="stats-eyebrow"><GitBranch size={14} /> {bot ? `${bot.name.toLocaleUpperCase()} WORKSPACE` : "SHARED WORKSPACE"}</span>
          <h1>{bot ? `${bot.name}'s changes` : "Shared project changes"}</h1>
          <p>Review uncommitted files and commits ahead of each repository's configured upstream.</p>
        </div>
        <button type="button" className="git-refresh" onClick={() => setReload((value) => value + 1)} disabled={loading}>
          <RefreshCw size={15} className={loading && snapshot ? "spinning" : ""} /> Refresh
        </button>
      </div>
      {error && <div className="error" role="alert">Git status could not be loaded: {error}<button type="button" onClick={() => setReload((value) => value + 1)}>Retry</button></div>}
      {snapshot && <>
        <div className="git-summary">
          <article className="git-summary-card"><span>Repositories</span><strong>{repositories.length}</strong></article>
          <article className={changedFiles ? "git-summary-card attention" : "git-summary-card"}><span>Uncommitted files</span><strong>{changedFiles}</strong></article>
          <article className={aheadCommits ? "git-summary-card attention" : "git-summary-card"}><span>Commits ahead</span><strong>{aheadCommits}</strong></article>
        </div>
        <p className="git-upstream-note">Ahead/behind compares with the last-fetched upstream state; this page does not contact remotes.</p>
        {snapshot.truncated && <p className="git-discovery-note" role="status">Showing the first 100 repositories found. Discovery checks each workspace root and its immediate folders only.</p>}
        {!repositories.length && <div className="git-empty">
          <GitBranch size={22} />
          <strong>No Git repositories found</strong>
          <p>Repositories are checked at this workspace root and one folder below.</p>
        </div>}
        <div className="git-repositories">
          {repositories.map((repository) => <section className="git-repository" key={repository.path}>
            <div className="git-repository-heading">
              <div className="git-repository-title">
                <h2>{repository.path === "." ? "Workspace root" : repository.path}</h2>
                <p><GitBranch size={13} /> {repository.branch ?? "Branch unavailable"}
                  {repository.upstream ? <span className="git-upstream">{repository.upstream} · {repository.ahead} ahead · {repository.behind} behind</span> : <span className="git-upstream">No upstream configured</span>}
                </p>
              </div>
              <span className={`git-repository-badge ${repository.files.length || repository.ahead ? "attention" : ""}`}>
                {repository.files.length ? `${repository.files.length} changed` : "Working tree clean"}
              </span>
            </div>
            {repository.error && <p className="git-repository-error" role="alert">{repository.error}</p>}
            {repository.files.length > 0 && <ul className="git-file-list" aria-label={`Changed files in ${repository.name}`}>
              {repository.files.map((file) => <li key={`${file.status}:${file.path}`}>
                <span className={`git-file-status ${file.kind}`} title={file.status}>{file.status.replace(/ /g, "·")}</span>
                <span className="git-file-path" title={file.path}>{file.path}</span>
                <span className="git-file-kind">{file.kind}</span>
              </li>)}
            </ul>}
          </section>)}
        </div>
        <p className="git-updated">Updated {new Date(snapshot.generatedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</p>
      </>}
      {loading && !snapshot && <p className="git-loading">Checking workspace repositories…</p>}
    </div>
  </main>;
}

function StatsDashboard({ bot }: { bot?: Pick<BotSummary, "id" | "name" | "slug"> }) {
  const [range, setRange] = useState<StatsRange>("30d");
  const [snapshot, setSnapshot] = useState<StatsSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    const query = bot ? `?bot=${encodeURIComponent(bot.id)}` : "";
    void request<StatsSnapshot>(`/api/stats${query}`)
      .then((result) => { if (active) setSnapshot(result); })
      .catch((failure: unknown) => { if (active) setError(failure instanceof Error ? failure.message : "Could not load stats"); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [bot?.id, reload]);

  const period = snapshot?.periods[range];
  const totals = period?.totals;
  const maxTokens = Math.max(1, ...(period?.daily.map((day) => day.totalTokens) ?? []));
  const tickEvery = Math.max(1, Math.ceil((period?.daily.length ?? 1) / 7));
  const days = Number(range.slice(0, -1));

  return <main className="main stats-main">
    <header>
      <NavLink to={botHref(bot?.slug)} className="header-icon" title="Back to chat" ariaLabel="Back to chat"><ArrowLeft size={16} /></NavLink>
      <strong>{bot ? `${bot.name} stats` : "Stats across bots"}</strong>
    </header>
    <div className="stats-page">
      <div className="stats-heading">
        <div>
          <span className="stats-eyebrow"><BarChart3 size={14} /> LLM ACTIVITY</span>
          <h1>{bot ? `${bot.name} at a glance` : "Your bots, in numbers"}</h1>
          <p>{bot ? "A look at this bot's recent model work." : "A combined view of the model work across your bots."}</p>
        </div>
        <label className="stats-range">
          <span>Time range</span>
          <select aria-label="Stats time range" value={range} onChange={(event) => setRange(event.target.value as StatsRange)}>
            {STATS_RANGES.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
          </select>
        </label>
      </div>
      {error && <div className="error" role="alert">Stats could not be loaded: {error}<button type="button" onClick={() => {
        setSnapshot(null);
        setReload((value) => value + 1);
      }}>Retry</button></div>}
      {loading && !snapshot ? <p className="muted stats-loading">Gathering usage from saved conversations…</p> :
        totals && period ? <>
          <div className="stats-cards">
            <article className="stats-card stats-card-primary">
              <span><Activity size={15} /> Model responses</span>
              <strong>{totals.responses.toLocaleString()}</strong>
              <small>{totals.conversations.toLocaleString()} active conversations</small>
            </article>
            <article className="stats-card">
              <span><Cpu size={15} /> Tokens processed</span>
              <strong>{formatCompact(totals.totalTokens)}</strong>
              <small>{formatCompact(totals.inputTokens)} in <i>·</i> {formatCompact(totals.outputTokens)} out</small>
            </article>
            <article className="stats-card">
              <span><Coins size={15} /> Reported / estimated cost</span>
              <strong>{formatStatsCost(totals.cost, totals.costResponses)}</strong>
              <small>{formatStatsCost(totals.providerReportedCost, totals.providerCostResponses)} billed <i>·</i> {formatStatsCost(totals.catalogEstimatedCost, totals.estimatedCostResponses)} estimated</small>
            </article>
            <article className="stats-card">
              <span><Timer size={15} /> Avg model response</span>
              <strong>{totals.timedResponses ? `${(totals.durationMs / totals.timedResponses / 1000).toFixed(1)}s` : "—"}</strong>
              <small>{totals.timedResponses.toLocaleString()} timed responses</small>
            </article>
          </div>

          <section className="stats-panel stats-activity-panel">
            <div className="stats-panel-heading">
              <div><h2>Usage over time</h2><p>Tokens processed per day · last {days} days</p></div>
              {snapshot.generatedAt && <small>Updated {new Date(snapshot.generatedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</small>}
            </div>
            <div className="stats-chart" role="img" aria-label={`Daily token usage over the last ${days} days`}>
              {period.daily.map((day, index) => <div className="stats-chart-column" key={day.date}
                title={`${new Date(`${day.date}T00:00:00`).toLocaleDateString()}: ${day.totalTokens.toLocaleString()} tokens, ${day.responses} responses`}>
                <span className={day.totalTokens ? "has-usage" : ""} style={{ height: `${day.totalTokens ? Math.max(3, day.totalTokens / maxTokens * 100) : 0}%` }} />
                <small>{index % tickEvery === 0 || index === period.daily.length - 1
                  ? new Date(`${day.date}T00:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" })
                  : ""}</small>
              </div>)}
            </div>
          </section>

          {!bot && <section className="stats-panel">
            <div className="stats-panel-heading"><div><h2>Bot activity</h2><p>Compare model usage across your bots</p></div></div>
            {period.bots.some((item) => item.responses > 0) ? <div className="stats-table-wrap"><table className="stats-table">
              <thead><tr><th>Bot</th><th>Responses</th><th>Tokens</th><th>Cost</th></tr></thead>
              <tbody>{period.bots.map((item) => <tr key={item.botId}>
                <td><NavLink to={botHref(item.botSlug, "stats")} className="stats-bot-link"><BotIcon size={15} />{item.botName}</NavLink></td>
                <td>{item.responses.toLocaleString()}</td><td>{formatCompact(item.totalTokens)}</td>
                <td>{formatStatsCost(item.cost, item.costResponses)}</td>
              </tr>)}</tbody>
            </table></div> : <p className="stats-empty">No model activity from your bots in this range.</p>}
          </section>}

          <div className="stats-lower-grid">
            <section className="stats-panel">
              <div className="stats-panel-heading"><div><h2>Models</h2><p>Responses grouped by provider and model</p></div></div>
              {period.models.length ? <div className="stats-table-wrap"><table className="stats-table">
                <thead><tr><th>Model</th><th>Responses</th><th>Tokens</th><th>Cost</th></tr></thead>
                <tbody>{period.models.map((item) => <tr key={`${item.provider}/${item.api}/${item.model}`}>
                  <td><strong>{item.model}</strong><small>{item.provider} · {item.api}</small></td>
                  <td>{item.responses.toLocaleString()}</td><td>{formatCompact(item.totalTokens)}</td>
                  <td>{formatStatsCost(item.cost, item.costResponses)}</td>
                </tr>)}</tbody>
              </table></div> : <p className="stats-empty">No model responses in this range.</p>}
            </section>
            <section className="stats-panel stats-tools-panel">
              <div className="stats-panel-heading"><div><h2>Tool activity</h2><p>Work routed through agent tools</p></div><Wrench size={16} /></div>
              <div className="stats-tool-count"><strong>{totals.toolCalls.toLocaleString()}</strong><span>tool calls</span></div>
              <div className="stats-tool-count stats-tool-errors"><strong>{totals.toolErrors.toLocaleString()}</strong><span>reported tool errors</span></div>
              <p className="stats-footnote">Token totals and costs come from saved model responses. Costs use provider-reported values or catalog estimates where available; unknown pricing is omitted.</p>
            </section>
          </div>
          <p className="stats-updated-note">Showing the last {days} days. Token totals include cached tokens; reasoning tokens are part of output tokens.</p>
        </> : !error && <p className="muted stats-loading">Stats are not available.</p>}
    </div>
  </main>;
}

export function App() {
  const [theme, setTheme] = useState<ThemeMode>(getInitialTheme);
  // The bot starts unselected; the URL names it and the first `bots` broadcast resolves it.
  const [botId, setBotId] = useState<number | null>(null);
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(true);
  const [pairMode, setPairMode] = useState<"code" | "device">("code");
  const [deviceRequest, setDeviceRequest] = useState<{ id: string; pin: string; secret: string; expires: number } | null>(null);
  const [deviceStatus, setDeviceStatus] = useState<"pending" | "approved" | "expired">("pending");

  const checkSession = useCallback(async () => {
    setChecking(true);
    setError("");
    try {
      const response = await fetch("/api/auth/session");
      if (response.status === 401) setAuthenticated(false);
      else if (response.ok) setAuthenticated(true);
      else throw new Error(`Could not check session (${response.status})`);
    } catch (failure) {
      setAuthenticated(null);
      setError(failure instanceof Error ? failure.message : "Could not check session");
    } finally { setChecking(false); }
  }, []);
  const onUnauthorized = useCallback(() => setAuthenticated(false), []);

  useEffect(() => { void checkSession(); }, [checkSession]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "dark" ? "#171916" : "#f6f5f1");
    localStorage.setItem("teacup-theme", theme);
  }, [theme]);

  async function pair(event: FormEvent) {
    event.preventDefault();
    setChecking(true);
    setError("");
    try {
      await post("/api/auth/pair", { code: code.trim() });
      setCode("");
      setAuthenticated(true);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not pair browser");
    } finally { setChecking(false); }
  }

  async function startDevicePair() {
    setChecking(true);
    setError("");
    try {
      const label = /Mobile|Android|iPhone|iPad/i.test(navigator.userAgent) ? "Mobile device" : "New device";
      const request = await post<{ id: string; pin: string; secret: string; expires: number }>("/api/auth/pair-requests", { label });
      setDeviceRequest(request);
      setDeviceStatus("pending");
      setPairMode("device");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not start device pairing");
    } finally {
      setChecking(false);
    }
  }

  useEffect(() => {
    if (!deviceRequest || deviceStatus !== "pending") return;
    let active = true;
    const poll = async () => {
      try {
        const result = await post<{ status: "pending" | "approved" }>(
          `/api/auth/pair-requests/${encodeURIComponent(deviceRequest.id)}/status`,
          { secret: deviceRequest.secret },
        );
        if (!active) return;
        if (result.status === "approved") {
          setDeviceStatus("approved");
          setAuthenticated(true);
        }
      } catch (failure) {
        if (!active) return;
        if (failure instanceof Error && failure.message.includes("expired")) setDeviceStatus("expired");
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 1500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [deviceRequest, deviceStatus]);

  if (authenticated) return <Chat theme={theme} setTheme={setTheme} botId={botId} setBotId={setBotId} onUnauthorized={onUnauthorized} />;
  return <main className="pair-page"><div className="pair-card">
    <img className="brand-icon" src="/teacup.svg" alt="" />
    <h1>Welcome to Teacup</h1>
    {authenticated === false ? <>
      {pairMode === "device" && deviceRequest ? <>
        <p>Enter this code on an already-paired device, or ask a trusted device to approve it below.</p>
        <div className="pairing-pin" aria-label={`Pairing PIN ${deviceRequest.pin}`}>{deviceRequest.pin}</div>
        {deviceStatus === "pending" && <p className="pairing-status" role="status">Waiting for approval…</p>}
        {deviceStatus === "approved" && <p className="pairing-status" role="status">Approved. Connecting…</p>}
        {deviceStatus === "expired" && <p className="pairing-status" role="alert">This code expired. Start again to create a new one.</p>}
        <button type="button" className="secondary" onClick={() => { setPairMode("code"); setDeviceRequest(null); setDeviceStatus("pending"); }}>Use server code instead</button>
        {deviceStatus === "expired" && <button type="button" className="primary" onClick={() => void startDevicePair()}>Try again</button>}
      </> : <>
        <p>Enter the one-time pairing code from the server console, or pair with another device.</p>
        <button type="button" className="primary" disabled={checking} onClick={() => void startDevicePair()}>Pair with another device</button>
        <div className="pair-divider"><span>or</span></div>
        <form onSubmit={(event) => void pair(event)}>
          <label htmlFor="pair-code">Server pairing code</label>
          <input id="pair-code" value={code} onChange={(event) => setCode(event.target.value)} autoComplete="off" />
          <button className="secondary" disabled={checking || !code.trim()}>Pair browser</button>
        </form>
      </>}
    </> : checking ? <p>Checking session…</p> : <button className="primary" onClick={() => void checkSession()}>Retry</button>}
    {error && <div className="error" role="alert">{error}</div>}
  </div></main>;
}

function Chat({ theme, setTheme, botId, setBotId, onUnauthorized }: {
  theme: ThemeMode;
  setTheme: React.Dispatch<React.SetStateAction<ThemeMode>>;
  botId: number | null;
  setBotId: React.Dispatch<React.SetStateAction<number | null>>;
  onUnauthorized: () => void;
}) {
  const [bots, setBots] = useState<BotSummary[]>([]);
  const [busyBots, setBusyBots] = useState<Set<number>>(new Set());
  // Chats the user has seen or been notified about, so the sidebar dot means "unread reply".
  const readChats = useRef<Set<number>>(new Set());
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [chatsBotId, setChatsBotId] = useState<number | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [ideaOpen, setIdeaOpen] = useState(false);
  const [ideaTitle, setIdeaTitle] = useState("");
  const [ideaDescription, setIdeaDescription] = useState("");
  const [ideaSaving, setIdeaSaving] = useState(false);
  const [pinningChat, setPinningChat] = useState(false);
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false);
  const [profilesRevision, setProfilesRevision] = useState(0);
  const [profileSaving, setProfileSaving] = useState<Set<string>>(() => new Set());
  const [chatsOpen, setChatsOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [outputChat, setOutputChat] = useState<number | null>(null);
  const closeOutput = useCallback(() => setOutputChat(null), []);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState("");
  const [draft, setDraft] = useState("");
  const [ctrlEnterSubmit, setCtrlEnterSubmit] = useState(false);
  const [images, setImages] = useState<DraftImage[]>([]);
  const [readingImages, setReadingImages] = useState(false);
  const [pending, setPending] = useState<PendingMessage | null>(null);
  const [sending, setSending] = useState(false);
  const [creating, setCreating] = useState(false);
  const [contextUsage, setContextUsage] = useState<ContextUsage | null>(null);
  const [contextSettings, setContextSettings] = useState<EffectiveModelSettings | null>(null);
  const [compacting, setCompacting] = useState(false);
  const [contextTooltipPinned, setContextTooltipPinned] = useState(false);
  const [newBotOpen, setNewBotOpen] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  // The URL is the source of truth for which page is showing and what it is showing; the state here
  // is the working copy of the chat, app, and file ids the URL names.
  const route = useRoute();
  const page = route.page;
  const [plugins, setPlugins] = useState<PluginStatus[]>([]);
  const [pluginError, setPluginError] = useState("");
  const [selectedPlugin, setSelectedPlugin] = useState<string | null>(route.plugin);
  const [pluginReload, setPluginReload] = useState(0);
  const [restartingPlugins, setRestartingPlugins] = useState<Set<string>>(new Set());
  const [pluginCommandRunning, setPluginCommandRunning] = useState<string | null>(null);
  const [pluginActionsOpen, setPluginActionsOpen] = useState(false);
  const [pluginActionsPos, setPluginActionsPos] = useState<{ top: number; left: number } | null>(null);
  const pluginActionsTriggerRef = useRef<HTMLButtonElement | null>(null);
  const pluginActionsMenuRef = useRef<HTMLDivElement | null>(null);
  // The bot whose apps dropdown is open, null when none is.
  const [botAppsOpen, setBotAppsOpen] = useState<number | null>(null);
  // Where the open menu is drawn, measured from its toggle: the menu is fixed to the viewport so
  // the bot list's scrolling can never clip or mislayer it.
  const [botAppsMenuPos, setBotAppsMenuPos] = useState<{ top: number; right: number } | null>(null);
  const [routines, setRoutines] = useState<Routine[]>([]);
  const [routinesError, setRoutinesError] = useState("");
  const [skills, setSkills] = useState<BotSkill[]>([]);
  const [skillsError, setSkillsError] = useState("");
  const [skillsLoading, setSkillsLoading] = useState(false);
  const [fileScope, setFileScope] = useState<FileScope>(route.fileScope);
  const [fileTree, setFileTree] = useState<FileTree | null>(null);
  const [fileTreeError, setFileTreeError] = useState("");
  const [fileTreeLoading, setFileTreeLoading] = useState(false);
  // Upload state for the workspace page: how many dropped files are in flight, and the last failure.
  const [uploadCount, setUploadCount] = useState(0);
  const [uploadError, setUploadError] = useState("");
  const [expandedDirectories, setExpandedDirectories] = useState<Set<string>>(new Set([""]));
  const [fileContent, setFileContent] = useState<FileContent | null>(null);
  const [fileContentError, setFileContentError] = useState("");
  const [fileContentLoading, setFileContentLoading] = useState(false);
  const [fileRequestPath, setFileRequestPath] = useState<string | null>(null);
  // Identifies the preview in flight, so a response that lands after navigating away is dropped.
  const fileRequestRef = useRef<symbol | null>(null);
  const [startupFailure, setStartupFailure] = useState<string | null>(null);
  const [retryingStartup, setRetryingStartup] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [newBotName, setNewBotName] = useState("");
  const [newBotSlug, setNewBotSlug] = useState("");
  const [newBotAvatarStyle, setNewBotAvatarStyle] = useState<AvatarStyle | "">("");
  const [newBotAvatarSeed, setNewBotAvatarSeed] = useState("");
  const [botNameDraft, setBotNameDraft] = useState("");
  const [botAvatarStyle, setBotAvatarStyle] = useState<AvatarStyle | "">("");
  const [botAvatarSeed, setBotAvatarSeed] = useState("");
  const [savingBotSettings, setSavingBotSettings] = useState(false);
  const [deleteBotOpen, setDeleteBotOpen] = useState(false);
  const [deletingBot, setDeletingBot] = useState(false);
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const selectedRef = useRef<number | null>(null);
  const botIdRef = useRef<number | null>(botId);
  botIdRef.current = botId;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const chatsMenuRef = useRef<HTMLDivElement | null>(null);
  const headerMenuRef = useRef<HTMLDivElement | null>(null);
  const newBotMenuRef = useRef<HTMLDivElement | null>(null);
  const deleteBotModalRef = useRef<HTMLDivElement | null>(null);
  const botsRef = useRef(bots);
  botsRef.current = bots;
  // Whether the browser has already been asked for notification permission this session.
  const notifyRequested = useRef(false);
  const restoreComposerFocus = useRef(false);
  const atBottom = useRef(true);
  const historyAnchor = useRef<{ top: number; height: number } | null>(null);
  const touchScrollY = useRef<number | null>(null);

  useEffect(() => {
    let active = true;
    void request<{ timezone: string; source: "default" | "environment" | "stored" }>("/api/timezone-settings")
      .then(async (setting) => {
        if (!active || setting.source !== "default") return;
        const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        if (!timezone) return;
        await put("/api/timezone-settings", { timezone });
      })
      .catch((failure: unknown) => console.error("Could not detect browser time zone:", failure));
    return () => { active = false; };
  }, []);

  /**
   * Redirects wheel/touch scroll gestures that land outside a scrollable panel
   * (header, composer chrome, gutters) to the main chat scroller, so trackpad
   * scrolls never bubble up to the page and shift the whole layout.
   */
  useEffect(() => {
    if (page !== "chat") return;
    const layout = document.querySelector<HTMLElement>(".layout");
    if (!layout) return;
    const sidebar = layout.querySelector(".sidebar");
    const isScrollable = (element: HTMLElement) => {
      const style = getComputedStyle(element);
      return /(auto|scroll|overlay)/.test(`${style.overflowY} ${style.overflowX}`);
    };
    const onWheel = (event: WheelEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (sidebar?.contains(target)) return; // the sidebar keeps its own scrolling
      let node = target instanceof Element ? target : target.parentElement;
      while (node && node !== document.body) {
        if (node instanceof HTMLElement && isScrollable(node) && node.scrollHeight > node.clientHeight) return; // handled by a real scroller
        node = node.parentElement;
      }
      const conversation = scrollRef.current;
      if (!conversation || conversation.scrollHeight <= conversation.clientHeight) return;
      event.preventDefault();
      conversation.scrollTop += event.deltaY;
    };
    const onTouchMove = (event: TouchEvent) => {
      const target = event.target;
      if (!(target instanceof Node) || sidebar?.contains(target)) return;
      let node = target instanceof Element ? target : target.parentElement;
      while (node && node !== document.body) {
        if (node instanceof HTMLElement && isScrollable(node) && node.scrollHeight > node.clientHeight) return;
        node = node.parentElement;
      }
      const conversation = scrollRef.current;
      if (!conversation || conversation.scrollHeight <= conversation.clientHeight) return;
      const touch = event.touches[0];
      if (!touch) return;
      const previous = touchScrollY.current ?? touch.clientY;
      touchScrollY.current = touch.clientY;
      conversation.scrollTop += previous - touch.clientY;
    };
    const onTouchEnd = () => { touchScrollY.current = null; };
    layout.addEventListener("wheel", onWheel, { passive: false });
    layout.addEventListener("touchmove", onTouchMove, { passive: false });
    layout.addEventListener("touchend", onTouchEnd);
    layout.addEventListener("touchcancel", onTouchEnd);
    return () => {
      layout.removeEventListener("wheel", onWheel);
      layout.removeEventListener("touchmove", onTouchMove);
      layout.removeEventListener("touchend", onTouchEnd);
      layout.removeEventListener("touchcancel", onTouchEnd);
    };
  }, [page]);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const response = await fetch("/api/plugins");
        if (response.status === 401) { onUnauthorized(); return; }
        if (!response.ok) throw new Error(`Could not load apps (${response.status})`);
        const result = await response.json() as { plugins: PluginStatus[]; error?: string };
        if (active) {
          setPlugins(result.plugins);
          setPluginError(result.error ?? "");
        }
      } catch (failure) {
        if (active) setPluginError(failure instanceof Error ? failure.message : "Could not load apps");
      } finally {
        if (active) timer = setTimeout(() => void refresh(), 5000);
      }
    };
    void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [onUnauthorized]);

  const loadRoutines = useCallback(async () => {
    setRoutinesError("");
    try {
      const query = botIdRef.current === null ? "" : `?bot=${botIdRef.current}`;
      const result = await request<{ routines: Routine[] }>(`/api/routines${query}`);
      setRoutines(result.routines);
    } catch (failure) {
      setRoutinesError(failure instanceof Error ? failure.message : "Could not load routines");
    }
  }, []);

  useEffect(() => {
    if (page === "routines") void loadRoutines();
  }, [page, botId, loadRoutines]);

  const loadSkills = useCallback(async () => {
    setSkillsLoading(true);
    setSkillsError("");
    try {
      const query = botIdRef.current === null ? "" : `?bot=${botIdRef.current}`;
      const result = await request<{ skills: BotSkill[] }>(`/api/skills${query}`);
      setSkills(result.skills);
    } catch (failure) {
      setSkillsError(failure instanceof Error ? failure.message : "Could not load skills");
    } finally {
      setSkillsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (page === "skills") void loadSkills();
  }, [page, botId, loadSkills]);

  /**
   * Loads the workspace the browser is pointed at. The walk is one request, so the tree is already
   * complete when it lands and expansion is purely local state.
   */
  const loadFiles = useCallback(async () => {
    setFileTreeLoading(true);
    setFileTreeError("");
    try {
      const query = fileScope === "shared" ? "?scope=shared" : botIdRef.current === null ? "" : `?bot=${botIdRef.current}`;
      setFileTree(await request<FileTree>(`/api/files${query}`));
    } catch (failure) {
      setFileTreeError(failure instanceof Error ? failure.message : "Could not load workspace files");
    } finally { setFileTreeLoading(false); }
  }, [fileScope]);

  useEffect(() => {
    if (page !== "files") return;
    // Only a change of workspace closes the preview; the file the URL names opens below.
    setFileContent(null);
    setFileContentError("");
    void loadFiles();
  }, [page, botId, fileScope, loadFiles]);

  /**
   * Handles a drop on the workspace page: every file the browser exposes — including the contents
   * of dropped folders — is uploaded into the workspace the page is showing, then the listing is
   * refreshed so the new files appear.
   */
  const uploadFiles = useCallback(async (dropped: File[]) => {
    if (!dropped.length) return;
    setUploadError("");
    setUploadCount(dropped.length);
    try {
      const query = fileScope === "shared" ? "scope=shared" : botIdRef.current === null ? "" : `bot=${botIdRef.current}`;
      await uploadToWorkspace(query, dropped);
      await loadFiles();
    } catch (failure) {
      setUploadError(failure instanceof Error ? failure.message : "Could not upload those files");
    } finally { setUploadCount(0); }
  }, [fileScope, loadFiles]);

  /** Previews one file. A path the server refuses — outside the workspace, a directory — is an error. */
  const openFileAt = useCallback(async (path: string) => {
    setFileRequestPath(path);
    const requestId = Symbol();
    fileRequestRef.current = requestId;
    setFileContent(null);
    setFileContentError("");
    setFileContentLoading(!isFileImage(path));
    if (isFileImage(path)) return;
    try {
      const query = fileScope === "shared" ? "scope=shared" : botIdRef.current === null ? "" : `bot=${botIdRef.current}`;
      const result = await request<FileContent>(`/api/files/content?path=${encodeURIComponent(path)}&${query}`);
      // A slower response for a file the user has already navigated away from is dropped.
      if (fileRequestRef.current === requestId) setFileContent(result);
    } catch (failure) {
      if (fileRequestRef.current === requestId) setFileContentError(failure instanceof Error ? failure.message : "Could not read that file");
    } finally {
      if (fileRequestRef.current === requestId) {
        fileRequestRef.current = null;
        setFileContentLoading(false);
      }
    }
  }, [fileScope]);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const response = await fetch("/api/startup-failure");
        if (response.status === 401) { onUnauthorized(); return; }
        if (!response.ok) throw new Error(`Could not load startup state (${response.status})`);
        const result = await response.json() as { failure: string | null };
        if (active) setStartupFailure(result.failure);
      } catch {
        // Ignore load errors
      }
    };
    void load();
    return () => { active = false; };
  }, [onUnauthorized]);

  async function deleteRoutine(id: string) {
    if (!window.confirm("Delete this routine?")) return;
    try {
      await request(`/api/routines/${encodeURIComponent(id)}`, { method: "DELETE" });
      await loadRoutines();
    } catch (failure) {
      setRoutinesError(failure instanceof Error ? failure.message : "Could not delete routine");
    }
  }

  async function retryStartup() {
    setRetryingStartup(true);
    try {
      const response = await fetch("/api/startup-failure/retry", { method: "POST" });
      if (response.status === 401) { setRetryingStartup(false); onUnauthorized(); return; }
      if (!response.ok) {
        setRetryingStartup(false);
        throw new Error(`Could not retry startup (${response.status})`);
      }
    } catch {
      setRetryingStartup(false);
      setError("Could not retry startup. Try restarting the server.");
    }
  }

  const select = useCallback((id: number) => {
    selectedRef.current = id;
    atBottom.current = true;
    historyAnchor.current = null;
    setOutputChat(null);
    setSelected(id);
    setSnapshot(null);
    setError("");
    setEditingTitle(false);
    const socket = socketRef.current;
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ open: id, botId: botIdRef.current ?? undefined }));
  }, []);

  /** Selects a chat and moves the URL to it, so the chat has its own address to share or return to. */
  const gotoChat = useCallback((id: number) => {
    select(id);
    navigate(chatHref(bots.find((bot) => bot.id === botIdRef.current)?.slug, id));
  }, [select, bots]);

  /**
   * The chat id the URL names, applied once the bot's chat list arrives: a chat this bot has is
   * opened, and one it does not have — a stale link, or another bot's chat — is corrected in the URL
   * so the session list can fall back to the newest chat.
   */
  useEffect(() => {
    const wanted = route.page === "chat" ? route.chat : null;
    if (wanted === null || chatsBotId !== botIdRef.current ||
        bots.find((bot) => bot.slug === route.botSlug)?.id !== chatsBotId ||
        selectedRef.current === wanted) return;
    if (!chats.some((chat) => chat.id === wanted)) {
      navigate(chatHref(bots.find((bot) => bot.id === botIdRef.current)?.slug, null), true);
      return;
    }
    select(wanted);
  }, [route, chats, chatsBotId, select, bots]);

  /**
   * Adopts the bot the server reports as active when the front end has no selection, or when the
   * URL names a bot that is gone. The URL is what names the bot, so a page opened without one is
   * corrected in place — with `replaceState`, so back does not return to a dead link.
   */
  const adoptBot = useCallback((list: BotList) => {
    setBots(list.bots);
    const current = botIdRef.current;
    const named = parseRoute(location.pathname, location.search).botSlug;
    if (current !== null && list.bots.some((bot) => bot.id === current) &&
        (named === null || list.bots.some((bot) => bot.slug === named))) return;
    const next = named === null
      ? current === null ? list.activeBotId : list.bots[0]?.id ?? null
      : list.bots.find((bot) => bot.slug === named)?.id ?? (current === null ? list.activeBotId : list.bots[0]?.id ?? null);
    botIdRef.current = next;
    setBotId(next);
    const currentRoute = parseRoute(location.pathname, location.search);
    if ((named === null && !["files", "stats"].includes(currentRoute.page)) || (named !== null && !list.bots.some((bot) => bot.slug === named))) {
      navigate(botHref(list.bots.find((bot) => bot.id === next)?.slug), true);
    }
    const socket = socketRef.current;
    if (next !== null && socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ open: 0, botId: next }));
    }
  }, [setBotId]);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let socket: WebSocket;
    function connect() {
      const scheme = location.protocol === "https:" ? "wss:" : "ws:";
      socket = new WebSocket(`${scheme}//${location.host}/api/live`);
      socketRef.current = socket;
      socket.onopen = () => {
        if (!active) return;
        setConnected(true);
        if (selectedRef.current !== null) {
          socket.send(JSON.stringify({ open: selectedRef.current, botId: botIdRef.current ?? undefined }));
        } else {
          socket.send(JSON.stringify({ open: 0, botId: botIdRef.current ?? undefined }));
        }
      };
      socket.onmessage = (event) => {
        try {
          const value = JSON.parse(String(event.data)) as ServerEvent;
          if (value.type === "bots") adoptBot(value.bots);
          else if (value.type === "sessions") {
            setBots((current) => current.map((bot) => bot.id === value.botId
              ? { ...bot, pinnedChats: value.ids.filter((chat) => chat.isPinned) }
              : bot));
            if (value.botId !== botIdRef.current) return;
            setChats(value.ids);
            setChatsBotId(value.botId);
            // A bot generally has one active chat, so opening the bot loads its most recent chat.
            // A selection that belongs to the bot stays put; anything else falls back to the newest.
            const currentRoute = parseRoute(location.pathname, location.search);
            const wanted = currentRoute.page === "chat" && botsRef.current.find((bot) => bot.id === value.botId)?.slug === currentRoute.botSlug
              ? currentRoute.chat : null;
            if (wanted !== null && value.ids.some((chat) => chat.id === wanted)) {
              if (selectedRef.current !== wanted) select(wanted);
            } else if (selectedRef.current === null || !value.ids.some((chat) => chat.id === selectedRef.current)) {
              if (value.ids.length) select(value.ids[0].id);
              else { selectedRef.current = null; setSelected(null); setSnapshot(null); }
            }
          } else if (value.type === "profiles-changed") {
            if (value.botId === botIdRef.current) setProfilesRevision((current) => current + 1);
          } else if (value.type === "reply-ready") {
            if (!("Notification" in window)) return;
            void runNotificationInOneTab(value.id, async () => {
              const { settings } = await request<{ settings: { global: NotifyOnFinish; bots: Record<string, NotifyOnFinish> } }>("/api/notification-settings?scope=0");
              if (!active) return;
              const candidate = replyNotification(value, botsRef.current, settings);
              if (!candidate) return;
              if (Notification.permission === "default" && !notifyRequested.current) {
                notifyRequested.current = true;
                await Notification.requestPermission();
              }
              if (!active || Notification.permission !== "granted") return;
              const notification = new Notification(candidate.title, { body: candidate.body, tag: candidate.tag });
              readChats.current.add(candidate.chatId);
              notification.onclick = () => {
                window.focus();
                notification.close();
                window.location.assign(chatHref(candidate.bot.slug, candidate.chatId));
              };
            })
              .catch((failure: unknown) => console.error("Could not show reply notification:", failure));
          } else if (value.type === "view" && value.id === selectedRef.current && (botIdRef.current === null || value.botId === botIdRef.current)) {
            // A view without a live run means this bot's chat is idle again; drop its sidebar dot.
            if (value.view.docs["pi.live"]?.run === undefined) {
              // A reply the user was already notified about leaves the dot off; one they have not
              // seen marks the chat unread until they open it or the tab regains focus.
              if (botIdRef.current !== null && !readChats.current.has(value.id)) {
                const unread = botIdRef.current;
                setBusyBots((current) => {
                  if (current.has(unread)) return current;
                  return new Set(current).add(unread);
                });
              } else {
                setBusyBots((current) => {
                  if (botIdRef.current === null || !current.has(botIdRef.current)) return current;
                  const next = new Set(current);
                  next.delete(botIdRef.current);
                  return next;
                });
              }
            }
            setSnapshot((previous) => ({
              id: value.id,
              entries: mergeEntries(previous?.id === value.id ? previous.entries : [], value.view.entries),
              hasMore: previous?.id === value.id ? previous.hasMore : value.view.before !== undefined,
              live: value.view.docs["pi.live"],
              inbox: value.view.docs["pi.inbox"],
            }));
          } else if (value.type === "error") setError(value.message);
          else if (value.type === "startup-failure") {
            setStartupFailure(value.failure);
            setRetryingStartup(false);
          }
        } catch {
          setError("Received an invalid update from the server.");
        }
      };
      socket.onclose = () => {
        if (!active) return;
        setConnected(false);
        timer = setTimeout(() => {
          void fetch("/api/auth/session").then((response) => {
            if (!active) return;
            if (response.status === 401) onUnauthorized();
            else connect();
          }).catch(() => { if (active) connect(); });
        }, 1500);
      };
    }
    connect();
    return () => {
      active = false;
      clearTimeout(timer);
      socket.close();
    };
  }, [select, onUnauthorized]);

  useEffect(() => {
    if (page === "chat" && selected !== null && document.hasFocus()) readChats.current.add(selected);
  }, [snapshot, page, selected]);

  useLayoutEffect(() => {
    const container = scrollRef.current;
    if (!container) return;
    if (historyAnchor.current) {
      container.scrollTop = historyAnchor.current.top + container.scrollHeight - historyAnchor.current.height;
      historyAnchor.current = null;
    } else if (atBottom.current) {
      container.scrollTop = container.scrollHeight;
    }
  }, [snapshot]);

  useLayoutEffect(() => {
    if (restoreComposerFocus.current && page === "chat" && selected !== null && !pending && !sending) {
      restoreComposerFocus.current = false;
      composerRef.current?.focus();
    }
  }, [page, pending, selected, sending]);

  const loadContextUsage = useCallback(async (chatId: number) => {
    const bot = botIdRef.current === null ? "" : `&bot=${botIdRef.current}`;
    try {
      const [usage, settings] = await Promise.all([
        request<ContextUsage>(`/api/sessions/${chatId}/context?bot=${botIdRef.current ?? ""}`),
        request<{ effective: EffectiveModelSettings }>(`/api/model-settings?scope=${botIdRef.current ?? 0}`),
      ]);
      if (selectedRef.current === chatId) {
        if (typeof usage.tokens === "number" && typeof usage.contextWindow === "number" && typeof usage.percent === "number") {
          setContextUsage(usage);
        } else {
          setContextUsage(null);
        }
        if (settings.effective?.contextWindow && settings.effective?.compaction) {
          setContextSettings(settings.effective);
        } else {
          setContextSettings(null);
        }
      }
    } catch (failure) {
      if (selectedRef.current === chatId) {
        console.error("Could not load context usage:", failure);
      }
    }
  }, []);

  useEffect(() => {
    if (page !== "chat" || selected === null) return;
    void loadContextUsage(selected);
    setContextTooltipPinned(false);
  }, [page, selected, botId, loadContextUsage]);

  useEffect(() => {
    if (page !== "chat" || selected === null || !snapshot || snapshot.id !== selected) return;
    void loadContextUsage(selected);
  }, [page, selected, snapshot?.entries, loadContextUsage]);

  useEffect(() => {
    if (editingTitle) titleInputRef.current?.select();
  }, [editingTitle]);

  useEffect(() => {
    if (!ideaOpen) return;
    const cancelOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setIdeaOpen(false);
      setIdeaTitle("");
      setIdeaDescription("");
    };
    document.addEventListener("keydown", cancelOnEscape);
    return () => document.removeEventListener("keydown", cancelOnEscape);
  }, [ideaOpen]);

  async function createChat() {
    setCreating(true);
    try {
      const result = await post<{ id: number }>("/api/sessions", botId === null ? {} : { bot: botId });
      restoreComposerFocus.current = true;
      gotoChat(result.id);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not create chat");
    } finally { setCreating(false); }
  }
  async function createIdea(event: FormEvent) {
    event.preventDefault();
    if (botId === null || ideaSaving) return;
    setIdeaSaving(true);
    setError("");
    try {
      await boardRequest(`/api/board/tasks?bot=${encodeURIComponent(botId)}`, "POST", {
        title: ideaTitle.trim() || "New idea",
        description: ideaDescription,
        status: "ideas",
      });
      setIdeaOpen(false);
      setIdeaTitle("");
      setIdeaDescription("");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not create idea");
    } finally {
      setIdeaSaving(false);
    }
  }
  async function sendMessage(message: PendingMessage) {
    setCtrlEnterSubmit(false);
    setPending(message);
    setSending(true);
    setError("");
    // The user is here, sending: whatever comes back is read.
    readChats.current.add(message.chatId);
    try {
      await post(`/api/sessions/${message.chatId}/messages`, {
        content: message.content, requestId: message.id, bot: botIdRef.current ?? undefined,
        images: message.images.map(({ type, mimeType, data }) => ({ type, mimeType, data })),
      });
      setPending(null);
      setDraft((current) => current === message.content ? "" : current);
      setImages((current) => current === message.images ? [] : current);
    } catch (failure) {
      setError(`${failure instanceof Error ? failure.message : "Message failed"}. Retry uses the same request ID.`);
    } finally { setSending(false); }
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    if (selected === null || (!draft.trim() && !images.length) || pending || sending || readingImages || !connected ||
        profileSaving.has(`${botId}:${selected}`)) return;
    restoreComposerFocus.current = true;
    const id = [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    void sendMessage({ id, chatId: selected, content: draft, images });
  }
  async function attachImages(files: FileList | readonly File[] | null) {
    if (!files?.length) return;
    const selectedFiles = Array.from(files);
    if (images.length + selectedFiles.length > MAX_IMAGES
      || images.reduce((total, image) => total + image.size, 0) + selectedFiles.reduce((total, file) => total + file.size, 0) > MAX_IMAGE_BYTES
      || selectedFiles.some((file) => !IMAGE_TYPES.some((type) => type === file.type) || !file.size)) {
      setError("Choose up to 4 JPEG, PNG, GIF or WebP images, 5 MiB total.");
      return;
    }
    setReadingImages(true);
    setError("");
    try {
      const loaded = await Promise.all(selectedFiles.map(readImage));
      setImages((current) => [...current, ...loaded]);
    }
    catch (failure) { setError(failure instanceof Error ? failure.message : "Could not read images"); }
    finally { setReadingImages(false); }
  }
  function pasteImages(event: React.ClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(event.clipboardData.items)
      .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null);
    if (!files.length) return;
    event.preventDefault();
    void attachImages(files);
  }
  async function loadEarlier() {
    if (!snapshot?.entries.length || loadingHistory) return;
    const { id, entries } = snapshot;
    setLoadingHistory(true);
    try {
      const bot = botIdRef.current === null ? "" : `&bot=${botIdRef.current}`;
      const page = await request<HistoryPage>(`/api/sessions/${id}/entries?before=${entries[0].id}${bot}`);
      if (selectedRef.current !== id) return;
      const container = scrollRef.current;
      if (container) historyAnchor.current = { top: container.scrollTop, height: container.scrollHeight };
      setSnapshot((previous) => previous?.id === id
        ? { ...previous, entries: mergeEntries(previous.entries, page.entries), hasMore: page.hasMore }
        : previous);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not load history");
    } finally { setLoadingHistory(false); }
  }
  async function stop() {
    if (selected === null) return;
    try { await post(`/api/sessions/${selected}/stop`, botId === null ? {} : { bot: botId }); }
    catch (failure) { setError(failure instanceof Error ? failure.message : "Could not stop the run"); }
  }
  async function compactConversation() {
    if (selected === null || compacting) return;
    setCompacting(true);
    setError("");
    try {
      await post(`/api/sessions/${selected}/compact`, botId === null ? {} : { bot: botId });
      for (const delay of [800, 2500, 5000]) {
        window.setTimeout(() => { void loadContextUsage(selected); }, delay);
      }
      window.setTimeout(() => setCompacting(false), 6000);
    } catch (failure) {
      setCompacting(false);
      setError(failure instanceof Error ? failure.message : "Could not compact the conversation");
    }
  }
  async function saveTitle() {
    if (selected === null) return;
    const title = titleDraft.trim();
    setEditingTitle(false);
    if (!title) return;
    try {
      await request<{ id: number; title: string; createdAt: string }>(`/api/sessions/${selected}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title, bot: botId ?? undefined }),
      });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not rename chat");
    }
  }
  async function togglePin() {
    if (selected === null || !selectedChat || botId === null || pinningChat) return;
    setPinningChat(true);
    setError("");
    try {
      const result = await request<{ id: number; isPinned: boolean }>(`/api/sessions/${selected}/pin`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pinned: !selectedChat.isPinned, bot: botId }),
      });
      setChats((current) => current.map((chat) => chat.id === result.id ? { ...chat, isPinned: result.isPinned } : chat));
      setBots((current) => current.map((bot) => {
        if (bot.id !== botId) return bot;
        const pinnedChats = result.isPinned
          ? [...bot.pinnedChats.filter((chat) => chat.id !== result.id), { ...selectedChat, isPinned: true }].sort((a, b) => b.id - a.id)
          : bot.pinnedChats.filter((chat) => chat.id !== result.id);
        return { ...bot, pinnedChats };
      }));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not update pinned chat");
    } finally {
      setPinningChat(false);
    }
  }

  /** Closes the open file preview, returning the browser to its tree with the same expansion. */
  function closeFile() {
    fileRequestRef.current = null;
    setFileRequestPath(null);
    setFileContent(null);
    setFileContentError("");
    setFileContentLoading(false);
  }

  const routeBotId = bots.find((bot) => bot.slug === route.botSlug)?.id;

  /** The file the URL names is the preview the files page shows, once its workspace is in view. */
  useEffect(() => {
    if (page !== "files") return;
    if (fileScope !== route.fileScope) return;
    if (fileScope === "agent" && route.botSlug !== null && routeBotId !== botId) return;
    if (route.filePath === null) {
      closeFile();
      return;
    }
    void openFileAt(route.filePath);
    return () => { fileRequestRef.current = null; };
  }, [page, route.filePath, route.fileScope, route.botSlug, routeBotId, fileScope, botId, openFileAt]);

  /** Previews a file and moves the URL to it, so a file can be shared or returned to. */
  const previewFile = useCallback((path: string) => {
    navigate(routeHref({ page: "files", botSlug: bots.find((bot) => bot.id === botIdRef.current)?.slug ?? null, chat: null, plugin: null, fileScope, filePath: path }));
  }, [fileScope, bots]);

  /**
   * The bot the URL names, applied when the bot list arrives: a back/forward or a deep link that
   * names a different bot than the one showing switches to it, with the URL left as it is.
   */
  useEffect(() => {
    const slug = route.botSlug;
    if (slug === null || !bots.length) return;
    const named = bots.find((bot) => bot.slug === slug);
    if (named && named.id !== botIdRef.current) chooseBot(named.id, false);
    // chooseBot reads state through refs and the bots list above, so it is safe to omit here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route.botSlug, bots, page]);

  /**
   * The quick + on a sidebar bot: switches to that bot and starts a fresh chat for it. The chat is
   * created for the named bot directly, so it works even when another bot is showing; switching
   * bots afterwards keeps the new chat open instead of falling back to the most recent one.
   */
  async function newChatForBot(id: number) {
    if (id !== botIdRef.current) chooseBot(id);
    try {
      const result = await post<{ id: number }>("/api/sessions", { bot: id });
      if (botIdRef.current !== id) return; // the view moved on while the chat was being made
      restoreComposerFocus.current = true;
      select(result.id);
      navigate(chatHref(bots.find((bot) => bot.id === id)?.slug, result.id));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not create chat");
    }
  }

  /** Switching the sidebar to another bot: the sessions event that follows loads its chat. */
  function chooseBot(id: number, navigateToChat = true) {
    if (id === botId) return;
    selectedRef.current = null;
    botIdRef.current = id;
    setBotId(id);
    setSelected(null);
    setSnapshot(null);
    setChats([]);
    setChatsBotId(null);
    setChatsOpen(false);
    setEditingTitle(false);
    // The slug the bot list carries is what the URL names; the id is not known yet on first load.
    if (navigateToChat) navigate(botHref(bots.find((bot) => bot.id === id)?.slug));
    const socket = socketRef.current;
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ open: 0, botId: id }));
  }

  /** Opens settings for the current bot, pre-filled with its name. */
  function openBotSettings() {
    const current = bots.find((bot) => bot.id === botIdRef.current);
    if (!current) return;
    setHeaderMenuOpen(false);
    setBotNameDraft(current.name);
    setBotAvatarStyle(current.avatarStyle ?? "");
    setBotAvatarSeed(current.avatarSeed ?? "");
    setError("");
    navigate(botHref(current.slug, "settings"));
  }

  /** Saves the bot settings through the backend; the `bots` broadcast updates the sidebar. */
  async function saveBotSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const current = bots.find((bot) => bot.id === botIdRef.current);
    const name = botNameDraft.trim();
    const avatarChanged = botAvatarStyle !== (current?.avatarStyle ?? "") ||
      (botAvatarStyle && botAvatarSeed !== (current?.avatarSeed ?? ""));
    if (!current || !name || (name === current.name && !avatarChanged) || savingBotSettings) return;
    setSavingBotSettings(true);
    setError("");
    try {
      await request(`/api/bots/${current.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          avatarStyle: botAvatarStyle || null,
          avatarSeed: botAvatarStyle ? botAvatarSeed : null,
        }),
      });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not save bot settings");
    } finally { setSavingBotSettings(false); }
  }

  /**
   * Deletes the current bot after its confirmation. The `bots` broadcast removes it from the
   * sidebar and the selection falls back to the server's active bot. The default bot cannot be
   * deleted, so its menu never offers this.
   */
  async function deleteBot() {
    const current = bots.find((bot) => bot.id === botIdRef.current);
    if (!current || current.slug === "bot" || deletingBot) return;
    setDeletingBot(true);
    setError("");
    try {
      await request(`/api/bots/${current.id}`, { method: "DELETE" });
      setDeleteBotOpen(false);
      setHeaderMenuOpen(false);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not delete bot");
    } finally { setDeletingBot(false); }
  }

  /**
   * Creates a bot through the backend and switches to it. The `bots` event the server broadcasts
   * adds it to the sidebar; the session switch is what loads its chats.
   */
  async function createBot(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = newBotName.trim();
    const slug = newBotSlug.trim();
    if (!name || creating) return;
    setCreating(true);
    setError("");
    try {
      const bot = await post<{ id: number }>("/api/bots", {
        name,
        ...(slug ? { slug } : {}),
        avatarStyle: newBotAvatarStyle || null,
        ...(newBotAvatarStyle ? { avatarSeed: newBotAvatarSeed } : {}),
      });
      setNewBotOpen(false);
      setNewBotName("");
      setNewBotSlug("");
      setNewBotAvatarStyle("");
      setNewBotAvatarSeed("");
      chooseBot(bot.id);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not create bot");
    } finally { setCreating(false); }
  }

  // The new-bot pop-over closes on outside clicks and Escape, exactly like the chat dropdown.
  useEffect(() => {
    if (!newBotOpen) return;
    const close = (event: MouseEvent) => {
      if (!newBotMenuRef.current?.contains(event.target as Node)) setNewBotOpen(false);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setNewBotOpen(false); };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", onKey);
    };
  }, [newBotOpen]);

  // The header menu and its delete confirmation close on outside clicks and Escape.
  useEffect(() => {
    if (!headerMenuOpen && !deleteBotOpen) return;
    const close = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!headerMenuRef.current?.contains(target)) setHeaderMenuOpen(false);
      if (deleteBotOpen && !deleteBotModalRef.current?.contains(target)) setDeleteBotOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (deleteBotOpen) setDeleteBotOpen(false);
      else setHeaderMenuOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", onKey);
    };
  }, [headerMenuOpen, deleteBotOpen]);

  // The chat dropdown closes when you click outside it, exactly like a native menu.
  useEffect(() => {
    if (!chatsOpen) return;
    const close = (event: MouseEvent) => {
      if (!chatsMenuRef.current?.contains(event.target as Node)) setChatsOpen(false);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setChatsOpen(false); };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", onKey);
    };
  }, [chatsOpen]);

  const live = record(snapshot?.live);
  const generation = record(live.generation);
  const partial = record(generation.message);
  const failure = record(live.runFailure);
  const tools = Array.isArray(live.tools) ? live.tools.map(record) : [];
  const nestedTools = Array.isArray(live.nestedTools) ? live.nestedTools.map(record) : [];
  const inbox = record(snapshot?.inbox);
  const queued = Array.isArray(inbox.items) ? inbox.items.map(record).filter((item) => item.mode !== "write") : [];
  const busy = live.run !== undefined;
  // A bot counts as having an active chat while its live run is in flight; the set is kept
  // across bot switches so the sidebar dot survives navigating away from a busy bot.
  useEffect(() => {
    if (!busy || botId === null) return;
    setBusyBots((current) => {
      if (current.has(botId)) return current;
      const next = new Set(current);
      next.add(botId);
      return next;
    });
  }, [busy, botId]);
  // The app and workspace the URL names are the ones those pages show; the working copies follow,
  // so back/forward and deep links restore them.
  useEffect(() => {
    if (page !== "plugin") return;
    setSelectedPlugin((current) => current === route.plugin ? current : route.plugin);
  }, [page, route.plugin]);

  useEffect(() => {
    setFileScope((current) => current === route.fileScope ? current : route.fileScope);
  }, [route.fileScope]);

  const plugin = plugins.find((item) => item.id === selectedPlugin);
  const restartPlugin = async (pluginId: string) => {
    if (restartingPlugins.has(pluginId)) return;
    setRestartingPlugins((current) => new Set(current).add(pluginId));
    try {
      const result = await post<{ plugins: PluginStatus[] }>(`/api/plugins/${encodeURIComponent(pluginId)}/restart`);
      setPlugins(result.plugins);
      setPluginError("");
      if (selectedPlugin === pluginId) setPluginReload((value) => value + 1);
    } catch (failure) {
      setPluginError(failure instanceof Error ? failure.message : "Could not restart app");
    } finally {
      setRestartingPlugins((current) => {
        const next = new Set(current);
        next.delete(pluginId);
        return next;
      });
    }
  };
  const runPluginCommand = async (commandId: string) => {
    if (!plugin || pluginCommandRunning) return;
    setPluginCommandRunning(commandId);
    try {
      const result = await post<{ plugins: PluginStatus[]; output: string }>(
        `/api/plugins/${encodeURIComponent(plugin.id)}/commands/${encodeURIComponent(commandId)}/run`
      );
      setPlugins(result.plugins);
      setPluginError("");
      setPluginReload((value) => value + 1);
    } catch (failure) {
      setPluginError(failure instanceof Error ? failure.message : "Could not run app command");
    } finally {
      setPluginCommandRunning(null);
    }
  };
  useEffect(() => {
    setPluginActionsOpen(false);
    setPluginActionsPos(null);
  }, [selectedPlugin, page]);
  const selectedChat = chats.find((chat) => chat.id === selected);
  const selectedTitle = selectedChat ? chatLabel(selectedChat) : selected === null ? "Welcome to Teacup" : `Chat ${selected}`;
  const activeBot = bots.find((bot) => bot.id === botId);
  // The slug every bot-scoped link is built from; null until the bot list lands.
  const botSlug: string | null = activeBot?.slug ?? null;
  // An app belongs to a bot when its entry names one; the rest are application-level and listed
  // globally. A registry error is reported in both places it can affect.
  const botAppsFor = (id: number): PluginStatus[] => {
    const slug = bots.find((bot) => bot.id === id)?.slug;
    return slug === undefined ? [] : plugins.filter((item) => item.bot === slug);
  };
  const globalApps = plugins.filter((item) => item.bot === undefined);
  const managerBot = route.botSlug === null ? undefined : bots.find((item) => item.slug === route.botSlug);
  const managerApps = route.botSlug === null ? globalApps : plugins.filter((item) => item.bot === route.botSlug);
  // Each bot's apps wrapper registers itself, so the outside-click check knows which one is open.
  const botAppsNodes = useRef(new Map<number, HTMLDivElement>());

  // One listener for the lifetime of the page. It reads the open dropdown and the click target at
  // event time, so nothing about opening or re-rendering can race it: the click that opens the
  // menu happens before this handler ever sees a mousedown for it.
  useEffect(() => {
    const onPointerDown = (event: globalThis.MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) { setBotAppsOpen(null); return; }
      // A click on any apps control is handled by the control itself; the menu only closes for
      // clicks that land nowhere near it.
      if (target instanceof Element && target.closest(".bot-apps")) return;
      setBotAppsOpen((open) => {
        if (open === null) return open;
        const wrapper = botAppsNodes.current.get(open);
        return wrapper?.contains(target) ? open : null;
      });
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, []);
  useEffect(() => {
    if (!pluginActionsOpen) return;
    pluginActionsMenuRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    const close = (event: globalThis.MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (!pluginActionsMenuRef.current?.contains(target) && !pluginActionsTriggerRef.current?.contains(target)) {
        setPluginActionsOpen(false);
        setPluginActionsPos(null);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setPluginActionsOpen(false);
      setPluginActionsPos(null);
      pluginActionsTriggerRef.current?.focus();
    };
    const dismiss = () => {
      setPluginActionsOpen(false);
      setPluginActionsPos(null);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", dismiss);
    window.addEventListener("scroll", dismiss, true);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("scroll", dismiss, true);
    };
  }, [pluginActionsOpen]);
  return (
    <div className="layout">
      {startupFailure && <div className="startup-failure-banner" role="alert">
        <div className="startup-failure-content">
          <strong>Startup script failed</strong>
          <pre className="startup-failure-detail">{startupFailure}</pre>
        </div>
        <button className="primary" onClick={() => void retryStartup()} disabled={retryingStartup}>{retryingStartup ? "Retrying..." : "Retry startup"}</button>
      </div>}
      <aside className="sidebar">
        <div className="brand"><img className="brand-icon" src="/teacup.svg" alt="" /><strong>teacup</strong></div>
        <div className="sidebar-label-row">
          <span className="sidebar-label">YOUR BOTS</span>
          <button
            type="button"
            className="sidebar-add"
            aria-label="Create a bot"
            title="Create a bot"
            aria-haspopup="dialog"
            aria-expanded={newBotOpen}
            onClick={() => setNewBotOpen((open) => !open)}
          ><Plus size={13} /></button>
        </div>
        <nav aria-label="Bots">
          {bots.map((bot) => <div key={bot.id} className="bot-group">
            <div className="bot-row">
              <NavLink to={botHref(bot.slug)} className={`chat-link ${botId === bot.id && !(page === "chat" && bot.pinnedChats.some((chat) => chat.id === selected)) ? "active" : ""}`}>{bot.avatarStyle && bot.avatarSeed ? <BotAvatar bot={bot} size="small" /> : <BotIcon size={15} />}<span>{bot.name}</span>{busyBots.has(bot.id) && <span className="bot-busy-dot" title={`${bot.name} has a reply waiting`} aria-label={`${bot.name} has a reply waiting`} />}</NavLink>
              <button
                type="button"
                className="bot-new-chat"
                aria-label={`New chat with ${bot.name}`}
                title={`New chat with ${bot.name}`}
                onClick={() => void newChatForBot(bot.id)}
              ><Plus size={13} /></button>
              {/* The bot's apps, in a dropdown below the bot. The button shows for any bot that has
                  apps, next to the new-chat +; a bot without apps gets no control at all. */}
              {botAppsFor(bot.id).length > 0 && <div className="bot-apps" data-bot-apps={bot.id}
                ref={(node) => {
                  if (node) botAppsNodes.current.set(bot.id, node);
                  else if (botAppsNodes.current.get(bot.id)) botAppsNodes.current.delete(bot.id);
                }}
              >
                <button
                  type="button"
                  className="bot-apps-toggle"
                  aria-label={`Apps for ${bot.name}`}
                  title={`Apps for ${bot.name}`}
                  aria-haspopup="menu"
                  aria-expanded={botAppsOpen === bot.id}
                  onClick={(event) => {
                    // The toggle only opens the menu; it never changes which bot is selected.
                    if (botAppsOpen === bot.id) { setBotAppsOpen(null); return; }
                    const rect = event.currentTarget.getBoundingClientRect();
                    setBotAppsMenuPos({ top: rect.bottom + 6, right: Math.max(12, window.innerWidth - rect.right) });
                    setBotAppsOpen(bot.id);
                  }}
                ><PanelsTopLeft size={13} /><ChevronDown size={12} /></button>
                {botAppsOpen === bot.id && botAppsMenuPos && <div className="bot-apps-menu" role="menu"
                  style={{ top: botAppsMenuPos.top, right: botAppsMenuPos.right }}
                >
                  {botAppsFor(bot.id).map((item) => <NavLink key={item.id} to={routeHref({ page: "plugin", botSlug: bot.slug, chat: null, plugin: item.id, fileScope: "agent", filePath: null })} className={`chat-link ${page === "plugin" && route.botSlug === bot.slug && selectedPlugin === item.id ? "active" : ""}`} onClick={() => { setSelectedPlugin(item.id); setPluginReload((value) => value + 1); setBotAppsOpen(null); }}><PanelsTopLeft size={14} /><span>{item.name}</span><small>{item.status !== "running" ? item.status : ""}</small></NavLink>)}
                  {pluginError && <p className="plugin-error" role="alert">App registry: {pluginError}</p>}
                </div>}
              </div>}
            </div>
            {bot.pinnedChats.length > 0 && <div className="bot-pinned-chats" aria-label={`Pinned chats for ${bot.name}`}>
              {bot.pinnedChats.map((chat) => <NavLink
                key={chat.id}
                to={chatHref(bot.slug, chat.id)}
                className={`chat-link pinned-chat-link ${botId === bot.id && selected === chat.id ? "active" : ""}`}
                title={chatLabel(chat)}
              ><Pin size={13} /><span>{chatLabel(chat)}</span></NavLink>)}
            </div>}
          </div>)}
          {!bots.length && <p className="empty-sidebar">Your bots will appear here.</p>}
        </nav>
        {/* Application-level apps — registry entries without a `bot` — outlive every bot, so they
            keep their own always-visible section. A bot's apps live in the dropdown under the bot. */}
        <NavLink to="/apps" className="sidebar-label sidebar-label-link" pressed={page === "apps" && route.botSlug === null}>APPS</NavLink>
        <div className="plugin-list">
          {globalApps.map((item) => <NavLink key={item.id} to={routeHref({ page: "plugin", botSlug: null, chat: null, plugin: item.id, fileScope: "agent", filePath: null })} className={`chat-link ${page === "plugin" && route.botSlug === null && selectedPlugin === item.id ? "active" : ""}`} onClick={() => { setSelectedPlugin(item.id); setPluginReload((value) => value + 1); }}><PanelsTopLeft size={15} /><span>{item.name}</span><small>{item.status !== "running" ? item.status : ""}</small></NavLink>)}
          {!globalApps.length && !pluginError && <p className="empty-sidebar">No apps registered.</p>}
          {pluginError && <p className="plugin-error" role="alert">App registry: {pluginError}</p>}
        </div>
        <div className="sidebar-footer">
          <button
            type="button"
            className="theme-toggle"
            onClick={() => setTheme((current) => current === "dark" ? "light" : "dark")}
            aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
            title={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
            aria-pressed={theme === "dark"}
          >
            {theme === "dark" ? <Sun size={15} /> : <Moon size={15} />}
          </button>
          <NavLink
            to={routeHref({ page: "files", botSlug, chat: null, plugin: null, fileScope: "shared", filePath: null })}
            className="theme-toggle"
            title="Shared workspace files"
            ariaLabel="Shared workspace files"
            pressed={page === "files" && fileScope === "shared"}
            onClick={() => setFileScope("shared")}
          >
            <FolderOpen size={15} />
          </NavLink>
          <NavLink to="/git" className="theme-toggle" title="Shared workspace Git review" ariaLabel="Shared workspace Git review"
            pressed={page === "git" && route.botSlug === null}>
            <GitBranch size={15} />
          </NavLink>
          <NavLink to="/stats" className="theme-toggle" title="LLM stats across bots" ariaLabel="LLM stats across bots"
            pressed={page === "stats" && route.botSlug === null}>
            <Activity size={15} />
          </NavLink>
          <NavLink to="/settings" className="theme-toggle" title="Global settings" ariaLabel="Global settings"
            pressed={page === "global-settings"}>
            <Settings size={15} />
          </NavLink>
        </div>
      </aside>
      <main className="main" hidden={page !== "chat"}>
        <header className="chat-header">
          <div className="chat-header-left">
            {activeBot && <div className="chat-header-bot-wrap">
              <BotAvatar bot={activeBot} />
              <span className="chat-header-bot">{activeBot.name}</span>
              <select
                className="mobile-bot-select"
                aria-label="Choose bot"
                value={botId ?? ""}
                disabled={!bots.length}
                onChange={(event) => {
                  const selectedBot = bots.find((bot) => String(bot.id) === event.target.value);
                  if (selectedBot) chooseBot(selectedBot.id);
                }}
              >
                {bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
              </select>
              {page === "chat" && selected !== null && selectedChat && !selectedChat.isRoutine && <ChatProfileSelector
                key={`${activeBot.id}-${selected}`} botId={activeBot.id} chatId={selected}
                disabled={busy || sending || pending !== null || profileSaving.has(`${activeBot.id}:${selected}`)} revision={profilesRevision}
                onSaving={(id, chatId, saving) => setProfileSaving((current) => {
                  const next = new Set(current);
                  if (saving) next.add(`${id}:${chatId}`);
                  else next.delete(`${id}:${chatId}`);
                  return next;
                })}
              />}
            </div>}
            <span className="chat-title-row">
              {editingTitle && selected !== null ? <input
                ref={titleInputRef}
                className="chat-title-input"
                aria-label="Chat title"
                value={titleDraft}
                maxLength={200}
                onChange={(event) => setTitleDraft(event.target.value)}
                onBlur={() => void saveTitle()}
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.currentTarget.blur();
                  if (event.key === "Escape") setEditingTitle(false);
                }}
              /> : <>
                <button
                  type="button"
                  className="chat-title"
                  aria-label={`Recent chat history: ${selectedTitle}`}
                  aria-haspopup="menu"
                  aria-expanded={chatsOpen}
                  onClick={() => setChatsOpen((open) => !open)}
                >
                  <strong>{selectedTitle}</strong>
                  <History className="chat-history-mobile" size={16} />
                  <ChevronDown className="chat-title-chevron" size={14} />
                </button>
                {selected !== null && <button
                  type="button"
                  className="chat-title-edit"
                  aria-label="Edit chat title"
                  title="Edit chat title"
                  onClick={() => { setTitleDraft(selectedTitle); setEditingTitle(true); }}
                ><Pencil size={14} /></button>}
              </>}
              {chatsOpen && <div className="chats-menu" role="menu" ref={chatsMenuRef}>
                {[...chats.filter((chat) => chat.isPinned), ...chats.filter((chat) => !chat.isPinned)].map((chat) => <button key={chat.id} role="menuitem" className={`chats-menu-item ${chat.id === selected ? "active" : ""}`} onClick={() => { gotoChat(chat.id); setChatsOpen(false); }}>
                  {chat.isPinned ? <Pin size={14} /> : chat.isRoutine ? <CalendarClock size={14} /> : <MessageCircle size={14} />}<span>{chatLabel(chat)}</span>
                </button>)}
                {!chats.length && <p className="chats-menu-empty">No chats with this bot yet.</p>}
              </div>}
            </span>
            <button type="button" className="chat-new" title="New chat" aria-label="New chat" onClick={() => void createChat()} disabled={creating}><Plus size={15} /></button>
            <span className="chat-idea-wrap">
              <button type="button" className="chat-idea-trigger" title="Add an idea to the board" aria-label="Add an idea to the board" aria-expanded={ideaOpen} aria-haspopup="dialog"
                disabled={botId === null || ideaSaving} onClick={() => {
                  if (!ideaOpen) { setIdeaTitle(""); setIdeaDescription(""); }
                  setIdeaOpen((open) => !open);
                }}><Lightbulb size={16} /></button>
              {ideaOpen && <div className="chat-idea-popover" role="dialog" aria-label="New idea">
                <form onSubmit={(event) => void createIdea(event)} onKeyDown={(event) => {
                  if (event.key === "Enter" && (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)) {
                    event.preventDefault();
                    event.currentTarget.requestSubmit();
                  }
                }}>
                  <label>Title<input autoFocus aria-label="Idea title" maxLength={200} value={ideaTitle} disabled={ideaSaving} onChange={(event) => setIdeaTitle(event.target.value)} /></label>
                  <label>Description<textarea aria-label="Idea description" rows={3} value={ideaDescription} disabled={ideaSaving} onChange={(event) => setIdeaDescription(event.target.value)} /></label>
                  <div className="chat-idea-actions">
                    <button type="button" disabled={ideaSaving} onClick={() => {
                      setIdeaOpen(false);
                      setIdeaTitle("");
                      setIdeaDescription("");
                    }}>Cancel</button>
                    <button type="submit" className="chat-idea-save" disabled={ideaSaving}>{ideaSaving ? "Saving…" : "Save"}</button>
                  </div>
                </form>
              </div>}
            </span>
            {page === "chat" && selectedChat && <button
              type="button"
              className="header-icon chat-pin-trigger"
              title={selectedChat.isPinned ? "Unpin this conversation" : "Pin this conversation"}
              aria-label={selectedChat.isPinned ? "Unpin this conversation" : "Pin this conversation"}
              aria-pressed={selectedChat.isPinned}
              disabled={pinningChat}
              onClick={() => void togglePin()}
            ><Pin size={16} /></button>}
          </div>
          <div className="chat-header-right">
            <div className="header-menu-wrap" ref={headerMenuRef}>
              <button
                type="button"
                className="header-icon"
                title="More chat actions"
                aria-label="More chat actions"
                aria-haspopup="menu"
              aria-expanded={headerMenuOpen}
              onClick={() => setHeaderMenuOpen((open) => !open)}
              ><MoreHorizontal size={20} /></button>
            {headerMenuOpen && <div className="header-actions-menu bot-menu" role="menu">
              <NavLink
                to={routeHref({ page: "files", botSlug, chat: null, plugin: null, fileScope: "agent", filePath: null })}
                className="chats-menu-item header-menu-desktop-only"
                role="menuitem"
                onClick={() => { setFileScope("agent"); setHeaderMenuOpen(false); }}
              ><FolderOpen size={14} /><span>Workspace files</span></NavLink>
              {botSlug && <NavLink
                to={botHref(botSlug, "routines")}
                className="chats-menu-item header-menu-desktop-only"
                role="menuitem"
                onClick={() => setHeaderMenuOpen(false)}
              ><CalendarClock size={14} /><span>Routines</span></NavLink>}
              {botSlug && <NavLink
                to={botHref(botSlug, "skills")}
                className="chats-menu-item header-menu-desktop-only"
                role="menuitem"
                onClick={() => setHeaderMenuOpen(false)}
              ><BookOpen size={14} /><span>Skills</span></NavLink>}
              {botSlug && <NavLink
                to={botHref(botSlug, "stats")}
                className="chats-menu-item header-menu-desktop-only"
                role="menuitem"
                onClick={() => setHeaderMenuOpen(false)}
              ><Activity size={14} /><span>Stats</span></NavLink>}
              {botSlug && <NavLink
                to={botHref(botSlug, "git")}
                className="chats-menu-item header-menu-desktop-only"
                role="menuitem"
                onClick={() => setHeaderMenuOpen(false)}
              ><GitBranch size={14} /><span>Git review</span></NavLink>}
              {activeBot && activeBot.slug !== "bot" && <button
                type="button"
                role="menuitem"
                className="chats-menu-item danger header-menu-desktop-only"
                onClick={() => { setHeaderMenuOpen(false); setDeleteBotOpen(true); }}
              ><Trash2 size={14} /><span>Delete bot</span></button>}
              {selectedChat && <button
                type="button"
                className="chats-menu-item header-menu-mobile-only"
                  role="menuitem"
                  disabled={pinningChat}
                onClick={() => { setHeaderMenuOpen(false); void togglePin(); }}
                ><Pin size={14} /><span>{selectedChat.isPinned ? "Unpin this conversation" : "Pin this conversation"}</span></button>}
                {botSlug && <NavLink
                  to={botHref(botSlug, "board")}
                className="chats-menu-item header-menu-mobile-only"
                  role="menuitem"
                onClick={() => setHeaderMenuOpen(false)}
                ><Columns3 size={14} /><span>Board</span></NavLink>}
                <NavLink
                  to={botHref(botSlug, "apps")}
                className="chats-menu-item header-menu-mobile-only"
                  role="menuitem"
                onClick={() => setHeaderMenuOpen(false)}
                ><PanelsTopLeft size={14} /><span>Apps</span></NavLink>
                <button
                  type="button"
                className="chats-menu-item header-menu-mobile-only"
                  role="menuitem"
                onClick={() => { setHeaderMenuOpen(false); openBotSettings(); }}
                ><Settings size={14} /><span>Bot settings</span></button>
              </div>}
            </div>
            <NavLink
              to={botHref(botSlug, "apps")}
              className="header-icon"
              title="Apps"
              ariaLabel="Apps"
              pressed={page === "apps"}
            ><PanelsTopLeft size={16} /></NavLink>
            {botSlug && <NavLink
              to={botHref(botSlug, "board")}
              className="header-icon"
              title="Board"
              ariaLabel="Board"
              pressed={page === "board" || page === "board-status"}
            ><Columns3 size={16} /></NavLink>}
            <button
              type="button"
              className="header-icon"
              title="Bot settings"
              aria-label="Bot settings"
              aria-pressed={page === "bot-settings"}
              onClick={openBotSettings}
            ><Settings size={16} /></button>
            {!connected && snapshot && <span className="muted" role="status">Reconnecting…</span>}
            {activeBot && deleteBotOpen && <div className="modal-backdrop">
              <div className="modal" role="dialog" aria-modal="true" aria-labelledby="delete-bot-title" ref={deleteBotModalRef}>
                <div className="modal-heading">
                  <div>
                    <strong id="delete-bot-title">Delete {activeBot.name}?</strong>
                    <p>This permanently removes the bot, its {activeBot.chatCount} chat{activeBot.chatCount === 1 ? "" : "s"}, its routines, and its soul, workspace, and skills. This cannot be undone.</p>
                  </div>
                  <button type="button" className="modal-close" aria-label="Close" onClick={() => setDeleteBotOpen(false)} disabled={deletingBot}><X size={16} /></button>
                </div>
                <div className="modal-actions">
                  <button type="button" onClick={() => setDeleteBotOpen(false)} disabled={deletingBot}>Cancel</button>
                  <button type="button" className="danger" onClick={() => void deleteBot()} disabled={deletingBot}>{deletingBot ? "Deleting…" : "Delete bot"}</button>
                </div>
              </div>
            </div>}
          </div>
        </header>
        {error && <div className="error" role="alert">{error}<button onClick={() => setError("")} aria-label="Dismiss error"><X size={16} /></button></div>}
        <div className="conversation" ref={scrollRef} onScroll={(event) => {
          const element = event.currentTarget;
          atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
        }}>
          {selected === null ? <div className="welcome"><div className="welcome-icon"><Sparkles size={30} strokeWidth={1.7} /></div><h1>A little help goes a long way.</h1><p>Start a new chat to build, explore, and get things done in your workspace.</p><button className="primary" onClick={() => void createChat()} disabled={creating}><span>Start a conversation</span><ArrowRight size={15} /></button></div> :
            <div className="thread">
              {snapshot?.hasMore && <button className="load-more" onClick={() => void loadEarlier()} disabled={loadingHistory}>{loadingHistory ? "Loading…" : "Load earlier messages"}</button>}
              {!snapshot && <p className="muted">{connected ? "Loading chat…" : "Reconnecting…"}</p>}
              {snapshot && !snapshot.entries.length && !busy && <div className="thread-empty"><div className="welcome-icon"><Sparkles size={30} strokeWidth={1.7} /></div><h1>What are we working on?</h1><p>Ask a question or describe a task. Your agent can read, edit, and run commands in the workspace.</p></div>}
              <Thread entries={snapshot?.entries ?? []} busy={busy} partial={text(partial.content)} bot={activeBot} />
              {tools.map((tool, i) => <div className="tool-live" key={String(tool.callId ?? i)}><LoaderCircle className="spinner" size={14} /> <span>{String(tool.name ?? "Tool")}</span><span className="tool-status">{String(tool.status ?? "running")}</span>{typeof tool.output === "string" && <pre>{tool.output}</pre>}</div>)}
              {nestedTools.map((tool, i) => <div className="tool-live nested-tool" key={String(tool.callId ?? i)}>{tool.status === "done" ? <Sparkles size={14} /> : <LoaderCircle className={tool.status === "running" ? "spinner" : ""} size={14} />} <span>Nested: {String(tool.name ?? "tool")}</span><span className="tool-status">{String(tool.status ?? "running")}</span>{typeof tool.output === "string" && <pre>{tool.output}</pre>}</div>)}
              {busy && !text(partial.content) && !tools.length && <button type="button" className="thinking thinking-button" onClick={() => setOutputChat(selected)}><LoaderCircle className="spinner" size={14} /> Agent is working</button>}
              {queued.map((item, i) => <div className="tool-live" key={String(item.id ?? i)}>Steering: {text(item.content)}</div>)}
              <RunFailure failure={failure} />
              <LiveOutputButton busy={busy} expanded={outputChat === selected} onClick={() => setOutputChat(selected)} />
            </div>}
        </div>
        {selected !== null && <div className="composer-wrap"><form className="composer" onSubmit={submit}>
          <textarea
            ref={composerRef}
            aria-label="Message"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onPaste={pasteImages}
            placeholder="Ask anything, or describe a task…"
            rows={3}
            disabled={Boolean(pending)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Tab") {
                event.preventDefault();
                setCtrlEnterSubmit((current) => !current);
              } else if (event.key === "Enter" && event.shiftKey) {
                setCtrlEnterSubmit(true);
              } else if (event.key === "Enter") {
                if (ctrlEnterSubmit ? event.ctrlKey : true) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }
            }}
          />
          {images.length > 0 && <div className="attachments">{images.map((image, index) => <div className="attachment" key={`${image.name}-${index}`}><img src={`data:${image.mimeType};base64,${image.data}`} alt={image.name} /><button type="button" aria-label={`Remove ${image.name}`} disabled={Boolean(pending) || readingImages} onClick={() => setImages((current) => current.filter((_, i) => i !== index))}><X size={14} /></button></div>)}</div>}
          <input ref={imageInputRef} type="file" accept={IMAGE_TYPES.join(",")} multiple hidden onChange={(event) => { void attachImages(event.target.files); event.target.value = ""; }} />
          <div className="composer-actions">
            <div>
              <button type="button" onClick={() => imageInputRef.current?.click()} disabled={Boolean(pending) || readingImages || images.length >= MAX_IMAGES} aria-label="Attach images"><Paperclip size={15} /><span>Attach images</span></button>
              <span>{readingImages ? "Reading images…" : pending ? `Unconfirmed message for Chat ${pending.chatId}` : ""}</span>
            </div>
            <div className="composer-actions-right">
              {contextUsage ? <span className={`context-usage ${contextTooltipPinned ? "context-usage-pinned" : ""} ${contextUsage.percent >= 90 ? "context-usage-critical" : contextUsage.percent >= 70 ? "context-usage-warning" : ""}`}>
                <button type="button" className="context-usage-ring" aria-label={`Context ${Math.round(contextUsage.percent)}% used`} aria-expanded={contextTooltipPinned} onClick={() => setContextTooltipPinned((pinned) => !pinned)}>
                  <svg viewBox="0 0 30 30" aria-hidden="true">
                    <circle className="context-usage-track" cx="15" cy="15" r="12" />
                    <circle
                      className="context-usage-progress"
                      cx="15"
                      cy="15"
                      r="12"
                      strokeDasharray="75.398"
                      strokeDashoffset={75.398 * (1 - Math.max(0, Math.min(100, contextUsage.percent)) / 100)}
                    />
                  </svg>
                </button>
                <span className="context-usage-tooltip" role="tooltip">
                  <strong>Context window</strong>
                  <span>{contextUsage.tokens.toLocaleString()} / {contextUsage.contextWindow.toLocaleString()} tokens</span>
                  <span>{Math.round(contextUsage.percent)}% used</span>
                  {contextSettings?.compaction && <span>{Math.max(0, contextSettings.contextWindow - contextSettings.compaction.reserveTokens).toLocaleString()} tokens before reserved context</span>}
                  <button type="button" onClick={() => void compactConversation()} disabled={compacting}>
                    {compacting ? "Compacting…" : "Compact conversation"}
                  </button>
                </span>
              </span> : <span className="context-usage context-usage-unavailable" aria-label="Context usage unavailable"><span className="context-usage-ring"><svg viewBox="0 0 30 30" aria-hidden="true"><circle className="context-usage-track" cx="15" cy="15" r="12" /></svg></span></span>}
              {busy && <button type="button" className="stop" onClick={() => void stop()}><Square size={13} fill="currentColor" /><span>Stop</span></button>}
              {pending ? <><button type="button" onClick={() => setPending(null)} disabled={sending}><Trash2 size={13} /><span>Discard retry</span></button><button type="button" className="send" onClick={() => void sendMessage(pending)} disabled={sending}><RotateCcw size={13} /><span>Retry</span></button></> : <button className="send" disabled={(!draft.trim() && !images.length) || sending || readingImages || !connected || profileSaving.has(`${botId}:${selected}`)}><span>{ctrlEnterSubmit ? "Send (Ctrl+Enter)" : "Send (Enter)"}</span><Send size={13} /></button>}
            </div>
          </div>
        </form></div>}
      </main>
      {outputChat !== null && outputChat === selected && snapshot?.id === outputChat && <LiveOutputDialog
        key={outputChat}
        entries={snapshot.entries}
        live={live}
        hasMore={snapshot.hasMore}
        connected={connected}
        onClose={closeOutput}
      />}
      {activeBot && <main className="main" hidden={page !== "bot-settings"}>
        <header>
          <NavLink to={botHref(activeBot.slug)} className="header-icon" title="Back to chat" ariaLabel="Back to chat"><ArrowLeft size={16} /></NavLink>
          <strong>{activeBot.name} settings</strong>
        </header>
        <div className="credentials-page">
          <h1>{activeBot.name} settings</h1>
            {page === "bot-settings" && <>
            <h2>Bot profile</h2>
            {error && <div className="error" role="alert">{error}</div>}
            <form className="credential-form" onSubmit={(event) => void saveBotSettings(event)}>
              <label htmlFor="bot-settings-name">Name</label>
              <input id="bot-settings-name" value={botNameDraft} maxLength={100} onChange={(event) => setBotNameDraft(event.target.value)} />
              <label htmlFor="bot-settings-avatar">Avatar</label>
              <div className="avatar-picker">
                {botAvatarStyle && botAvatarSeed && <BotAvatar bot={{ ...activeBot, avatarStyle: botAvatarStyle, avatarSeed: botAvatarSeed }} />}
                <select id="bot-settings-avatar" value={botAvatarStyle} onChange={(event) => {
                  const style = event.target.value as AvatarStyle | "";
                  setBotAvatarStyle(style);
                  setBotAvatarSeed(style ? crypto.randomUUID() : "");
                }}>
                  <option value="">No avatar</option>
                  <option value="gaze">Gaze</option>
                  <option value="moods">Moods</option>
                  <option value="sprouts">Sprouts</option>
                  <option value="critters">Critters</option>
                </select>
                {botAvatarStyle && <button type="button" className="avatar-roll" aria-label="Roll a new avatar" title="Roll a new avatar" onClick={() => setBotAvatarSeed(crypto.randomUUID())}><Dices size={16} /></button>}
              </div>
              <button type="submit" className="primary" disabled={savingBotSettings || !botNameDraft.trim() ||
                (botNameDraft.trim() === activeBot.name && botAvatarStyle === (activeBot.avatarStyle ?? "") &&
                  (!botAvatarStyle || botAvatarSeed === (activeBot.avatarSeed ?? "")))}>
                {savingBotSettings ? "Saving…" : "Save profile"}
              </button>
            </form>
            <SoulEditor key={`soul-${activeBot.id}`} botId={activeBot.id} />
            <NotificationSettingsSection key={`notify-${activeBot.id}`} botId={activeBot.id} botName={activeBot.name} />
            <ModelSettingsSection key={`model-${activeBot.id}`} scope={String(activeBot.id)} />
            <GitCredentialSection scope={String(activeBot.id)} botName={activeBot.name} />
            </>}
        </div>
      </main>}
      {page === "global-settings" && <main className="main">
        <header>
          <NavLink to={botHref(activeBot?.slug)} className="header-icon" title="Back to chat" ariaLabel="Back to chat"><ArrowLeft size={16} /></NavLink>
          <strong>Global settings</strong>
        </header>
        <div className="credentials-page">
          <h1>Global settings</h1>
          <TimezoneSettingsSection />
          <NotificationSettingsSection botId={null} />
          <ModelSettingsSection scope="0" />
          <GitCredentialSection scope="0" />
          <DevicePairingSection />
        </div>
      </main>}
      {page === "stats" && (!route.botSlug || activeBot?.slug === route.botSlug) && <StatsDashboard
        key={route.botSlug ? `bot-${activeBot?.id ?? route.botSlug}` : "all-bots"}
        bot={route.botSlug && activeBot ? activeBot : undefined}
      />}
      {page === "git" && (!route.botSlug || activeBot?.slug === route.botSlug) && <GitReviewPage
        key={route.botSlug ? `bot-${activeBot?.id ?? route.botSlug}` : "shared"}
        bot={route.botSlug && activeBot ? activeBot : undefined}
      />}
      {page === "apps" && <main className="main apps-main">
        <header>
          <NavLink to={botHref(managerBot?.slug ?? activeBot?.slug)} className="header-icon" title="Back to chat" ariaLabel="Back to chat"><ArrowLeft size={16} /></NavLink>
          <strong>{managerBot ? `${managerBot.name} apps` : "Apps"}</strong>
        </header>
        <div className="apps-page">
          <h1>{managerBot ? `Apps for ${managerBot.name}` : "Application apps"}</h1>
          {pluginError && <div className="error" role="alert">App registry: {pluginError}</div>}
          {!managerApps.length ? <p className="muted">{managerBot ? "No apps registered for this bot." : "No global apps registered."}</p> :
            <div className="apps-list">
              {managerApps.map((item) => <article className="app-card" key={item.id}>
                <div className="app-card-heading">
                  <div>
                    <h2>{item.name}</h2>
                    <span className={`app-status ${item.status}`}>Server {item.status}</span>
                  </div>
                  <button type="button" onClick={() => void restartPlugin(item.id)} disabled={restartingPlugins.has(item.id)}>
                    {restartingPlugins.has(item.id) ? "Restarting…" : "Restart"}
                  </button>
                </div>
                {item.detail && <p className="app-detail">{item.detail}</p>}
                <div className="app-card-links">
                  <NavLink
                    to={routeHref({ page: "plugin", botSlug: route.botSlug, chat: null, plugin: item.id, fileScope: "agent", filePath: null })}
                    className="app-link"
                    onClick={() => { setSelectedPlugin(item.id); setPluginReload((value) => value + 1); }}
                  ><PanelsTopLeft size={14} />Open embedded</NavLink>
                  <a className="app-link" href={`/apps/${encodeURIComponent(item.id)}/`} target="_blank" rel="noreferrer">
                    <ExternalLink size={14} />Open standalone
                  </a>
                </div>
              </article>)}
            </div>}
        </div>
      </main>}
      {page === "routines" && <main className="main routines-main">
        <header>
          <NavLink to={botHref(activeBot?.slug)} className="header-icon" title="Back to chat" ariaLabel="Back to chat"><ArrowLeft size={16} /></NavLink>
          <strong>Routines</strong>
        </header>
        <div className="routines-page">
          <h1>Scheduled routines</h1>
          {routinesError && <div className="error" role="alert">{routinesError}</div>}
          {!routines.length ? <p className="muted">No routines configured.</p> : <div className="routine-list">
            {routines.map((routine) => <article className="routine-card" key={routine.id}>
              <div className="routine-heading">
                <div><strong>{routine.name}</strong><small>{routine.enabled ? "Enabled" : "Disabled"}</small></div>
                <button className="routine-delete" onClick={() => void deleteRoutine(routine.id)}><Trash2 size={14} /> Delete</button>
              </div>
              <dl>
                <dt>Schedule</dt><dd><code>{routine.schedule}</code> · {routine.timezone}</dd>
                <dt>Next run</dt><dd>{routine.nextRunAt ? new Date(routine.nextRunAt).toLocaleString() : "Not scheduled"}</dd>
                <dt>Last run</dt><dd>{routine.lastRunAt ? new Date(routine.lastRunAt).toLocaleString() : "Never"}{routine.lastStatus ? ` · ${routine.lastStatus}` : ""}</dd>
              </dl>
              {routine.lastError && <pre className="routine-error">{routine.lastError}</pre>}
              <pre className="routine-prompt">{routine.prompt}</pre>
            </article>)}
          </div>}
        </div>
      </main>}
      {page === "skills" && <main className="main skills-main">
        <header>
          <NavLink to={botHref(activeBot?.slug)} className="header-icon" title="Back to chat" ariaLabel="Back to chat"><ArrowLeft size={16} /></NavLink>
          <strong>Skills</strong>
        </header>
        <div className="skills-page">
          <div className="skills-heading">
            <div>
              <h1>Agent skills</h1>
              <p>Instructions currently available to {activeBot?.name ?? "this bot"}.</p>
            </div>
            <button type="button" className="header-icon skills-refresh" title="Refresh skills" aria-label="Refresh skills" onClick={() => void loadSkills()} disabled={skillsLoading}>
              <RotateCcw size={16} />
            </button>
          </div>
          {skillsLoading && !skills.length ? <p className="muted">Loading skills…</p> : skillsError ? <div className="error" role="alert">{skillsError}<button type="button" onClick={() => void loadSkills()}>Retry</button></div> :
            !skills.length ? <p className="muted">No skills are currently available.</p> :
              <div className="skills-list">
                {skills.map((skill) => <details className="skill-card" key={skill.name}>
                  <summary className="skill-card-heading">
                    <ChevronRight className="skill-expand-icon" size={16} />
                    <div className="skill-summary">
                      <h2>{skill.name}</h2>
                      <p>{skill.description}</p>
                    </div>
                    <div className="skill-badges">
                      <span className={`skill-source ${skill.source}`}>{skill.source === "bot" ? "Bot skill" : "Built-in"}</span>
                      {skill.disableModelInvocation && <span className="skill-disabled">Model invocation disabled</span>}
                    </div>
                  </summary>
                  {skill.content ? <div className="skill-content">
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>{skill.content}</ReactMarkdown>
                  </div> : <p className="muted">The skill file has no instructions after its frontmatter.</p>}
                </details>)}
              </div>}
        </div>
      </main>}
      {page === "board" && activeBot && activeBot.slug === route.botSlug && <Board key={activeBot.id} bot={activeBot} />}
      {page === "board-status" && activeBot && activeBot.slug === route.botSlug && route.boardStatus && <BoardStatusPage key={`${activeBot.id}-${route.boardStatus}`} bot={activeBot} status={route.boardStatus} />}
      {page === "files" && <FilesBrowser
        scope={fileScope}
        botName={activeBot?.name}
        botId={activeBot?.id}
        botSlug={botSlug ?? undefined}
        tree={fileTree}
        loading={fileTreeLoading}
        error={fileTreeError}
        expanded={expandedDirectories}
        onToggleDirectory={(path) => setExpandedDirectories((current) => {
          const next = new Set(current);
          if (next.has(path)) next.delete(path);
          else next.add(path);
          return next;
        })}
        onOpenFile={previewFile}
        onBackToTree={(directory) => {
          if (directory) {
            setExpandedDirectories((current) => {
              const next = new Set(current);
              let path = "";
              for (const part of directory.split("/")) {
                path = path ? `${path}/${part}` : part;
                next.add(path);
              }
              return next;
            });
          }
          navigate(routeHref({ page: "files", botSlug: route.botSlug, chat: null, plugin: null, fileScope, filePath: null }));
        }}
        onRetry={() => {
          if (route.filePath !== null) void openFileAt(route.filePath);
          else void loadFiles();
        }}
        onDropFiles={(files) => void uploadFiles(files)}
        uploading={uploadCount > 0}
        uploadError={uploadError}
        file={fileContent}
        filePath={fileRequestPath}
        workspacePath={fileTree?.directory ?? null}
        fileLoading={fileContentLoading}
        fileError={fileContentError}
      />}
      {page === "plugin" && <main className="main plugin-main">
        <header>
          {route.botSlug && <NavLink to={botHref(route.botSlug)} className="header-icon" title="Back to chat" ariaLabel="Back to chat"><ArrowLeft size={16} /></NavLink>}
          <strong>{plugin?.name ?? "App"}</strong>
          <span className="plugin-header-actions">
            {plugin?.status === "running" && <a
              className="header-icon"
              href={`/apps/${encodeURIComponent(plugin.id)}/`}
              target="_blank"
              rel="noreferrer"
              title="Open in a new tab"
              aria-label={`Open ${plugin.name} in a new tab`}
            ><ExternalLink size={15} /></a>}
            {plugin?.status === "running" && (plugin.commands?.length ?? 0) > 0 && <button
              ref={pluginActionsTriggerRef}
              type="button"
              className="plugin-actions-trigger"
              aria-label={`Actions for ${plugin.name}`}
              aria-haspopup="menu"
              aria-expanded={pluginActionsOpen}
              disabled={pluginCommandRunning !== null}
              onClick={(event) => {
                if (pluginActionsOpen) {
                  setPluginActionsOpen(false);
                  setPluginActionsPos(null);
                  return;
                }
                const rect = event.currentTarget.getBoundingClientRect();
                setPluginActionsPos({
                  top: rect.bottom + 6,
                  left: Math.max(8, Math.min(rect.right - 180, window.innerWidth - 188)),
                });
                setPluginActionsOpen(true);
              }}
            >
              {pluginCommandRunning ? "Running…" : "Actions"}
              <ChevronDown size={14} />
            </button>}
            {plugin && <button onClick={() => void restartPlugin(plugin.id)} disabled={restartingPlugins.has(plugin.id)}>
              {restartingPlugins.has(plugin.id) ? "Restarting…" : "Restart"}
            </button>}
          </span>
        </header>
        {pluginError && <p className="plugin-error" role="alert">{pluginError}</p>}
        {!plugin ? <p className="plugin-message">This app is no longer registered.</p> : plugin.status !== "running"
          ? <p className="plugin-message">App is {plugin.status}.{plugin.detail ? ` ${plugin.detail}` : ""}</p>
          : <iframe key={`${plugin.id}-${pluginReload}`} title={plugin.name} src={`/apps/${plugin.id}/`} />}
      </main>}
      {pluginActionsOpen && pluginActionsPos && plugin && createPortal(
        <div
          ref={pluginActionsMenuRef}
          className="plugin-actions-menu"
          role="menu"
          tabIndex={-1}
          style={pluginActionsPos}
        >
          {plugin.commands?.map((command) => <button
            key={command.id}
            type="button"
            role="menuitem"
            disabled={pluginCommandRunning !== null}
            onClick={() => {
              setPluginActionsOpen(false);
              setPluginActionsPos(null);
              pluginActionsTriggerRef.current?.focus();
              void runPluginCommand(command.id);
            }}
          >
            {command.name}
          </button>)}
        </div>,
        document.body
      )}
      {newBotOpen && <div className="modal-backdrop">
        <div className="modal" role="dialog" aria-modal="true" aria-labelledby="new-bot-title" ref={newBotMenuRef}>
          <form onSubmit={(event) => void createBot(event)}>
            <div className="modal-heading">
              <div>
                <strong id="new-bot-title">Create a bot</strong>
                <p>A bot gets its own chats, soul, and workspace.</p>
              </div>
              <button type="button" className="modal-close" aria-label="Close" onClick={() => setNewBotOpen(false)}><X size={16} /></button>
            </div>
            <label htmlFor="new-bot-name">Name</label>
            <input
              id="new-bot-name"
              value={newBotName}
              maxLength={100}
              placeholder="Research helper"
              autoFocus
              onChange={(event) => setNewBotName(event.target.value)}
            />
            <label htmlFor="new-bot-slug">Slug <small>optional</small></label>
            <input
              id="new-bot-slug"
              value={newBotSlug}
              maxLength={64}
              placeholder="research-helper"
              onChange={(event) => setNewBotSlug(event.target.value)}
            />
            <label htmlFor="new-bot-avatar">Avatar <small>optional</small></label>
            <div className="avatar-picker">
              {newBotAvatarStyle && newBotAvatarSeed && <img className="bot-avatar bot-avatar-medium" src={`https://api.dicebear.com/11.x/${encodeURIComponent(newBotAvatarStyle)}/svg?seed=${encodeURIComponent(newBotAvatarSeed)}`} alt="" />}
              <select
                id="new-bot-avatar"
                value={newBotAvatarStyle}
                onChange={(event) => {
                  const style = event.target.value as AvatarStyle | "";
                  setNewBotAvatarStyle(style);
                  setNewBotAvatarSeed(style ? crypto.randomUUID() : "");
                }}
              >
                <option value="">No avatar</option>
                <option value="gaze">Gaze</option>
                <option value="moods">Moods</option>
                <option value="sprouts">Sprouts</option>
                <option value="critters">Critters</option>
              </select>
              {newBotAvatarStyle && <button type="button" className="avatar-roll" aria-label="Roll a new avatar" title="Roll a new avatar" onClick={() => setNewBotAvatarSeed(crypto.randomUUID())}><Dices size={16} /></button>}
            </div>
            <div className="modal-actions">
              <button type="button" onClick={() => setNewBotOpen(false)} disabled={creating}>Cancel</button>
              <button type="submit" className="primary" disabled={creating || !newBotName.trim()}>{creating ? "Creating…" : "Create bot"}</button>
            </div>
          </form>
        </div>
      </div>}
    </div>
  );
}

interface GitCredentialMetadata {
  protocol: "http" | "https";
  host: string;
  path: string;
  username: string;
}

function credentialUrl(credential: GitCredentialMetadata): string {
  return `${credential.protocol}://${credential.host}${credential.path ? `/${credential.path}` : ""}`;
}

/**
 * The "notify when a reply is ready" preference. On the global page it sets the application-wide
 * default; on a bot's page it pins that bot on or off, or hands the decision back to the global
 * setting. Only chats the user typed into ever announce a reply.
 */
interface PendingPairRequest {
  id: string;
  pin: string;
  label: string;
  created: number;
  expires: number;
}

function DevicePairingSection() {
  const [requests, setRequests] = useState<PendingPairRequest[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const result = await request<{ requests: PendingPairRequest[] }>("/api/auth/pair-requests");
        if (active) setRequests(result.requests);
      } catch (failure) {
        if (active) setError(failure instanceof Error ? failure.message : "Could not load pairing requests");
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), 2000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  async function decide(id: string, action: "approve" | "reject") {
    setBusy(`${action}-${id}`);
    setError("");
    try {
      await post(`/api/auth/pair-requests/${encodeURIComponent(id)}/${action}`);
      setRequests((current) => current.filter((request) => request.id !== id));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : `Could not ${action} pairing request`);
    } finally {
      setBusy("");
    }
  }

  return <section>
    <h2>Device pairing</h2>
    <p>Approve a device within 90 seconds after it requests another-device pairing.</p>
    {error && <div className="error" role="alert">{error}</div>}
    {!requests.length ? <p className="muted">No pending device requests.</p> : <div className="pair-request-list">
      {requests.map((request) => <article className="pair-request" key={request.id}>
        <div><strong className="pair-request-pin">{request.pin}</strong><span>{request.label}</span></div>
        <div className="pair-request-actions">
          <button type="button" disabled={Boolean(busy)} onClick={() => void decide(request.id, "reject")}>Reject</button>
          <button type="button" className="primary" disabled={Boolean(busy)} onClick={() => void decide(request.id, "approve")}>Approve</button>
        </div>
      </article>)}
    </div>}
  </section>;
}

function TimezoneSettingsSection() {
  const [timezone, setTimezone] = useState("");
  const [source, setSource] = useState<"default" | "environment" | "stored">("default");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const intl = Intl as typeof Intl & { supportedValuesOf?: (key: "timeZone") => string[] };
  const supportedTimezones = ["UTC", ...(intl.supportedValuesOf?.("timeZone") ?? [])];
  const browserTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (browserTimezone && !supportedTimezones.includes(browserTimezone)) supportedTimezones.push(browserTimezone);
  if (timezone && !supportedTimezones.includes(timezone)) supportedTimezones.push(timezone);
  supportedTimezones.sort((left, right) => left.localeCompare(right));

  useEffect(() => {
    let active = true;
    void request<{ timezone: string; source: "default" | "environment" | "stored" }>("/api/timezone-settings")
      .then(async (setting) => {
        if (!active) return;
        if (setting.source === "default") {
          const detected = Intl.DateTimeFormat().resolvedOptions().timeZone;
          if (detected) {
            try {
              const saved = await put<{ timezone: string; source: "stored" }>("/api/timezone-settings", { timezone: detected });
              if (active) { setTimezone(saved.timezone); setSource(saved.source); }
              return;
            } catch (failure) {
              if (active) setError(failure instanceof Error ? failure.message : "Could not detect browser time zone");
            }
          }
        }
        if (active) { setTimezone(setting.timezone); setSource(setting.source); }
      })
      .catch((failure: unknown) => { if (active) setError(failure instanceof Error ? failure.message : "Could not load timezone settings"); });
    return () => { active = false; };
  }, []);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      const result = await put<{ timezone: string; source: "stored" }>("/api/timezone-settings", { timezone });
      setTimezone(result.timezone);
      setSource(result.source);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not save timezone settings");
    } finally {
      setSaving(false);
    }
  }

  return <section>
    <h2>Time zone</h2>
    <p>Used for timestamps and automatically generated chat names.</p>
    {error && <div className="error" role="alert">{error}</div>}
    <form className="credential-form" onSubmit={(event) => void save(event)}>
      <label htmlFor="timezone">IANA time zone</label>
      <select id="timezone" value={timezone} onChange={(event) => setTimezone(event.target.value)}>
        {!timezone && <option value="">Select a time zone</option>}
        {supportedTimezones.map((value) => <option value={value} key={value}>{value}</option>)}
      </select>
      {source === "environment" && <p className="muted">Currently set by TEACUP_TIMEZONE.</p>}
      {source === "stored" && <p className="muted">Detected from your browser or saved in settings.</p>}
      <button className="primary" disabled={saving || !timezone.trim()}>{saving ? "Saving…" : "Save time zone"}</button>
    </form>
  </section>;
}

function NotificationSettingsSection({ botId, botName }: { botId: number | null; botName?: string }) {
  const scope = botId === null ? "0" : String(botId);
  const [value, setValue] = useState<NotifyOnFinish | null>(null);
  const [global, setGlobal] = useState<NotifyOnFinish>("inherit");
  const [permission, setPermission] = useState<NotificationPermission | "unsupported">("unsupported");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    void request<{ settings: { global: NotifyOnFinish; bots: Record<string, NotifyOnFinish> }; effective: NotifyOnFinish }>(`/api/notification-settings?scope=${scope}`)
      .then((result) => {
        if (!active) return;
        setGlobal(result.settings.global);
        setValue(botId === null ? result.settings.global : result.settings.bots[String(botId)] ?? "inherit");
      })
      .catch((failure: unknown) => { if (active) setError(failure instanceof Error ? failure.message : "Could not load notification settings"); });
    setPermission("Notification" in window ? Notification.permission : "unsupported");
    return () => { active = false; };
  }, [scope, botId]);

  async function save(next: NotifyOnFinish) {
    setSaving(true);
    setError("");
    try {
      const result = await request<{ value: NotifyOnFinish }>("/api/notification-settings", {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope, value: next }),
      });
      setValue(result.value);
      if (botId === null) setGlobal(next);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not save notification settings");
    } finally { setSaving(false); }
  }

  return <section>
    <h2>Reply notifications</h2>
    <p>
      {botId === null
        ? "The default for every bot: when a bot finishes a reply in a chat you started, your browser shows a notification. Chats a routine runs stay quiet."
        : `Whether ${botName ?? "this bot"} shows browser notifications when it finishes a reply in a chat you started. Routine runs stay quiet.`}
    </p>
    {error && <div className="error" role="alert">{error}</div>}
    {permission === "denied" && <p role="status">Your browser has blocked notifications for Teacup. Allow them in the browser's site settings to use this.</p>}
    {permission === "default" && <p role="status">Your browser will ask for permission to show notifications when a reply finishes in the background.</p>}
    {permission === "unsupported" && <p role="status">This browser cannot show notifications.</p>}
    {value === null ? <p className="muted">Loading notification settings…</p> : (
      <form className="credential-form">
        <label htmlFor={`notify-${scope}`}>Notify when a reply is ready</label>
        <select
          id={`notify-${scope}`}
          value={value}
          disabled={saving}
          onChange={(event) => void save(event.target.value as NotifyOnFinish)}
        >
          {botId === null ? <>
            <option value="inherit">On (default)</option>
            <option value="off">Off</option>
          </> : <>
            <option value="inherit">Use global setting ({global === "off" ? "off" : "on"})</option>
            <option value="on">On</option>
            <option value="off">Off</option>
          </>}
        </select>
      </form>
    )}
  </section>;
}

function ModelSettingsSection({ scope }: { scope: string }) {
  const [settings, setSettings] = useState<ModelSettings | null>(null);
  const [effective, setEffective] = useState<EffectiveModelSettings | null>(null);
  const [models, setModels] = useState<string[] | null>(null);
  const [discoveryError, setDiscoveryError] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let active = true;
    let polling = false;
    void request<{ settings: ModelSettings; effective: EffectiveModelSettings }>(`/api/model-settings?scope=${scope}`)
      .then((result) => { if (active) { setSettings(result.settings); setEffective(result.effective); } })
      .catch((failure: unknown) => { if (active) setError(failure instanceof Error ? failure.message : "Could not load model settings"); });
    const poll = async () => {
      if (polling) return;
      polling = true;
      try {
        const result = await request<{ models: string[] }>("/api/models");
        if (active) { setModels(result.models); setDiscoveryError(""); }
      } catch (failure) {
        if (active) { setModels(null); setDiscoveryError(failure instanceof Error ? failure.message : "Could not discover models"); }
      } finally { polling = false; }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 30000);
    return () => { active = false; window.clearInterval(timer); };
  }, [scope]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!settings) return;
    setSaving(true);
    setError("");
    try {
      const result = await request<{ settings: ModelSettings; effective: EffectiveModelSettings }>("/api/model-settings", {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope, settings }),
      });
      setSettings(result.settings);
      setEffective(result.effective);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not save model settings");
    } finally { setSaving(false); }
  }

  return <section>
    <h2>Model</h2>
    <p>Leave fields blank to use {scope === "0" ? "the environment defaults" : "global settings"}.</p>
    {error && <div className="error" role="alert">{error}</div>}
    {discoveryError && <p role="status">{discoveryError}</p>}
    {!settings ? <p>{error ? "Model settings could not be loaded." : "Loading model settings…"}</p> :
      <form className="credential-form" onSubmit={(event) => void save(event)}>
        <label htmlFor={`model-${scope}`}>Model</label>
        {models ? <select id={`model-${scope}`} value={settings.model ?? ""} onChange={(event) => setSettings({ ...settings, model: event.target.value || null })}>
          <option value="">Use default</option>
          {settings.model && !models.includes(settings.model) && <option value={settings.model}>{settings.model} (not advertised)</option>}
          {models.map((model) => <option value={model} key={model}>{model}</option>)}
        </select> : <input id={`model-${scope}`} value={settings.model ?? ""} maxLength={512} placeholder="Use default" onChange={(event) => setSettings({ ...settings, model: event.target.value || null })} />}
        <label htmlFor={`context-${scope}`}>Context window (tokens)</label>
        <input id={`context-${scope}`} type="number" min="1" step="1" placeholder={String(effective?.contextWindow ?? "")} value={settings.contextWindow ?? ""} onChange={(event) => setSettings({ ...settings, contextWindow: event.target.value === "" ? null : Number(event.target.value) })} />
        <p className="muted">Use the context limit configured on your LLM server, not just the model's advertised maximum.</p>
        <label htmlFor={`tokens-${scope}`}>Max output tokens</label>
        <input id={`tokens-${scope}`} type="number" min="1" step="1" placeholder={String(effective?.maxTokens ?? "")} value={settings.maxTokens ?? ""} onChange={(event) => setSettings({ ...settings, maxTokens: event.target.value === "" ? null : Number(event.target.value) })} />
        <label htmlFor={`thinking-${scope}`}>Thinking level</label>
        <select id={`thinking-${scope}`} value={settings.thinkingLevel ?? ""} onChange={(event) => setSettings({ ...settings, thinkingLevel: event.target.value as ModelSettings["thinkingLevel"] || null })}>
          <option value="">{scope === "0" ? "Off (default)" : `Use global setting (${effective?.thinkingLevel ?? "off"})`}</option>
          <option value="off">Off</option>
          <option value="minimal">Minimal</option>
          <option value="low">Low</option>
          <option value="medium">Medium</option>
          <option value="high">High</option>
          <option value="xhigh">Extra high</option>
          <option value="max">Maximum</option>
        </select>
        <label htmlFor={`compaction-${scope}`}>Context compaction</label>
        <select id={`compaction-${scope}`} value={settings.compactionPreset ?? ""} onChange={(event) => setSettings({ ...settings, compactionPreset: event.target.value as ModelSettings["compactionPreset"] || null })}>
          <option value="">Use {scope === "0" ? "balanced (default)" : `global setting (${effective?.compactionPreset ?? "balanced"})`}</option>
          <option value="lean">Lean context</option>
          <option value="balanced">Balanced</option>
          <option value="preserve">Preserve detail</option>
        </select>
        <p className="muted">
          Automatic compaction stays enabled. {effective && <>
            Reserves {effective.compaction.reserveTokens.toLocaleString()} tokens, keeps about{" "}
            {effective.compaction.keepRecentTokens.toLocaleString()} recent tokens, and starts background compaction{" "}
            {effective.compaction.backgroundTokens.toLocaleString()} tokens before the blocking threshold.{" "}
            Summaries can use up to {Math.min(Math.floor(0.8 * effective.compaction.reserveTokens), effective.maxTokens).toLocaleString()} output tokens, including any thinking tokens.
          </>}
        </p>
        <label htmlFor={`code-mode-${scope}`}>Code mode</label>
        <select id={`code-mode-${scope}`} value={settings.codeModeEnabled === null ? "" : String(settings.codeModeEnabled)} onChange={(event) => setSettings({
          ...settings,
          codeModeEnabled: event.target.value === "" ? null : event.target.value === "true",
        })}>
          {scope === "0" ? <>
            <option value="">On (default)</option>
            <option value="true">On</option>
            <option value="false">Off</option>
          </> : <>
            <option value="">Use global setting ({effective?.codeModeEnabled ? "on" : "off"})</option>
            <option value="true">On</option>
            <option value="false">Off</option>
          </>}
        </select>
        <p className="muted">Lets the model run sandboxed JavaScript to call its tools. Scripts can use enabled tools, including bash.</p>
        <button className="primary" disabled={saving}>{saving ? "Saving…" : "Save model settings"}</button>
      </form>}
    {scope !== "0" && <ProfileSettings botId={scope} models={models} />}
  </section>;
}

function ProfileSettings({ botId, models }: { botId: string; models: string[] | null }) {
  const [profiles, setProfiles] = useState<BoardProfile[] | null>(null);
  const [draft, setDraft] = useState<{ id: string | null; name: string; model: string; thinkingLevel: string }>({ id: null, name: "", model: "", thinkingLevel: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const query = `?bot=${encodeURIComponent(botId)}`;

  useEffect(() => {
    let active = true;
    void boardRequest<{ profiles: BoardProfile[] }>(`/api/board/profiles?bot=${encodeURIComponent(botId)}`)
      .then((result) => { if (active) setProfiles(result.profiles); })
      .catch((failure: unknown) => { if (active) setError(failure instanceof Error ? failure.message : "Could not load profiles"); });
    return () => { active = false; };
  }, [botId]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const url = draft.id ? `/api/board/profiles/${encodeURIComponent(draft.id)}${query}` : `/api/board/profiles${query}`;
      const profile = await boardRequest<BoardProfile>(url, draft.id ? "PUT" : "POST", {
        name: draft.name, model: draft.model.trim() || null, thinkingLevel: draft.thinkingLevel || null,
      });
      setProfiles((current) => [...(current ?? []).filter((item) => item.id !== profile.id), profile].sort((a, b) => a.name.localeCompare(b.name)));
      setDraft({ id: null, name: "", model: "", thinkingLevel: "" });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not save profile");
    } finally { setBusy(false); }
  }

  async function remove(profile: BoardProfile) {
    if (!window.confirm(`Delete profile "${profile.name}"? Chats, tasks, and the queue using it will inherit their defaults.`)) return;
    setBusy(true);
    setError("");
    try {
      await boardRequest(`/api/board/profiles/${encodeURIComponent(profile.id)}${query}`, "DELETE");
      setProfiles((current) => current?.filter((item) => item.id !== profile.id) ?? null);
      if (draft.id === profile.id) setDraft({ id: null, name: "", model: "", thinkingLevel: "" });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not delete profile");
    } finally { setBusy(false); }
  }

  return <section>
    <h2>Model profiles</h2>
    <p>Use profiles for chats and queued tasks. Blank fields use the bot defaults. Changes apply to subsequent chat messages or when a task next starts or resumes.</p>
    {error && <div className="error" role="alert">{error}</div>}
    {profiles === null ? <p>{error ? "Profiles could not be loaded." : "Loading profiles…"}</p> : <>
      {profiles.length === 0 ? <p>No model profiles yet.</p> :
        <ul className="routine-list profile-list" aria-label="Model profiles">
          {profiles.map((profile) => <li className="routine-card credential-row" key={profile.id}>
            <div className="profile-details">
              <strong>{profile.name}</strong>
              <small>Model: {profile.model ?? "Bot default"}</small>
              <small>Thinking: {profile.thinkingLevel ?? "Bot default"}</small>
            </div>
            <div className="credential-actions">
              <button type="button" aria-label={`Edit ${profile.name}`} disabled={busy} onClick={() => setDraft({ id: profile.id, name: profile.name, model: profile.model ?? "", thinkingLevel: profile.thinkingLevel ?? "" })}>Edit</button>
              <button type="button" className="routine-delete" aria-label={`Delete ${profile.name}`} disabled={busy} onClick={() => void remove(profile)}><Trash2 size={14} /> Delete</button>
            </div>
          </li>)}
        </ul>}
      <h3 className="profile-form-heading">{draft.id ? "Edit model profile" : "Create model profile"}</h3>
      <form className="credential-form" onSubmit={(event) => void save(event)}>
        <label htmlFor="profile-name">Profile name</label>
        <input id="profile-name" required maxLength={100} disabled={busy} value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
        <label htmlFor="profile-model">Profile model</label>
        {models ? <select id="profile-model" disabled={busy} value={draft.model} onChange={(event) => setDraft({ ...draft, model: event.target.value })}>
          <option value="">Use bot default</option>
          {draft.model && !models.includes(draft.model) && <option value={draft.model}>{draft.model} (not advertised)</option>}
          {models.map((model) => <option key={model} value={model}>{model}</option>)}
        </select> : <input id="profile-model" disabled={busy} maxLength={512} placeholder="Use bot default" value={draft.model} onChange={(event) => setDraft({ ...draft, model: event.target.value })} />}
        <label htmlFor="profile-thinking">Profile thinking</label>
        <select id="profile-thinking" disabled={busy} value={draft.thinkingLevel} onChange={(event) => setDraft({ ...draft, thinkingLevel: event.target.value })}>
          <option value="">Use bot default</option>
          {["off", "minimal", "low", "medium", "high", "xhigh", "max"].map((level) => <option key={level} value={level}>{level}</option>)}
        </select>
        <div className="board-actions"><button type="submit" className="primary" disabled={busy || !draft.name.trim()}>{draft.id ? "Save model profile" : "Create profile"}</button>
          {draft.id && <button type="button" disabled={busy} onClick={() => setDraft({ id: null, name: "", model: "", thinkingLevel: "" })}>Cancel edit</button>}</div>
      </form>
    </>}
  </section>;
}

function GitCredentialSection({ scope, botName }: { scope: string; botName?: string }) {
  return <section>
    <h2>Git credentials</h2>
    <p>{botName ? `These credentials apply to ${botName} and take precedence over global credentials.` : "These credentials apply to all bots."} Git commands in bot chats use them automatically.</p>
    <p>Credentials are stored in plaintext. All bots and apps share access to the store. HTTP sends credentials unencrypted; the browser connection also needs HTTPS to protect credentials in transit.</p>
    <GitCredentialScope key={scope} scope={scope} />
  </section>;
}

function GitCredentialScope({ scope }: { scope: string }) {
  const [credentials, setCredentials] = useState<GitCredentialMetadata[]>([]);
  const [url, setUrl] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    const result = await request<{ credentials: GitCredentialMetadata[] }>(`/api/git-credentials?scope=${scope}`);
    setCredentials(result.credentials);
  }, [scope]);
  useEffect(() => {
    let active = true;
    void request<{ credentials: GitCredentialMetadata[] }>(`/api/git-credentials?scope=${scope}`)
      .then((result) => { if (active) { setCredentials(result.credentials); setLoaded(true); } })
      .catch((failure: unknown) => { if (active) setError(failure instanceof Error ? failure.message : "Could not load credentials"); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [scope]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await request("/api/git-credentials", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope, url, username, password }),
      });
      setPassword("");
      setUrl("");
      setUsername("");
      await load();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not save credentials");
    } finally { setBusy(false); }
  }

  async function remove(credential: GitCredentialMetadata) {
    const target = credentialUrl(credential);
    if (!window.confirm(`Remove the credential for ${target}?`)) return;
    setBusy(true);
    setError("");
    try {
      await request("/api/git-credentials", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope, url: target }),
      });
      await load();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not remove credential");
    } finally { setBusy(false); }
  }

  return <>
    {error && <div className="error" role="alert">{error}</div>}
    <h2>Saved credentials</h2>
    {loading ? <p>Loading credentials…</p> : !loaded ? <button type="button" onClick={() => {
      setLoading(true);
      setError("");
      void load().then(() => setLoaded(true)).catch((failure: unknown) => setError(failure instanceof Error ? failure.message : "Could not load credentials")).finally(() => setLoading(false));
    }}>Retry</button> : credentials.length === 0 ? <p>No credentials in this scope.</p> :
      <div className="routine-list">{credentials.map((credential) => {
        const target = credentialUrl(credential);
        return <article className="routine-card credential-row" key={target}>
          <div><strong>{target}</strong><small>Username: {credential.username}</small></div>
          <div className="credential-actions">
            <button type="button" disabled={busy} onClick={() => { setUrl(target); setUsername(credential.username); setPassword(""); }}>Replace</button>
            <button type="button" className="routine-delete" disabled={busy} onClick={() => void remove(credential)}><Trash2 size={14} /> Remove</button>
          </div>
        </article>;
      })}</div>}
    <h2>Add or replace a credential</h2>
    <p>Use a host URL or a group/repository path. Saving the same scope and URL replaces its credential.</p>
    <form className="credential-form" onSubmit={(event) => void save(event)}>
      <label htmlFor="credential-url">HTTP(S) URL</label>
      <input id="credential-url" type="url" required maxLength={8192} placeholder="http://forgejo:3000" value={url} onChange={(event) => setUrl(event.target.value)} />
      <label htmlFor="credential-username">Username</label>
      <input id="credential-username" required maxLength={8192} autoComplete="off" value={username} onChange={(event) => setUsername(event.target.value)} />
      <label htmlFor="credential-password">Password or access token</label>
      <input id="credential-password" type="password" required maxLength={65536} autoComplete="new-password" value={password} onChange={(event) => setPassword(event.target.value)} />
      <button className="primary" disabled={busy || !loaded}>{busy ? "Working…" : "Save credential"}</button>
    </form>
  </>;
}

/** The soul of one bot. Reloading when the selected bot changes keeps the editor honest. */
function SoulEditor({ botId }: { botId: number }) {
  const [content, setContent] = useState("");
  const [saved, setSaved] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const result = await request<{ content: string }>(`/api/soul?bot=${botId}`);
      setContent(result.content);
      setSaved(result.content);
      setLoaded(true);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not load agent soul");
    } finally { setLoading(false); }
  }, [botId]);

  useEffect(() => { void load(); }, [load]);

  async function save(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      const result = await request<{ content: string }>("/api/soul", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content, bot: botId }),
      });
      setSaved(result.content);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not save agent soul");
    } finally { setSaving(false); }
  }

  return <section className="soul-editor">
      <h2>Agent soul</h2>
      <p>Define your agent's personality, values, and preferred behavior in Markdown. This is included in the system prompt for all chats on the next model request.</p>
      {error && <div className="error" role="alert">{error}</div>}
      {loading ? <p className="muted">Loading soul…</p> : !loaded ? <button className="primary" onClick={() => void load()}>Retry</button> :
        <form onSubmit={(event) => void save(event)}>
          <label htmlFor="soul-content">SOUL.md</label>
          <textarea id="soul-content" value={content} maxLength={100000} onChange={(event) => setContent(event.target.value)} spellCheck />
          <div className="soul-actions"><span>{content === saved ? "Saved" : "Unsaved changes"}</span><button className="primary" disabled={saving || content === saved}>{saving ? "Saving…" : "Save soul"}</button></div>
        </form>}
  </section>;
}

/**
 * The workspace file browser. Read-only: it lists what an agent — or the shared workspace — has in
 * its working directory and renders a selected file as plain text. Nothing here can change a file.
 *
 * The server returns the whole walk as one flat list, so the tree is nested once on the way in and
 * expansion is local state. Selecting a file swaps the listing for a preview in place, keeping the
 * tree mounted behind the back button so the user does not lose their place.
 */
function FilesBrowser({ scope, botName, botId, botSlug, tree, loading, error, expanded, onToggleDirectory, onOpenFile, onBackToTree, onRetry, onDropFiles, uploading, uploadError, file, filePath, workspacePath, fileLoading, fileError }: {
  scope: FileScope;
  botName?: string;
  botId?: number;
  /** The bot whose page this is, so the back link stays under it. */
  botSlug?: string;
  tree: FileTree | null;
  loading: boolean;
  error: string;
  expanded: Set<string>;
  onToggleDirectory: (path: string) => void;
  onOpenFile: (path: string) => void;
  onBackToTree: (directory?: string) => void;
  onRetry: () => void;
  /** Uploads the dropped files into the workspace this page shows. */
  onDropFiles: (files: File[]) => void;
  uploading: boolean;
  uploadError: string;
  file: FileContent | null;
  /** The path being previewed, known before its content lands and used for the header. */
  filePath: string | null;
  /** The workspace root, so a copied path is the absolute one an agent would use. */
  workspacePath: string | null;
  fileLoading: boolean;
  fileError: string;
}) {
  const title = scope === "shared" ? "Shared workspace" : `${botName ?? "Agent"} workspace`;
  const nodes = tree ? buildFileTree(tree.entries) : [];
  // The root the listing came from is the only trustworthy absolute base; before the listing lands
  // there is nothing to copy against, so the buttons stay out of the rows.
  const root = tree?.directory ?? (file?.path ? workspacePath : null);
  const absolutePath = (relative: string) => root === null ? relative : joinWorkspacePath(root, relative);
  const previewing = filePath !== null || fileLoading || fileError !== "";
  const previewed = file?.path ?? filePath;
  const browserHref = routeHref({ page: "files", botSlug: botSlug ?? null, chat: null, plugin: null, fileScope: scope, filePath: null });
  const breadcrumbs: PageHeaderBreadcrumb[] = [{
    label: title,
    ...(previewing ? { href: browserHref, onClick: () => onBackToTree("") } : {}),
  }];
  if (previewing && previewed !== null) {
    const parts = previewed.split("/");
    let directory = "";
    for (const part of parts.slice(0, -1)) {
      directory = directory ? `${directory}/${part}` : part;
      const path = directory;
      breadcrumbs.push({
        label: part,
        href: browserHref,
        onClick: () => onBackToTree(path),
      });
    }
    breadcrumbs.push({ label: parts[parts.length - 1] ?? previewed });
  }
  const copyTarget = previewing
    ? previewed === null ? null : absolutePath(previewed)
    : root;
  // Drop handling lives on the page rather than the rows, so a drop anywhere — including on a file
  // or the empty note — uploads into this workspace. The counter keeps the highlight correct when
  // several drag events leave and re-enter the window.
  const [dragDepth, setDragDepth] = useState(0);
  const dragActive = dragDepth > 0;
  const carryingFiles = (event: React.DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes("Files");
  const dropZoneProps = {
    onDragEnter: (event: React.DragEvent) => {
      if (!carryingFiles(event)) return;
      event.preventDefault();
      setDragDepth((depth) => depth + 1);
    },
    onDragOver: (event: React.DragEvent) => {
      if (!carryingFiles(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    },
    onDragLeave: () => setDragDepth((depth) => Math.max(0, depth - 1)),
    onDrop: (event: React.DragEvent) => {
      event.preventDefault();
      setDragDepth(0);
      onDropFiles(Array.from(event.dataTransfer?.files ?? []));
    },
  };
  const renderNodes = (entries: FileTreeNode[], depth: number): React.ReactNode => entries.map((node) => {
    const isDirectory = node.type === "directory";
    const isOpen = expanded.has(node.path);
    return <li key={node.path} className="file-node">
      <div className="file-row" style={{ paddingLeft: 10 + depth * 16 }}>
        {isDirectory ?
          <button type="button" className="file-directory" aria-expanded={isOpen} onClick={() => onToggleDirectory(node.path)}>
            {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            {isOpen ? <FolderOpen size={14} /> : <Folder size={14} />}
            <span>{node.name}</span>
          </button> :
          <button type="button" className="file-link" onClick={() => onOpenFile(node.path)}>
            <FileIcon size={14} />
            <span>{node.name}</span>
            <small>{formatSize(node.size)}</small>
          </button>}
        {/* The path copied is the absolute one the agent sees, not the relative path this tree is
            built from — the listing already says which workspace it is in. */}
        {root !== null && <CopyPathButton path={absolutePath(node.path)} label="Copy path" />}
      </div>
      {isDirectory && isOpen && (node.children.length
        ? <ul className="file-children">{renderNodes(node.children, depth + 1)}</ul>
        : <div className="file-empty-directory" style={{ paddingLeft: 26 + depth * 16 }}>Empty</div>)}
    </li>;
  });

  return <main className={`main files-main${dragActive ? " files-drop-active" : ""}`} {...dropZoneProps}>
    <PageHeader
      leading={previewing
        ? <NavLink to={browserHref} className="header-icon" title="Back to folder" ariaLabel="Back to folder"><ArrowUp size={16} /></NavLink>
        : <NavLink to={botHref(botSlug)} className="header-icon" title="Back to chat" ariaLabel="Back to chat"><ArrowLeft size={16} /></NavLink>}
      breadcrumbs={breadcrumbs}
      summary={file ? `${formatSize(file.size)} · modified ${new Date(file.modifiedAt).toLocaleString()}` : undefined}
      actions={<>
        <button type="button" className="page-header-action" title="Refresh files" aria-label="Refresh files"
          onClick={onRetry} disabled={loading || fileLoading}><RotateCcw size={15} /><span>Refresh</span></button>
        {copyTarget !== null && <CopyPathButton path={copyTarget} label={previewing ? "Copy file path" : "Copy workspace path"} />}
      </>}
    />
    <div className={`files-page${previewing ? " files-page-preview" : ""}`}>
      {previewing ? <FilePreview file={file} filePath={previewed ?? ""} scope={scope} botId={botId} loading={fileLoading} error={fileError} /> : <>
        {error && <div className="error" role="alert">{error}</div>}
        {uploadError && <div className="error" role="alert">{uploadError}</div>}
        {uploading && <p className="muted" role="status">Uploading…</p>}
        {loading ? <p className="muted">Loading files…</p> : !tree ? <button className="primary" onClick={onRetry}>Retry</button> :
          tree.entries.length ? <>
            <ul className="file-tree">{renderNodes(nodes, 0)}</ul>
            {tree.truncated && <p className="muted">This listing stopped early; the workspace is larger than the browser will walk.</p>}
          </> : <p className="muted">This workspace is empty. Drop files or folders here to upload them.</p>}
      </>}
      {dragActive && <div className="file-drop-overlay"><FolderOpen size={22} /><span>Drop to upload into this workspace</span></div>}
    </div>
  </main>;
}

/** A file rendered as an image, Markdown, or plain text. Nothing is editable here. */
function FilePreview({ file, filePath, scope, botId, loading, error }: {
  file: FileContent | null;
  filePath: string;
  scope: FileScope;
  botId?: number;
  loading: boolean;
  error: string;
}) {
  const image = isFileImage(filePath);
  const markdown = /\.md$/i.test(filePath);
  const markdownContent = file && markdown && <div className="file-markdown">
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={{
      img: ({ node: _node, src, alt }) => <WorkspaceImage
        src={src ? markdownImageUrl(src, filePath, scope, botId) : undefined}
        alt={alt ?? ""}
      />,
    }}>{file.content}</ReactMarkdown>
  </div>;
  return <>
    {error && <div className="error" role="alert">{error}</div>}
    {loading ? <p className="muted">Loading file…</p> : image ?
      <div className="file-image-preview"><WorkspaceImage src={fileImageUrl(filePath, scope, botId)} alt={filePath.split("/").pop() ?? "Image"} /></div> :
      file && markdown ? markdownContent : file && <pre className="file-preview">{file.content}</pre>}
    {file?.truncated && <p className="muted">Only the first {formatSize(file.size)} of this file is shown.</p>}
  </>;
}

type OutputPart = { type: "thinking" | "text"; content: string };

export function LiveOutputButton({ busy, expanded, onClick }: { busy: boolean; expanded: boolean; onClick: () => void }) {
  if (!busy) return null;
  return <button type="button" className="header-icon live-output-button" title="Agent is working - view live model output" aria-label="Agent is working; view live model output" aria-haspopup="dialog" aria-expanded={expanded} onClick={onClick}>
    <span className="live-output-dots" aria-hidden="true"><span /><span /><span /></span>
  </button>;
}

function outputParts(content: unknown): OutputPart[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((part: unknown): OutputPart[] => {
    const item = record(part);
    if (item.type === "thinking" && typeof item.thinking === "string" && item.thinking && item.redacted !== true) {
      return [{ type: "thinking", content: item.thinking }];
    }
    if (item.type === "text" && typeof item.text === "string" && item.text) {
      return [{ type: "text", content: item.text }];
    }
    return [];
  });
}

export function LiveOutputContent({ entries, first, partial, busy, generating, hasMore }: {
  entries: readonly EntryRecord[];
  first: number | undefined;
  partial: unknown;
  busy: boolean;
  generating: boolean;
  hasMore: boolean;
}) {
  const rounds: OutputPart[][] = [];
  if (first !== undefined) {
    for (const entry of entries) {
      if (entry.id < first || entry.kind === "pi.compaction") continue;
      for (const message of entry.model ?? []) {
        if (message.role !== "assistant") continue;
        const parts = outputParts(message.content);
        if (parts.length) rounds.push(parts);
      }
    }
  }
  const current = outputParts(record(partial).content);
  if (current.length) rounds.push(current);
  const missingEarlier = hasMore && first !== undefined && (entries.length === 0 || entries[0].id > first);
  return <>
    {missingEarlier && <p className="live-output-note">Earlier output from this run is not loaded.</p>}
    {first === undefined && busy && <p className="live-output-note">Earlier output from this run is unavailable.</p>}
    {rounds.map((parts, index) => <section className="live-output-round" key={index}>
      <h3>Generation {index + 1}</h3>
      {parts.map((part, partIndex) => <div className="live-output-part" key={partIndex}>
        <strong>{part.type === "thinking" ? "Thinking" : "Response"}</strong>
        <pre>{part.content}</pre>
      </div>)}
    </section>)}
    {!rounds.length && <p className="live-output-note">{busy ? "No output received yet." : "No output was available for this run."}</p>}
    {rounds.length > 0 && generating && !current.length && <p className="live-output-note">No output received yet for the current generation.</p>}
  </>;
}

function LiveOutputDialog({ entries, live, hasMore, connected, onClose }: {
  entries: readonly EntryRecord[];
  live: Record<string, unknown>;
  hasMore: boolean;
  connected: boolean;
  onClose: () => void;
}) {
  const busy = live.run !== undefined;
  const run = record(live.run);
  const first = useRef<number | undefined>(undefined);
  if (busy) first.current = typeof run.first === "number" ? run.first : undefined;
  const generation = record(live.generation);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const outputRef = useRef<HTMLDivElement | null>(null);
  const follow = useRef(true);

  useEffect(() => {
    const previous = document.activeElement;
    dialogRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      } else if (event.key === "Tab") {
        const elements = dialogRef.current?.querySelectorAll<HTMLElement>("button, [tabindex='0']");
        if (!elements?.length) return;
        const firstElement = elements[0];
        const lastElement = elements[elements.length - 1];
        if (event.shiftKey && document.activeElement === firstElement) {
          event.preventDefault();
          lastElement.focus();
        } else if (!event.shiftKey && document.activeElement === lastElement) {
          event.preventDefault();
          firstElement.focus();
        }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, [onClose]);

  useLayoutEffect(() => {
    const output = outputRef.current;
    if (output && follow.current) output.scrollTop = output.scrollHeight;
  }, [entries, live]);

  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="modal live-output-dialog" role="dialog" aria-modal="true" aria-labelledby="live-output-title" ref={dialogRef}>
      <div className="modal-heading">
        <div><strong id="live-output-title">Live model output</strong><p>{!connected ? "Reconnecting; output may be out of date." : busy ? "Updates as output is received." : "Run finished."}</p></div>
        <button type="button" className="modal-close" aria-label="Close live model output" onClick={onClose}><X size={16} /></button>
      </div>
      <div className="live-output-scroll" ref={outputRef} tabIndex={0} onScroll={(event) => {
        const element = event.currentTarget;
        follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 40;
      }}>
        <LiveOutputContent entries={entries} first={first.current} partial={generation.message} busy={busy} generating={live.generation !== undefined} hasMore={hasMore} />
      </div>
    </div>
  </div>;
}

/**
 * The chat transcript. By default it stays quiet: each agent turn shows only its newest assistant
 * text, with a small "N steps" link next to the bot name that expands the turn's full history —
 * every intermediate text and tool call — for debugging. The link only appears when there is more
 * to the turn than what is shown.
 */
export function Thread({ entries, busy, partial, bot }: { entries: EntryRecord[]; busy: boolean; partial: string; bot?: BotSummary }) {
  const blocks: Array<
    | { type: "entry"; key: string; node: React.ReactNode }
    | { type: "turn"; key: string; texts: string[]; calls: TurnBlock["calls"]; results: TurnBlock["results"]; stats: TurnStats }
  > = [];
  let turn: Extract<typeof blocks[number], { type: "turn" }> | null = null;
  const closeTurn = () => { if (turn) { blocks.push(turn); turn = null; } };
  for (const entry of entries) {
    if (entry.kind === "pi.compaction") {
      closeTurn();
      blocks.push({ type: "entry", key: `entry-${entry.id}`, node: <div className="compaction-marker">Conversation compacted</div> });
      continue;
    }
    const messages = entry.model ?? [];
    const userMessages = messages.filter((message) => message.role === "user");
    const assistantMessages = messages.filter((message) => message.role === "assistant");
    const toolResults = messages.filter((message) => message.role === "toolResult");
    // Each tool call is paired with its result; a call without one is still a step worth showing.
    const calls = assistantMessages.flatMap((message) => message.content.filter((part) => part.type === "toolCall"))
      .map((part) => ({ id: String(part.id ?? ""), name: String(part.name ?? "tool") }));
    if (userMessages.length) {
      // A user message closes the current agent turn and starts a fresh one.
      closeTurn();
      blocks.push({ type: "entry", key: `entry-${entry.id}`, node: <Entry entry={entry} bot={bot} /> });
      turn = { type: "turn", key: `turn-${entry.id}`, texts: [], calls: [], results: [], stats: emptyTurnStats() };
    } else if (assistantMessages.length || toolResults.length) {
      turn ??= { type: "turn", key: `turn-${entry.id}`, texts: [], calls: [], results: [], stats: emptyTurnStats() };
      for (const message of assistantMessages) {
        const content = text(message.content) || message.errorMessage || "";
        if (content) turn.texts.push(content);
        addAssistantStats(turn.stats, message);
      }
      turn.calls.push(...calls);
      for (const message of toolResults) {
        turn.results.push({ callId: typeof message.toolCallId === "string" ? message.toolCallId : "", error: Boolean(message.isError), name: String(message.toolName ?? "tool"), output: text(message.content) });
      }
    } else {
      // System, reset, compaction, and other bookkeeping entries stay visible as recorded.
      closeTurn();
      blocks.push({ type: "entry", key: `entry-${entry.id}`, node: <Entry entry={entry} bot={bot} /> });
    }
  }
  closeTurn();
  const latestTurnKey = [...blocks].reverse().find((block) =>
    block.type === "turn" && (block.texts.length > 0 || block.calls.length > 0 || block.results.length > 0))?.key;

  return <>
    {blocks.map((block) => block.type === "entry" ? <React.Fragment key={block.key}>{block.node}</React.Fragment> :
      <TurnView key={block.key} block={block} bot={bot} collapsedByDefault={block.key !== latestTurnKey} />)}
    {busy && <div className="agent-turn active">
      {partial && <Message role="assistant" content={partial} bot={bot} />}
    </div>}
  </>;
}

export function RunFailure({ failure }: { failure: Record<string, unknown> }) {
  if (typeof failure.reason !== "string") return null;
  const detail = typeof failure.detail === "string" ? failure.detail : "";
  const summaryLimit = detail.includes("Compaction failed: Summarization hit the token limit; the summary is incomplete");
  return <div className="run-failure">
    Run {failure.reason.replaceAll("_", " ")}{detail && `: ${detail}`}
    {summaryLimit && <p>The summary exceeded its output budget. Increase Max output tokens within your LLM server's limits, or lower the thinking level, then resend your message. A new chat may be necessary if summarization still fails.</p>}
  </div>;
}

function Entry({ entry, bot }: { entry: EntryRecord; bot?: BotSummary }) {
  return <>{entry.model?.map((message, index) => {
    if (message.role === "user") return <Message key={index} role="user" content={text(message.content)} images={typeof message.content === "string" ? [] : message.content.filter((part) => part.type === "image")} />;
    if (message.role === "assistant") {
      const calls = message.content.filter((part) => part.type === "toolCall");
      const content = text(message.content) || message.errorMessage || "";
      return <div key={index}>{content && <Message role="assistant" content={content} bot={bot} />}{calls.map((call) => <details className="tool-result" key={call.id}><summary>Tool call: {call.name}</summary><pre>{JSON.stringify(call.arguments, null, 2)}</pre></details>)}</div>;
    }
    if (message.role === "toolResult") return <details className="tool-result" key={index}><summary>{message.isError ? "Failed" : "Completed"}: {message.toolName}</summary><pre>{text(message.content)}</pre></details>;
    return null;
  })}</>;
}

/** The transcript shape of one agent turn, as grouped by Thread. */
type TurnBlock = {
  type: "turn";
  key: string;
  /** Every assistant text of the turn, in order; the newest is shown by default. */
  texts: string[];
  /** The tool calls the turn made, in order. */
  calls: Array<{ id: string; name: string }>;
  /** The tool results, in order, paired to calls by call id where possible. */
  results: Array<{ callId: string; error: boolean; name: string; output: string }>;
  stats: TurnStats;
};

type TurnStats = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  totalTokens: number;
  cost: number;
  durationMs: number;
  responses: number;
};

function emptyTurnStats(): TurnStats {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, cost: 0, durationMs: 0, responses: 0 };
}

function numberValue(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function addAssistantStats(stats: TurnStats, message: unknown): void {
  if (!message || typeof message !== "object") return;
  const messageRecord = message as Record<string, unknown>;
  const usage = messageRecord.usage && typeof messageRecord.usage === "object" ? messageRecord.usage as Record<string, unknown> : null;
  if (!usage) return;
  stats.input += numberValue(usage.input);
  stats.output += numberValue(usage.output);
  stats.cacheRead += numberValue(usage.cacheRead);
  stats.cacheWrite += numberValue(usage.cacheWrite);
  stats.reasoning += numberValue(usage.reasoning);
  stats.totalTokens += numberValue(usage.totalTokens);
  const cost = usage.cost && typeof usage.cost === "object" ? usage.cost as Record<string, unknown> : null;
  stats.cost += numberValue(cost?.total);
  stats.durationMs += numberValue(messageRecord.durationMs);
  stats.responses++;
}

function formatCompact(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}m`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 100_000 ? 0 : 1)}k`;
  return String(Math.round(value));
}

function TurnView({ block, bot, collapsedByDefault }: { block: TurnBlock; bot?: BotSummary; collapsedByDefault: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const [turnExpansion, setTurnExpansion] = useState<{ key: string; expanded: boolean } | null>(null);
  const turnExpanded = turnExpansion?.key === block.key ? turnExpansion.expanded : !collapsedByDefault;
  const hiddenTexts = expanded ? block.texts.slice(0, -1) : [];
  const latest = block.texts[block.texts.length - 1];
  // One step per tool result, plus any call that never got one, so a call and its result are never shown twice.
  const steps: Array<{ key: string; error: boolean; name: string; output?: string }> = block.results.map((result, index) => ({
    key: `result-${index}`,
    error: result.error,
    name: result.name,
    output: result.output || undefined,
  }));
  const paired = new Set(block.results.map((result) => result.callId));
  block.calls.filter((call) => !paired.has(call.id)).forEach((call, index) => steps.push({ key: `call-${index}`, error: false, name: call.name }));
  const hidden = steps.length > 0 || hiddenTexts.length > 0;
  const history = expanded && steps.length > 0 ? <div className="turn-history">
    {steps.map((step) => step.output !== undefined
      ? <details className="tool-result" key={step.key}><summary>{step.error ? "Failed" : "Completed"}: {step.name}</summary><pre>{step.output}</pre></details>
      : <div className="turn-step" key={step.key}>Tool call: {step.name}</div>)}
  </div> : null;
  const toggle = hidden ? (
    <button type="button" className="turn-history-toggle" aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
      {expanded ? "Hide history" : steps.length === 1 ? "1 step" : `${steps.length} steps`}
    </button>
  ) : undefined;
  const stats = block.stats;
  const statsAvailable = stats.responses > 0;
  const durationSeconds = stats.durationMs / 1000;
  const tokensPerSecond = durationSeconds > 0 ? stats.output / durationSeconds : null;
  const cacheHit = stats.input + stats.cacheRead > 0 ? stats.cacheRead / (stats.input + stats.cacheRead) : null;
  const statsControl = statsAvailable ? (
    <span className="turn-stats">
      <button type="button" className="turn-stats-button" aria-label="Turn processing statistics">
        <Activity size={13} />
      </button>
      <span className="turn-stats-tooltip" role="tooltip">
        <strong>Processing</strong>
        <span>{formatCompact(stats.totalTokens || stats.input + stats.output + stats.cacheRead + stats.cacheWrite)} total tokens</span>
        <span>{formatCompact(stats.output)} output{stats.reasoning > 0 ? ` (${formatCompact(stats.reasoning)} reasoning)` : ""}</span>
        {tokensPerSecond !== null && <span>{tokensPerSecond.toFixed(1)} tokens/sec output</span>}
        {cacheHit !== null && <span>{Math.round(cacheHit * 100)}% cache read rate</span>}
        {stats.cacheRead > 0 && <span>{formatCompact(stats.cacheRead)} cached input tokens</span>}
        {stats.cacheWrite > 0 && <span>{formatCompact(stats.cacheWrite)} cached write tokens</span>}
        {stats.durationMs > 0 && <span>{durationSeconds < 10 ? `${durationSeconds.toFixed(1)}s` : `${(durationSeconds / 60).toFixed(1)}m`} duration</span>}
        {stats.cost > 0 && <span>${stats.cost.toFixed(stats.cost < 0.01 ? 4 : 3)} estimated cost</span>}
      </span>
    </span>
  ) : undefined;
  const turnAction = statsAvailable || toggle ? <span className="turn-actions">{toggle}{statsControl}</span> : undefined;
  // The history lives inside the message, right below the bot name, so it reads as part of the turn.
  // A turn with nothing to show at all renders no message, not an empty bubble.
  if (!hidden && latest === undefined) return null;
  return <div className="agent-turn">
    {collapsedByDefault && <button type="button" className="turn-collapse-toggle" aria-expanded={turnExpanded}
      onClick={() => setTurnExpansion({ key: block.key, expanded: !turnExpanded })}>
      {turnExpanded ? "Hide earlier reply" : "Show earlier reply"}
    </button>}
    {turnExpanded && <>
      {hiddenTexts.map((content, index) => <Message key={index} role="assistant" content={content} bot={bot} />)}
      <Message role="assistant" content={latest ?? ""} bot={bot} action={turnAction}>{history}</Message>
    </>}
  </div>;
}

function WorkspaceImage({ src, alt }: { src: string | undefined; alt: string }) {
  const [failed, setFailed] = useState(false);
  if (!src || failed) return <span role="img" aria-label={alt || "Image"}>Image unavailable{alt ? `: ${alt}` : ""}</span>;
  return <img src={src} alt={alt} onError={() => setFailed(true)} />;
}

export function BoardCommentBody({ body, images = [], botId }: { body: string; images?: ImageAttachment[]; botId: number }) {
  return <div className="board-comment-body">{body && <ReactMarkdown remarkPlugins={[remarkGfm]} components={{
    img: ({ node: _node, src, alt }) => <WorkspaceImage
      src={src ? markdownImageUrl(src, "comment.md", "agent", botId) : undefined}
      alt={alt ?? ""}
    />,
  }}>{body}</ReactMarkdown>}{images.length > 0 && <div className="board-comment-attachments">{images.map((image, index) =>
    <img key={index} src={`data:${image.mimeType};base64,${image.data}`} alt={`Attached image ${index + 1}`} />)}</div>}</div>;
}

export function Message({ role, content, images = [], bot, action, children }: { role: "user" | "assistant"; content: string; images?: ImageAttachment[]; bot?: BotSummary; action?: React.ReactNode; children?: React.ReactNode }) {
  return <article className={`message ${role}`}><div className="avatar">{role === "user" ? <UserRound size={15} /> : <AssistantAvatar bot={bot} />}</div><div className="message-body"><div className="message-label">{role === "user" ? "You" : bot?.name ?? "Teacup"}{action}</div>{children}{content && <div className="message-content">{role === "assistant" ? <ReactMarkdown remarkPlugins={[remarkGfm]} components={{
    img: ({ node: _node, src, alt, ...props }) => {
      if (!src || /^(?:[a-z][a-z\d+.-]*:|\/|#|\?)/i.test(src)) return <img src={src} alt={alt} {...props} />;
      let imageUrl: string | undefined;
      try {
        if (bot) imageUrl = `/api/files/image?${new URLSearchParams({ bot: String(bot.id), path: decodeURIComponent(src) })}`;
      } catch {
        imageUrl = undefined;
      }
      return <WorkspaceImage key={imageUrl ?? src} src={imageUrl} alt={alt ?? ""} />;
    },
  }}>{content}</ReactMarkdown> : content}</div>}{images.length > 0 && <div className="message-images">{images.map((image, index) => <img key={index} src={`data:${image.mimeType};base64,${image.data}`} alt={`Attached image ${index + 1}`} />)}</div>}</div></article>;
}
