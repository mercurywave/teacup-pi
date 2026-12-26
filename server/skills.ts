import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { loadSkills } from "@earendil-works/pi-coding-agent";
import type { BotPaths } from "./bots.js";

export const BUILT_IN_SKILLS_DIR = fileURLToPath(new URL("../skills/", import.meta.url));

export interface BotSkill {
  name: string;
  description: string;
  content: string;
  source: "bot" | "built-in";
  disableModelInvocation: boolean;
}

export function skillBody(markdown: string): string {
  if (!markdown.startsWith("---")) return markdown.trim();
  const end = markdown.indexOf("\n---", 3);
  if (end === -1) return markdown.trim();
  return markdown.slice(end + 4).trim();
}

export async function listBotSkills(paths: BotPaths, builtInSkillsDir = BUILT_IN_SKILLS_DIR): Promise<BotSkill[]> {
  const result = loadSkills({
    cwd: paths.workspace,
    agentDir: paths.home,
    skillPaths: [paths.skills, builtInSkillsDir],
    includeDefaults: false,
  });
  const botRoot = path.resolve(paths.skills);
  const skills = await Promise.all(result.skills.map(async (skill) => {
    const filePath = path.resolve(skill.filePath);
    const botRelative = path.relative(botRoot, filePath);
    const source: BotSkill["source"] = botRelative !== ".." && !botRelative.startsWith(`..${path.sep}`) && !path.isAbsolute(botRelative)
      ? "bot"
      : "built-in";
    let content = "";
    try {
      content = skillBody(await readFile(filePath, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return {
      name: skill.name,
      description: skill.description,
      content,
      source,
      disableModelInvocation: skill.disableModelInvocation,
    };
  }));
  return skills.sort((left, right) => left.name.localeCompare(right.name));
}
