---
name: host-apps
description: Register, operate, and troubleshoot user-requested web apps hosted inside Teacup.
---

# Hosting apps in Teacup

Only create a new hosted app or plugin when the user specifically asks for one. Existing registered apps may be maintained or debugged when requested. Apps are trusted and run with the container user's permissions; do not treat them as sandboxed.

The registry is `/data/plugins.json` in Docker (`$DATA_DIR/plugins.json` elsewhere). It is a JSON object with a `plugins` array:

```json
{
  "plugins": [
    {
      "id": "garden-planner",
      "name": "Garden planner",
      "port": 4101,
      "cwd": "garden-planner",
      "command": ["node", "server.js"],
      "commands": [
        {
          "id": "build",
          "name": "Build",
          "command": ["npm", "run", "build"]
        }
      ],
      "bot": "bot"
    }
  ]
}
```

Choose a meaningful, unique ID of lowercase letters, digits, and single hyphens; it becomes `/apps/<id>/`. Use a unique port that is not Teacup's port. `command` is an executable and its arguments, not a shell string. Teacup supplies `HOST=127.0.0.1`, `PORT` set to the registered port, and `TEACUP_APP_BASE_PATH=/apps/<id>/` in the process environment. Configure the app to use them; bind to loopback, not an external interface.
Optional `commands` add named actions to the app header. Each entry uses a unique lowercase `id`, a short `name`, and an executable-and-arguments `command` array. Commands run from the app's `cwd` with the same app environment. They must not use shell operators or hidden shell expansion. For example, `"commands": [{"id":"build","name":"Build","command":["npm","run","build"]}]`. Keep commands suitable for the user to trigger from the Actions dropdown.

An app belongs to a bot when its entry sets `bot` to the bot's slug. A bot-bound app's `cwd` is relative to that bot's private workspace (`/data/bots/<slug>/workspace`) and must be an existing directory inside it; put app source under an `apps/` directory in that workspace by convention. The bot's apps appear in the UI only while that bot is selected. Registering an app under a bot means deleting the bot stops and removes its apps and their directory, so keep anything worth preserving elsewhere in `/data`. Without `bot` the app is application-level: its `cwd` is relative to the shared workspace `/data/workspace`, it outlives every bot, and its source belongs under `/data/workspace/apps/` by convention. Never delete or restructure a registered app's directory without being asked.

The proxy preserves the full `/apps/<id>/` prefix. Configure the app, its assets, links, API routes, redirects, client-side router, and WebSockets to use that prefix. Do not rely on root-relative paths such as `/api`, on direct access to the child port, or on external Docker port publishing. Use relative or correctly prefixed URLs. Browser access requires a paired Teacup session. The Teacup session cookie is removed before requests reach the app. Avoid cookies whose path or name interferes with Teacup or other apps. The app must permit iframe embedding and work without assuming it owns the whole browser window. WebSockets must use the same origin and prefixed path.

When an app needs to create or control the bot's kanban tasks or otherwise act as an agentic automation, read the `kanban-app-integration` skill.

Use `teacup-plugins lint` to validate the registry, then `teacup-plugins reload` to apply changes. Write the registry atomically, preserving other entries. Reload starts new or changed entries and stops removed or changed entries; unchanged stopped or failed entries stay stopped. Teacup also starts registered entries on startup after `/data/workspace/startup.js` finishes. Do not start a second copy manually or from `startup.js`. Use `teacup-plugins list`, `status`, `logs <id>`, `start <id>`, `stop <id>`, and `restart <id>` to manage and inspect processes. In development without the Docker-installed command, use `node dist/server/plugin-cli.js` after building, or `node --import tsx server/plugin-cli.ts`.

If an app fails, inspect `teacup-plugins status` and `logs <id>`, lint the registry, check the working directory, command, port conflicts, and that the server listens on loopback. A running process is not necessarily ready to serve: test the full prefixed URL through Teacup and reload or reopen the app pane after it is ready. Test assets, navigation, HTTP requests, and WebSockets where applicable. Child logs are bounded and may contain sensitive data; do not print secrets. Processes are not automatically restarted after crashes; fix the cause and restart explicitly. Apps must not daemonize or detach from their process group. On Linux, Teacup stops the process group on shutdown; Docker's init also reaps orphaned processes.

Dependencies in persistent directories under `/data` survive container recreation; other installations may not. Follow the install-dependencies skill when setup must be restored by `startup.js`. The app supervisor waits for that script to finish, but other chats may run concurrently.
