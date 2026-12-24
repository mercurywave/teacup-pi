---
name: kanban
description: Manage this bot's kanban board and its durable task history.
---

# Kanban board

Use `teacup-board` in the agent shell. It automatically uses the current bot's identity; there is no bot override. All results are JSON.

```text
teacup-board list
teacup-board get <id>
teacup-board create <title> [description] [status]
teacup-board update <id> <JSON object>
teacup-board move <id> <ideas|staging|runnable|review|done>
teacup-board comment <id> <body>
teacup-board delete <id>
teacup-board resume <id>
teacup-board stop <id>
teacup-board instructions [text]
```

Quote arguments containing spaces. For `update`, pass a JSON object containing only the fields to change: `title`, `description`, `status`, and/or `position`. For `create`, status follows description; use an empty description if specifying only a status. `instructions` reads the bot's board instructions without text and sets them when text is supplied.

Use comments for durable task progress, decisions, and context that future work can refer to. Only tasks in `runnable` start automatically, and the global queue may be paused. Moving a task to another status does not by itself guarantee execution.
