---
name: reviewing-changes
description: Use when the user asks to review a PR, branch or working-tree diff, or to assess its risk. Load this skill before the first tool call.
metadata:
  opencode/slash: "true"
---

# Reviewing changes

1. Read the diff with Git or your forge's tools. TraceDecay has no diff or pull
   request reader.
2. Check that the checkout TraceDecay serves contains the code under review. For
   a PR, that means its head is checked out.
3. For each changed file, send its new line ranges to `tracedecay_project_code`:
   `{"operation":"affected","filePath":"src/a.ts","lineRanges":[{"start":2,"end":4}]}`.
   The result groups callers and reaching tests by changed declaration. Deleted
   lines have no range, so grep for removed names.
4. Read the callers of any changed contract with `tracedecay_code_source`. Go
   deeper with `assessing-impact` where the risk warrants it.
5. If saved decisions are available, call `tracedecay_decisions` with
   `{"operation":"context","path":"src/a.ts"}` and check that the change respects them.
6. Confirm each finding against real behavior and a reachable caller.

A review does not authorize edits, commits or comments. Make them only when the
user asked.

**Report:** findings with location, failure mode and evidence, then the coverage
gaps that matter. Do not describe a reaching test as a test that passed.
