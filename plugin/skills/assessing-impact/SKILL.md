---
name: assessing-impact
description: Use when the user asks what breaks, what to re-test, or which tests cover code, or before you rename, move or change the signature of a symbol other files use. Load this skill before the first tool call.
metadata:
  opencode/slash: "true"
---

# Assessing impact

Send these requests to `tracedecay_project_code`.

| Question | Request |
| --- | --- |
| What depends on this symbol? | `{"operation":"impact","symbol":{"name":"greet","filePath":"src/a.ts"}}` |
| Which tests reach it? | `{"operation":"tests","symbol":{"name":"greet","filePath":"src/a.ts"}}` |
| What do these lines affect? | `{"operation":"affected","filePath":"src/a.ts","lineRanges":[{"start":2,"end":4}]}` |
| Which files import this file? | `{"operation":"dependencies","filePath":"src/a.ts","direction":"imported-by"}` |

`impact` follows callers and imports 3 levels deep by default. Set `depth` from 1
to 4. For one file at a glance, call `tracedecay_file_impact` with
`{"path":"src/a.ts"}`. It lists direct callers only.

Before a rename or signature change, also run operation `references` and grep for
the name. Strings, generated code, configuration and other repositories are
outside the graph. TraceDecay does not edit files. Make the change with your
host's editor or language server.

A test in the result reaches the code through static calls. That does not show
the test ran or passed. Run it with the project's own test runner, and add the
integration tests the graph cannot connect.

**Report:** the dependents and the tests to run, each with its file, and the
consumers the graph cannot see. Do not call a change safe because no edge was found.
