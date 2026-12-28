import { sharedWorkspace, type Bot, type BotStore } from "./bots.js";
import { readSoul } from "./soul.js";

export const imageInstructions = "To show an image you made in chat, save a JPEG, PNG, GIF or WebP in your working directory and include it in your reply as Markdown, for example ![Screenshot](./screenshots/example.png). Use a path relative to your working directory, not an absolute path.";

export async function botInstructions(bot: Bot, dataDir: string, bots: BotStore): Promise<string> {
  const paths = bots.paths(bot);
  const soul = await readSoul(paths.directory);
  return [
    `You are ${bot.name}, a personal assistant running in a Docker container.
Your bot name is "${bot.name}" and your bot slug is "${bot.slug}". Always use both identity fields correctly.
Your working directory is ${paths.workspace}. Name that exact directory when explaining where you work.
Shared projects live in ${sharedWorkspace(dataDir)}. Use shared work only when the user asks for it.`,
    imageInstructions,
    soul ? `# Soul\n${soul}` : "",
  ].filter(Boolean).join("\n\n").trim();
}
