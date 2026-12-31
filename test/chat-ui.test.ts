import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const browserPath = [
  process.env.TEACUP_TEST_BROWSER,
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "/usr/bin/chromium",
  "/usr/bin/google-chrome",
].find((candidate): candidate is string => !!candidate && existsSync(candidate));

test("refresh subscribes to the URL bot and restores the requested chat", { skip: !browserPath, timeout: 30000 }, async (t) => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0 } });
  await server.listen();
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  t.after(async () => { await browser?.close(); await server.close(); });
  const address = server.httpServer?.address();
  assert.ok(address && typeof address !== "string");
  browser = await chromium.launch({ executablePath: browserPath, headless: true });
  const page = await browser.newPage();
  const boardCreations: unknown[] = [];
  const boardCreationBots: string[] = [];
  const boardTasks = [
    { id: "idea-task", botId: 2, title: "Idea task", description: "", tags: [], status: "ideas", position: 1, runState: "idle", error: null, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", comments: [], runChatId: null, profileId: null, autoDone: false, priority: null },
    { id: "review-task", botId: 2, title: "Review task", description: "", tags: [], status: "review", position: 1, runState: "idle", error: null, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", comments: [], runChatId: null, profileId: null, autoDone: false, priority: null },
  ];
  const imageData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aXcAAAAASUVORK5CYII=";
  const pinChanges: boolean[] = [];
  const boardComments: unknown[] = [];
  let fileContentRequests = 0;
  page.setDefaultTimeout(5000);
  page.on("pageerror", (error) => console.error("Browser error:", error));
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/board/tasks" && route.request().method() === "POST") {
      boardCreations.push(route.request().postDataJSON());
      boardCreationBots.push(url.searchParams.get("bot") ?? "");
    }
    if (/^\/api\/board\/tasks\/[^/]+\/comments$/.test(url.pathname) && route.request().method() === "POST") {
      boardComments.push(route.request().postDataJSON());
    }
    if (url.pathname === "/api/files/content") fileContentRequests++;
    if (url.pathname === "/api/files/image") {
      await route.fulfill({
        status: 200,
        contentType: "image/png",
        body: Buffer.from(imageData, "base64"),
      });
      return;
    }
    if (/^\/api\/sessions\/\d+\/pin$/.test(url.pathname) && route.request().method() === "PUT") {
      const body = route.request().postDataJSON() as { pinned: boolean };
      pinChanges.push(body.pinned);
      await route.fulfill({ json: { id: Number(url.pathname.split("/")[3]), isPinned: body.pinned } });
      return;
    }
    const body = url.pathname === "/api/plugins" ? { plugins: [] }
      : url.pathname === "/api/startup-failure" ? { failure: null }
      : url.pathname.endsWith("/context") ? { tokens: 116500, contextWindow: 1000000, percent: 11.65 }
      : url.pathname === "/api/model-settings" ? { effective: { contextWindow: 1000000, compaction: { reserveTokens: 3000 } } }
      : url.pathname === "/api/board" ? { tasks: boardTasks, instructions: "", queue: { paused: false, concurrency: 1, maxContinuations: 2, timeoutHours: 1 }, profiles: [], queueProfileId: null }
      : url.pathname === "/api/files" ? { directory: "C:\\workspace", entries: [
        { name: "docs", path: "docs", type: "directory", size: 0, modifiedAt: "2026-01-01T00:00:00.000Z" },
        { name: "guide.md", path: "docs/guide.md", type: "file", size: 7, modifiedAt: "2026-01-01T00:00:00.000Z" },
        { name: "preview.png", path: "preview.png", type: "file", size: 68, modifiedAt: "2026-01-01T00:00:00.000Z" },
      ], truncated: false }
      : url.pathname === "/api/files/content" ? { path: "docs/guide.md", content: "# Guide\n\n![Preview](../preview.png)", size: 37, modifiedAt: "2026-01-01T00:00:00.000Z", truncated: false }
      : {};
    await route.fulfill({ json: body });
  });

  await page.addInitScript({ content: `
    const bots = [
      { id: 1, slug: "bot", name: "Default", chatCount: 0, routineCount: 0, pinnedChats: [] },
      { id: 2, slug: "other", name: "Other", chatCount: 2, routineCount: 0, pinnedChats: [
        { id: 20, botId: 2, title: "Earlier chat", createdAt: null, isRoutine: false, isPinned: true },
      ] },
    ];
    const sessions = [
      { id: 21, botId: 2, title: "Newest chat", createdAt: null, isRoutine: false, isPinned: false },
      { id: 20, botId: 2, title: "Earlier chat", createdAt: null, isRoutine: false, isPinned: true },
    ];
    class FakeSocket {
      static OPEN = 1;
      readyState = 0;
      onopen = null;
      onmessage = null;
      onclose = null;
      constructor() {
        setTimeout(() => {
          if (this.readyState === 3) return;
          this.readyState = 1;
          this.onopen?.();
          this.emit({ type: "bots", bots: { bots, activeBotId: 1 } });
          this.emit({ type: "sessions", botId: 1, ids: [] });
        }, 0);
      }
      emit(value) {
        setTimeout(() => {
          if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify(value) });
        }, 0);
      }
      send(data) {
        const command = JSON.parse(data);
        const botId = command.botId ?? 1;
        if (command.open === 0) this.emit({ type: "sessions", botId, ids: botId === 2 ? sessions : [] });
        else this.emit({ type: "view", id: command.open, botId, view: { entries: [], docs: {} } });
      }
      close() { this.readyState = 3; this.onclose?.(); }
    }
    Object.defineProperty(window, "WebSocket", { value: FakeSocket });
  ` });

  const base = `http://127.0.0.1:${address.port}`;
  await page.goto(`${base}/other?chat=20`, { waitUntil: "commit" });
  await page.getByRole("button", { name: "Earlier chat" }).waitFor();
  const pinnedSidebarChat = page.locator(".bot-pinned-chats").getByRole("link", { name: "Earlier chat" });
  await pinnedSidebarChat.waitFor();
  const botSidebarLink = page.locator(".bot-row .chat-link").filter({ hasText: "Other" });
  assert.ok((await pinnedSidebarChat.getAttribute("class"))?.includes("active"));
  assert.ok(!(await botSidebarLink.getAttribute("class"))?.includes("active"));
  await page.getByRole("button", { name: "Earlier chat" }).click();
  const historyItems = page.locator(".chats-menu-item");
  assert.deepEqual(await historyItems.allTextContents(), ["Earlier chat", "Newest chat"]);
  assert.equal(await historyItems.first().locator("svg").count(), 1);
  await page.getByRole("button", { name: "Unpin this conversation" }).click();
  await pinnedSidebarChat.waitFor({ state: "detached" });
  assert.ok((await botSidebarLink.getAttribute("class"))?.includes("active"));
  assert.deepEqual(pinChanges, [false]);
  await page.getByRole("button", { name: "Pin this conversation" }).click();
  await pinnedSidebarChat.waitFor();
  assert.ok(!(await botSidebarLink.getAttribute("class"))?.includes("active"));
  assert.deepEqual(pinChanges, [false, true]);
  const ideaButton = page.getByRole("button", { name: "Add an idea to the board" });
  await ideaButton.click();
  await page.getByRole("dialog", { name: "New idea" }).waitFor();
  await page.locator("body").click({ position: { x: 300, y: 600 } });
  await page.getByRole("dialog", { name: "New idea" }).waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("dialog", { name: "New idea" }).waitFor({ state: "hidden" });
  await ideaButton.click();
  await page.getByLabel("Idea title").fill("A useful idea");
  await page.getByLabel("Idea description").fill("Details for the board task");
  await page.getByLabel("Idea description").press("Enter");
  await page.getByRole("dialog", { name: "New idea" }).waitFor({ state: "hidden" });
  assert.deepEqual(boardCreations[0], {
    title: "A useful idea", description: "Details for the board task", status: "ideas",
  });
  await ideaButton.click();
  await page.getByLabel("Idea title").press("Enter");
  await page.getByRole("dialog", { name: "New idea" }).waitFor({ state: "hidden" });
  assert.deepEqual(boardCreations[1], { title: "New idea", description: "", status: "ideas" });
  await ideaButton.click();
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("dialog", { name: "New idea" }).waitFor({ state: "hidden" });
  assert.deepEqual(boardCreationBots, ["2", "2"]);
  assert.equal(boardCreations.length, 2);
  await page.goto(`${base}/other/board`, { waitUntil: "commit" });
  await page.getByRole("button", { name: "Review task", exact: true }).click();
  const taskDialog = page.getByRole("dialog", { name: "Task details" });
  const taskSetup = taskDialog.locator(".board-task-setup");
  assert.equal(await taskSetup.getAttribute("open"), null);
  assert.equal(await taskDialog.getByLabel("Add comment").evaluate((input) => document.activeElement === input), true);
  assert.ok(Math.abs((await taskDialog.evaluate((panel) => panel.getBoundingClientRect().width)) - 600) < 0.1);
  await taskSetup.locator("summary").click();
  assert.equal(await taskSetup.getAttribute("open"), "");
  await taskDialog.getByLabel("Add comment").evaluate((textarea, encoded) => {
    const bytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], "pasted.png", { type: "image/png" }));
    textarea.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: transfer }));
  }, imageData);
  await taskDialog.getByRole("button", { name: "Remove pasted.png" }).waitFor();
  await taskDialog.getByRole("button", { name: "Post comment", exact: true }).click();
  assert.deepEqual((boardComments[0] as { images: Array<{ data: string }> }).images.map((image) => image.data), [imageData]);
  await taskDialog.getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "Idea task", exact: true }).click();
  assert.equal(await page.getByRole("dialog", { name: "Task details" }).locator(".board-task-setup").getAttribute("open"), "");
  await page.getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "New task", exact: true }).click();
  const newTaskDialog = page.getByRole("dialog", { name: "New task" });
  const composer = newTaskDialog.locator(".board-image-composer");
  await composer.evaluate((element, encoded) => {
    const bytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], "dropped.png", { type: "image/png" }));
    element.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
  }, imageData);
  await newTaskDialog.getByRole("button", { name: "Remove dropped.png" }).waitFor();
  assert.equal(await composer.locator(".board-image-thumbnail").evaluate((element) => element.getBoundingClientRect().width), 40);
  await newTaskDialog.getByRole("button", { name: "Remove dropped.png" }).click();
  await composer.locator("input[type=file]").setInputFiles({
    name: "created.png", mimeType: "image/png", buffer: Buffer.from(imageData, "base64"),
  });
  await newTaskDialog.getByLabel("Title").fill("Task with image");
  await newTaskDialog.getByRole("button", { name: "Create task" }).click();
  assert.deepEqual((boardCreations[2] as { images: Array<{ data: string }> }).images.map((image) => image.data), [imageData]);
  await page.goto(`${base}/other?chat=20`, { waitUntil: "commit" });
  await page.getByRole("button", { name: "Earlier chat" }).waitFor();
  const desktopHeaderOrder = await page.locator(".chat-header").evaluate((header) => [
    ".chat-header-left > .chat-header-bot-wrap",
    ".chat-header-left .chat-profile",
    ".chat-header-left > .chat-title-row",
    ".chat-header-left .chat-title-edit",
    ".chat-header-left > .chat-new",
    ".chat-header-left > .chat-idea-wrap",
    ".chat-header-left > .chat-pin-trigger",
    ".chat-header-right > .header-menu-wrap",
    ".chat-header-right > a[aria-label='Apps']",
    ".chat-header-right > a[aria-label='Board']",
    ".chat-header-right > button[aria-label='Bot settings']",
  ].map((selector) => {
    const element = header.querySelector(selector);
    return element ? element.getBoundingClientRect().left : null;
  }));
  assert.ok(desktopHeaderOrder.every((left, index) => left !== null && (index === 0 || left > desktopHeaderOrder[index - 1]!)));
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.locator(".sidebar").isVisible(), false);
  assert.equal(await page.getByRole("button", { name: "Pin this conversation" }).isVisible(), false);
  const mobileActions = page.getByRole("button", { name: "More chat actions" });
  assert.equal(await mobileActions.isVisible(), true);
  const mobileHeaderOrder = await page.locator(".chat-header").evaluate((header) => [
    ".chat-header-left > .chat-header-bot-wrap",
    ".chat-header-left > .chat-new",
    ".chat-header-left > .chat-title-row",
    ".chat-header-left > .chat-idea-wrap",
    ".chat-header-right > .header-menu-wrap",
  ].map((selector) => {
    const element = header.querySelector(selector);
    return element ? element.getBoundingClientRect().left : null;
  }));
  assert.ok(mobileHeaderOrder.every((left, index) => left !== null && (index === 0 || left > mobileHeaderOrder[index - 1]!)));
  await mobileActions.click();
  const mobileMenu = page.getByRole("menu").filter({ has: page.getByRole("menuitem", { name: "Unpin this conversation" }) });
  assert.equal(await mobileMenu.getByRole("menuitem", { name: "Unpin this conversation" }).isVisible(), true);
  assert.equal(await mobileMenu.getByRole("menuitem", { name: "Board" }).isVisible(), true);
  assert.equal(await mobileMenu.getByRole("menuitem", { name: "Apps" }).isVisible(), true);
  assert.equal(await mobileMenu.getByRole("menuitem", { name: "Bot settings" }).isVisible(), true);
  assert.equal(await page.getByRole("link", { name: "Board" }).isVisible(), false);
  await page.keyboard.press("Escape");
  assert.equal(await mobileMenu.isVisible(), false);
  await page.getByRole("button", { name: /Recent chat history/ }).click();
  assert.deepEqual(await page.locator(".chats-menu-item").allTextContents(), ["Earlier chat", "Newest chat"]);
  const historyMenuBounds = await page.locator(".chats-menu").evaluate((menu) => {
    const { left, right } = menu.getBoundingClientRect();
    return { left, right, center: (left + right) / 2, viewport: window.innerWidth };
  });
  assert.ok(historyMenuBounds.left >= 12);
  assert.ok(historyMenuBounds.right <= historyMenuBounds.viewport - 12);
  assert.ok(Math.abs(historyMenuBounds.center - historyMenuBounds.viewport / 2) <= 1);
  await page.keyboard.press("Escape");
  const composerFits = await page.locator(".composer").evaluate((composer) => {
    const rect = composer.getBoundingClientRect();
    return rect.left >= 0 && rect.right <= window.innerWidth && rect.bottom <= window.innerHeight;
  });
  assert.equal(composerFits, true);
  const botPicker = page.getByLabel("Choose bot");
  await botPicker.waitFor();
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    const headerFits = await page.locator(".chat-header").evaluate((header) => {
      const left = header.querySelector(".chat-header-left")?.getBoundingClientRect();
      const right = header.querySelector(".chat-header-right")?.getBoundingClientRect();
      return header.scrollWidth <= header.clientWidth && !!left && !!right && left.right <= right.left;
    });
    assert.equal(headerFits, true, `chat header should fit at ${width}px`);
  }
  await botPicker.selectOption("1");
  await page.waitForURL(`${base}/bot`);
  await botPicker.selectOption("2");
  await page.waitForURL(`${base}/other`);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto(`${base}/other?chat=20`, { waitUntil: "commit" });
  await page.getByRole("button", { name: "Earlier chat" }).waitFor();
  await page.getByRole("button", { name: "Context 12% used" }).waitFor();
  assert.equal(await page.locator(".composer-actions-right .context-usage-ring").count(), 1);
  assert.equal(await page.locator(".composer-actions-right .context-usage-progress").count(), 1);
  await page.getByRole("button", { name: "Context 12% used" }).hover();
  await page.getByRole("button", { name: "Compact conversation" }).waitFor();
  assert.equal(new URL(page.url()).search, "?chat=20");
  await page.reload({ waitUntil: "commit" });
  await page.getByRole("button", { name: "Earlier chat" }).waitFor();
  assert.equal(new URL(page.url()).search, "?chat=20");
  await page.getByRole("button", { name: "Earlier chat" }).click();
  await page.getByRole("menuitem", { name: /Newest chat/ }).waitFor();
  await page.getByRole("link", { name: "Default", exact: true }).click();
  await page.getByRole("button", { name: "Welcome to Teacup" }).waitFor();
  await page.goBack({ waitUntil: "commit" });
  await page.getByRole("button", { name: "Earlier chat" }).waitFor();
  assert.equal(new URL(page.url()).search, "?chat=20");
  await page.goto(`${base}/other?chat=999`, { waitUntil: "commit" });
  await page.getByRole("button", { name: "Newest chat" }).waitFor();
  await page.waitForURL(`${base}/other`);
  await page.goto(`${base}/other/files`, { waitUntil: "commit" });
  await page.locator(".file-directory").waitFor();
  assert.equal(await page.getByRole("link", { name: "Back to chat" }).getAttribute("href"), "/other");
  await page.locator(".file-directory").click();
  await page.locator(".file-link").filter({ hasText: "guide.md" }).click();
  await page.getByRole("heading", { name: "Guide", exact: true }).waitFor();
  const backToFolder = page.getByRole("link", { name: "Back to folder" });
  assert.equal(await backToFolder.getAttribute("href"), "/other/files");
  await page.locator(".file-markdown img").waitFor();
  assert.equal(await page.locator(".file-markdown img").evaluate((image) => (image as HTMLImageElement).naturalWidth), 1);
  const breadcrumbs = page.getByRole("navigation", { name: "Breadcrumb" });
  assert.deepEqual(await breadcrumbs.locator("li").allTextContents(), ["Other workspace", "/docs", "/guide.md"]);
  assert.equal(await page.getByRole("button", { name: "Refresh files" }).count(), 1);
  assert.equal(await page.getByRole("button", { name: "Copy file path" }).count(), 1);
  assert.equal(await page.locator(".file-preview-heading").count(), 0);
  await backToFolder.click();
  await page.waitForURL(`${base}/other/files`);
  assert.equal(await page.locator(".file-directory").getAttribute("aria-expanded"), "true");
  await page.locator(".file-link").filter({ hasText: "guide.md" }).click();
  await page.getByRole("heading", { name: "Guide", exact: true }).waitFor();
  const refreshedContent = page.waitForResponse((response) => response.url().includes("/api/files/content"));
  await page.getByRole("button", { name: "Refresh files" }).click();
  await refreshedContent;
  assert.equal(fileContentRequests, 3);
  await breadcrumbs.getByRole("link", { name: "docs" }).click();
  await page.waitForURL(`${base}/other/files`);
  await page.locator(".file-link").filter({ hasText: "preview.png" }).waitFor();
  await page.locator(".file-link").filter({ hasText: "preview.png" }).click();
  await page.locator(".file-image-preview img").waitFor();
  assert.equal(await page.locator(".file-image-preview img").evaluate((image) => (image as HTMLImageElement).naturalWidth), 1);
  await breadcrumbs.getByRole("link", { name: "Other workspace" }).click();
  await page.waitForURL(`${base}/other/files`);
  assert.equal(await page.locator(".file-directory").getAttribute("aria-expanded"), "true");
  await page.goto(`${base}/other/plugins/test-app`, { waitUntil: "commit" });
  const backToBot = page.getByRole("link", { name: "Back to chat" });
  await backToBot.waitFor();
  assert.equal(await backToBot.getAttribute("href"), "/other");
  await backToBot.click();
  await page.waitForURL(`${base}/other`);
});

