---
name: install-dependencies
description: Install development dependencies or tools and make any necessary container setup reproducible with the shared workspace startup.js.
---

# Installing dependencies

Use this workflow when installing or updating dependencies, runtimes, or development tools.

1. Inspect the project, its instructions, manifests, lockfiles, existing tools, and the shared workspace `startup.js` before making changes. Identify what is needed now, where it is installed, and whether it survives container recreation. Directories under `/data`, including the shared workspace and each bot's home, are persisted; the rest of the container filesystem may be replaced. Do not add startup work for dependencies that are already reliably persisted.
2. Prefer the project's package manager, lockfile, and documented versions. Install only what the task requires, using trusted sources and pinned versions or verified artifacts where practical. Respect existing project files and do not overwrite unrelated startup behavior. Teacup runs as the `node` user, so system-wide installations requiring root may not work; use a suitable user-local installation or explain the limitation rather than assuming root access.
3. If setup must be repeated after recreation, create or update `startup.js` at the root of the shared workspace, `/data/workspace/startup.js`. It is a Node.js program run from that directory on every server start, not a shell script. Startup is application-level and shared by every bot, so keep it free of anything specific to one bot's private workspace. Preserve existing behavior and make additions idempotent: check that the required version or state is present before installing, and avoid destructive or redundant reinstalls. Use paths appropriate for `/data/workspace` and the persistent home. Startup may run concurrently with chats, so avoid disrupting work in progress.
4. Run installation commands without an interpolated shell. For example, use `spawnSync` or `execFileSync` from `node:child_process`, pass arguments separately, and inherit output. Check errors, exit codes, and signals; let failures cause a nonzero script exit so Teacup can open a recovery chat. Do not suppress errors, embed credentials, print secrets, or pipe unverified downloads into a shell.
5. Test the actual installation and the edited script in the current environment. Check the installed tool or dependency and its version, then run `node startup.js` again to verify it is safe to repeat and preserves existing setup. If this could disrupt active work, explain the risk and arrange a safe test instead. Report what was installed, what persists, changes to startup, and any unverified limitations.

Teacup keeps the server available while startup runs. Script output can appear in server logs and, on failure, in a recovery chat sent to the configured model provider.
