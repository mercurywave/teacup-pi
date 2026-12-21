#!/usr/bin/env node
import { BotStore } from "./bots.js";
import { readConfig } from "./config.js";
import { pluginControlRequest } from "./plugin-control.js";
import { readPlugins } from "./plugins.js";

async function main() {
  const [action, id, ...extra] = process.argv.slice(2);
  if (!action || extra.length || !["lint", "list", "status", "reload", "logs", "start", "stop", "restart"].includes(action)
    || (["logs", "start", "stop", "restart"].includes(action) ? !id : Boolean(id))) {
    throw new Error("Usage: teacup-plugins lint|list|status|reload | teacup-plugins logs|start|stop|restart <id>");
  }
  const config = readConfig();
  if (action === "lint") {
    // The store is opened read-only in spirit: lint only resolves `bot` references to slugs.
    const bots = new BotStore(config.dataDir);
    try {
      const plugins = await readPlugins(config.dataDir, config.port, bots);
      console.log(`Registry valid: ${plugins.length} plugin(s).`);
    } finally {
      bots.close();
    }
    return;
  }
  const result = await pluginControlRequest(config.dataDir, action === "status" ? "list" : action, id);
  if (action === "logs" && typeof result === "object" && result !== null && "logs" in result) console.log(result.logs);
  else console.log(JSON.stringify(result, null, 2));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
