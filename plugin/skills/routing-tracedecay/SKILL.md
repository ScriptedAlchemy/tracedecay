---
name: routing-tracedecay
description: Use when a question is about code relationships, saved decisions or captured conversations and you do not know which TraceDecay tool answers it. Load this skill before the first tool call.
metadata:
  opencode/slash: "true"
---

# Routing TraceDecay

In T3 Code, use the host's `t3_project_code_query` for code relationships
and `t3_thread_search` for conversations. Read the cited message with
`t3_thread_read`. A hit with `relatedBy` can match through a saved citation
even when the original message uses different words. Follow the host's
schemas for checkout selection. These calls need no standalone server.

On a compatible T3 host, the first messages page may include generated
`summaries`. Check the cited `itemIds` against the originals before quoting.
Use `t3_project_file_history` for checkpoints and optional `lineage`. A
recorded edit and a matching current symbol are separate observations.
T3's native reads of linked issues and pull requests may include
`threadEvidence` from the calling thread. Those files can include work
outside the PR. Check the diff and its head SHA before attributing a
change or a check result.

For standalone TraceDecay, make the one call that matches the question.

| Question | Tool | Arguments | Skill |
| --- | --- | --- | --- |
| Which symbol names contain these words? | `tracedecay_project_code` | `{"operation":"search","text":"total"}` | exploring-code |
| What does this file declare? | `tracedecay_project_code` | `{"operation":"symbols","filePath":"src/a.ts"}` | exploring-code |
| What is this symbol's source? | `tracedecay_code_source` | `{"symbol":{"name":"greet","filePath":"src/a.ts"}}` | exploring-code |
| Which files exist or have changed? | `tracedecay_survey` | `{"directory":"","offset":0,"branches":false}` | exploring-code |
| Who calls this symbol? | `tracedecay_project_code` | `{"operation":"callers","symbol":{"name":"greet"}}` | tracing-functions |
| What breaks if this symbol changes? | `tracedecay_project_code` | `{"operation":"impact","symbol":{"name":"greet"}}` | assessing-impact |
| Which tests reach this symbol? | `tracedecay_project_code` | `{"operation":"tests","symbol":{"name":"greet"}}` | assessing-impact |
| What do these changed lines affect? | `tracedecay_project_code` | `{"operation":"affected","filePath":"src/a.ts","lineRanges":[{"start":2,"end":4}]}` | reviewing-changes |
| What was decided about this? | `tracedecay_decisions` | `{"operation":"recall","query":"public function"}` | project-memory |
| What did a captured session say? | `tracedecay_history` | `{"operation":"recall","provider":"codex","sessionId":"your-session-id","query":"stable export"}` | managing-session-context |

`tools/list` is the authority for the tools in this session. The decision and
history tools appear only when the server was started with `--history <file>`.
Without MCP, run the same requests with `using-the-cli`.

Use your host's tools for text search, edits, Git history, builds and
diagnostics. TraceDecay reads one checkout and does none of these.

**Report:** the answer and the file and line behind it, with any coverage limit
that affects it. Do not chain calls the question did not need.
