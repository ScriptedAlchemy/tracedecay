---
name: using-the-cli
description: Use when TraceDecay's MCP tools are missing or fail, or when the user wants a TraceDecay shell command. Load this skill before the first tool call.
metadata:
  opencode/slash: "true"
---

# Using the CLI

Run from the root of a Git checkout. `.` is the checkout, and an absolute root path
also works. Each JSON request has the same fields as the MCP tool's arguments.

| MCP tool | Command |
| --- | --- |
| `tracedecay_project_code` | `tracedecay . --project-code '{"operation":"search","text":"greet"}'` |
| `tracedecay_code_source` | `tracedecay . --source '{"symbol":{"name":"greet"}}'` |
| `tracedecay_file_impact` | `tracedecay . src/a.ts greet` |
| `tracedecay_survey` | `tracedecay . --survey '{"directory":"","offset":0,"branches":false}'` |
| `tracedecay_decisions` | `tracedecay . --history "$HISTORY" --decisions '{"operation":"recall","query":"public function"}'` |
| `tracedecay_history` | `tracedecay . --history "$HISTORY" --conversation < request.json` |

Read a line range of any text file with
`tracedecay . --source-range '{"path":"src/a.ts","startLine":1,"endLine":40}'`.
There is no MCP tool for this.

`tracedecay --help` lists every operation. `tracedecay --list-operations` prints
their JSON Schemas. The command takes a checkout and one operation flag. It has no
subcommands and no daemon.

A failure prints JSON with a `state` and exits nonzero. For `invalid-input`, check
the request against the schema and that the path is a checkout root. For `stale`,
run the request again. For `deadline-exceeded`, narrow the request or raise
`--deadline-ms`.

**Report:** the command you ran and its result. Do not report a nonzero exit as an
empty answer.
