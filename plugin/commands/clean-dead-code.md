---
description: Find unused functions with TraceDecay, confirm them, and remove them safely.
argument-hint: "[file or directory]"
---

# Clean dead code

Interpret `$ARGUMENTS` as a file or directory. If absent, ask for one.

1. For a directory, list its files with `tracedecay_survey` and
   `{"directory":"src","offset":0,"branches":false,"filesOnly":true}`.
2. For each source file, call `tracedecay_project_code` with
   `{"operation":"dead-code","filePath":"src/a.ts"}`. The results are review hints.
3. Before removing anything, grep for the name and check dynamic loading, generated
   code, configuration and public exports. An empty caller list is not enough.
4. Remove the confirmed code, then run the project's build and relevant tests.

Report what you removed, the hints you rejected and why, and the checks that ran.
