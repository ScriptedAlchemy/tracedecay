---
name: project-memory
description: Use when the user asks what was decided or recorded about the project, or asks to remember, correct or remove a decision. Skip when the user asks what an earlier conversation said. Load this skill before the first tool call.
metadata:
  opencode/slash: "true"
---

# Project memory

Each saved decision cites one file. Every worktree of the repository shares them.

## Read

Call `tracedecay_decisions`:

- By topic: `{"operation":"recall","query":"public function"}`
- For a file: `{"operation":"context","path":"src/a.ts"}`

Check `source` on each decision. `matching` means the cited file is unchanged.
`changed` means it has been edited since, so read the file before relying on the
decision. `other-worktree` means another checkout saved it. `unavailable` means
the file could not be read.

## Write

MCP is read-only. Write with the CLI from the checkout root:

```sh
tracedecay . src/a.ts --history "$HISTORY" --remember "Keep the public function"
tracedecay . --history "$HISTORY" --decisions '{"operation":"feedback","path":"src/a.ts","revision":1,"verdict":"helpful","feedbackRevision":0}'
tracedecay . --history "$HISTORY" --decisions '{"operation":"retract","path":"src/a.ts","revision":1}'
```

Recall before saving so you do not add a duplicate. To correct a decision, save
the new one and retract the old one. Retraction erases the text permanently, so
confirm which revision the user means. Copy `revision` and `feedbackRevision` from
the last read. After a `conflict`, read again before retrying. Never save secrets.

`HISTORY` is a private SQLite file outside the checkout that the user chooses. If
the decision tool is missing, the server was started without `--history <file>`.
Ask which file to use. Do not create one unasked.

**Report:** each decision used, with its file, revision and `source` state, or the
revision you saved or retracted. Say when nothing matched.
