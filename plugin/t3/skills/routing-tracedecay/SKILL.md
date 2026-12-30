---
name: routing-tracedecay
description: Choose a T3 action for a question about code, project memory, linked work or prior conversations.
disable-model-invocation: true
---

# Choose a TraceDecay action in T3

Start with the narrowest action that answers the user's question. Use the
current thread's project, environment and checkout unless asked otherwise.

| Question | First action |
| --- | --- |
| Where is a symbol defined or used? | `t3_project_code_query` with `symbols`, `references` or `callers` |
| What could this edit break? | `t3_project_code_query` with `affected` for saved line ranges or `impact` for a symbol |
| What changed in a file? | `t3_project_file_history` for checkpoints and any recorded edits |
| What did someone say? | `t3_thread_search` followed by `t3_thread_read` for the cited item |
| What was decided? | Discover the enabled TraceDecay project memory search in T3 and follow its citations |
| Which changes belong to a PR? | `pull_request_read` and the diff at its head |

A related message or generated summary is a lead. Verify the original item
before quoting it. Checkpoint history alone cannot establish authorship.
For a missing capability, report the limit and use accessible source where
it answers the question. Leave provider configuration unchanged.
