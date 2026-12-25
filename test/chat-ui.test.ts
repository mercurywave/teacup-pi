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
  page.setDefaultTimeout(5000);
  page.on("pageerror", (error) => console.error("Browser error:", error));
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const body = url.pathname === "/api/plugins" ? { plugins: [] }
      : url.pathname === "/api/startup-failure" ? { failure: null } : {};
    await route.fulfill({ json: body });
  });
  await page.addInitScript({ content: `
    const bots = [
      { id: 1, slug: "bot", name: "Default", chatCount: 0, routineCount: 0 },
      { id: 2, slug: "other", name: "Other", chatCount: 2, routineCount: 0 },
    ];
    const sessions = [
      { id: 21, botId: 2, title: "Newest chat", createdAt: null, isRoutine: false },
      { id: 20, botId: 2, title: "Earlier chat", createdAt: null, isRoutine: false },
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
});
