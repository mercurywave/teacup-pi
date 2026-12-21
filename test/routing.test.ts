import assert from "node:assert/strict";
import { test } from "node:test";
import { parseRoute, routeHref } from "../client/routing.js";

test("bot app routes preserve the bot and app IDs in their URL", () => {
  const href = routeHref({
    page: "plugin",
    botSlug: "research-helper",
    chat: null,
    plugin: "my-app",
    fileScope: "agent",
    filePath: null,
  });

  assert.equal(href, "/research-helper/plugins/my-app");
  assert.deepEqual(parseRoute(href), {
    page: "plugin",
    botSlug: "research-helper",
    chat: null,
    plugin: "my-app",
    fileScope: "agent",
    filePath: null,
  });
});
