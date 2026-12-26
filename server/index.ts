import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createApp } from "./app.js";
import { readConfig } from "./config.js";
import { BotStore } from "./bots.js";
import { openHarness } from "./harness.js";
import { Auth } from "./auth.js";
import { runStartup } from "./startup.js";
import { PluginManager } from "./plugins.js";
import { closePluginControl, openPluginControl } from "./plugin-control.js";
import { initializeStartupFailure, readStartupFailure } from "./startup-failure.js";
import { RoutineManager } from "./routines.js";
import { BoardManager } from "./board.js";
import { closeBoardControl, openBoardControl } from "./board-control.js";

const config = readConfig();
const auth = new Auth(config.dataDir);
const bots = new BotStore(config.dataDir);
const bot = bots.ensureDefault();
const botPaths = bots.paths(bot);
const routines = await RoutineManager.open(config.dataDir, bots);
const harness = await openHarness(config, bot, botPaths, { routines, deferResume: true });
const board = new BoardManager(config.dataDir, bots, harness);
const boardControl = await openBoardControl(config.dataDir, board, bots);
await board.start();
harness.resume();
routines.attachHarness(harness);
routines.attachTaskStore(board.store);
routines.start();
const plugins = new PluginManager(config.dataDir, config.port, bots);
const control = await openPluginControl(config.dataDir, plugins);
await initializeStartupFailure(config.dataDir);

const getStartupFailure = () => readStartupFailure(config.dataDir);

const { server, sockets, pluginSockets, broadcastSessions, broadcastStartupFailure: broadcastStartupFailureRef, closeChatMetadata, closeNotificationSettings, closeTimezoneSettings } = createApp(harness, path.resolve("dist/client"), {
  llmConfigured: Boolean(config.baseUrl),
  auth,
  dataDir: config.dataDir,
  bots,
  allowedHosts: config.allowedHosts,
  timezone: config.timezone,
  timezoneConfigured: config.timezoneConfigured,
  plugins,
  routines,
  board,
  getStartupFailure,
  onRoutineRun: (botId) => { void broadcastSessions(bots.get(botId) ?? bot); },
  retryStartup: () => {
    if (startupRetry) return startupRetry;
    const newAbort = new AbortController();
    startupRetry = (async () => {
      try {
        await runStartup(config.dataDir, broadcastStartupFailureRef, newAbort.signal);
      } catch (error) {
        console.error("Startup retry failed:", error);
      }
      if (!newAbort.signal.aborted) {
        try { await plugins.reload(); }
        catch (error) { console.error("Plugin registry failed:", error); }
      }
      startupRetry = undefined;
    })();
    return startupRetry;
  },
});

// Alias for use in the initial startup phase (same function)
const broadcastStartupFailure = broadcastStartupFailureRef;

const startupAbort = new AbortController();
let startup: Promise<void> | undefined;
let startupRetry: Promise<void> | undefined;
server.listen(config.port, config.host, () => {
  console.log(`Teacup listening on ${config.host}:${config.port}`);
  if (!startupAbort.signal.aborted) {
    startup = (async () => {
      try { await runStartup(config.dataDir, broadcastStartupFailure, startupAbort.signal); }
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
    () => closeBoardControl(boardControl, config.dataDir),
    () => board.close(),
    () => closePluginControl(control, config.dataDir),
    () => plugins.shutdown(),
    () => harness.close(BACKGROUND_CONTEXT),
    () => routines.close(),
    closeChatMetadata,
    closeNotificationSettings,
    closeTimezoneSettings,
    () => bots.close(),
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