---
name: tracing-functions
description: Use when the user asks who calls a function, what it calls, or how one function reaches another. Skip when the user wants occurrences of a string. Load this skill before the first tool call.
metadata:
  opencode/slash: "true"
---

# Tracing functions

Send one of these requests to `tracedecay_project_code`.

| Question | Request |
| --- | --- |
| Who calls it? | `{"operation":"callers","symbol":{"name":"greet","filePath":"src/a.ts"}}` |
| What does it call? | `{"operation":"callees","symbol":{"name":"greet","filePath":"src/a.ts"}}` |
| Where is it referenced, including unresolved names? | `{"operation":"references","symbol":{"name":"greet","filePath":"src/a.ts"}}` |
| How does one function reach another? | `{"operation":"path","from":{"name":"main"},"to":{"name":"greet"}}` |

Callers and callees go one call deep by default. Set `depth` from 1 to 4 to go
further. A path search accepts up to 8. When `selection.state` is `ambiguous`,
repeat the request with `filePath` and `line` from the candidate you mean.

Every edge is a static candidate. `heuristic-candidate` marks a match by name
only, so read the call site before relying on it. Dynamic dispatch, macros,
string-keyed calls and callers outside the checkout can be missing.

**Report:** the callers, callees or path with their files, the depth searched and
the gaps that matter. Do not call an empty result proof that nothing calls it.
