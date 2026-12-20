# Standalone caller matrix

This matrix lists the standalone TraceDecay entry points, what the local test
checks for each one, and what happens to each one under the
[workflow ownership](OWNERSHIP.md) direction. The portable Effect CLI includes MCP, LSP, and native hooks. The Rust callers are legacy. The target
deletes each one with its workflow, together with its test case. The Rust impact,
test map, exact symbol and source body routes are deleted. The Effect CLI serves
those reads. A Rust caller's current behavior is not a contract that an Effect
replacement must match.

The test is
[`test/standaloneCallerMatrix.test.mjs`](test/standaloneCallerMatrix.test.mjs).
It drives the shipped process boundaries against one disposable Git fixture.
It does not replace the Rust MCP, CLI, LSP or hook suites. Run it with the
current product runner:

```sh
bash .github/tools/remote-canary/node-test.sh \
  plugin/t3/test/standaloneCallerMatrix.test.mjs
```

Set `TRACEDECAY_BIN` to an already built CLI when the default Bazel output is
not current. The portable standalone case copies the minimum Effect and core
files into a temporary directory. Use `TD_CALLER_MATRIX_RESOURCE_DIR` to point
at a verified `engine.mjs` and `engine.node.gz` resource pair. When
`T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE` is set, the portable CLI, worker tests
and host comparisons use the pair selected by the installed lock. Without
either setting the portable CLI uses the source tree and its Bazel addon.

## Callers

| Caller | Entry point | What the test checks today | Target |
| --- | --- | --- | --- |
| Native observations | `tracedecay <checkout> --hook <provider>` | [Provider fixtures](test/providerHook.test.mjs) exercise scoped grants, gaps, replay and denial through the standalone process. | Kept. See [host connections](../README-host-bundles.md). |
| Portable standalone Effect CLI | `node plugin/t3/standalone.mjs <checkout> <file> <symbol>` | Returns native symbols, callers and reaching tests without a TraceDecay daemon or T3 packages. | Kept. This is the standalone entry point. |
| Effect source and node-depth reads | `standalone.mjs <checkout> --source`, `--source-range`, `--project-code` with `impact` or `tests` | `test/standaloneSource.test.mjs` and `test/standaloneEvidence.test.mjs` check exact declaration text, stale and deleted citations, read-policy refusals, cross-repository refusal and exit codes. | Kept. Replaces the deleted Rust routes. |
| Effect MCP stdio | `standalone.mjs <checkout> --mcp` | `test/standaloneMcp.test.mjs` lists four tools, answers calls and writes no frame for any notification, including when the path is not a checkout (#5373). Tool errors name the checkout and a rerun step (#5353). | Kept. |
| Effect automation | [`standalone.mjs --automation`](STANDALONE.md#automation) | `test/automationStandalone.test.mjs` checks store safety, scheduling and consent. The CLI has no bound generation provider. | Kept. |
| Shell discovery | `tracedecay tool` | Lists useful first calls (`search`, `callers`, `context`, `grep`). Does not advertise internal administration or hook routes. | Deleted with the Rust CLI. |
| Saved edits | `tracedecay tool status --args '{"wait_for":{"state":"fresh","timeout_ms":15000}}' --json` | With the same Git HEAD and no hook, `structuredContent.wait.outcome` reaches `reached`. Search and grep agree on the renamed declaration's node, file and line. The old name disappears. | Deleted with the daemon. |
| MCP stdio | `tracedecay serve --path <checkout>` | Completes initialize and `tools/list`. Useful first calls are present. `admin_sync`, `admin_cli`, `admin_project` and `hook_runtime` are absent from discovery but still dispatch by exact name. | Deleted with the Rust MCP server. |
| Compact discovery | `tracedecay serve --catalog-profile compact` | Keeps the catalog bounded. A known exact tool name is still callable and promotes the session tool after the call. | Deleted with the Rust MCP server. |
| Full schema discovery | `tracedecay serve --full-tool-list` | Retains the same route count while expanding schemas. | Deleted with the Rust MCP server. |
| Exact CLI administration | `tracedecay tool <internal-route> --args '<json>' --project <checkout> --json` | First-party CLI and hook implementations call internal routes that are not in the public tool listing. | Deleted with the Rust CLI. |
| Hooks | `tracedecay tool tracedecay_hook_runtime` with `reset_counter`, plus `hook-codex-session-start` | The internal route answers the exact `reset_counter` action. Codex receives bounded context. | Deleted with Rust hooks. |
| LSP bridge | `tracedecay lsp bridge --stdio --project <checkout>` | Performs strict Content-Length framing and negotiates UTF-16 position encoding. The repository checker drives the real bridge and daemon. | Deleted with the Rust LSP bridge. |

## Not implemented in the Effect application

The portable Effect CLI serves an MCP server for code reads and lists its
operations with `--list-operations`. It has no saved-edit wait or replacement for the Rust administration routes. Each CLI invocation
builds a fresh in-memory index, so it cannot wait for a saved edit across
processes. To compare against a prior graph query, reuse one
`openStandaloneQueries` reader in the same process. See [code queries](STANDALONE.md#code-queries-and-repository-maps).

An Effect replacement for a deleted caller is new behavior. Test it on its own
contract, including failure, denial, staleness and cancellation, and add it to
this matrix when it ships.

## Current Rust discovery behavior

This section describes the Rust callers while they exist. An Effect
replacement does not have to reproduce it.

The default profile exposes the broad standalone graph, memory, session and
editing tools. `compact`, `administrative` and `host-limited` are explicit
lists for constrained hosts. Their withholding changes discovery, not
authorization. A caller that already knows an exact route can invoke it, and
the route enters that MCP session's list through the normal promotion path.

`admin_sync`, `admin_cli`, `admin_project` and `hook_runtime` are internal
routes for first-party CLI commands and host hooks. They are bound for those
callers but do not appear in `tools/list` or `tracedecay tool`. They are
omitted from the generated public catalog, so `tool <route> --help` is not a
discovery contract. The matrix pins the exact
`tracedecay tool <route> --args '<json>'` form and its daemon result.

## Scope limits

The matrix is deterministic local evidence on macOS arm64. It does not cover
editor LSP cursor preservation, an agent's first tool choice, billed tokens,
packaged desktop behavior or other OS and CPU targets. Issues #5206, #5208 and
#5168 track those qualifications for the current callers.
