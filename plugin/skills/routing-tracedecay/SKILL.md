---
name: routing-tracedecay
description: Use when a question is about code relationships, saved decisions or captured conversations and you do not know which TraceDecay tool answers it. Load this skill before the first tool call.
metadata:
  opencode/slash: "true"
---

# Routing TraceDecay

Make the one call that matches the question. Stop when it is answered.

| Question | Tool | Arguments | Skill |
| --- | --- | --- | --- |
| Which symbol names contain this fragment? | `tracedecay_project_code` | `{"operation":"search","text":"total"}` | exploring-code |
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
Without MCP, run the same requests with `using-the-cli`. In T3 Code, the
TraceDecay plugin has its own tools, named with a `t3_plugin_` prefix. Find
them with T3's tool search and follow the schemas they return.

Use your host's tools for text search, edits, Git history, builds and
diagnostics. TraceDecay reads one checkout and does none of these.

**Report:** the answer and the file and line behind it, with any coverage limit
that affects it. Do not chain calls the question did not need.