test("bot settings manage profiles that the board can select", { skip: !browserPath, timeout: 30000 }, async (t) => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0 } });
  await server.listen();
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  t.after(async () => { await browser?.close(); await server.close(); });
  const address = server.httpServer?.address();
  assert.ok(address && typeof address !== "string");
  browser = await chromium.launch({ executablePath: browserPath, headless: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  page.on("pageerror", (error) => console.error("Browser error:", error));
  const profiles: Array<{ id: string; name: string; model: string | null; thinkingLevel: string | null }> = [
    { id: "profile-default", name: "Defaults", model: null, thinkingLevel: null },
  ];
  const tasks = Array.from({ length: 20 }, (_, index) => ({
    id: `task-${index}`, botId: 1, title: `Task ${index}`, description: "Long board task",
    status: index === 0 ? "ideas" : "done", position: index + 1, runState: "idle", error: null,
    createdAt: "2026-12-25T00:00:00.000Z", updatedAt: "2026-12-25T00:00:00.000Z",
    comments: [], runChatId: null, profileId: null, tags: index === 0 ? ["longtag".repeat(40)] : [], autoDone: false, priority: null,
  }));
  let queueProfileId: string | null = null;
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    let body: unknown = {};
    if (url.pathname === "/api/board/profiles" && method === "GET") body = { profiles };
    else if (url.pathname === "/api/board/profiles" && method === "POST") {
      const input = route.request().postDataJSON() as { name: string; model: string | null; thinkingLevel: string | null };
      const profile = { id: "profile-1", ...input };
      profiles.push(profile);
      body = profile;
    } else if (url.pathname === "/api/board/queue-profile" && method === "PUT") {
      queueProfileId = (route.request().postDataJSON() as { profileId: string | null }).profileId;
      body = { profileId: queueProfileId };
    } else if (url.pathname === "/api/board") {
      body = { tasks, instructions: "", profiles, queueProfileId, queue: { paused: true, concurrency: 1, maxContinuations: 1, timeoutHours: 6 } };
    } else if (url.pathname === "/api/models") body = { models: ["example-model"] };
    else if (url.pathname === "/api/model-settings") body = {
      settings: { model: null, contextWindow: null, maxTokens: null, thinkingLevel: null, compactionPreset: null, codeModeEnabled: null },
      effective: { model: null, contextWindow: 10000, maxTokens: 1000, thinkingLevel: "off", compactionPreset: "balanced", codeModeEnabled: true, compaction: { reserveTokens: 3000, keepRecentTokens: 2000, backgroundTokens: 1000 } },
    };
    else if (url.pathname === "/api/plugins") body = { plugins: [] };
    else if (url.pathname === "/api/startup-failure") body = { failure: null };
    else if (url.pathname === "/api/git-credentials") body = { credentials: [] };
    else if (url.pathname === "/api/notification-settings") body = { settings: { global: "on", bots: {} }, effective: "on" };
    await route.fulfill({ json: body });
  });
  await page.addInitScript({ content: `
    class FakeSocket {
      static OPEN = 1;
      readyState = 0;
      constructor() {
        setTimeout(() => {
          this.readyState = 1;
          this.onopen?.();
          this.onmessage?.({ data: JSON.stringify({ type: "bots", bots: {
            bots: [{ id: 1, slug: "bot", name: "Bot", chatCount: 0, routineCount: 0, pinnedChats: [] }], activeBotId: 1
          } }) });
        }, 0);
      }
      send() {}
      close() { this.readyState = 3; this.onclose?.(); }
    }
    Object.defineProperty(window, "WebSocket", { value: FakeSocket });
  ` });
  const base = `http://127.0.0.1:${address.port}`;
  await page.goto(`${base}/bot/settings`, { waitUntil: "commit" });
  const list = page.getByRole("list", { name: "Model profiles" });
  const defaults = list.getByRole("listitem").filter({ hasText: "Defaults" });
  await defaults.getByText("Model: Bot default").waitFor();
  await defaults.getByText("Thinking: Bot default").waitFor();
  await page.getByLabel("Profile name").fill("Careful");
  await page.getByLabel("Profile model").selectOption("example-model");
  await page.getByLabel("Profile thinking").selectOption("high");
  await page.getByRole("button", { name: "Create profile" }).click();
  await page.getByText("Careful", { exact: true }).waitFor();
  const careful = list.getByRole("listitem").filter({ hasText: "Careful" });
  await careful.getByText("Model: example-model").waitFor();
  await careful.getByText("Thinking: high").waitFor();
  assert.equal(await list.getByRole("listitem").count(), 2);
  assert.deepEqual(profiles[1], { id: "profile-1", name: "Careful", model: "example-model", thinkingLevel: "high" });
  await careful.getByRole("button", { name: "Edit Careful" }).click();
  assert.equal(await page.getByLabel("Profile name").inputValue(), "Careful");
  await page.getByRole("button", { name: "Cancel edit" }).click();
  await page.goto(`${base}/bot/board`, { waitUntil: "commit" });
  await page.getByText("Queue and board instructions").click();
  const overflow = await page.evaluate(() => {
    const board = document.querySelector<HTMLElement>(".board-page");
    const columns = document.querySelector<HTMLElement>(".board-columns");
    const main = document.querySelector<HTMLElement>(".main");
    if (!board || !columns || !main) throw new Error("Board layout not found");
    const boardStyle = getComputedStyle(board);
    const columnsStyle = getComputedStyle(columns);
    const mainStyle = getComputedStyle(main);
    return {
      bodyOverflow: getComputedStyle(document.body).overflow,
      boardX: boardStyle.overflowX,
      boardY: boardStyle.overflowY,
      columnsY: columnsStyle.overflowY,
      mainOverflow: mainStyle.overflow,
      bodyFits: document.body.scrollHeight <= document.documentElement.clientHeight,
      boardScrolls: board.scrollHeight > board.clientHeight,
    };
  });
  assert.deepEqual(overflow, {
    bodyOverflow: "hidden",
    boardX: "hidden",
    boardY: "auto",
    columnsY: "hidden",
    mainOverflow: "hidden",
    bodyFits: true,
    boardScrolls: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileBoard = await page.locator(".board-columns").evaluate((columns) => ({
    display: getComputedStyle(columns).display,
    direction: getComputedStyle(columns).flexDirection,
    columnCount: columns.querySelectorAll(".board-column").length,
    statusLinkCount: columns.querySelectorAll(".board-column-expand").length,
    horizontalOverflow: columns.scrollWidth > columns.clientWidth,
  }));
  assert.deepEqual(mobileBoard, { display: "flex", direction: "column", columnCount: 5, statusLinkCount: 5, horizontalOverflow: false });
  await page.setViewportSize({ width: 320, height: 844 });
  await page.getByRole("button", { name: "Task 0", exact: true }).click();
  const mobileTaskPanel = await page.locator(".board-task-panel").evaluate((panel) => ({
    width: Math.round(panel.getBoundingClientRect().width),
    viewportWidth: window.innerWidth,
    horizontalOverflow: panel.scrollWidth > panel.clientWidth,
  }));
  assert.deepEqual(mobileTaskPanel, { width: 320, viewportWidth: 320, horizontalOverflow: false });
  await page.locator(".board-task-panel").getByRole("button", { name: "Close" }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  const select = page.getByLabel("Default queue profile for Bot");
  for (const theme of ["light", "dark"]) {
    await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
    const styles = await page.evaluate(() => {
      const input = document.querySelector(".board-queue-form input");
      const profile = document.querySelector(".board-settings select");
      if (!input || !profile) throw new Error("Queue fields not found");
      const inputStyle = getComputedStyle(input);
      const profileStyle = getComputedStyle(profile);
      return {
        input: [inputStyle.backgroundColor, inputStyle.borderColor, inputStyle.color, inputStyle.padding, inputStyle.borderRadius],
        profile: [profileStyle.backgroundColor, profileStyle.borderColor, profileStyle.color, profileStyle.padding, profileStyle.borderRadius],
      };
    });
    assert.deepEqual(styles.profile, styles.input);
  }
  const saved = page.waitForResponse((response) => response.url().includes("/api/board/queue-profile") && response.request().method() === "PUT");
  await select.selectOption("profile-1");
  await saved;
  assert.equal(queueProfileId, "profile-1");
  assert.equal(await page.getByRole("button", { name: "Create profile" }).count(), 0);
  await page.getByRole("link", { name: "bot settings" }).click();
  await page.getByText("Careful", { exact: true }).waitFor();
});

test("chat profile selection follows the selected chat and survives reload", { skip: !browserPath, timeout: 60000 }, async (t) => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0 } });
  await server.listen();
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  t.after(async () => { await browser?.close(); await server.close(); });
  const address = server.httpServer?.address();
  assert.ok(address && typeof address !== "string");
  browser = await chromium.launch({ executablePath: browserPath, headless: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(15000);
  page.on("pageerror", (error) => console.error("Browser error:", error));
  const selections = new Map<number, string | null>();
  const profiles = [{ id: "p1", name: "Careful", model: "model-a", thinkingLevel: "high" }];
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const match = url.pathname.match(/^\/api\/sessions\/(\d+)\/profile$/);
    if (match) {
      const id = Number(match[1]);
      if (route.request().method() === "PUT") {
        await new Promise((resolve) => setTimeout(resolve, 200));
        const { profileId } = route.request().postDataJSON() as { profileId: string | null };
        selections.set(id, profileId);
        await route.fulfill({ json: { profileId } });
      } else {
        await route.fulfill({ json: { profiles, profileId: selections.get(id) ?? null } });
      }
      return;
    }
    const body = url.pathname === "/api/plugins" ? { plugins: [] }
      : url.pathname === "/api/startup-failure" ? { failure: null } : {};
    await route.fulfill({ json: body });
  });
  await page.addInitScript({ content: `
    const bots = [{ id: 1, slug: "bot", name: "Bot", chatCount: 2, routineCount: 0, pinnedChats: [] }];
    const sessions = [
      { id: 20, botId: 1, title: "First chat", createdAt: null, isRoutine: false },
      { id: 21, botId: 1, title: "Second chat", createdAt: null, isRoutine: false }
    ];
    class FakeSocket {
      static OPEN = 1; readyState = 0;
      constructor() {
        setTimeout(() => {
          this.readyState = 1; this.onopen?.();
          this.emit({ type: "bots", bots: { bots, activeBotId: 1 } });
          this.emit({ type: "sessions", botId: 1, ids: sessions });
        }, 0);
      }
      emit(value) { setTimeout(() => this.onmessage?.({ data: JSON.stringify(value) }), 0); }
      send(data) {
        const command = JSON.parse(data);
        if (command.open === 0) this.emit({ type: "sessions", botId: 1, ids: sessions });
        else this.emit({ type: "view", id: command.open, botId: 1, view: { entries: [], docs: {} } });
      }
      close() { this.readyState = 3; this.onclose?.(); }
    }
    Object.defineProperty(window, "WebSocket", { value: FakeSocket });
  ` });
  const base = `http://127.0.0.1:${address.port}`;
  await page.goto(`${base}/bot?chat=20`, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "First chat" }).waitFor();
  const select = page.getByLabel("Chat model profile");
  await page.waitForFunction(() => (document.querySelector('[aria-label="Chat model profile"]') as HTMLSelectElement | null)?.disabled === false);
  assert.equal(await select.locator('option[value=""]').textContent(), "Default");
  const defaultColors: string[] = [];
  for (const theme of ["light", "dark"]) {
    await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
    const style = await select.evaluate((element) => {
      const computed = getComputedStyle(element);
      return { color: computed.color, border: computed.borderLeftWidth, padding: computed.paddingLeft };
    });
    assert.equal(style.border, "0px");
    assert.equal(style.padding, "14px");
    defaultColors.push(style.color);
  }
  const saved = page.waitForResponse((response) => response.url().includes("/api/sessions/20/profile") && response.request().method() === "PUT");
  await select.selectOption("p1");
  await page.getByLabel("Message").fill("Hello");
  assert.equal(await page.getByRole("button", { name: "Send (Enter)", exact: true }).isDisabled(), true);
  await saved;
  await page.waitForFunction(() => (document.querySelector('[aria-label="Chat model profile"]') as HTMLSelectElement | null)?.value === "p1");
  const message = page.getByLabel("Message");
  await message.fill("Hello");
  await message.press("Tab");
  await page.getByRole("button", { name: "Send (Ctrl+Enter)", exact: true }).waitFor();
  await message.press("Enter");
  assert.equal(await message.inputValue(), "Hello\n");
  await message.press("Control+Enter");
  await page.waitForFunction(() => (document.querySelector('[aria-label="Message"]') as HTMLTextAreaElement | null)?.value === "");
  await page.getByRole("button", { name: "Send (Enter)", exact: true }).waitFor();
  await message.fill("Line");
  await message.press("Shift+Enter");
  assert.equal(await message.inputValue(), "Line\n");
  await page.getByRole("button", { name: "Send (Ctrl+Enter)", exact: true }).waitFor();
  await message.press("Tab");
  await page.getByRole("button", { name: "Send (Enter)", exact: true }).waitFor();
  for (const [index, theme] of ["light", "dark"].entries()) {
    await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
    const color = await select.evaluate((element) => getComputedStyle(element).color);
    assert.notEqual(color, defaultColors[index]);
  }
  await page.getByRole("button", { name: "First chat" }).click();
  await page.getByRole("menuitem", { name: "Second chat" }).click();
  await page.waitForURL(`${base}/bot?chat=21`);
  await select.waitFor();
  await page.waitForFunction(() => (document.querySelector('[aria-label="Chat model profile"]') as HTMLSelectElement | null)?.disabled === false);
  assert.equal(await select.inputValue(), "");
  await page.getByRole("button", { name: "Second chat" }).click();
  await page.getByRole("menuitem", { name: "First chat" }).click();
  await page.waitForURL(`${base}/bot?chat=20`);
  await page.waitForFunction(() => (document.querySelector('[aria-label="Chat model profile"]') as HTMLSelectElement | null)?.value === "p1");
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => (document.querySelector('[aria-label="Chat model profile"]') as HTMLSelectElement | null)?.value === "p1");
});

