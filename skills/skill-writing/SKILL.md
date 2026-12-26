---
name: skill-writing
description: Create, update, validate, and deploy Agent Skills as SKILL.md files for a Teacup bot or as built-in repository skills.
---

# Writing Agent Skills

Use this workflow when asked to add or improve a skill.

1. Confirm where the skill belongs:
   - A bot skill belongs under `/data/bots/<slug>/skills/<skill-name>/SKILL.md`. It is private to that bot and applies to all of that bot's chats.
   - A built-in skill belongs under `skills/<skill-name>/SKILL.md` in the Teacup repository and is shared by every bot. Deploying a change requires rebuilding and recreating the container.
   - Do not edit a bot's private skill when the request clearly intends a repository change, and do not add an application-wide skill when only one bot needs it.
2. Choose a routing-focused name and description. Names use lowercase letters, numbers, and hyphens, with no leading, trailing, or consecutive hyphens; keep names at 64 characters or fewer and descriptions at 1024 characters or fewer. Match the parent directory name. The description should state both the skill's purpose and when it should be used.
3. Create the skill directory and a `SKILL.md` file with YAML frontmatter, followed by concise Markdown instructions:

   ```markdown
   ---
   name: example-skill
   description: Do a specific kind of work. Use when the user asks for this workflow or this type of task.
   ---

   # Example skill

   Use direct, imperative steps. Include relevant paths, commands, validation, and failure handling.
   ```

   Supported frontmatter includes `name`, `description`, `license`, `compatibility`, `metadata`, `allowed-tools`, and `disable-model-invocation`. In Teacup, a bot skill with `disable-model-invocation: true` is hidden from model advertisement but may collide with and override an advertised built-in skill. Do not rely on explicit `/skill:name` invocation: Teacup does not provide Pi's skill command.
4. Keep the skill focused. Put detailed on-demand guidance in `SKILL.md`; add small scripts, references, templates, or assets beside it only when they are genuinely needed. Prefer stable relative paths such as `references/example.md` or `scripts/example.mjs`, and explain how to resolve them.
5. Preserve existing conventions. Use imperative instructions, avoid repeating general agent behavior, and do not embed secrets or credentials. Be explicit about destructive operations, permissions, persistence, external side effects, and required confirmation.
6. For a bot skill, create or edit the file inside that bot's skills directory. Teacup discovers changes on the next model request, even in existing chats.
7. For a built-in skill, add the directory under `skills/`, update directly related documentation or tests, and verify that the build copies it. The repository build copies the entire `skills/` directory into `dist/skills`, and the Docker image deploys that directory to `/app/dist/skills`.
8. Validate the result:
   - Verify the frontmatter is valid YAML and the declared name matches the directory.
   - Verify the description names a clear use case.
   - Inspect every referenced file and command.
   - Run the relevant tests or a focused smoke check that creates a mock harness and confirms the skill is advertised.
   - Check server logs for Pi skill diagnostics, especially malformed frontmatter or name collisions.
   - Trigger a task that should match the description and verify that the agent reads `SKILL.md` and follows the workflow.
9. Report the deployed location, whether it is bot-scoped or built-in, and any container rebuild or recreation needed. A bot skill takes precedence over a built-in skill with the same name.
