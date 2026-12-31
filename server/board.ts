import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { configure, type ConversationId, type Harness } from "@earendil-works/pi-durable";
import type { ImageAttachment } from "../shared/protocol.js";
import { BoardStore, type BoardProfile, type BoardTask } from "./board-store.js";
import { type BotStore } from "./bots.js";
import { ChatMetadataStore } from "./chat-metadata.js";
import { botInstructions } from "./conversation-instructions.js";
import { codeModeExtensionFor, modelSettingsFor } from "./model-settings.js";

type Conversation = NonNullable<Awaited<ReturnType<Harness["conversation"]>>>;
type Active = { conversation?: Conversation; stopRequested: boolean };

function answerText(entry: { readonly model?: readonly unknown[] } | undefined): string {
  if (!entry?.model) return "";
  const texts: string[] = [];
  for (const item of entry.model) {
    if (typeof item !== "object" || item === null || !("role" in item) || item.role !== "assistant"
      || !("content" in item) || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (typeof part === "object" && part !== null && "type" in part && part.type === "text"
        && "text" in part && typeof part.text === "string") texts.push(part.text);
    }
  }
  return texts.join("\n").trim();
}

function outcome(text: string): { status: "review" | "needs_input"; summary: string } | undefined {
  const match = text.match(/(?:^|\n)TEACUP_TASK_OUTCOME:\s*(\{[^\n]*\})\s*$/);
  if (!match) return undefined;
  try {
    const value: unknown = JSON.parse(match[1]);
    if (typeof value !== "object" || value === null || !("status" in value) || !("summary" in value)
      || (value.status !== "review" && value.status !== "needs_input")
      || typeof value.summary !== "string" || !value.summary.trim()) return undefined;
    return { status: value.status, summary: value.summary.trim() };
  } catch {
    return undefined;
  }
}

export class BoardManager {
  readonly store: BoardStore;
  private readonly metadata: ChatMetadataStore;
  private readonly active = new Map<string, Active>();
  private started = false;
  private closing = false;

  constructor(private readonly dataDir: string, private readonly bots: BotStore, private readonly harness: Harness) {
    this.store = new BoardStore(dataDir);
    this.metadata = new ChatMetadataStore(dataDir);
  }

  async start(): Promise<void> {
    // The durable harness can resume work after a restart. Stop it before releasing any queue slot.
    for (const task of this.store.running()) {
      if (task.runChatId !== null) {
        const chat = await this.harness.conversation(task.runChatId as ConversationId, context);
        if (chat) {
          await chat.abort(context);
          await chat.waitForIdle(context);
        }
      }
      this.store.setRun(task.botId, task.id, "interrupted", "Server restarted during this task. Review the transcript and resume when ready.");
    }
    this.started = true;
    this.kick();
  }

