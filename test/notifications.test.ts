import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { replyNotification } from "../client/notifications.js";
import type { BotSummary, ServerEvent } from "../shared/protocol.js";

test("only finished replies for an enabled bot can produce a notification", () => {
  const bots: BotSummary[] = [
    { id: 1, slug: "first", name: "First", createdAt: "", chatCount: 1, routineCount: 0 },
    { id: 2, slug: "second", name: "Second", createdAt: "", chatCount: 1, routineCount: 0 },
  ];
  const settings = { global: "off" as const, bots: { "2": "on" as const } };
  const reply: ServerEvent = { type: "reply-ready", id: 42, botId: 2, body: "Finished" };

  const progress: ServerEvent = {
    type: "view", id: 42, botId: 2,
    view: { conversation: { id: 42 as ConversationId }, entries: [], docs: { "pi.live": { run: {} } } },
  };
  assert.equal(replyNotification(progress, bots, settings, false), undefined);
  assert.equal(replyNotification(reply, bots, settings, true), undefined);
  assert.equal(replyNotification({ ...reply, botId: 1 }, bots, settings, false), undefined);
  assert.deepEqual(replyNotification(reply, bots, settings, false), {
    title: "Second replied", body: "Finished", tag: "teacup-chat-42", bot: bots[1], chatId: 42,
  });
  assert.equal(replyNotification({ ...reply, body: "" }, bots, settings, false)?.body, "Chat 42");
});
