import type { Harness } from "@earendil-works/pi-durable";
import { BotStore, type Bot } from "../server/bots.js";
import type { Config } from "../server/config.js";
import { openHarness, type HarnessOptions } from "../server/harness.js";

export interface DefaultHarness {
  harness: Harness;
  bots: BotStore;
  bot: Bot;
  /** Closes the bot store opened here. Call after the harness is closed. */
  close: () => void;
}

/**
 * Opens the harness for the default bot of a fresh data directory, creating the bot store and the
 * bot's directories. Tests that only need a harness still get one call.
 *
 * The returned `close` closes the bot store opened here, and any store a later call opened for the
 * same data directory, so a test that reopens the harness does not leak a locked database.
 */
export async function openDefaultHarness(
  config: Config,
  builtInSkillsDirOrOptions?: string | HarnessOptions,
  shared?: { bots?: BotStore },
): Promise<DefaultHarness> {
  // A caller may pass the store it already opened, so the database is not opened twice.
  const bots = shared?.bots ?? new BotStore(config.dataDir);
  openStores.set(config.dataDir, [...(openStores.get(config.dataDir) ?? []), bots]);
  const bot = bots.ensureDefault();
  const options: HarnessOptions = typeof builtInSkillsDirOrOptions === "string"
    ? { builtInSkillsDir: builtInSkillsDirOrOptions }
    : builtInSkillsDirOrOptions ?? {};
  const harness = await openHarness(config, bot, bots.paths(bot), options);
  return {
    harness,
    bots,
    bot,
    close: () => {
      for (const store of openStores.get(config.dataDir) ?? []) store.close();
      openStores.delete(config.dataDir);
    },
  };
}

// Bot stores opened per data directory, so reopening a harness can release the previous one.
const openStores = new Map<string, BotStore[]>();