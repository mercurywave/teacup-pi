---
name: ticket
description: Create a draft issue on this bot's kanban board for work to be done later.
---

# Draft a ticket

Create a draft task in the Ideas column using `teacup-board` in the agent shell:

```text
teacup-board create <title> <description> ideas
```

Give the task a concise title and a description that captures the requested work, relevant context, and any known acceptance criteria. Preserve uncertainties rather than inventing requirements. Quote shell arguments appropriately, including descriptions with spaces or special characters.

The command uses the current bot's board and returns JSON. Report the created task's title and ID. Do not move it to Runnable or start work on it as part of drafting the ticket.
