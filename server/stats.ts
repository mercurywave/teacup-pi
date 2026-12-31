import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import type { ConversationRecord, Cursor, EntryRecord, Harness } from "@earendil-works/pi-durable";
import type { Bot } from "./bots.js";
import type { ChatMetadataStore } from "./chat-metadata.js";
import type {
  BotStats,
  DailyStats,
  LlmStatsMetrics,
  ModelStats,
  StatsPeriod,
  StatsRange,
  StatsSnapshot,
  StatsTotals,
} from "../shared/protocol.js";

const RANGES: Array<{ key: StatsRange; days: number }> = [
  { key: "7d", days: 7 },
  { key: "30d", days: 30 },
  { key: "90d", days: 90 },
];

type MutableMetrics = { -readonly [Key in keyof LlmStatsMetrics]: LlmStatsMetrics[Key] };

function emptyMetrics(): MutableMetrics {
  return {
    responses: 0,
    responsesWithUsage: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    cost: 0,
    providerReportedCost: 0,
    catalogEstimatedCost: 0,
    costResponses: 0,
    providerCostResponses: 0,
    estimatedCostResponses: 0,
    durationMs: 0,
    timedResponses: 0,
    toolCalls: 0,
    toolErrors: 0,
  };
}

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function utcDate(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10);
}

