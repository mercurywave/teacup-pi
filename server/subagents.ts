import {
  AssistantEntry,
  configure,
  defineExtension,
  defineTool,
  type Extension,
  type EntryRecord,
  type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";

type SubagentRole = "general" | "explorer" | "reviewer" | "tester";
type SubagentStatus = "running" | "done" | "unanswered";

interface SubagentDetails extends Record<string, import("@earendil-works/chord/json").JsonValue> {
  conversationId: string;
  role: SubagentRole;
  status: SubagentStatus;
  reason: string;
  detail: string;
}

const roleInstructions: Record<SubagentRole, string> = {
  general: "Complete the delegated task autonomously.",
  explorer: "Explore the workspace and report relevant findings. Prefer investigation and concise evidence over edits unless the task explicitly requires changes.",
  reviewer: "Review the implementation for correctness, regressions, edge cases, and project convention violations. Do not modify files.",
  tester: "Validate the implementation by running the most relevant tests and focused checks. Report commands, failures, and next steps.",
};

function answerText(entry: EntryRecord | undefined): string {
  if (!entry?.model) return "";
  const parts: string[] = [];
  for (const message of entry.model) {
    if (message.role !== "assistant") continue;
    for (const part of message.content) {
      if (part.type === "text" && part.text) parts.push(part.text);
    }
  }
  return parts.join("\n").trim();
}

export function createSubagentExtension(
  defaultWorkspace: string,
  associateChild: (parentId: number, childId: number) => void,
  codeModeExtension: Extension,
): Extension {
  const SubagentRoleSchema = oneOf(["general", "explorer", "reviewer", "tester"] as const);
  const Subagent = defineTool({
    name: "subagent",
    description: "Delegate a self-contained task to a foreground specialist and wait for its answer.",
    parameters: obj({
      task: str({ description: "The complete task for the sub-agent" }),
      role: opt(SubagentRoleSchema),
    }),
    replay: "safe",
    structuredOutputSchema: obj({
      conversationId: str(),
      role: SubagentRoleSchema,
      status: oneOf(["running", "done", "unanswered"] as const),
      reason: opt(str()),
      detail: opt(str()),
    }),
    execute: async (args, api, context) => {
      const role: SubagentRole = args.role ?? "general";
      const parentAgent = await api.agent(context);
      const workspace = parentAgent.cwd ?? defaultWorkspace;
      const extensions = {
        remove: parentAgent.extensions.some((extension) => extension.name === codeModeExtension.name)
          ? [Subagent]
          : [Subagent, codeModeExtension],
      };

      const child = await api.commit(async (tx) => {
        const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
        if (existing !== undefined) {
          await configure(tx, existing.id, { cwd: workspace, model: parentAgent.model ?? null, extensions });
          return existing.id;
        }

        const created = await tx.createConversation({
          ownership: { kind: "task", taskId: api.taskId },
        });
        await configure(tx, created.id, {
          model: parentAgent.model ?? null,
          cwd: workspace,
          instructions: [
            "You are a foreground sub-agent working inside Teacup.",
            roleInstructions[role],
            "Do not delegate to another sub-agent.",
            "Return a concise, evidence-based result to the parent agent.",
          ].join("\n\n"),
          extensions,
        });
        return created.id;
      }, context);

      associateChild(api.conversationId, child);
      const running: SubagentDetails = { conversationId: String(child), role, status: "running", reason: "", detail: "" };
      await api.details(running, context);

      const handle = await api.conversation(child, context);
      if (!handle) {
        const details: SubagentDetails = { conversationId: String(child), role, status: "unanswered", reason: "child_missing", detail: "" };
        return { output: [{ type: "text", text: "The sub-agent conversation was unavailable." }], isError: true, details, structuredOutput: details };
      }

      const submission = await handle.submit({
        type: "input",
        content: args.task,
        requestId: `subagent:${api.taskId}`,
      }, context);
      const settled = await submission.wait(context);

      if (settled.status === "done") {
        const answerId = settled.answer;
        const answerEntry = typeof answerId === "number"
          ? await api.commit((tx) => tx.entry(AssistantEntry, answerId), context)
          : undefined;
        const answer = answerText(answerEntry);
        const details: SubagentDetails = { conversationId: String(child), role, status: "done", reason: "", detail: "" };
        return {
          output: [{ type: "text", text: answer || "(sub-agent returned no text)" }],
          details,
          structuredOutput: details,
        };
      }

      const details: SubagentDetails = {
        conversationId: String(child),
        role,
        status: "unanswered",
        reason: typeof settled.reason === "string" ? settled.reason : "unanswered",
        detail: typeof settled.detail === "string" ? settled.detail : "",
      };
      const description = settled.detail
        ? `Sub-agent did not finish: ${settled.reason}: ${settled.detail}`
        : `Sub-agent did not finish: ${settled.reason}`;
      const result: ToolExecutionResult<SubagentDetails> = {
        output: [{ type: "text", text: description }],
        isError: true,
        details,
        structuredOutput: details,
      };
      return result;
    },
  });

  return defineExtension({
    name: "teacup-subagents",
    tools: [Subagent],
  });
}
