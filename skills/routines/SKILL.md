---
name: scheduled-routines
description: Create, list, update, enable, disable, and delete scheduled routines that run prompts in new Teacup chat threads.
---

# Scheduled routines

Use the `list_routines` tool to inspect existing routines and the `manage_routine` tool to create, update, or delete them.

Schedules use cron syntax. Prefer standard five-part cron expressions such as `0 9 * * *` for 09:00 each day. Use an IANA timezone such as `America/Chicago`; omit it to use UTC.

When creating a routine:

- Give it a short descriptive name.
- Include a complete prompt that can run unattended in a new chat.
- Choose a timezone explicitly when the user expects local time.
- Confirm the next run time after a create or update operation.

When updating a routine, include only the fields that should change. Use `enabled: false` to pause it and `enabled: true` to resume it.

Do not edit or query SQLite directly. Each routine creates a new chat thread and submits the saved prompt without attaching to an existing chat.
