---
name: kanban-app-integration
description: Build a hosted Teacup web app that creates and runs agentic kanban automations.
---

# Kanban app integration

Use this skill when a hosted app needs a button or API route that creates work for Teacup's kanban runner. Pair it with the `host-apps` skill for registration and proxy rules, and the `kanban` skill for general board operations.

## Bot identity

The app must be registered with a `bot` slug if its tasks belong to that bot:

```json
{
  "plugins": [
    {
      "id": "task-launcher",
      "name": "Task launcher",
      "port": 4101,
      "cwd": "apps/task-launcher",
      "command": ["node", "server.js"],
      "bot": "bot"
    }
  ]
}
```

Teacup starts bot-bound apps with `TEACUP_GIT_BOT_ID` set to that bot's numeric ID. This is the identity `teacup-board` requires. Application-level apps do not receive a bot identity and cannot invoke the bot-scoped CLI as a bot. Register a bot-bound app for bot automation.

## Invoke the CLI from Node

Use `execFile` or `spawn`, never a shell string. Add the process environment so `teacup-board` can find `DATA_DIR` and the bot identity:

```js
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const execBoard = promisify(execFile);

async function createTask(title, description) {
  const env = {
    ...process.env,
    DATA_DIR: process.env.DATA_DIR || "/data",
  };

  const created = await execBoard(
    "teacup-board",
    ["create", title, description, "staging"],
    { env, encoding: "utf8" },
  );
  const task = JSON.parse(created.stdout);
  if (!task.id) throw new Error("teacup-board did not return a task ID");

  const launched = await execBoard(
    "teacup-board",
    ["update", task.id, JSON.stringify({
      status: "runnable",
      autoDone: true,
    })],
    { env, encoding: "utf8" },
  );

  return JSON.parse(launched.stdout);
}
```

Stage the task first, then update it to `runnable` with `autoDone: true` in one CLI call. This avoids starting it before the auto-done setting is present. If the update fails, leave the task in Staging and return or log the CLI error; do not retry by moving an already-running task.

The CLI is installed as `teacup-board` in the Teacup container. In repository development, run the app only with the environment conventions documented by Teacup, or configure a development-only wrapper that invokes `node --import tsx server/board-cli.ts`. Do not assume the wrapper or repository source exists inside a deployed hosted app.

Parse stdout as JSON and handle nonzero exits. `teacup-board` prints JSON for success and writes CLI errors to stderr.

## Expose an app endpoint

Create an HTTP endpoint under the app's prefixed base path. Return success only after both board operations complete:

```js
const http = require("node:http");

const server = http.createServer(async (req, res) => {
  if (req.method === "POST" && req.url === `${process.env.TEACUP_APP_BASE_PATH}api/tasks`) {
    res.setHeader("content-type", "application/json");
    try {
      const task = await createTask("Run smoke check", "Check the requested automation");
      res.end(JSON.stringify({ task }));
    } catch (error) {
      res.statusCode = 500;
      res.end(JSON.stringify({
        error: error instanceof Error ? error.message : String(error),
      }));
    }
    return;
  }

  res.statusCode = 404;
  res.end("Not found");
});

server.listen(Number(process.env.PORT), process.env.HOST);
```

Browser code should use `TEACUP_APP_BASE_PATH` or a relative app-prefixed URL. Do not submit to `/api/tasks`; the Teacup proxy preserves the full `/apps/<id>/` prefix. If the server renders HTML or assets, include the same prefix in links and redirects.

## Execution behavior

- Only tasks in `runnable` enter the board queue.
- The global queue can be paused.
- `autoDone: true` makes successful completion move the task directly from `runnable` to `done`.
- `autoDone: false` or omission makes successful completion move it to `review`.
- `needs_input` outcomes remain for user input and do not become Done.
- Editing a task's title, description, tags, profile, or `autoDone` while it is running can invalidate the runner's automatic status transition.
- For normal interactive agent work, omit `autoDone` or use false. It is mainly for unattended app actions and routines.
