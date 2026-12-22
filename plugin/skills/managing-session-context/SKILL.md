---
name: managing-session-context
description: Use when the user asks what an earlier captured conversation said, or wants a handoff from one. Skip when the user asks for a recorded decision. Load this skill before the first tool call.
metadata:
  opencode/slash: "true"
---

# Managing session context

TraceDecay keeps only sessions the user granted capture for, in one checkout.
Every read needs the `provider` and `sessionId` of that grant. There is no search
across sessions, so ask for the session ID if you do not have it.

Call `tracedecay_history`:

1. Search messages:
   `{"operation":"recall","provider":"codex","sessionId":"your-session-id","query":"stable export","target":"messages"}`.
   A hit must contain every word of `query`. Leave out `target` to search
   published summaries.
2. Read a hit. Message hits carry citations without text. Send operation `expand`
   with the same `provider` and `sessionId`, the hit's `id` as `runId`, its
   `revision`, and a `budget` of 2 to 8000 characters. While `nextOffset` or
   `nextTextOffset` is not null, pass them back as `offset` and `textOffset`.
3. For the latest published summaries, use
   `{"operation":"handoff","provider":"codex","sessionId":"your-session-id"}`.

Reads cover the newest 24 exchanges. `coverage.more` means older ones exist. A
listed gap means the host delivered no usable text for that event. `stale` means
the exchange was replaced or redacted, so recall it again.

If the tool is missing, the server was started without `--history <file>`. With the
CLI, send the same request on standard input:

```sh
printf '%s\n' '{"operation":"handoff","provider":"codex","sessionId":"your-session-id"}' |
  tracedecay . --history "$HISTORY" --conversation
```

Never grant, revoke, redact or erase capture unless the user asks for it.

**Report:** the quoted messages with their session and run IDs, and any gaps. Do
not present a summary as the exact words.
