import { mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { formatSkillsForPrompt, loadSkills } from "@earendil-works/pi-coding-agent";
import { configure, createRegistry, defineExtension, Harness, section, type Cursor } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import type { Config } from "./config.js";
import { sharedWorkspace, type Bot, type BotPaths, DEFAULT_BOT_NAME, DEFAULT_BOT_SLUG } from "./bots.js";
import { initializeSoul, readSoul } from "./soul.js";
import { createSubagentExtension } from "./subagents.js";
import { ChatMetadataStore } from "./chat-metadata.js";
import { gitShellEnv } from "./git-credentials.js";
import type { RoutineManager } from "./routines.js";

export const BUILT_IN_SKILLS_DIR = fileURLToPath(new URL("../skills/", import.meta.url));

export interface HarnessOptions {
  /** Skills shipped with the container, shared by every bot. */
  builtInSkillsDir?: string;
  routines?: RoutineManager;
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
The user typically interacts with you via a web UI that you can partially customize when asked.`.trimEnd();
}

function modelFor(config: Config) {
  const models = createModels();
  if (!config.baseUrl || !config.model) return { models, model: undefined };
  models.setProvider(createProvider({
    id: "configured",
    name: "Configured OpenAI-compatible provider",
    baseUrl: config.baseUrl,
    auth: { apiKey: { name: "Configured key", resolve: async () => ({ auth: { apiKey: config.apiKey } }) } },
    models: [{
      id: config.model,
      name: config.model,
      api: "openai-completions",
      provider: "configured",
      baseUrl: config.baseUrl,
      reasoning: false,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: config.contextWindow,
      maxTokens: config.maxTokens,
    }],
    api: openAICompletionsApi(),
  }));
  return { models, model: { provider: "configured" as const, modelId: config.model } };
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
  const { models, model } = modelFor(config);
  const chatMetadata = new ChatMetadataStore(config.dataDir);
  const registry = createRegistry();
  registry.install(CodingTools);
  registry.install(createSubagentExtension(paths.workspace, (parent, child) => chatMetadata.associateChild(parent, child)));
  if (options.routines) registry.install(options.routines.extension(bot));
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
      models,
      registry,
      env: ({ cwd, conversationId }) => new NodeExecutionEnv({
        cwd: cwd ?? paths.workspace,
        shellEnv: gitShellEnv(config.dataDir, chatMetadata.botIdForConversation(conversationId)),
      }),
      conversationCreated: (tx, conversation) => configure(tx, conversation.id, {
        model,
        cwd: paths.workspace,
        thinkingLevel: "off",
        instructions: baseInstructions(bot, shared),
      }),
      onReport: (report) => console.error("Pi Durable report:", report),
    }, context);
  } catch (error) {
    chatMetadata.close();
    throw error;
  }
  void harness.closed.then(() => chatMetadata.close());
  try {
    // The model is a global configuration, so it is re-applied to every conversation, including
    // ones created before a configuration change. Bot-specific settings (instructions, cwd) are
    // set per conversation at creation and are deliberately not re-applied here.
    let cursor: Cursor | undefined;
    do {
      const page = await harness.commit((tx) => tx.scanConversations({}, 100, cursor), context);
      for (const record of page.items) {
        const conversation = await harness.conversation(record.id, context);
        if (conversation) {
          const soul = await readSoul(paths.directory);
          await conversation.configure({
            model: model ?? null,
            cwd: paths.workspace,
            thinkingLevel: "off",
            instructions: `${baseInstructions(bot, shared)}${soul ? `\n\n# Soul\n${soul}` : ""}`,
          }, context);
        }
      }
      cursor = page.next;
    } while (cursor);
    harness.resume();
    return harness;
  } catch (error) {
    await harness.close(context);
    throw error;
  }
}