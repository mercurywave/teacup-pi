---
name: browser
description: Use headless Chromium to test web pages, inspect browser errors, and take screenshots.
---

# Browser testing

The Teacup Docker image includes `/usr/bin/chromium` and Playwright Core at
`/app/node_modules/playwright-core/index.mjs`. Use these rather than installing another browser.
Run a Node.js script with an absolute import so it works from any workspace. For example, replace
the URL with the app being tested:

```bash
node --input-type=module <<'NODE'
import { chromium } from "/app/node_modules/playwright-core/index.mjs";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const screenshot = path.join(await mkdtemp(path.join(os.tmpdir(), "teacup-browser-")), "screenshot.png");
const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  page.on("pageerror", error => console.error("Page error:", error));
  page.on("console", message => {
    if (message.type() === "error") console.error("Console error:", message.text());
  });
  const response = await page.goto("http://127.0.0.1:3000/", { waitUntil: "domcontentloaded" });
  console.log("HTTP status:", response?.status());
  console.log("Title:", await page.title());
  await page.screenshot({ path: screenshot });
  console.log("Screenshot:", screenshot);
} finally {
  await browser.close();
}
NODE
```

Use Playwright locators, interactions, and assertions appropriate to the task, and inspect failed
requests and console errors when relevant. The app must be running and reachable from the container.
Hosted apps may need their `/apps/<id>/` prefix and a paired Teacup session when tested through the
proxy; see the host-apps skill. Test different viewport sizes when appropriate.

Use the `read` tool on the screenshot to send it to the model. Visual interpretation requires a
vision-capable model and compatible provider. Keep screenshots within the read tool's image limits;
prefer viewport screenshots over very large full-page images. Screenshots and browser output may
contain private data and are sent to the model provider. Remove the temporary screenshot and its
directory when done.

Playwright launches Chromium without its own sandbox by default. Browse only trusted pages; the
browser runs with the container user's permissions and network access. Do not expose a debugging
port or use a persistent browser profile containing credentials.
