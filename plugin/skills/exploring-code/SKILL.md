---
name: exploring-code
description: Use when the user asks how a feature works, where something is implemented, or what a file or directory contains. Skip when the user names the file to read or the exact text to find. Load this skill before the first tool call.
metadata:
  opencode/slash: "true"
---

# Exploring code

1. Find the declaration with `tracedecay_project_code`. Use
   `{"operation":"search","text":"total"}` when you know part of a name, or
   `{"operation":"symbols","name":"greet"}` when you know all of it. Search
   ignores case and matches parts of a name, so `total` finds `orderTotal`. With
   several words, such as `order total`, names that contain them all come first and
   partial matches follow. Use grep for strings, comments and configuration keys.
2. Read its body with `tracedecay_code_source` and
   `{"symbol":{"name":"greet","filePath":"src/a.ts"}}`. When the name is
   `ambiguous`, add `filePath` and `line` from a returned candidate.
3. Get an overview of one file with `tracedecay_file_impact` and
   `{"path":"src/a.ts"}`. It returns the symbols, direct callers and reaching tests.
4. List a directory with `tracedecay_survey` and
   `{"directory":"src","offset":0,"branches":false}`. To continue, copy `offset`
   and `continuation` from `next` into the same request.
5. See what a file imports with
   `{"operation":"dependencies","filePath":"src/a.ts","direction":"imports"}`, or
   what imports it with `"direction":"imported-by"`.

Every answer describes the checkout the server was started in. To read another
branch, start a server in a worktree of that branch.

The index is a bounded sample, so `coverage.state` is `partial` even for a good
answer. Check the skipped and unsupported files and the limitations before saying
something does not exist. A `stale` result means a file was saved after indexing.
Run the request again.

**Report:** the answer with the file and symbol behind each claim. Do not claim
absence from an empty result.
