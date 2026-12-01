import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Message } from "../client/App.js";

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
