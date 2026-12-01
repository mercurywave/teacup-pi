import type { ConversationView, EntryRecord } from "@earendil-works/pi-durable";

export const MAX_IMAGES = 4;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"] as const;

export interface ImageAttachment {
  type: "image";
  mimeType: string;
  data: string;
}

export type ServerEvent =
  | { type: "sessions"; ids: number[] }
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
