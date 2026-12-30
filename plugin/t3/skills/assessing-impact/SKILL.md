---
name: assessing-impact
description: Use when the user asks which consumers a change affects or which tests to run in a T3 checkout.
disable-model-invocation: true
---

# Assess a change in T3

Use `t3_project_code_query` in the affected worktree. Set `query.operation`
according to the change.

- For saved edits, use `affected` with the repository-relative `filePath` and
  current `lineRanges`. Match the IDs in `symbolGroups` to `nodes` for locations.
  For a deletion, search the source for the old name.
- For a symbol, use `impact` for dependents and `tests` for reaching tests.
  Qualify `symbol` with `name`, `filePath` and, if ambiguous, `line`. An import
  alone cannot show that a test calls the symbol.

Check freshness, coverage and unresolved references. If the graph skipped test
lookup, search test files for the symbol. Check accessible source for dynamic
calls and configuration the graph can miss.

For a linked PR, use `pull_request_read`. Verify any `threadEvidence` against
the diff and head before attributing changes to the PR.

**Report** affected callers and recommended tests with file citations. Separate
static candidates from tests actually run. State what stale or inaccessible
code leaves uncertain.
