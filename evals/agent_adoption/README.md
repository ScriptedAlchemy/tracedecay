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

The report records actual MCP wire bytes and compact catalog bytes. It keeps
historical tool-name coverage and checks current first requests against evidence
from the fixture. It records the returned evidence status, refusals, and request
latency. A scripted retry repairs a missing required argument. The report also
includes the four zero-call fixtures and the specialist prompts.

Caller checks resolve the selected declaration and follow call edges by ID.
Source checks use the requested declaration and distinguish code from comments.

For the dead-code prompt, the script supplies the known path `src/pricing.rs`
to `tracedecay_project_code` with `operation: "affected"`. The response must
show empty caller and test lists for `compute_grand_total` and identify the
callers and reaching test for `compute_total`. A missing group or a truncated
result fails the check. This comparison suggests a candidate for review.
It cannot prove that the whole repository has no callers or that an agent
would choose this file.

The installed server publishes full schemas. The replay models clients that
show stubs, defer schemas, refresh after history is enabled, keep the earlier
catalog, or filter by name. A listed-only client blocks a hidden tool before
sending it. Repeat `--filter` to include more tools in the filtered catalog.
The replay uses the same observed result when the variants would send an
identical request to the same server.

The retired Rust daemon provided catalog profiles and promotion. Its tool
names do not establish coverage for the Effect standalone. In particular,
`tracedecay_lcm_grep` was dropped in the Effect cutover. The Hermes host adapter had already
been retired. The current standalone uses `tracedecay_history` with a provider and session. The replay
checks explicit message recall, expands a citation, and tests that clients
cannot override the server's history file or use a history write command.

Passing a scripted first request establishes usable evidence for that step.
The live comparison measures model choice, retries, task correctness, and
usage. Keep the existing standalone catalogs until those outcomes are known.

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