  kick(): void {
    if (!this.started || this.closing) return;
    const settings = this.store.queue();
    if (settings.paused) return;
    while (this.active.size < settings.concurrency) {
      const task = this.store.next([...this.active.keys()]);
      if (!task) break;
      const profile = this.store.taskProfile(task);
      const active: Active = { stopRequested: false };
      this.active.set(task.id, active);
      this.store.setRun(task.botId, task.id, "running", null);
      void this.execute(task, active, profile).catch((error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error);
        console.error(`Board task ${task.id} failed:`, error);
        try { this.store.setRun(task.botId, task.id, "needs_input", detail); }
        catch (storeError) { console.error(`Could not record board task ${task.id} failure:`, storeError); }
      }).finally(() => {
        this.active.delete(task.id);
        this.kick();
      });
    }
  }

  async stop(botId: number, id: string): Promise<BoardTask> {
    const task = this.store.get(botId, id);
    const active = this.active.get(id);
    if (!active) {
      if (task.runState === "running") throw new Error("Task is still recovering; try again shortly");
      return task;
    }
    active.stopRequested = true;
    if (active.conversation) await active.conversation.abort(context);
    return this.store.get(botId, id);
  }

  resume(botId: number, id: string): BoardTask {
    const task = this.store.get(botId, id);
    if (task.runState === "running" || this.active.has(id)) throw new Error("Task is still running");
    if (task.status !== "runnable") throw new Error("Move the task to Runnable before resuming");
    const result = this.store.setRun(botId, id, "idle", null);
    this.kick();
    return result;
  }

  comment(botId: number, id: string, body: unknown, resubmit: unknown, images?: unknown): BoardTask {
    if (resubmit !== undefined && typeof resubmit !== "boolean") throw new Error("Resubmit must be true or false");
    const result = this.store.userComment(botId, id, body, resubmit === true, images);
    this.kick();
    return result;
  }

  bulkAction(botId: number, action: unknown): { count: number } {
    const count = this.store.bulkAction(botId, action);
    this.kick();
    return { count };
  }

  assertCanDeleteBot(botId: number): void {
    if (this.store.list(botId).some((task) => task.runState === "running")) {
      throw new Error("Stop the bot's running tasks before deleting it");
    }
  }

  private async execute(task: BoardTask, active: Active, profile: BoardProfile | undefined): Promise<void> {
    const bot = this.bots.get(task.botId);
    if (!bot) throw new Error("Task bot no longer exists");
    const paths = this.bots.paths(bot);
    const settings = modelSettingsFor(this.harness);
    let chat = task.runChatId === null ? undefined : await this.harness.conversation(task.runChatId as ConversationId, context);
    if (!chat) {
      chat = await this.harness.createConversation({ ownership: { kind: "ownerless" } }, context);
      this.metadata.markTask(chat.id, bot.id);
      this.store.setRun(bot.id, task.id, "running", null, chat.id);
    }
    active.conversation = chat;
    if (active.stopRequested || this.closing) {
      this.store.setRun(bot.id, task.id, "interrupted", "Stopped before the task started.");
      return;
    }
    const effective = settings.effective(bot.id);
    await this.harness.commit(async (tx) => configure(tx, chat!.id, {
      model: await settings.resolve(bot.id, profile?.model),
      cwd: paths.workspace,
      thinkingLevel: profile?.thinkingLevel ?? effective.thinkingLevel,
      compaction: effective.compaction,
      extensions: effective.codeModeEnabled ? null : { remove: [codeModeExtensionFor(this.harness)] },
      instructions: `${await botInstructions(bot, this.dataDir, this.bots)}\n\n# Board instructions\n${this.store.instructions(bot.id)}`,
    }), context);
    const comments = task.comments.map((comment) =>
      `[${comment.author}] ${comment.body}${comment.images.length ? `\n[${comment.images.length} image attachment(s)]` : ""}`).join("\n\n");
    const prompt = `Work on this Teacup board task. Investigate missing context, but ask for clarification if needed.
Task ID: ${task.id}
Title: ${task.title}
Description:
${task.description || "(none)"}
Tags:
${task.tags.length ? task.tags.join(", ") : "(none)"}
Priority:
${task.priority ?? "unset"}
Comments:
${comments || "(none)"}
${task.autoDone ? "Automatic completion is enabled for this task. When work succeeds, the runner will move it directly to Done." : ""}

During this run, do not call teacup-board comment, update, or move for this task. The board runner automatically saves your outcome summary as a comment and handles the status transition. Editing task details (including tags) during a run changes the task revision and prevents the automatic transition. Make changes in the project workspace instead.
If this task explicitly asks you to provide or show an image, save a JPEG, PNG, GIF, or WebP in your working directory and include it in your outcome summary as Markdown, for example ![Screenshot](./screenshots/example.png). The summary is posted as a board comment, where the image will be displayed. Do not include images unless the task explicitly requests one.

When you finish or need user input, end your final answer with exactly one line:
TEACUP_TASK_OUTCOME: {"status":"review","summary":"what changed and how it was checked"}
or:
TEACUP_TASK_OUTCOME: {"status":"needs_input","summary":"question or blocker"}
Use valid single-line JSON. Your summary will be posted as a task comment. Do not post it separately or mark the task done yourself.`;
    const queue = this.store.queue();
    let continuation = 0;
    let timeouts = 0;
    let input: string | Array<{ type: "text"; text: string } | ImageAttachment> = task.comments.some((comment) => comment.images.length)
      ? [{ type: "text", text: prompt }, ...task.comments.flatMap((comment) => comment.images)]
      : prompt;
    for (;;) {
      if (active.stopRequested || this.closing) {
        this.store.setRun(bot.id, task.id, "interrupted", "Stopped by user or server shutdown.");
        return;
      }
      const submission = await chat.submit({ type: "input", content: input, requestId: `board:${task.id}:${randomUUID()}` }, context);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timed = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), queue.timeoutHours * 60 * 60 * 1000);
      });
      const completion = (async () => {
        const result = await submission.wait(context);
        await chat.waitForIdle(context);
        return result;
      })();
      const settled = await Promise.race([completion, timed]);
      if (timer) clearTimeout(timer);
      if (settled === "timeout") {
        await chat.abort(context);
        if (active.stopRequested || this.closing) {
          this.store.setRun(bot.id, task.id, "interrupted", "Stopped by user or server shutdown.");
          return;
        }
        if (timeouts++ === 0) {
          input = "The previous run was stopped after reaching its time limit. Continue this task from the current conversation and workspace. End with the required TEACUP_TASK_OUTCOME line.";
          continue;
        }
        this.store.setRun(bot.id, task.id, "needs_input", "The task timed out twice. Review its transcript before resuming.");
        return;
      }
      await chat.waitForIdle(context);
      if (active.stopRequested || this.closing) {
        this.store.setRun(bot.id, task.id, "interrupted", "Stopped by user or server shutdown.");
        return;
      }
      if (settled.status !== "done") {
        this.store.setRun(bot.id, task.id, "needs_input", `Run did not complete: ${settled.status}`);
        return;
      }
      const entry = settled.answer === undefined ? undefined : await this.harness.commit((tx) => tx.entry(settled.answer!), context);
      const result = outcome(answerText(entry));
      if (result) {
        if (result.status === "review") this.store.finish(bot.id, task.id, task.revision, result.summary);
        else {
          this.store.comment(bot.id, task.id, result.summary, "agent");
          this.store.setRun(bot.id, task.id, "needs_input", "The agent needs input.");
        }
        return;
      }
      if (continuation++ >= queue.maxContinuations) {
        this.store.setRun(bot.id, task.id, "needs_input", "The agent stopped without reporting an outcome. Review the transcript and resume.");
        return;
      }
      input = "Continue the task. Your previous answer did not include the required TEACUP_TASK_OUTCOME line. Complete the work or ask for input, and end with that line.";
    }
  }

  async transcript(botId: number, id: string): Promise<string> {
    const task = this.store.get(botId, id);
    if (task.runChatId === null) return "";
    const chat = await this.harness.conversation(task.runChatId as ConversationId, context);
    if (!chat) throw new Error("Task conversation not found");
    const page = await chat.entries({ order: "ascending" }, 1000, undefined, context);
    const lines: string[] = [];
    for (const entry of page.items) {
      for (const message of entry.model ?? []) {
        const body = typeof message.content === "string" ? message.content : message.content.map((part) => {
          if (part.type === "text") return part.text;
          if (part.type === "toolCall") return `[Tool: ${part.name} ${JSON.stringify(part.arguments)}]`;
          return "";
        }).filter(Boolean).join("\n");
        if (body) lines.push(`${message.role}:\n${body}`);
      }
    }
    if (page.next !== undefined) lines.push("[Transcript truncated after 1000 entries.]");
    return lines.join("\n\n");
  }

  async close(): Promise<void> {
    this.closing = true;
    const runs = [...this.active.values()];
    for (const run of runs) {
      run.stopRequested = true;
      if (run.conversation) await run.conversation.abort(context);
    }
    while (this.active.size) await new Promise((resolve) => setTimeout(resolve, 20));
    this.metadata.close();
    this.store.close();
  }
}
