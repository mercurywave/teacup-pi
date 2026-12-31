import assert from "node:assert/strict";
import { test } from "node:test";
import { botHref, parseRoute, routeHref } from "../client/routing.js";

test("bot skills routes preserve the bot", () => {
  const route = { page: "skills", botSlug: "research-helper", chat: null, plugin: null, fileScope: "agent", filePath: null } as const;
  assert.equal(botHref(route.botSlug, "skills"), "/research-helper/skills");
  assert.equal(routeHref(route), "/research-helper/skills");
  assert.deepEqual(parseRoute("/research-helper/skills"), route);
});

test("stats routes round-trip globally and for a bot", () => {
  for (const botSlug of [null, "research-helper"] as const) {
    const route = { page: "stats", botSlug, chat: null, plugin: null, fileScope: "agent", filePath: null } as const;
    const href = routeHref(route);
    assert.equal(href, botSlug ? "/research-helper/stats" : "/stats");
    assert.deepEqual(parseRoute(href), route);
  }
});

test("Git review routes separate shared and bot workspaces", () => {
  for (const botSlug of [null, "research-helper"] as const) {
    const route = { page: "git", botSlug, chat: null, plugin: null, fileScope: "agent", filePath: null } as const;
    const href = routeHref(route);
    assert.equal(href, botSlug ? "/research-helper/git" : "/git");
    assert.deepEqual(parseRoute(href), route);
  }
});

test("board routes preserve the bot and ignore chat selection", () => {
  const route = { page: "board", botSlug: "research-helper", chat: null, plugin: null, fileScope: "agent", filePath: null } as const;
  assert.equal(botHref(route.botSlug, "board"), "/research-helper/board");
  assert.equal(routeHref(route), "/research-helper/board");
  assert.deepEqual(parseRoute("/research-helper/board", "?chat=42"), route);
});

test("board status routes preserve the bot and selected bucket", () => {
  const route = {
    page: "board-status",
    botSlug: "research-helper",
    chat: null,
    plugin: null,
    fileScope: "agent",
    filePath: null,
    boardStatus: "review",
  } as const;
  assert.equal(routeHref(route), "/research-helper/board/review");
  assert.deepEqual(parseRoute(routeHref(route)), route);
});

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

test("app manager routes round-trip globally and for a bot", () => {
  for (const botSlug of [null, "research-helper"] as const) {
    const route = { page: "apps", botSlug, chat: null, plugin: null, fileScope: "agent", filePath: null } as const;
    const href = routeHref(route);
    assert.equal(href, botSlug ? "/research-helper/apps" : "/apps");
    assert.deepEqual(parseRoute(href), route);
  }
});

test("file routes round-trip nested paths and URL-special characters", () => {
  for (const [botSlug, fileScope, filePath, expected] of [
    ["research-helper", "agent", "notes/deep/plan #1?.md", "/research-helper/files/notes/deep/plan%20%231%3F.md"],
    [null, "agent", "notes/plan.md", "/files/notes/plan.md"],
    [null, "shared", "notes/plan.md", "/files/shared/notes/plan.md"],
    ["research-helper", "agent", "shared/plan.md", "/research-helper/files/shared/plan.md?scope=agent"],
    [null, "agent", "shared", "/files/shared?scope=agent"],
  ] as const) {
    const route = { page: "files", botSlug, chat: null, plugin: null, fileScope, filePath } as const;
    const href = routeHref(route);
    assert.equal(href, expected);
    const url = new URL(href, "http://localhost");
    assert.deepEqual(parseRoute(url.pathname, url.search), route);
  }
});

test("file tree routes do not select a file", () => {
  assert.equal(parseRoute("/research-helper/files").filePath, null);
  assert.equal(parseRoute("/files/shared").filePath, null);
});
