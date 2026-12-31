---
name: kanban
description: Manage this bot's kanban board and its durable task history.
---

# Kanban board

Use `teacup-board` in the agent shell. It automatically uses the current bot's identity; there is no bot override. All results are JSON.

```text
teacup-board list
teacup-board get <id>
teacup-board create <title> [description] [status] [tags JSON array] [priority] [images JSON array of workspace-relative paths]
teacup-board update <id> <JSON object>
teacup-board move <id> <ideas|staging|runnable|review|done>
teacup-board transfer <id> <bot name>
teacup-board comment <id> <body>
teacup-board delete <id>
teacup-board resume <id>
teacup-board stop <id>
teacup-board instructions [text]
```

Quote arguments containing spaces. For `update`, pass a JSON object containing only the fields to change: `title`, `description`, `status`, `position`, `tags`, `priority`, and/or `autoDone`. Tags are a JSON array of free-text strings, for example `{"tags":["bug","backend"]}`. For `create`, status follows description, tags follow status, priority follows tags, and an optional JSON array of image paths follows priority. Paths must point to JPEG, PNG, GIF, or WebP files inside the workspace. Use empty strings for omitted arguments. `transfer` resolves the destination by its bot name, preserving the task data and status while clearing source-bot run/profile assignment. `instructions` reads the bot's board instructions without text and sets them when text is supplied.

Use comments for durable task progress, decisions, and context that future work can refer to. When a task is running under board automation, do not call `comment`, `update`, or `move` for that task: the runner posts the agent's final outcome summary as a comment and handles its status. Editing task details, including priority, during a run can prevent the automatic status transition and require review.

When a task explicitly asks you to provide or show an image, save a JPEG, PNG, GIF, or WebP in your working directory and include it in the comment using Markdown, for example `![Screenshot](./screenshots/example.png)`. Board comments display images from the working directory. Do not include images unless the task explicitly requests one.

Only tasks in `runnable` start automatically, and the global queue may be paused. Moving a task to another status does not by itself guarantee execution.

Tasks have an optional priority: `high`, `low`, or unset. Set priority with `teacup-board update <id> '{"priority":"high"}'` or `{"priority":"low"}`. Remove it with `{"priority":null}` or omit it for new tasks. Only set if requested.

Tasks support an `autoDone` setting. Update it with a JSON patch, for example `teacup-board update <id> '{"status":"runnable","autoDone":true}'`. With `autoDone: true`, a task that completes successfully moves directly to Done. With `autoDone: false`, or when it is omitted, successful work moves to Review instead. This setting is primarily for unattended integrations such as scheduled routines and hosted app automations. For general interactive board work, leave `autoDone` false.

For hosted apps that create agentic automations, read the `kanban-app-integration` skill.
