import type { ConversationView, EntryRecord } from "@earendil-works/pi-durable";

export const MAX_IMAGES = 4;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"] as const;

export interface ImageAttachment {
  type: "image";
  mimeType: string;
  data: string;
}

export interface ChatSummary {
  id: number;
  createdAt: string | null;
  title: string | null;
  isRoutine: boolean;
}

export type ServerEvent =
  | { type: "sessions"; ids: ChatSummary[] }
  | { type: "startup-failure"; failure: string | null }
  | { type: "view"; id: number; view: ConversationView }
  | { type: "error"; message: string };

export interface HistoryPage {
  entries: EntryRecord[];
  hasMore: boolean;
}

export interface PluginStatus {
  id: string;
  name: string;
  status: "starting" | "running" | "stopped" | "failed";
  detail?: string;
}

export interface Routine {
  id: string;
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
