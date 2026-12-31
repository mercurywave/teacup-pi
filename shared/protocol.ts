import type { ConversationView, EntryRecord } from "@earendil-works/pi-durable";

export const MAX_IMAGES = 4;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"] as const;

export interface ImageAttachment {
  type: "image";
  mimeType: string;
  data: string;
}

export interface Bot {
  id: number;
  slug: string;
  name: string;
  createdAt: string;
  avatarStyle?: "gaze" | "moods" | "sprouts" | "critters" | null;
  avatarSeed?: string | null;
}

export interface BotSummary extends Bot {
  chatCount: number;
  routineCount: number;
  pinnedChats: ChatSummary[];
}

export interface BotList {
  bots: BotSummary[];
  /** The bot the server treats as active when a request does not name one. */
  activeBotId: number;
}

export interface ModelSettings {
  model: string | null;
  contextWindow: number | null;
  maxTokens: number | null;
  thinkingLevel: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | null;
  compactionPreset: "lean" | "balanced" | "preserve" | null;
  codeModeEnabled: boolean | null;
}

export interface EffectiveModelSettings {
  model: string | null;
  contextWindow: number;
  maxTokens: number;
  thinkingLevel: NonNullable<ModelSettings["thinkingLevel"]>;
  compactionPreset: NonNullable<ModelSettings["compactionPreset"]>;
  codeModeEnabled: boolean;
  compaction: {
    enabled: true;
    reserveTokens: number;
    keepRecentTokens: number;
    backgroundTokens: number;
  };
}

/**
 * Whether a bot finishes a chat the user started in the background with a browser notification.
 * A bot may leave the decision to the global setting (the default), or pin it on or off for itself.
 */
export type NotifyOnFinish = "inherit" | "on" | "off";

export interface ChatSummary {
  id: number;
  botId: number;
  createdAt: string | null;
  title: string | null;
  isRoutine: boolean;
  isPinned: boolean;
}

export type ServerEvent =
  | { type: "bots"; bots: BotList }
  | { type: "sessions"; ids: ChatSummary[]; botId: number }
  | { type: "profiles-changed"; botId: number }
  | { type: "startup-failure"; failure: string | null }
  | { type: "view"; id: number; botId: number; view: ConversationView }
  /**
   * A run in a chat the user started — never a routine — finished and the conversation is idle.
   * The browser decides whether to notify; the body is the bot's final message when it has one.
   */
  | { type: "reply-ready"; id: number; botId: number; body: string }
  | { type: "error"; message: string };

export interface HistoryPage {
  entries: EntryRecord[];
  hasMore: boolean;
}

export type StatsRange = "7d" | "30d" | "90d";

export interface LlmStatsMetrics {
  responses: number;
  responsesWithUsage: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  cost: number;
  providerReportedCost: number;
  catalogEstimatedCost: number;
  costResponses: number;
  providerCostResponses: number;
  estimatedCostResponses: number;
  durationMs: number;
  timedResponses: number;
  toolCalls: number;
  toolErrors: number;
}

export interface StatsTotals extends LlmStatsMetrics {
  conversations: number;
}

export interface BotStats extends StatsTotals {
  botId: number;
  botName: string;
  botSlug: string;
}

export interface ModelStats extends StatsTotals {
  provider: string;
  model: string;
  api: string;
}

export interface DailyStats extends LlmStatsMetrics {
  date: string;
}

export interface StatsPeriod {
  totals: StatsTotals;
  bots: BotStats[];
  models: ModelStats[];
  daily: DailyStats[];
}

export interface StatsSnapshot {
  generatedAt: string;
  periods: Record<StatsRange, StatsPeriod>;
}

export interface PluginStatus {
  id: string;
  name: string;
  status: "starting" | "running" | "stopped" | "failed";
  /** The slug of the bot this app belongs to; absent for an application-level app. */
  bot?: string;
  detail?: string;
  /** Optional named commands registered by the app manifest. */
  commands?: Array<{ id: string; name: string }>;
}

/** One entry in a workspace listing. `path` is relative to the workspace the listing describes. */
export interface FileEntry {
  name: string;
  path: string;
  type: "directory" | "file";
  size: number;
  modifiedAt: string;
}

export interface FileTree {
  /** The workspace this tree describes, as the server sees it. */
  directory: string;
  entries: FileEntry[];
  /** True when the walk stopped early because a listing limit was reached. */
  truncated: boolean;
}

export interface FileContent {
  path: string;
  content: string;
  size: number;
  modifiedAt: string;
  /** True when the file is larger than the preview limit and only its prefix was read. */
  truncated: boolean;
}

export interface GitFileChange {
  path: string;
  status: string;
  kind: "added" | "copied" | "deleted" | "modified" | "renamed" | "conflict" | "untracked";
}

export interface GitRepositoryStatus {
  name: string;
  path: string;
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  files: GitFileChange[];
  error?: string;
}

export interface GitReviewSnapshot {
  generatedAt: string;
  repositories: GitRepositoryStatus[];
  truncated: boolean;
}

export interface Routine {
  id: string;
  botId: number;
  name: string;
  prompt: string;
  schedule: string;
  timezone: string;
  enabled: boolean;
  sourceConversationId: number | null;
  createdAt: string;
  updatedAt: string;
  lastRunAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
  nextRunAt: string | null;
  lastChatId: number | null;
}

export interface BotSkill {
  name: string;
  description: string;
  content: string;
  source: "bot" | "built-in";
  disableModelInvocation: boolean;
}
