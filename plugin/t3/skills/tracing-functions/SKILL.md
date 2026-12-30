---
name: tracing-functions
description: Trace callers, callees, references or a path between two functions in a T3 checkout.
disable-model-invocation: true
---

# Trace a call in T3

Use `t3_project_code_query` with the thread's project and checkout. Put one
of these requests in `query`.

| Question | Query |
| --- | --- |
| Who calls this function? | `{"operation":"callers","symbol":{"name":"greet","filePath":"src/a.ts"}}` |
| What does it call? | `{"operation":"callees","symbol":{"name":"greet","filePath":"src/a.ts"}}` |
| Where else is it referenced? | `{"operation":"references","symbol":{"name":"greet","filePath":"src/a.ts"}}` |
| How does execution reach it? | `{"operation":"path","from":{"name":"main"},"to":{"name":"greet"}}` |

For an ambiguous name, choose a declaration and supply its `filePath` and
`line`. Start with one hop. Use `depth` up to four for callers and callees
or eight for paths when the question requires it.

Read the relevant source before describing runtime behavior. A match by name
may resolve to another declaration. Dynamic dispatch and calls from outside
the indexed checkout can be missing.

Report the path with file and line references, the depth searched and any
coverage gaps that affect the answer.
