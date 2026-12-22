---
description: Select the tests that reach the current changes, run them, and trace failures to source.
argument-hint: "[changed paths]"
---

# Test changes

Interpret `$ARGUMENTS` as changed paths. If absent, use the working tree.

1. Get the changed files and line ranges from `git diff`.
2. For each file, call `tracedecay_project_code` with
   `{"operation":"affected","filePath":"src/a.ts","lineRanges":[{"start":2,"end":4}]}`
   and collect the reaching tests.
3. Run them with the project's own test runner. Confirm that a nonzero number of
   tests ran.
4. Add the integration tests the graph cannot connect, such as those that go through
   I/O, configuration, subprocesses or generated code.

Report the results, the source behind each failure and any coverage gaps.
