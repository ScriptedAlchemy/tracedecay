# Standalone caller matrix

This matrix is the local acceptance map for the standalone TraceDecay entry
points. It does not replace the Rust MCP, CLI, LSP, hook, or Hermes suites;
it exercises the shipped process boundaries with one disposable Git fixture.

The cross-application test is
[`test/standaloneCallerMatrix.test.mjs`](test/standaloneCallerMatrix.test.mjs).
Run it with the current product runner:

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

The Hermes case
needs a Python that can import PyYAML while the test's isolated `HOME` is in
effect. Set `TD_HERMES_PYTHON` to a Python executable with PyYAML, or run the test
inside the Hermes workflow’s `uv run --no-project --with PyYAML==6.0.3` environment.

## Callers and expected behavior

| Caller | Entry point | Required evidence |
| --- | --- | --- |
| Portable standalone Effect CLI | `node plugin/t3/standalone.mjs <checkout> <file> <symbol>` | Returns native symbols, callers, and reaching tests without a TraceDecay daemon or T3 packages. |
| Shell discovery | `tracedecay tool` | Lists useful first calls (`search`, `callers`, `impact`, `context`, `grep`, `test_map`, `find_exact_symbol`, `source_body`). Does not advertise internal administration/hook routes. |
| Saved edits | `tracedecay tool status --args '{"wait_for":{"state":"fresh","timeout_ms":15000}}' --json` | With the same Git HEAD and no hook, wait for `structuredContent.wait.outcome` to equal `reached`. Exact symbol lookup must see the new declaration and lose the previous name. |
| MCP stdio | `tracedecay serve --path <checkout>` | Completes initialize and `tools/list`; useful first calls are present; `admin_sync`, `admin_cli`, `admin_project`, and `hook_runtime` are absent from discovery but still dispatch by exact name. |
| Compact discovery | `tracedecay serve --catalog-profile compact` | Keeps the catalog bounded. A known exact tool name is still callable and promotes the session tool after the call. |
| Full schema discovery | `tracedecay serve --full-tool-list` | Retains the same route count while expanding schemas. |
| Exact CLI administration | `tracedecay tool <internal-route> --args '<json>' --project <checkout> --json` | First-party CLI and hook implementations can call internal routes even though those routes are not in the public tool listing. |
| External ingestion and hooks | `tracedecay tool tracedecay_hook_runtime` with `ingest_transcript`, plus `hook-codex-session-start` and `hook-hermes-terminal-receipt` | Project-scoped transcript ingestion accepts one sanitized message; Codex receives bounded context; a valid Hermes receipt is accepted; malformed Hermes JSON is fail-open with exit 0 and no guidance. |
| LSP bridge | `tracedecay lsp bridge --stdio --project <checkout>` | Performs strict Content-Length framing and negotiates UTF-16 position encoding. The repository checker drives the real bridge and daemon. |
| Hermes plugin | `python scripts/hermes_plugin_unit_check.py` | Active memory-provider mode collapses fact tools to `fact_store` plus `fact_store_schema`; direct mode retains exact action tools; invalid actions and schemas fail before dispatch. |

## Discovery boundary

The default profile preserves the broad standalone graph, memory, session,
and editing surface. `compact`, `administrative`, and `host-limited` are
explicit lists for constrained hosts. Their withholding changes discovery,
not authorization: a caller that already knows an exact route can invoke it,
and the route enters that MCP session's list through the normal promotion path.

Internal operations are different from a compact-profile omission.
`admin_sync`, `admin_cli`, `admin_project`, and `hook_runtime` are composition
routes for first-party CLI commands and host hooks. They must remain bound for
those callers, but they are not agent discovery tools and must not appear in
`tools/list` or `tracedecay tool`.

Their public `tool <route> --help` surface is intentionally not a discovery
contract: the routes are omitted from the generated public catalog. First-party
callers should use the dedicated CLI subcommands where one exists, or the exact
`tracedecay tool <route> --args '<json>'` payload form. The matrix pins the
latter invocation path and its daemon result.

## Scope limits

This matrix is deterministic local evidence on macOS arm64. It does not claim
stock Hermes registration, editor LSP cursor preservation, live model first
choice, billed-token comparison, packaged desktop behavior, or other OS/CPU
targets. Those remain separate qualifications tracked by #5206, #5208, and
#5168.
