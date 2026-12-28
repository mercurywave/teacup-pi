import { mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { formatSkillsForPrompt, loadSkills } from "@earendil-works/pi-coding-agent";
import { configure, createRegistry, defineExtension, Harness, section, type Cursor } from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import type { Config } from "./config.js";
import { sharedWorkspace, type Bot, type BotPaths, DEFAULT_BOT_NAME, DEFAULT_BOT_SLUG } from "./bots.js";
import { initializeSoul, readSoul } from "./soul.js";
import { createSubagentExtension } from "./subagents.js";
import { ChatMetadataStore } from "./chat-metadata.js";
import { gitShellEnv } from "./git-credentials.js";
import type { RoutineManager } from "./routines.js";
import { attachModelSettings, ModelSettingsService } from "./model-settings.js";
import { BoardStore } from "./board-store.js";
import { BUILT_IN_SKILLS_DIR } from "./skills.js";
import { imageInstructions } from "./conversation-instructions.js";

export { BUILT_IN_SKILLS_DIR } from "./skills.js";

export interface HarnessOptions {
  /** Skills shipped with the container, shared by every bot. */
  builtInSkillsDir?: string;
  routines?: RoutineManager;
  /** Let the caller reconcile durable background work before explicitly resuming scheduling. */
  deferResume?: boolean;
  /**
   * The shared, application-level workspace. Defaults to `<dataDir>/workspace`; tests may point it
   * elsewhere.
   */
  sharedWorkspace?: string;
}

/**
 * The contract that keeps the two workspaces straight. The private workspace is the default, so a
 * slip lands in scratch space rather than on shared code; working with shared projects has to be
 * deliberate and explicit.
 */
function baseInstructions(bot: Bot, shared: string): string {
  return `You are ${bot.name}, a personal assistant running in a Docker container.
Your bot name is "${bot.name}" and your bot slug is "${bot.slug}". Always use both identity fields correctly.
Your working directory is your private workspace. Use it for your own notes, drafts, and temporary experiments; anything outside it may be wiped on restart.
Shared projects live in ${shared}: checked-out repositories, hosted apps, and startup.js. Name that directory explicitly when you mean shared work, and read from and write there only when the user asks for shared work.
Never delete or restructure anything in ${shared} unless the user asks you to; other bots and hosted apps depend on it.
The user typically interacts with you via a web UI that you can partially customize when asked.
${imageInstructions}`.trimEnd();
}

/**
 * Opens the shared harness database. One database holds the transcripts of every bot, while each
 * bot contributes its own soul, private workspace, home, and skills through the per-conversation
 * agent configuration applied at creation time. The shared workspace is created here too, because
 * startup and hosted apps resolve against it.
 */
export async function openHarness(
  config: Config,
  bot: Bot = { id: 1, slug: DEFAULT_BOT_SLUG, name: DEFAULT_BOT_NAME, createdAt: new Date().toISOString() },
  paths: BotPaths,
  options: HarnessOptions = {},
): Promise<Harness> {
  const builtInSkillsDir = options.builtInSkillsDir ?? BUILT_IN_SKILLS_DIR;
  const shared = options.sharedWorkspace ?? sharedWorkspace(config.dataDir);
  await Promise.all([
    mkdir(paths.workspace, { recursive: true }),
    mkdir(paths.home, { recursive: true }),
    mkdir(paths.skills, { recursive: true }),
    mkdir(shared, { recursive: true }),
    initializeSoul(paths.directory),
  ]);
  const modelSettings = new ModelSettingsService(config);
  const model = modelSettings.reference(bot.id);
  const initialSettings = modelSettings.effective(bot.id);
  const chatMetadata = new ChatMetadataStore(config.dataDir);
  const boardStore = new BoardStore(config.dataDir);
  const registry = createRegistry();
  const codeModeSandbox = new CodemodeSandbox();
  const codeModeExtension = createCodemodeExtension({ sandbox: codeModeSandbox });
  registry.install(CodingTools);
  registry.install(codeModeExtension);
  registry.install(createSubagentExtension(paths.workspace, (parent, child) => chatMetadata.associateChild(parent, child), codeModeExtension));
  if (options.routines) registry.install(options.routines.extension());
  registry.install(defineExtension({
    name: "skills",
    sections: [section("skills", async () => {
      await Promise.all([readdir(paths.skills), readdir(builtInSkillsDir)]);
      // Bot skills are listed first so they take precedence over shared built-in skills of the same name.
      const result = loadSkills({
        cwd: paths.workspace,
        agentDir: paths.home,
        skillPaths: [paths.skills, builtInSkillsDir],
        includeDefaults: false,
      });
      for (const diagnostic of result.diagnostics) console.error("Pi skill diagnostic:", diagnostic);
      return formatSkillsForPrompt(result.skills) || undefined;
    }, { tag: false })],
  }));
  let harness: Harness;
  try {
    harness = await Harness.open(await openNodeSqliteStorage(path.join(config.dataDir, "chats", "harness.sqlite")), {
      models: modelSettings.models,
      registry,
      env: ({ cwd, conversationId }) => new NodeExecutionEnv({
        cwd: cwd ?? paths.workspace,
        shellEnv: gitShellEnv(config.dataDir, chatMetadata.botIdForConversation(conversationId)),
      }),
      conversationCreated: (tx, conversation) => configure(tx, conversation.id, {
        model,
        cwd: paths.workspace,
        thinkingLevel: initialSettings.thinkingLevel,
        compaction: initialSettings.compaction,
        extensions: initialSettings.codeModeEnabled ? null : { remove: [codeModeExtension] },
        instructions: baseInstructions(bot, shared),
      }),
      onReport: (report) => console.error("Pi Durable report:", report),
    }, context);
  } catch (error) {
    await codeModeSandbox.close();
    chatMetadata.close();
    boardStore.close();
    modelSettings.close();
    throw error;
  }
  attachModelSettings(harness, modelSettings, codeModeExtension);
  void harness.closed.then(async () => {
    try {
      await codeModeSandbox.close();
    } catch (error) {
      console.error("Could not close Pi code mode sandbox:", error);
    } finally {
      chatMetadata.close();
      boardStore.close();
      modelSettings.close();
    }
  });
  try {
    let cursor: Cursor | undefined;
    do {
      const page = await harness.commit((tx) => tx.scanConversations({}, 100, cursor), context);
      for (const record of page.items) {
        const conversation = await harness.conversation(record.id, context);
        if (conversation) {
          const soul = await readSoul(paths.directory);
          const metadata = chatMetadata.get(record.id);
          const botId = chatMetadata.botIdForConversation(record.id) ?? bot.id;
          const settings = modelSettings.effective(botId);
          const profile = metadata && !metadata.isRoutine && !metadata.isTask ? boardStore.chatProfile(botId, record.id) : undefined;
          await conversation.configure({
            model: modelSettings.reference(botId, profile?.model) ?? null,
            cwd: paths.workspace,
            thinkingLevel: profile?.thinkingLevel ?? settings.thinkingLevel,
            compaction: settings.compaction,
            extensions: settings.codeModeEnabled ? null : { remove: [codeModeExtension] },
            instructions: `${baseInstructions(bot, shared)}${soul ? `\n\n# Soul\n${soul}` : ""}`,
          }, context);
        }
      }
      cursor = page.next;
    } while (cursor);
    if (!options.deferResume) harness.resume();
    return harness;
  } catch (error) {
    await harness.close(context);
    throw error;
  }
}