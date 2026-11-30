import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createApp } from "./app.js";
import { readConfig } from "./config.js";
import { openHarness } from "./harness.js";
import { Auth } from "./auth.js";
import { runStartup } from "./startup.js";
import { PluginManager } from "./plugins.js";
import { closePluginControl, openPluginControl } from "./plugin-control.js";

const config = readConfig();
const auth = new Auth(config.dataDir);
const harness = await openHarness(config);
const plugins = new PluginManager(config.dataDir, config.port);
const control = await openPluginControl(config.dataDir, plugins);
const { server, sockets, pluginSockets, broadcastSessions } = createApp(harness, path.resolve("dist/client"), {
  llmConfigured: Boolean(config.baseUrl && config.model),
  auth,
  dataDir: config.dataDir,
  allowedHosts: config.allowedHosts,
  plugins,
});
const startupAbort = new AbortController();
let startup: Promise<void> | undefined;
server.listen(config.port, config.host, () => {
  console.log(`Teacup listening on ${config.host}:${config.port}`);
  if (!startupAbort.signal.aborted) {
    startup = (async () => {
      try { await runStartup(config.dataDir, harness, broadcastSessions, startupAbort.signal); }
      catch (error) { console.error("Startup recovery failed:", error); }
      if (!startupAbort.signal.aborted) {
        try { await plugins.reload(); }
        catch (error) { console.error("Plugin registry failed:", error); }
      }
    })();
  }
});

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  startupAbort.abort();
  for (const socket of sockets.clients) socket.terminate();
  for (const socket of pluginSockets.keys()) socket.destroy();
  server.close();
  for (const close of [
    () => startup,
    () => closePluginControl(control, config.dataDir),
    () => plugins.shutdown(),
    () => harness.close(BACKGROUND_CONTEXT),
  ]) {
    try { await close(); }
    catch (error) {
      console.error("Shutdown failed:", error);
      process.exitCode = 1;
    }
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
