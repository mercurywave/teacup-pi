import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ConversationId, EntryId, EntryRecord } from "@earendil-works/pi-durable";
import { Message, RunFailure, Thread } from "../client/App.js";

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
