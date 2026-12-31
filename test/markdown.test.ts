import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ConversationId, EntryId, EntryRecord } from "@earendil-works/pi-durable";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { BoardCommentBody, LiveOutputButton, LiveOutputContent, Message, RunFailure, Thread } from "../client/App.js";

test("renders assistant Markdown, including GFM and fenced code", () => {
  const content = "# Title\n\n**bold** and [link](https://example.com)\n\n- [x] done\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n```js\nconst x = 1;\n```";
  const html = renderToStaticMarkup(createElement(Message, { role: "assistant", content }));
  assert.match(html, /<h1>Title<\/h1>/);
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<a href="https:\/\/example\.com">link<\/a>/);
  assert.match(html, /<input[^>]*type="checkbox"[^>]*checked/);
  assert.match(html, /<table>/);
  assert.match(html, /<pre><code class="language-js">const x = 1;/);
});

test("keeps user text literal and does not render unsafe assistant HTML or URLs", () => {
  const user = renderToStaticMarkup(createElement(Message, { role: "user", content: "**literal**\nnext" }));
  assert.match(user, /\*\*literal\*\*\nnext/);
  assert.doesNotMatch(user, /<strong>/);
  const assistant = renderToStaticMarkup(createElement(Message, {
    role: "assistant",
    content: '<script>alert(1)</script>\n\n[bad](javascript:alert(1))',
  }));
  assert.doesNotMatch(assistant, /<script>/);
  assert.doesNotMatch(assistant, /href="javascript:/);
});

test("renders relative assistant images from the correct bot workspace in saved and live messages", () => {
  const bot = { id: 12, slug: "test", name: "Test", createdAt: "", chatCount: 0, routineCount: 0, pinnedChats: [] };
  const content = "![Screen](./screenshots/my%20image.png)\n\n![Remote](https://example.com/image.png)\n\n[Link](./notes.md)";
  const message: AssistantMessage = {
    role: "assistant", content: [{ type: "text", text: content }], api: "openai-completions", provider: "test", model: "test",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop", timestamp: 1,
  };
  const entry: EntryRecord = { id: 1 as EntryId, conversationId: 1 as ConversationId, kind: "pi.assistant", model: [message] };
  const html = renderToStaticMarkup(createElement(Thread, { entries: [entry], busy: true, partial: content, bot }));
  assert.equal((html.match(/src="\/api\/files\/image\?bot=12&amp;path=.%2Fscreenshots%2Fmy\+image\.png"/g) ?? []).length, 2);
  assert.match(html, /src="https:\/\/example\.com\/image\.png"/);
  assert.match(html, /href="\.\/notes\.md"/);
  const noBot = renderToStaticMarkup(createElement(Message, { role: "assistant", content: "![Screen](./image.png)" }));
  assert.match(noBot, /Image unavailable: Screen/);
  assert.doesNotMatch(noBot, /\/api\/files\/image/);
});

test("collapses older agent replies while keeping the latest reply expanded", () => {
  const assistantMessage = (content: string): AssistantMessage => ({
    role: "assistant",
    content: [{ type: "text", text: content }],
    api: "openai-completions",
    provider: "test",
    model: "test",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
    timestamp: 1,
  });
  const userEntry = (id: number, content: string): EntryRecord => ({
    id: id as EntryId,
    conversationId: 1 as ConversationId,
    kind: "pi.user",
    model: [{ role: "user", content, timestamp: 1 }],
  });
  const assistantEntry = (id: number, content: string): EntryRecord => ({
    id: id as EntryId,
    conversationId: 1 as ConversationId,
    kind: "pi.assistant",
    model: [assistantMessage(content)],
  });
  const html = renderToStaticMarkup(createElement(Thread, {
    entries: [
      userEntry(1, "First request"),
      assistantEntry(2, "Earlier reply"),
      userEntry(3, "Second request"),
      assistantEntry(4, "Latest reply"),
    ],
    busy: false,
    partial: "",
  }));
  assert.doesNotMatch(html, /Earlier reply/);
  assert.match(html, /Latest reply/);
  assert.equal((html.match(/Show earlier reply/g) ?? []).length, 1);
});

test("renders Markdown images in board comments from the task bot workspace", () => {
  const html = renderToStaticMarkup(createElement(BoardCommentBody, {
    botId: 12,
    body: "See ![Screenshot](./screenshots/result.png) and ![Remote](https://example.com/image.png).",
    images: [{ type: "image", mimeType: "image/png", data: "dGVzdA==" }],
  }));
  assert.match(html, /src="\/api\/files\/image\?path=screenshots%2Fresult\.png&amp;bot=12"/);
  assert.match(html, /src="https:\/\/example\.com\/image\.png"/);
  assert.match(html, /src="data:image\/png;base64,dGVzdA=="/);
  const outside = renderToStaticMarkup(createElement(BoardCommentBody, { botId: 12, body: "![Outside](../outside.png)" }));
  assert.match(outside, /Image unavailable: Outside/);
});

test("shows a compaction marker without exposing the summary or hiding real user messages", () => {
  const entry = (id: number, kind: string, content: string): EntryRecord => ({
    id: id as EntryId,
    conversationId: 1 as ConversationId,
    kind,
    model: [{ role: "user", content, timestamp: 1 }],
  });
  const html = renderToStaticMarkup(createElement(Thread, {
    entries: [
      entry(1, "pi.user", "<summary>user text</summary>"),
      entry(2, "pi.compaction", "<summary>private summary contents</summary>"),
      entry(3, "pi.user", "next message"),
    ],
    busy: false,
    partial: "",
  }));
  assert.match(html, /Conversation compacted/);
  assert.doesNotMatch(html, /private summary contents/);
  assert.match(html, /&lt;summary&gt;user text&lt;\/summary&gt;/);
  assert.match(html, /next message/);
});

test("offers targeted advice only for incomplete compaction summaries", () => {
  const detail = "Compaction failed: Summarization hit the token limit; the summary is incomplete";
  const failure = renderToStaticMarkup(createElement(RunFailure, { failure: { reason: "model_error", detail } }));
  assert.match(failure, /summary exceeded its output budget/);
  assert.match(failure, /Increase Max output tokens/);
  const other = renderToStaticMarkup(createElement(RunFailure, { failure: { reason: "model_error", detail: "other error" } }));
  assert.match(other, /other error/);
  assert.doesNotMatch(other, /summary exceeded/);
});

test("live output shows only this run's thinking and response in generation order", () => {
  const message = (content: AssistantMessage["content"]): AssistantMessage => ({
    role: "assistant", content, api: "openai-completions", provider: "test", model: "test",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop", timestamp: 1,
  });
  const entry = (id: number, content: AssistantMessage["content"], kind = "pi.assistant"): EntryRecord => ({
    id: id as EntryId, conversationId: 1 as ConversationId, kind, model: [message(content)],
  });
  const entries = [
    entry(1, [{ type: "text", text: "previous run" }]),
    entry(2, [{ type: "thinking", thinking: "first thought" }, { type: "text", text: "first response" }]),
    entry(3, [{ type: "text", text: "compaction summary" }], "pi.compaction"),
  ];
  const html = renderToStaticMarkup(createElement(LiveOutputContent, {
    entries,
    first: 2,
    partial: { content: [{ type: "thinking", thinking: "second thought" }, { type: "text", text: "second response" }, { type: "thinking", thinking: "hidden", redacted: true }] },
    busy: true,
    generating: true,
    hasMore: false,
  }));
  assert.doesNotMatch(html, /previous run|compaction summary|hidden/);
  assert.match(html, /Generation 1[\s\S]*Thinking[\s\S]*first thought[\s\S]*Response[\s\S]*first response[\s\S]*Generation 2[\s\S]*second thought[\s\S]*second response/);
  const waiting = renderToStaticMarkup(createElement(LiveOutputContent, { entries, first: 2, partial: {}, busy: true, generating: true, hasMore: false }));
  assert.match(waiting, /first thought[\s\S]*No output received yet for the current generation/);
});

test("live output reports absent output and an incomplete loaded history", () => {
  const empty = renderToStaticMarkup(createElement(LiveOutputContent, { entries: [], first: undefined, partial: {}, busy: true, generating: true, hasMore: false }));
  assert.match(empty, /No output received yet/);
  const partial = renderToStaticMarkup(createElement(LiveOutputContent, { entries: [], first: 1, partial: { content: [{ type: "thinking", thinking: "still thinking" }] }, busy: true, generating: true, hasMore: true }));
  assert.match(partial, /Earlier output from this run is not loaded/);
  assert.match(partial, /still thinking/);
});

test("the live output control stays available for an active run", () => {
  const props = { expanded: false, onClick: () => {} };
  const active = renderToStaticMarkup(createElement(LiveOutputButton, { ...props, busy: true }));
  assert.match(active, /aria-label="Agent is working; view live model output"/);
  assert.match(active, /aria-haspopup="dialog"/);
  assert.match(active, /aria-expanded="false"/);
  assert.equal(renderToStaticMarkup(createElement(LiveOutputButton, { ...props, busy: false })), "");
});
