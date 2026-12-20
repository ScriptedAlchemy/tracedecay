# Agent adoption of installed MCP

Compare how Claude Code or Codex solves the same code tasks with its built-in tools
and with the installed TraceDecay MCP server. Each run uses a fresh checkout of
the fixture and the same neutral task prompt. The grader reports task correctness,
tool adoption, successful tool calls, elapsed time, and host-reported usage.

## Run a comparison

Use Node 26 and a standalone npm tarball built for your Linux or macOS eval host. The runner
installs the tarball offline in a temporary directory. It prints both agent
commands by default. Use `--live` to execute them and incur model usage.

```sh
scripts/dev python3 evals/agent_adoption/run.py --host claude --list
scripts/dev python3 evals/agent_adoption/run.py --host claude --model sonnet \
  --standalone-package "$TD_STANDALONE_TARBALL" --scenario impact_compute_total
scripts/dev python3 evals/agent_adoption/run.py --host claude --model sonnet \
  --standalone-package "$TD_STANDALONE_TARBALL" --scenario impact_compute_total \
  --live --out ./impact-eval
```

For a live run, make the tarball available in your Fabric workspace and put the
named host executable on the guest PATH. Supply the credential in the guest.
Claude Code reads `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, or
`CLAUDE_CODE_OAUTH_TOKEN`. Codex reads `CODEX_API_KEY`. Each host receives a
disposable home and an explicit MCP configuration. The install and fixtures are
deleted after the run. The output directory retains transcripts, case metadata,
`scoreboard.json`, and `report.md`. Use `--reps` for repeated trials.

The `native` condition uses the same native tools as `bare`. The `bare`
condition adds `tracedecay <checkout> --mcp` and its tool descriptions. Case
metadata records the standalone tarball digest and fixture commit. The
`baseline_stock_check_rename` scenario compiles the captured Rust edits with
Bazel and tests stock boundary behavior. A missing or failed build leaves the
edit unverified.

## Replay first calls offline

Use a locally packed standalone tarball in the Fabric workspace. The replay
installs the tarball offline, reads the CLI's `--list-operations` catalog, and
requests MCP `tools/list` in a disposable Git checkout with and without
`--history`.

```sh
scripts/dev --network isolated python3 evals/agent_adoption/discovery_replay.py \
  --standalone-package "$TD_STANDALONE_TARBALL" \
  --filter tracedecay_code_source > discovery.json
```

The JSON report records wire bytes for each actual MCP response and compact
tool-array bytes for each replay. It lists the fixture's accepted first names
that a permissive client can call, the names a strict client can call, the
visible schemas, the required field alternatives when a schema is hidden,
and the unavailable names. Fixtures that expect zero TraceDecay calls stay
outside the coverage denominator, alongside specialist fixtures with no
first tool expectation.

The names-only replay models a client that defers all schemas. Repeat
`--filter` to model a client that keeps a subset of the default MCP tools.
These simulations use the same server catalog to determine which tools are
callable. The installed server provides complete schemas and keeps the
catalog stable throughout a session. The retired daemon provided stubs,
promotion, and catalog profiles. The replay uses the exact first names
declared by each fixture. An unavailable legacy name can have a current
operation with related behavior, which needs its own route expectation.

Replay shows catalog coverage and byte size. Use the live comparison for
first model choice, retries, task correctness, elapsed time, and usage.

## Scenario coverage

The installed runner selects scenarios marked `"surface": "standalone"`. Their
neutral prompts cover code navigation, caller tracing, test impact, a
behavior-preserving edit, and a two-revision pull request review. The review
fixture has a changed stock-reservation contract, an unchanged caller, a test
that reaches the regression, and a moved module that preserves behavior.
The grader checks correctness independently of tool choice.

The retired daemon runner also evaluated native plugin installation, hook and
skill ablations, repeated-query hints, fact-store lookup and feedback, and
scheduler-driven learned-skill generation. Those scenarios and existing
transcripts remain available for historical analysis with `grade.py`.

Run the offline grader tests through
`scripts/dev bazel test //evals/agent_adoption:selftest`. The hermetic eval
workflow also runs the stock-edit oracle against valid and destructive edits.
