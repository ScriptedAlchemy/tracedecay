---
name: using-the-cli
description: Use when the user explicitly asks for a standalone TraceDecay shell command or wants to compare a CLI result with T3.
disable-model-invocation: true
---

# Use the standalone TraceDecay CLI

The T3 plugin does not install a shell command. For a normal T3 code query,
use `t3_project_code_query`. For a CLI request, check `tracedecay --help` and
`tracedecay --list-operations` on the execution host. If the executable is
absent, explain the dependency and give the requested command without
installing anything.

From the intended Git checkout, choose one command.

```sh
tracedecay . --project-code '{"operation":"search","text":"greet"}'
tracedecay . --source '{"symbol":{"name":"greet","filePath":"src/a.ts"}}'
tracedecay . --source-range '{"path":"src/a.ts","startLine":1,"endLine":40}'
tracedecay . --survey '{"directory":"","offset":0,"branches":false}'
```

The standalone CLI reads its own checkout and any explicitly supplied
history. Do not point it at a T3 database. To compare results, verify that
both tools used the same checkout and revision. Report the command, its
result and any nonzero exit.
