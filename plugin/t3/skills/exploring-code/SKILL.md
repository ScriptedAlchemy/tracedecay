---
name: exploring-code
description: Use when the user asks where a feature is implemented in a T3 checkout or how it works.
disable-model-invocation: true
---

# Explore code in T3

Use `t3_project_code_query` in the thread's checkout. If T3 asks you to choose
a repository, use a listed `repositoryId`. Keep paths relative to that repository.

1. Set `query.operation` to `search` with `text` for part of a name. Use
   `symbols` with `name` for an exact match or `filePath` for a file's declarations.
2. Follow `callers` toward an entry point or `callees` into the implementation.
   Set `symbol.name` from the chosen declaration. To disambiguate, copy its
   `path` to `symbol.filePath` and `startLine` to `symbol.line`.
3. For prior work, use `t3_project_file_history` with the project ID and
   project-relative path. Separate recorded edits in `lineage` from checkpoint
   observations. Neither establishes authorship.

Check the relevant calls in the saved source where permitted.

**Report** how the code works with file and line citations. Flag stale sources,
heuristic edges and gaps in access or coverage. An empty result cannot establish
absence.
