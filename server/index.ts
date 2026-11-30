import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createApp } from "./app.js";
import { readConfig } from "./config.js";
import { openHarness } from "./harness.js";
import { Auth } from "./auth.js";
import { runStartup } from "./startup.js";

const config = readConfig();
const auth = new Auth(config.dataDir);
const harness = await openHarness(config);
const { server, sockets, broadcastSessions } = createApp(harness, path.resolve("dist/client"), {
  llmConfigured: Boolean(config.baseUrl && config.model),
  auth,
  dataDir: config.dataDir,
  allowedHosts: config.allowedHosts,
});
const startupAbort = new AbortController();
let startup: Promise<void> | undefined;
server.listen(config.port, config.host, () => {
  console.log(`Teacup listening on ${config.host}:${config.port}`);
  if (!startupAbort.signal.aborted) {
    startup = runStartup(config.dataDir, harness, broadcastSessions, startupAbort.signal).catch((error: unknown) => {
      console.error("Startup recovery failed:", error);
    });
  }
});

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  startupAbort.abort();
  for (const socket of sockets.clients) socket.terminate();
  server.close();
  try {
    await startup;
    await harness.close(BACKGROUND_CONTEXT);
  } catch (error) {
    console.error("Shutdown failed:", error);
    process.exitCode = 1;
  }
}
process.on("SIGTERM", () => { void shutdown(); });
process.on("SIGINT", () => { void shutdown(); });
void harness.closed.then((end) => {
  if (end.kind === "failed") {
    console.error("Harness storage failed:", end.error);
    process.exitCode = 1;
    void shutdown();
  }
});
