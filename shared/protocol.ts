import type { ConversationView, EntryRecord } from "@earendil-works/pi-durable";

export type ServerEvent =
  | { type: "sessions"; ids: number[] }
  | { type: "view"; id: number; view: ConversationView }
  | { type: "error"; message: string };

export interface HistoryPage {
  entries: EntryRecord[];
  hasMore: boolean;
}
