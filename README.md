# Teacup

A standalone, single-user development agent with a React web interface and a Pi Durable harness. One server process owns the SQLite database and keeps all open browser tabs synchronized.

## Start

1. Install Docker with Compose.
2. Copy `.env.example` to `.env` and set `LLM_BASE_URL` and, if required, `LLM_API_KEY`. Optionally set `LLM_MODEL`.
3. Run `docker compose up -d --build` and open <http://localhost:3000>.
4. Run `docker compose logs teacup` and enter the latest one-time pairing code in the browser.

New devices can instead choose **Pair with another device** on the pairing screen. A trusted, already-paired browser can approve the displayed five-digit PIN from **Global settings** under **Device pairing**. PIN requests expire after 90 seconds and approval requires an active session.

For access from other machines, see [Network access](#network-access).

Each successful pairing invalidates that code and prints a new one for the next browser. The browser retains a 30-day session across restarts; use **Sign out** to revoke it. Pairing codes and hashed session credentials persist in `/data/config/auth.json`. To revoke all sessions and reset pairing, stop the service, remove that file from the volume, and restart it. Treat Docker logs and the config file as secrets.

The endpoint must support the OpenAI-compatible **Chat Completions** streaming and tool-calling APIs. Include the API prefix (often `/v1`) in the URL. The example uses `host.docker.internal` for a model server on the Docker host; that server must listen on an address reachable from the container. `localhost` inside the container refers to the container itself. Tool support and compatible streaming behavior depend on the model server and model. Image attachments also require a vision-capable model and an endpoint that accepts Chat Completions image inputs. This does not support Anthropic-native, OpenAI Responses-only, or OAuth endpoints.

Choose a model and override its context window and max output tokens in global settings or per-bot settings. Each field inherits independently: bot settings override global settings, which override the environment. Clearing a field restores inheritance. Changes apply to subsequent messages in existing chats, new chats, and routine runs. The settings page polls the OpenAI-compatible `/models` endpoint (and llama.cpp's `/models` endpoint if needed); if discovery fails, enter the model name manually. If no model is configured, Teacup uses the first model advertised by the server, remembering the last discovered default across restarts. If discovery has never succeeded, configure a model explicitly.

`LLM_CONTEXT_WINDOW` and `LLM_MAX_TOKENS` provide defaults of 131072 and 32768. Set limits to match the selected model; max output tokens must be smaller than the context window. Model cost is not configured or estimated. Environment changes require recreating the container. Pi Durable is experimental; its dependencies are pinned and database compatibility should be checked before upgrades.

`TEACUP_TIMEZONE` optionally sets the server's IANA time zone (for example `America/Chicago`) for chat-name timestamps. On the first browser connection, Teacup detects and saves the browser's time zone when no setting or environment override exists. It can also be changed in Global settings.

## Network access

The port is published on the host's network interfaces by default, subject to your firewall. Restrict access with a firewall and do not expose the port to the public internet. From another machine, open `http://<host-private-ip>:3000`. Localhost and private IPv4 addresses are allowed by default. To use a DNS name or another address, add it (without a port) to the comma-separated `TEACUP_ALLOWED_HOSTS` in `.env`, then recreate the container.

The application does not provide TLS itself. Use a trusted HTTPS reverse proxy or VPN when network traffic could be observed: HTTP exposes the pairing code, session cookie, chats, and commands. HTTPS pairing sets a Secure cookie; plain HTTP pairing remains available for localhost and trusted-network testing. A proxy should not be publicly accessible, and must preserve the external Host header and forward WebSocket upgrades. Hostnames in `TEACUP_ALLOWED_HOSTS` must be names you control; avoid wildcards or untrusted DNS names.

## Bots

A bot is the ownership root for everything user-facing: its name, its soul, its thread list, and
its routines. Teacup ships with exactly one bot, **Bot** (slug `bot`), created on first start; the
backend supports many, while the interface works with the one it has. Bots live in
`/data/config/bots.sqlite`.

Each bot owns a directory under `/data/bots/<slug>/` holding its soul file, workspace, home, and
skills. Chats and routines are tagged with their bot, so each bot sees only its own threads and
routines, and a chat is only reachable through the bot that owns it. The API is bot-scoped: send
`?bot=<id-or-slug>` (or a `bot` field in the request body) to work with a specific bot; requests
that name no bot use the default one, and a request that names a bot that does not exist is a 404.

```text
GET    /api/bots             list bots with chat and routine counts
POST   /api/bots             create a bot ({ name, slug? })
GET    /api/bots/:id         read one bot
PUT    /api/bots/:id         rename a bot (the slug is fixed at creation)
DELETE /api/bots/:id         delete a bot (the default bot cannot be deleted)
```

A bot's slug is assigned when it is created and never changes: the bot's directory is derived from
it, so re-slugging would orphan the soul, workspace, home, and skills. Deleting a bot removes it
completely — its row, its chat metadata and routines (stopping their schedules), and its directory
under `/data/bots/`. The shared workspace and the harness database are never touched, and bot ids
are never reused.

`/api/soul`, `/api/sessions`, `/api/routines`, and `/api/files` are bot-scoped as well. The interface keeps its selected bot in the browser only; there is no interface for creating or switching bots yet.

## Data and workspace

The Compose named volume is mounted at `/data`:

```text
/data/chats/               SQLite harness database and SQLite sidecars (all bots' transcripts)
/data/config/              pairing code, authentication sessions, bots, chat metadata, and routines
/data/config/git-credentials/ plaintext Git HTTP(S) credentials
/data/plugins.json         optional hosted-app registry
/data/workspace/           the shared workspace, owned by the application rather than any bot:
/data/workspace/repos/       checked-out repositories, by convention
/data/workspace/apps/        hosted app source, by convention
/data/workspace/startup.js   optional startup script
/data/bots/<slug>/         everything a bot owns:
/data/bots/<slug>/SOUL.md    editable agent personality and behavior instructions
/data/bots/<slug>/skills/    the bot's own skills
/data/bots/<slug>/workspace/ the bot's private scratch workspace
/data/bots/<slug>/home/      tool configuration for the bot
```

The harness database, authentication, the plugin registry, and `startup.js` are shared rather than
per-bot, and the shared workspace is where anything that outlives a single bot belongs: git
checkouts, hosted apps, and deployed sites. `repos/` and `apps/` are conventions rather than
enforced structure; what matters is that they live under `/data/workspace`.

Each bot's working directory is instead its **private** workspace, `/data/bots/<slug>/workspace`.
That is where a bot keeps its own notes, drafts, and experiments, and the default for anything it
creates without saying otherwise. Keeping the default private means a slip lands in scratch space
rather than on shared code, and deleting a bot cannot take shared projects with it. The agent's
baseline instructions tell it to name the shared workspace explicitly when it means shared work and
to leave what is there alone unless asked. Sub-agents inherit their parent bot's private workspace.

Clone or copy shared projects into the shared workspace. For example, use the agent to clone a
repository into `/data/workspace/repos/`, or use `docker compose cp` to copy a project there.
Copied files must be writable by the `node` user; adjust their ownership if necessary. Every chat of
every bot can read and write the shared workspace, so simultaneous edits can conflict. The image
includes Bash, curl, Git, jq, ripgrep, SQLite, unzip, and OpenSSH for a small baseline CLI
toolkit, but language runtimes and larger development toolchains may need to be added to the image
or installed reproducibly with `startup.js`.

### Git credentials

Teacup can supply HTTP(S) Git credentials automatically to Git commands run by a bot.

Do not use credentials from public websites, only use private and firewalled remote repositories.

The browser sends the secret to Teacup, so use HTTPS for the browser connection if its network is not trusted.

Credentials are stored **in plaintext** in `/data/config/git-credentials/`; keep the data volume
and its backups private. Bot scope selects which credential is used automatically, but this is not a substitute for isolation.

If present, `/data/workspace/startup.js` runs with Node.js as the container user on every server start, with the shared workspace as its working directory. You can ask the agent to create it to restore tools or dependencies that do not survive container recreation. The server remains available while it runs; other work can overlap with it. A nonzero exit, signal, or execution error is logged and starts a new chat asking the agent to investigate, fix the problem, and explain it. The recent standard output and error are included in that chat and sent to the model provider; avoid printing secrets. If the model or recovery itself fails, check the chat and server logs. The script has the server's environment and permissions, so only use trusted startup code.

Use **Agent soul** in the bot's **Settings** to edit its `SOUL.md` (`/data/bots/<slug>/SOUL.md`). It starts empty and is included alongside the baseline instructions in the system prompt for every chat, including existing chats. Saved changes (or edits made directly to the file) apply on the next model request, including subsequent requests in an active run; an already in-flight request is not changed. Clearing the file removes the soul section. The file is shared by all chats and browsers, so concurrent saves can overwrite each other. Soul contents are sent to the configured model provider and may remain in chat history.

### Workspace files

The folder button in the chat header opens the current bot's working directory — `/data/bots/<slug>/workspace` — as an expandable tree.

Clicking a file opens a read-only preview rendered as plain text. The folder button beside the light/dark toggle in the sidebar opens the shared workspace (`/data/workspace`) instead, which every bot can reach.

Bots can show images they create in chat by saving a JPEG, PNG, GIF, or WebP of up to 5 MiB in their private workspace and including a relative Markdown image path, such as `![Screenshot](./screenshots/example.png)`. Images are loaded from that bot's workspace; they remain visible in chat only while the file exists and has not been changed.

Browsing is review only: the page cannot create, edit, rename, or delete anything, and a request can only ever name a path inside the workspace it was pointed at. Dot files are listed, while `node_modules`, `.git`, `.svn`, and `.hg` are skipped so a dependency tree cannot hide the rest of a workspace. A listing stops at 2000 entries and 12 levels deep, and a preview stops at 512 KiB; both say so rather than looking complete. Binary files, directories, and anything outside the workspace are refused with a reason.

### LLM usage stats

Open **Stats** in the sidebar for combined usage across bots, or choose **Stats** from a bot's chat menu for that bot alone. The dashboard summarizes model responses, conversations, input/output/cache/reasoning tokens, response duration, tool calls, and model/provider breakdowns over the last 7, 30, or 90 days. Usage is aggregated from timestamps and usage recorded in saved assistant responses. Cost combines provider-reported amounts and model-catalog estimates where available; unknown pricing is omitted, and estimates are not a billing record. Reasoning tokens are included in output tokens.

### Scheduled routines

The agent can manage scheduled routines through the `list_routines` and `manage_routine` tools. Routines persist in `/data/config/routines.sqlite`, remain active across container restarts, and create a Runnable board task when they run. Each routine task has the `routine` tag and a tag named after the routine, and is marked for automatic completion.

Schedules use cron syntax and IANA timezone names. The agent can create, update, enable, disable, or delete routines; direct SQLite edits are not required. Open **Routines** in the sidebar to review them or delete them manually. The management page does not create routines.

### Kanban boards

Each bot has a **Board** next to its workspace and routines. Create tasks with a title and optional description, drag their handles to move them between Ideas, Staging, Runnable, Review, and Done or reorder them within a column, and use comments for questions and progress. Columns can be collapsed; Staging and Done start collapsed. Drop onto a collapsed column to add a task to its end. With a keyboard, focus a task's move handle, press Space or Enter to pick it up, use the arrow keys to choose a position, and press Space or Enter to drop it (Escape cancels). Only Runnable tasks start automatically. Posting a comment on a Runnable task that needs input resumes it; interrupted tasks still require an explicit resume. In Review, post a comment and resubmit to return a task to Runnable, or use Done and Next to advance through review tasks. Column menus offer Run All for Staging, Resubmit All for Review, and Resume All for Runnable tasks awaiting input or interrupted. Bulk actions affect the current bot and respect the queue's pause and concurrency settings. Running tasks must be stopped before they can be moved to another column or deleted.

The queue is shared across all bots. Its settings and active/paused toggle are available from any board and persist across restarts. Pausing prevents new tasks from starting indefinitely; it does not stop work already running. Stop an individual running task from its card. The default concurrency is one task globally, and Manual chats are not coordinated with this queue. Routine-created tasks join it like other board tasks.

Board settings also include instructions specific to that bot's task runs. Tasks can be marked **Automatically move to Done** in the new-task or task-details panel. A successful run for an automatically done task moves directly to Done; it does not require Review. A run with an error or a needs-input result remains actionable for review. Task chats use the bot's workspace, model settings, soul, and tools, but are hidden from the normal chat dropdown. Open a task's transcript to inspect its conversation. A task run reports a review-ready result or a question in the comments. If the agent stops without reporting an outcome, Teacup continues the same conversation up to the configured number of times (one by default). A run that exceeds its timeout (six hours by default) is stopped and continued once; a second timeout needs manual attention. After a server restart, Teacup stops recovered task conversations and marks them interrupted for manual review. Durable work may briefly resume while it is being stopped, so inspect the transcript and workspace before continuing.

The bundled `kanban` skill explains `teacup-board`, the bot-scoped CLI for listing, creating, updating, moving, commenting on, and deleting tasks. The `ticket` skill creates draft tasks in Ideas without starting them. The CLI also supports stopping and resuming tasks and editing board instructions. Run `teacup-board` without arguments for usage. Do not edit the board database directly: the running server coordinates queue changes. Board data is stored in `/data/config/board.sqlite` and follows the normal volume backup and bot-deletion behavior.

### Foreground sub-agents

Teacup provides a `subagent` tool for focused, foreground work. The tool accepts an optional
`general`, `explorer`, `reviewer`, or `tester` role and a task, creates a task-owned child
conversation, waits for its answer, and returns the answer to the parent agent. Child agents
use their parent bot's private workspace and the configured model, cannot delegate to another
sub-agent, and are aborted if the parent tool run is stopped or fails.

Live nested calls appear inline below the parent tool activity. The child transcript is retained
durably and replay-safe request IDs prevent duplicate submissions after a restart.

### Skills

Put standard Pi/Agent Skills in the bot's skills directory (`/data/bots/bot/skills/<skill-name>/SKILL.md`), for example:

```markdown
---
name: review-code
description: Review code for correctness and regressions.
---

Follow the project's review conventions.
```

The directory is created automatically and is shared by all of the bot's chats. The application
also loads built-in skills from the repository's `skills/` directory, using the same format; those
are shared by every bot. The build copies that directory into the application image; rebuild and
recreate the container to update bundled skills. A bot skill takes precedence over a built-in skill
with the same name, including when its `disable-model-invocation` is set.

The built-in `install-dependencies` skill guides the agent through installing tools and dependencies and, when needed, maintaining the shared workspace's `startup.js` so setup can be repeated after container recreation.

### Hosted apps

Trusted apps can open inside Teacup. Ask the agent to create an app, or register one in `/data/plugins.json`:

```json
{
  "plugins": [
    {
      "id": "garden-planner",
      "name": "Garden planner",
      "port": 4101,
      "cwd": "apps/garden-planner",
      "command": ["node", "server.js"],
      "commands": [
        { "id": "build", "name": "Build", "command": ["npm", "run", "build"] }
      ],
      "bot": "bot"
    }
  ]
}
```

IDs are unique lowercase letters and digits separated by single hyphens, at most 64 characters. Ports must be unique and different from Teacup's port. `command` is an executable and argument array, without shell expansion. Teacup provides `HOST=127.0.0.1`, `PORT` set to the registered port, and `TEACUP_APP_BASE_PATH=/apps/<id>/` to each process. Apps must listen on loopback and support that complete base path for pages, assets, API calls, redirects, and WebSockets. The proxy preserves the prefix. No additional Docker ports are needed. Apps must allow iframe embedding.

Inside the container, use `teacup-plugins lint` to validate the registry and `teacup-plugins reload` to apply it; use `list`, `status`, `logs <id>`, `start <id>`, `stop <id>`, and `restart <id>` to manage apps. For example, `docker compose exec teacup teacup-plugins status`. In development, run `node --import tsx server/plugin-cli.ts` instead. Write registry updates atomically. Invalid updates leave the last applied configuration running and report an error. Reload starts new or changed apps and stops removed or changed apps; it does not restart unchanged stopped or failed apps. Apps start automatically after `startup.js` completes, including when that script fails. A running status means the process started, not that it is ready. Optional `commands` are named executable-and-argument arrays shown in an Actions dropdown for the app. Command ids are unique within the app and follow the same lowercase-id format. Commands run from the app's working directory with the app process environment. Failed commands report their output and nonzero exit status in the app pane. Crashed processes are not automatically restarted. Recent output is retained in memory and may contain secrets; it is lost on Teacup restart.

On Linux, Teacup supervises each app's process group and stops it on shutdown. Apps must not daemonize or create detached process groups. Docker's init reaps orphaned processes. On Windows development hosts, only the direct child is stopped; avoid commands that spawn persistent descendants. App processes share the container user's permissions, the shared workspace, and the network. Teacup omits `LLM_API_KEY` from their inherited environment, but this is not isolation. Hosted pages share Teacup's browser origin and can use its authenticated APIs; install only trusted apps. Proxy requests and WebSockets require a paired session, and Teacup's session cookie is not forwarded to the app. The built-in `host-apps` skill explains these constraints and instructs the agent to create new apps only on explicit request.

Pi discovers skills recursively, advertises their names, descriptions, and paths to the model, and instructs it to read the matching file on demand. Add, edit, or remove skills directly in the volume; changes apply on the next model request, including in existing chats. Diagnostics, including name collisions, appear in server logs. Only install skills you trust: their instructions and supporting files can direct the agent's actions and may be sent to the model provider. Skills with `disable-model-invocation: true` are not advertised; Teacup does not provide Pi's `/skill:name` command.

`docker compose down` preserves the volume. **`docker compose down -v` deletes it**, including chats and workspace files. Back up the entire volume using a SQLite-consistent backup: stop the service first, then copy the volume contents, including all database sidecars. Restore with the service stopped and retain the volume's ownership. A host bind mount can replace the named volume, but it must be writable by the image's `node` user.

## Safety and behavior

This is for one trusted user, not a multi-user service. Pairing protects the API and live connection, but anyone with a valid session can execute commands as the container user. Commands can access the container's network, workspace, persisted chats, pairing state, and potentially provider credentials. Do not mount the Docker socket or sensitive host directories, and do not treat Docker as a complete sandbox.

The API key is supplied at runtime, never baked into the image or sent to the browser. Protect `.env`, Docker configuration, backups, logs, and the volume. Local chats, tool outputs, and workspace files can contain sensitive data. The agent sends conversation and relevant workspace content to the configured model server.

Agent replies render Markdown, including GitHub-flavored tables and task lists; raw HTML is not rendered. Markdown images are loaded by the browser from their URLs, which can disclose your IP address to their hosts. Messages sent while a chat is busy are inserted as steering messages. The Stop button aborts the current run and withdraws queued steering messages. On reconnect the browser reloads the current server state; older history can be loaded on demand. A failed submission can be retried with its original request ID to avoid duplicate admission. Restarting resumes unfinished durable work, but interrupted model requests may be repeated and external tool side effects are not guaranteed exactly-once. Review interrupted work before relying on its results.

While a chat is active, click the animated dots at the bottom of the conversation to see live model output. Thinking appears only if the model server streams it.

Attach up to four JPEG, PNG, GIF or WebP images (5 MiB combined) to a message, including an image-only message. Remove an image using its preview's remove button before sending. Submitted images are stored in the chat database in the data volume and sent to the model provider with conversation history; they cannot be detached from a message after submission. If a submission is unconfirmed, retry it unchanged or discard the retry to edit the draft; discarding does not retract a message that may already have been accepted.

## Development

Node.js 22.19 or newer is required. Run `npm ci`, set the same environment variables as above (using a model URL reachable from the host), and run `npm run dev`. In another terminal, run `npm run dev:client` and open the Vite URL. `DATA_DIR` defaults to `./data`; `HOST` defaults to `127.0.0.1`. Run `npm run check`, `npm test`, and `npm run build` for validation.

## GitHub Container Registry

The repository includes a [.github/workflows/publish-ghcr.yml](.github/workflows/publish-ghcr.yml)
workflow that publishes `ghcr.io/mercurywave/teacup-pi` as `linux/amd64` and `linux/arm64` images.

### Automatic publishing

1. Push the repository to GitHub or create a release-style tag such as `v1.0.0`.
2. Open **Actions** and run or wait for **Publish container image**.
3. The workflow publishes `latest` for `main`, tag names for Git tags, and SHA tags.

For the first package publication, open the package in GitHub, choose **Package settings**,
and set visibility to public if appropriate. Grant repository access or organization access from
the same page for private packages.

### Manual publishing

Authenticate Docker with a GitHub PAT that has `write:packages`:

```powershell
$env:CR_PAT = Read-Host "GitHub PAT"
$env:CR_PAT | docker login ghcr.io -u YOUR_GITHUB_USERNAME --password-stdin

$gitRef = git rev-parse HEAD
docker buildx build `
  --platform linux/amd64,linux/arm64 `
  --tag ghcr.io/YOUR_GITHUB_USERNAME/teacup-pi:latest `
  --build-arg "VERSION=dev" `
  --build-arg "VCS_REF=$gitRef" `
  --push .
```

For this repository, replace `YOUR_GITHUB_USERNAME` with `mercurywave`. Use a fine-grained PAT
with package write access, or set the PAT permissions for classic authorization.

### Running a published image

The Compose file defaults to `ghcr.io/mercurywave/teacup-pi:latest` and can also build the local
source. To run a package from another owner or tag:

```powershell
$env:TEACUP_IMAGE = "ghcr.io/YOUR_GITHUB_USERNAME/teacup-pi:latest"
docker compose pull
docker compose up -d
```

For a private package, authenticate Docker first with `docker login ghcr.io`. Private packages are
not stored in image tags or application data unless explicitly copied there.
