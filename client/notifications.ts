import type { BotSummary, NotifyOnFinish, ServerEvent } from "../shared/protocol.js";

export function replyNotification(
  event: ServerEvent,
  bots: readonly BotSummary[],
  settings: { global: NotifyOnFinish; bots: Record<string, NotifyOnFinish> },
  focused: boolean,
): { title: string; body: string; tag: string; bot: BotSummary; chatId: number } | undefined {
  if (event.type !== "reply-ready" || focused) return undefined;
  const bot = bots.find((item) => item.id === event.botId);
  const preference = settings.bots[String(event.botId)] ?? settings.global;
  if (!bot || preference === "off") return undefined;
  return {
    title: `${bot.name} replied`,
    body: event.body || `Chat ${event.id}`,
    tag: `teacup-chat-${event.id}`,
    bot,
    chatId: event.id,
  };
}
