---
name: reviewing-changes
description: Review a pull request, branch or working tree for regressions using T3 code, test and project evidence.
disable-model-invocation: true
---

# Review changes in T3

1. Establish the base and head. For a pull request, use `pull_request_read`
   and compare its head SHA with the checkout before relying on local results.
   Read the diff and include untracked files for a working tree review.
2. For each changed contract, call `t3_project_code_query` in the matching
   checkout with a query such as
   `{"operation":"affected","filePath":"src/a.ts","lineRanges":[{"start":2,"end":4}]}`.
   Use new line numbers. Search for removed names separately.
3. Read the callers and reaching tests that could demonstrate a failure.
   Verify relevant shared decisions against their sources. A linked thread's
   `threadEvidence` may describe work outside this diff.
4. Check each finding against the actual behavior and cite the changed
   line. Keep a review read-only unless the user requests changes or posting.

Lead with reproducible findings, ordered by severity. Explain what triggers
each failure. State which tests ran and which remain candidates.
