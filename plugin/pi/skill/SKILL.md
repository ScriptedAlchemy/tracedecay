---
name: tracedecay-cli
description: Use Pi's TraceDecay tools for code discovery, callers, change impact, and test selection in the current Git checkout.
---

# TraceDecay in Pi

Use `tracedecay_project_code` with `operation: "search"` or `"symbols"` to locate a declaration.
Narrow a symbol by file and line before querying `"callers"`, `"impact"`, or `"tests"`.
Treat the results as static candidates. Check current source with `tracedecay_code_source`
or read a line range with `tracedecay_source_range`. Use `tracedecay_survey` to explore directories.

Run `/tracedecay` for checkout status. Read the operation schemas with
`tracedecay --list-operations`. Report partial coverage, unavailable results,
and stale selections. Keep reads in the active checkout.
