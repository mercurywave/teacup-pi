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
import { initializeSoul, readSoul } from "./soul.js";
import { createSubagentExtension } from "./subagents.js";
import type { RoutineManager } from "./routines.js";

export async function openHarness(
  config: Config,
  builtInSkillsDir = fileURLToPath(new URL("../skills/", import.meta.url)),
  routines?: RoutineManager,
): Promise<Harness> {
  const chatDir = path.join(config.dataDir, "chats");
  const workspace = path.join(config.dataDir, "workspace");
  const home = path.join(config.dataDir, "home");
  const skillsDir = path.join(config.dataDir, "skills");
  await Promise.all([mkdir(chatDir, { recursive: true }), mkdir(workspace, { recursive: true }), mkdir(home, { recursive: true }), mkdir(skillsDir, { recursive: true }), initializeSoul(config.dataDir)]);
  const models = createModels();
  let agent: {
    model?: { provider: "configured"; modelId: string };
    cwd: string;
    thinkingLevel: "off";
    instructions: string;
  } = {
    cwd: workspace,
    thinkingLevel: "off",
    instructions: 
`You are a personal assistant called Teacup running in a Docker container.
Work in the configured workspace, as anything else may be wiped on restart.
The user typically interacts with you via a web UI that you can partially customize when asked.`.trimEnd(),
  };
  if (config.baseUrl && config.model) {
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
    agent = {
      ...agent,
      model: { provider: "configured", modelId: config.model },
    };
  }
  const registry = createRegistry();
  registry.install(CodingTools);
  registry.install(createSubagentExtension(workspace));
  if (routines) registry.install(routines.extension());
  registry.install(defineExtension({
    name: "soul",
    sections: [section("soul", async () => (await readSoul(config.dataDir)) || undefined)],
  }));
  registry.install(defineExtension({
    name: "skills",
    sections: [section("skills", async () => {
      await Promise.all([readdir(skillsDir), readdir(builtInSkillsDir)]);
      const result = loadSkills({ cwd: workspace, agentDir: home, skillPaths: [skillsDir, builtInSkillsDir], includeDefaults: false });
      for (const diagnostic of result.diagnostics) console.error("Pi skill diagnostic:", diagnostic);
      return formatSkillsForPrompt(result.skills) || undefined;
    }, { tag: false })],
  }));
  const harness = await Harness.open(await openNodeSqliteStorage(path.join(chatDir, "harness.sqlite")), {
    models,
    registry,
    env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? workspace }),
    conversationCreated: (tx, conversation) => configure(tx, conversation.id, agent),
    onReport: (report) => console.error("Pi Durable report:", report),
  }, context);
  try {
    // The Compose model is the global selection, including for chats created before a configuration change.
    let cursor: Cursor | undefined;
    do {
      const page = await harness.commit((tx) => tx.scanConversations({}, 100, cursor), context);
      for (const record of page.items) {
        const conversation = await harness.conversation(record.id, context);
        if (conversation) {
          await conversation.configure({
            model: agent.model ?? null,
            cwd: workspace,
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
