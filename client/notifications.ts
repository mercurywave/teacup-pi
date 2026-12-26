import type { BotSummary, NotifyOnFinish, ServerEvent } from "../shared/protocol.js";

interface NotificationLockManager {
  request(
    name: string,
    options: { ifAvailable: true },
    callback: () => Promise<unknown>,
  ): Promise<unknown>;
}

export function replyNotification(
  event: ServerEvent,
  bots: readonly BotSummary[],
  settings: { global: NotifyOnFinish; bots: Record<string, NotifyOnFinish> },
): { title: string; body: string; tag: string; bot: BotSummary; chatId: number } | undefined {
  if (event.type !== "reply-ready") return undefined;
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

export function notificationLockName(chatId: number): string {
  return `teacup-reply-notification:${chatId}`;
}

export async function runNotificationInOneTab(
  chatId: number,
  action: () => Promise<void>,
): Promise<void> {
  const lockManager = typeof navigator === "undefined"
    ? undefined
    : (navigator as Navigator & { locks?: NotificationLockManager }).locks;
  if (!lockManager) {
    try {
      const claimKey = `${notificationLockName(chatId)}:claim`;
      if (localStorage.getItem(claimKey) !== null) return;
      localStorage.setItem(claimKey, "1");
      try {
        await action();
      } finally {
        localStorage.removeItem(claimKey);
      }
    } catch {
      await action();
    }
    return;
  }
  await lockManager.request(
    notificationLockName(chatId),
    { ifAvailable: true },
    async () => { await action(); },
  );
}