function startOfUtcDay(timestamp: number): number {
  const date = new Date(timestamp);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

function addUsage(metrics: MutableMetrics, message: AssistantMessage): void {
  metrics.responses++;
  for (const part of message.content) {
    if (part.type === "toolCall") metrics.toolCalls++;
  }
  if (message.durationMs !== undefined) {
    metrics.durationMs += finite(message.durationMs);
    metrics.timedResponses++;
  }
  if (!message.usage) return;
  metrics.responsesWithUsage++;
  metrics.inputTokens += finite(message.usage.input);
  metrics.outputTokens += finite(message.usage.output);
  metrics.cacheReadTokens += finite(message.usage.cacheRead);
  metrics.cacheWriteTokens += finite(message.usage.cacheWrite);
  metrics.reasoningTokens += finite(message.usage.reasoning);
  metrics.totalTokens += finite(message.usage.totalTokens);
  const cost = finite(message.usage.cost?.total);
  if (message.usage.cost?.totalFromProvider === true) {
    metrics.providerReportedCost += cost;
    metrics.cost += cost;
    metrics.costResponses++;
    metrics.providerCostResponses++;
  } else if (cost > 0) {
    metrics.catalogEstimatedCost += cost;
    metrics.cost += cost;
    metrics.costResponses++;
    metrics.estimatedCostResponses++;
  }
}

type Aggregate = { metrics: MutableMetrics; conversations: Set<number> };

function emptyAggregate(): Aggregate {
  return { metrics: emptyMetrics(), conversations: new Set() };
}

type BotAccumulator = Aggregate & { bot: Bot };
type ModelAccumulator = Aggregate & { provider: string; model: string; api: string };

class PeriodAccumulator {
  readonly totals = emptyAggregate();
  readonly bots = new Map<number, BotAccumulator>();
  readonly models = new Map<string, ModelAccumulator>();
  readonly days = new Map<string, MutableMetrics>();
  readonly start: number;
  readonly end: number;

  constructor(days: number, now: number, bots: Bot[]) {
    this.end = now;
    this.start = startOfUtcDay(now) - (days - 1) * 86_400_000;
    for (const bot of bots) this.bots.set(bot.id, { ...emptyAggregate(), bot });
  }

  includes(timestamp: number): boolean {
    return timestamp >= this.start && timestamp <= this.end;
  }

  addAssistant(botId: number, rootId: number, message: AssistantMessage): void {
    if (!this.includes(message.timestamp)) return;
    const bot = this.bots.get(botId);
    if (!bot) return;
    const modelKey = `${message.provider}\u0000${message.api}\u0000${message.model}`;
    let model = this.models.get(modelKey);
    if (!model) {
      model = {
        ...emptyAggregate(),
        provider: message.provider,
        api: message.api,
        model: message.model,
      };
      this.models.set(modelKey, model);
    }
    const day = this.day(utcDate(message.timestamp));
    for (const aggregate of [this.totals, bot, model]) {
      aggregate.conversations.add(rootId);
      addUsage(aggregate.metrics, message);
    }
    addUsage(day, message);
  }

  addToolError(botId: number, message: ToolResultMessage): void {
    if (!this.includes(message.timestamp)) return;
    const bot = this.bots.get(botId);
    if (!bot || !message.isError) return;
    this.totals.metrics.toolErrors++;
    bot.metrics.toolErrors++;
    this.day(utcDate(message.timestamp)).toolErrors++;
  }

  snapshot(): StatsPeriod {
    const totals = this.totals.metrics;
    return {
      totals: { ...totals, conversations: this.totals.conversations.size },
      bots: [...this.bots.values()]
        .map(({ bot, metrics, conversations }): BotStats => ({
          ...metrics,
          conversations: conversations.size,
          botId: bot.id,
          botName: bot.name,
          botSlug: bot.slug,
        }))
        .sort((a, b) => b.totalTokens - a.totalTokens || b.responses - a.responses),
      models: [...this.models.values()]
        .map(({ provider, model, api, metrics, conversations }): ModelStats => ({
          ...metrics,
          conversations: conversations.size,
          provider,
          model,
          api,
        }))
        .sort((a, b) => b.totalTokens - a.totalTokens || b.responses - a.responses),
      daily: this.daysForRange(),
    };
  }

  private day(date: string): MutableMetrics {
    let day = this.days.get(date);
    if (!day) {
      day = emptyMetrics();
      this.days.set(date, day);
    }
    return day;
  }

  private daysForRange(): DailyStats[] {
    const days: DailyStats[] = [];
    for (let timestamp = this.start; timestamp <= startOfUtcDay(this.end); timestamp += 86_400_000) {
      const date = utcDate(timestamp);
      days.push({ date, ...(this.days.get(date) ?? emptyMetrics()) });
    }
    return days;
  }
}

function rootConversationId(record: ConversationRecord, records: Map<number, ConversationRecord>): number {
  let current = record;
  const seen = new Set<number>([Number(record.id)]);
  for (;;) {
    const parentId = current.parent?.conversationId ?? current.owner?.conversationId;
    if (parentId === undefined || seen.has(Number(parentId))) return Number(current.id);
    const parent = records.get(Number(parentId));
    if (!parent) return Number(current.id);
    seen.add(Number(parentId));
    current = parent;
  }
}

function totalsForBot(period: StatsPeriod, botId: number): StatsTotals | undefined {
  const bot = period.bots.find((item) => item.botId === botId);
  if (!bot) return undefined;
  const { botId: _botId, botName: _botName, botSlug: _botSlug, ...totals } = bot;
  return totals;
}

export async function collectStats(
  harness: Harness,
  metadata: Pick<ChatMetadataStore, "botIdForConversation">,
  bots: Bot[],
  botId?: number,
  now = Date.now(),
): Promise<StatsSnapshot> {
  const includedBots = botId === undefined ? bots : bots.filter((bot) => bot.id === botId);
  const records: ConversationRecord[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await harness.commit((tx) => tx.scanConversations({}, 100, cursor), context);
    records.push(...page.items);
    cursor = page.next;
  } while (cursor);

  const recordsById = new Map(records.map((record) => [Number(record.id), record]));
  const accumulators = new Map<StatsRange, PeriodAccumulator>(
    RANGES.map(({ key, days }) => [key, new PeriodAccumulator(days, now, includedBots)]),
  );
  for (const record of records) {
    const ownerBotId = metadata.botIdForConversation(Number(record.id));
    if (ownerBotId === undefined || (botId !== undefined && ownerBotId !== botId)) continue;
    const conversation = await harness.conversation(record.id, context);
    if (!conversation) continue;
    const rootId = rootConversationId(record, recordsById);
    let entryCursor: Cursor | undefined;
    do {
      const page = await conversation.entries({ order: "ascending" }, 250, entryCursor, context);
      for (const entry of page.items) {
        // A fork's visible history includes inherited entries. Count only entries written here.
        if (Number(entry.conversationId) !== Number(record.id)) continue;
        for (const message of entry.model ?? []) {
          if (message.role === "assistant") {
            for (const accumulator of accumulators.values()) accumulator.addAssistant(ownerBotId, rootId, message);
          } else if (message.role === "toolResult") {
            for (const accumulator of accumulators.values()) accumulator.addToolError(ownerBotId, message);
          }
        }
      }
      entryCursor = page.next;
    } while (entryCursor);
  }

  const periods = Object.fromEntries([...accumulators].map(([key, accumulator]) => [key, accumulator.snapshot()])) as Record<StatsRange, StatsPeriod>;
  if (botId !== undefined) {
    for (const period of Object.values(periods)) {
      const totals = totalsForBot(period, botId);
      if (totals) period.totals = totals;
      period.bots = period.bots.filter((bot) => bot.botId === botId);
    }
  }
  return { generatedAt: new Date(now).toISOString(), periods };
}
