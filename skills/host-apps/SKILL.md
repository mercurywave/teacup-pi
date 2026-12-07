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
      "command": ["node", "server.js"]
    }
  ]
}
```

Choose a meaningful, unique ID of lowercase letters, digits, and single hyphens; it becomes `/apps/<id>/`. Use a unique port that is not Teacup's port. `cwd` is relative to the shared workspace `/data/workspace` and must be an existing directory inside it; put app source under `/data/workspace/apps/` by convention. `command` is an executable and its arguments, not a shell string. Teacup supplies `HOST=127.0.0.1`, `PORT` set to the registered port, and `TEACUP_APP_BASE_PATH=/apps/<id>/` in the process environment. Configure the app to use them; bind to loopback, not an external interface. Keep source and persistent app data in the shared workspace or another location in `/data`. Hosted apps are application-level: no bot owns them, so create and maintain them in the shared workspace rather than in your private workspace, and never delete or restructure a registered app's directory without being asked.

The proxy preserves the full `/apps/<id>/` prefix. Configure the app, its assets, links, API routes, redirects, client-side router, and WebSockets to use that prefix. Do not rely on root-relative paths such as `/api`, on direct access to the child port, or on external Docker port publishing. Use relative or correctly prefixed URLs. Browser access requires a paired Teacup session. The Teacup session cookie is removed before requests reach the app. Avoid cookies whose path or name interferes with Teacup or other apps. The app must permit iframe embedding and work without assuming it owns the whole browser window. WebSockets must use the same origin and prefixed path.

Use `teacup-plugins lint` to validate the registry, then `teacup-plugins reload` to apply changes. Write the registry atomically, preserving other entries. Reload starts new or changed entries and stops removed or changed entries; unchanged stopped or failed entries stay stopped. Teacup also starts registered entries on startup after `/data/workspace/startup.js` finishes. Do not start a second copy manually or from `startup.js`. Use `teacup-plugins list`, `status`, `logs <id>`, `start <id>`, `stop <id>`, and `restart <id>` to manage and inspect processes. In development without the Docker-installed command, use `node dist/server/plugin-cli.js` after building, or `node --import tsx server/plugin-cli.ts`.

If an app fails, inspect `teacup-plugins status` and `logs <id>`, lint the registry, check the working directory, command, port conflicts, and that the server listens on loopback. A running process is not necessarily ready to serve: test the full prefixed URL through Teacup and use the UI's Reload button after it is ready. Test assets, navigation, HTTP requests, and WebSockets where applicable. Child logs are bounded and may contain sensitive data; do not print secrets. Processes are not automatically restarted after crashes; fix the cause and restart explicitly. Apps must not daemonize or detach from their process group. On Linux, Teacup stops the process group on shutdown; Docker's init also reaps orphaned processes.

Dependencies in persistent directories under `/data` survive container recreation; other installations may not. Follow the install-dependencies skill when setup must be restored by `startup.js`. The app supervisor waits for that script to finish, but other chats may run concurrently.