test("stats dashboard switches from all bots to a bot-specific view", { skip: !browserPath, timeout: 30000 }, async (t) => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0 } });
  await server.listen();
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  t.after(async () => { await browser?.close(); await server.close(); });
  const address = server.httpServer?.address();
  assert.ok(address && typeof address !== "string");
  browser = await chromium.launch({ executablePath: browserPath, headless: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const statsRequests: Array<string | null> = [];
  const bots = [
    { id: 1, slug: "bot", name: "Bot", chatCount: 1, routineCount: 0, pinnedChats: [] },
    { id: 2, slug: "other", name: "Other", chatCount: 1, routineCount: 0, pinnedChats: [] },
  ];
  const metrics = {
    responses: 2, responsesWithUsage: 2, inputTokens: 100, outputTokens: 40, cacheReadTokens: 10,
    cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 140, cost: 0.01, providerReportedCost: 0,
    catalogEstimatedCost: 0.01, costResponses: 2, providerCostResponses: 0, estimatedCostResponses: 2,
    durationMs: 2000, timedResponses: 2, toolCalls: 1, toolErrors: 0,
  };
  const snapshot = (botId?: number) => {
    const items = bots.map((bot) => ({ ...metrics, conversations: 1, botId: bot.id, botName: bot.name, botSlug: bot.slug }))
      .filter((bot) => botId === undefined || bot.botId === botId);
    const total = { ...metrics, conversations: items.length };
    const period = {
      totals: total,
      bots: items,
      models: [{ ...metrics, conversations: 1, provider: "openai", model: "example-model", api: "openai-completions" }],
      daily: [{ ...metrics, date: "2026-12-30" }],
    };
    return { generatedAt: new Date().toISOString(), periods: { "7d": period, "30d": period, "90d": period } };
  };
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/stats") {
      statsRequests.push(url.searchParams.get("bot"));
      await route.fulfill({ json: snapshot(Number(url.searchParams.get("bot")) || undefined) });
      return;
    }
    const body = url.pathname === "/api/plugins" ? { plugins: [] }
      : url.pathname === "/api/startup-failure" ? { failure: null } : {};
    await route.fulfill({ json: body });
  });
  await page.addInitScript({ content: `
    class FakeSocket {
      static OPEN = 1; readyState = 0;
      constructor() {
        setTimeout(() => {
          this.readyState = 1; this.onopen?.();
          this.onmessage?.({ data: JSON.stringify({ type: "bots", bots: { bots: ${JSON.stringify(bots)}, activeBotId: 1 } }) });
        }, 0);
      }
      send() {}
      close() { this.readyState = 3; this.onclose?.(); }
    }
    Object.defineProperty(window, "WebSocket", { value: FakeSocket });
  ` });
  const base = `http://127.0.0.1:${address.port}`;
  await page.goto(`${base}/stats`, { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "Your bots, in numbers" }).waitFor();
  await page.getByRole("heading", { name: "Usage over time" }).waitFor();
  assert.equal(await page.locator(".stats-card").count(), 4);
  await page.locator(".stats-bot-link").filter({ hasText: "Other" }).click();
  await page.getByRole("heading", { name: "Other at a glance" }).waitFor();
  assert.ok(statsRequests.includes(null));
  assert.ok(statsRequests.includes("2"));
});
