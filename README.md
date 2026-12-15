<p align="center">
  <img src="crates/tracedecay-cli/src/resources/logo.png" alt="TraceDecay" width="300">
</p>

<h3 align="center">Semantic code intelligence for AI coding agents</h3>

<p align="center"><strong>Fewer tokens &bull; fewer tool calls &bull; local by default</strong></p>

<p align="center">
  <a href="https://github.com/ScriptedAlchemy/tracedecay/releases/latest"><img src="https://img.shields.io/github/v/release/ScriptedAlchemy/tracedecay" alt="GitHub release"></a>
  <a href="https://opensource.org/licenses/MIT"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="License: MIT"></a>
  <a href="https://www.rust-lang.org/"><img src="https://img.shields.io/badge/Rust-nightly-orange.svg" alt="Rust nightly"></a>
  <img src="https://img.shields.io/badge/macOS-supported-blue.svg" alt="macOS">
  <img src="https://img.shields.io/badge/Linux-supported-blue.svg" alt="Linux">
  <img src="https://img.shields.io/badge/Windows-supported-blue.svg" alt="Windows">
</p>

TraceDecay builds a local semantic graph of your repository. AI coding agents query it for symbols, call relationships, affected callers, docs, and source snippets.

Instead of repeated `grep`, `glob`, and file reads, agents use MCP tools such as `tracedecay_context`, `tracedecay_search`, `tracedecay_callers`, and `tracedecay_impact`.

## Highlights

- Typed MCP operations for discovery, call graphs, impact analysis, code health, test mapping, repository context, and anchored edits.
- Rust tree-sitter extractors with lite/medium/full Cargo feature tiers; `Cargo.toml` is the exact language authority.
- Native integrations for supported Claude Code, Codex, Cursor, Hermes, Kiro, Kimi Code, OpenCode, and Cline-family hosts.
- Daemon-owned local storage through the `rusqlite` runtime and embedded Grafeo graph store. Local operation is the default; configured remote sources and authorities follow explicit policy rather than an implicit local-only guarantee.
- On-demand freshness checks with exact repository, worktree, ref, commit, and generation provenance across linked git worktrees.
- Project-wide facts, sessions, and lossless LCM history remain available across branches; historical host transcripts enter through the same sanitized daemon ingestion path.
- Local dashboard for evidence, memory, LCM sessions, savings, and cost analytics.

## Install

```bash
# Linux and Apple silicon macOS
curl -fsSL https://raw.githubusercontent.com/ScriptedAlchemy/tracedecay/master/install.sh | bash

# Windows: download the x86_64 Windows archive from the latest release,
# extract tracedecay.exe, and place it on PATH.
```

The installer defaults to `~/.local/bin`. Set `TRACEDECAY_INSTALL_DIR` to
choose another directory. It verifies the archive's build-provenance
attestation with `gh attestation verify`, so it needs the
[GitHub CLI](https://cli.github.com/) signed in; without `gh` it refuses
unless `TRACEDECAY_INSTALL_UNATTESTED=1` accepts a checksum-only install.
`tracedecay upgrade` verifies the same attestation itself. See the
[user guide](docs/USER-GUIDE.md#installing-tracedecay). Prebuilt archives are available on the
[latest release](https://github.com/ScriptedAlchemy/tracedecay/releases/latest).

## Final V2 storage model

`tracedecay-graph-db` is the sole Grafeo dependency boundary. Final V2 accepts
only its exact persisted shape: an incompatible store returns `ResetRequired`
and requires explicit reset or recreation, never conversion. See [the V2
operating model](docs/V2-OPERATING-MODEL.md).

## Quick start

```bash
cd /path/to/your/project
tracedecay daemon install-service
tracedecay init                     # enroll and request indexing
tracedecay install
tracedecay status --json            # inspect readiness and coverage
```

`tracedecay init` enrolls the project and requests the first code
generation. It returns a typed not-ready receipt once that request is
accepted; the index continues in the background. `tracedecay status`
immediately afterwards can still show `project_open.state=converging` and
`graph_statistics.state=unavailable` with exit 0. That is a typed
not-ready reading, not a usable project. Pass `tracedecay init --wait` to
block until the first generation is ready, or poll `status` until
`graph_statistics.state` is available. `--wait` holds for as long as the
daemon reports indexing, restoration, or source verification in flight.
It exits 75 when the daemon reports no work toward the generation for two
minutes, and fails at once when convergence is parked or the code-index mount
failed.

The daemon comes first. `tracedecay init` is brokered through the
daemon-owned code-index scheduler, so without a running daemon it refuses
before it writes anything:

```
Error: project route error (code_index_scheduler_unavailable): project initialization requires the daemon-owned code-index scheduler; start the daemon and retry
```

On headless Linux without a systemd user bus, run `tracedecay daemon run` in
one terminal and keep it running while using the commands above in another.
`tracedecay status` reads the daemon and never starts it. See the
[user guide](docs/USER-GUIDE.md#daemon-service) for lifecycle commands.

`tracedecay install` auto-detects supported agents. To target one host:

```bash
tracedecay install --agent claude
tracedecay install --agent codex
tracedecay install --agent cursor
tracedecay install --agent devin
tracedecay install --agent gemini
tracedecay install --agent hermes
```

Project-local setup:

```bash
tracedecay install --local --agent cursor
tracedecay install --local --agent codex
tracedecay install --local --agent devin
```

After setup, restart the agent so it loads the MCP server, plugin, hooks, or rules written for that host.

TraceDecay runs `codex plugin add tracedecay@personal` on first install.
After installing or updating the plugin, open `/hooks` in Codex and review
the TraceDecay hooks. Codex can skip hooks marked `modified` even when
the commands are unchanged. Start a new session after review.

## Common commands

```bash
tracedecay daemon install-service   # optional persistent user service
tracedecay daemon run               # foreground alternative; use another terminal for init
tracedecay init [path]              # enroll and request the first index
tracedecay sync [path]              # explicit administrative refresh
tracedecay status [path]            # graph stats, freshness, savings, cost
tracedecay tool                     # list every MCP tool
tracedecay tool search "<query>"    # CLI symbol search
tracedecay tool files               # indexed files
tracedecay tool affected --args -   # impacted tests/files ({"files":[...]})
tracedecay serve                    # MCP server
tracedecay doctor                   # read-only installation health check
tracedecay dashboard [--path PATH] [--open]  # dashboard for one launch project
tracedecay monitor                  # live MCP savings/cost TUI
tracedecay update                   # refresh binary, plugins, daemon
tracedecay upgrade                  # self-upgrade current channel
```

Every MCP tool is reachable from the shell as `tracedecay tool <name>`; there
are no separate per-tool subcommands. Run `tracedecay tool` for the grouped
list and `tracedecay tool <name> --help` for one tool's parameters.

## Agent tools

The MCP server exposes tools grouped around normal coding workflows:

- Discovery: `tracedecay_context`, `tracedecay_search`, `tracedecay_source_outline`, `tracedecay_files`
- Graph traversal: `tracedecay_callers`, `tracedecay_callees`, `tracedecay_impact`, `tracedecay_affected`
- Code health: `tracedecay_complexity`, `tracedecay_dead_code`, `tracedecay_unmounted_files`, `tracedecay_coupling`, `tracedecay_test_risk`
- Git workflow: `tracedecay_pr_context`, `tracedecay_commit_context`, `tracedecay_diff_context`, `tracedecay_git_diff`, `tracedecay_changelog`, `tracedecay_test_map`
- Editing: `tracedecay_str_replace`, `tracedecay_multi_str_replace`, `tracedecay_insert_at`, `tracedecay_ast_grep_rewrite`
- Memory: exact `tracedecay_fact_store_add|search|probe|related|reason|contradict|get|update|remove|list` routes, plus `tracedecay_fact_feedback` and `tracedecay_memory_status`

Most read tools are safe to call in parallel. Edit tools are single-file, anchored, and re-index after writing.

Start a PR task with `tracedecay_pr_context`. Its compact briefing joins PR
description and discussion, retained CI observations, a change map, and
prioritized source entry points. The default reads retained GitHub evidence;
set `refresh_github: true` to request a refresh through the configured owner.
Limited or unavailable refreshes leave an explicit retained fallback. A PR
number selects this checkout's evidence; it does not fetch arbitrary PRs.

Read entry points at their recorded revision. `source_lines` accepts a full
commit ID, repository-relative `file`, and inclusive `start_line`/`end_line`;
follow its `next_line` for another whole-line window. Use returned `node_id`
values for current indexed source and graph navigation, and `view: "symbols"`
for a paginated changed-symbol report. Source coverage remains explicit,
`budget_tokens` is approximate, and retained CI does not establish merge readiness.

For a pending commit, `commit_context` with `staged_only: true` reads the actual
index blobs. Its default compares HEAD with current working-tree contents,
including untracked files: a staged edit undone in the worktree has no net
change in that default view. `diff_context` answers prospective impact for all
indexed symbols in supplied files, including declarations the patch did not change.

## Index freshness

The daemon owns freshness and background convergence. Hooks, MCP, LSP, and
workspace events submit bounded, content-free hints; the daemon resolves exact
repository/worktree/ref/commit identity, captures a snapshot, and publishes an
immutable generation. Queries report the generation and typed
`warming`/`refresh_required`/`partial`/`unavailable` coverage while a newer
generation is being prepared; they never run a hidden sync or silently use an
ancestor. An explicit `tracedecay sync` remains an administrative refresh
request for diagnostics or offline workflows.

Linked git worktrees share one registered project authority through the
repository common directory. Initialize once from any checkout; do not copy a
TraceDecay store into another worktree. Queries and comparisons select exact
worktree/ref/commit generations and report typed stale, indexing, partial, or
unavailable state when that snapshot is not ready. Branches and worktrees do
not create separate databases or fact stores.

See [docs/V2-OPERATING-MODEL.md](docs/V2-OPERATING-MODEL.md) for branch
selection, provenance, and recovery behavior.

## Dashboard

The dashboard is an optional npm package, `@tracedecay/dashboard`. The native
binary does not include it, so install the package into your TraceDecay profile
before the first launch. Its version must equal the binary's release.

```bash
npm install --prefix ~/.tracedecay/dashboard --ignore-scripts \
  @tracedecay/dashboard@<version>
tracedecay dashboard --path /path/to/enrolled/repo
tracedecay dashboard --path /path/to/enrolled/repo --port 8080
tracedecay dashboard --path /path/to/enrolled/repo --port 0 --open
```

The dashboard binds to one launch project: `--path`, or the current directory.
Launching from `$HOME` or another ambient root refuses and tells you to pass
`--path`. Code search covers only that bound project; asking about another
enrolled repo returns a typed `wrong_project` or `empty_scope` state instead of
a successful empty hit list. The dashboard includes graph exploration, project
memory, LCM session search, token savings, and cost views. Without the package,
every other feature works and `tracedecay dashboard` reports
`dashboard_missing`. See [docs/dashboard.md](docs/dashboard.md) for offline
installs, the refusal codes, and upgrades.

## Privacy

Core indexing, graph queries, MCP tools, memory, and dashboard data use the
local daemon-owned authority by default. That default does not mean every
command is offline: configured remote sources and authorities can exchange only
authorized, sanitized, classified records under their remote policy.

Network-capable effects are separate from core retrieval:

- GitHub release checks and updates: contact GitHub release endpoints. An
  explicitly configured private GitHub review source can use a read-only
  credential from the operating-system keyring; missing, ambiguous,
  write-capable, or unverifiable credentials fail closed.
- Semantic models: when semantic auto-download is enabled, TraceDecay can
  download missing revision-pinned artifacts from Hugging Face hosts and verify
  their catalog-pinned lengths and SHA-256 digests before publication.
- Configured remote authority: an authenticated, policy-authorized peer can
  perform remote retrieval, replication, backup, restore, or failover. This
  path fails closed with typed `unavailable`, `denied`, or `stale-peer` state.

Local-only reads include `tracedecay cost`: it uses immutable native
usage observations and the bundled all-provider pricing table without network
refresh or an environment-driven pricing cache. Unknown or unavailable
pricing evidence remains typed rather than being silently set to zero.

These services receive normal transport metadata, including the connection's
source address, in addition to any request payload. Use a network policy or
firewall if a command must make no outbound connection. A denial, timeout, or
unavailable remote service must remain visible as that state; it is not
evidence of an up-to-date release or current pricing. TraceDecay no longer has
a worldwide token counter: token savings and costs stay local. See
[Security](SECURITY.md#network-access) for the complete outbound-access and
credential boundary.

## Troubleshooting

```bash
tracedecay doctor
tracedecay status --json
```

`tracedecay doctor` is read-only installation and authority diagnostics. It
does not repair stores or rewrite host files; authorized maintenance is a
separate daemon operation with its own preview, receipt, and recovery state.

Common fixes:

- Not initialized: run `tracedecay init` from the project root.
- `code_index_scheduler_unavailable` from `init`: no daemon is accepting
  connections for this profile. Run `tracedecay daemon install-service` (or
  `tracedecay daemon start` if it is already installed). On Linux without a
  systemd user session, run `tracedecay daemon run` instead. Confirm with
  `tracedecay daemon status` (non-zero when stopped or unreachable), then
  re-run `init`.
- Agent does not see tools: run `tracedecay doctor`, then restart the agent.
- Missing symbols: inspect `tracedecay status --json` for the selected
  generation and typed warming/refresh-required coverage; request an explicit
  administrative refresh only when the daemon says it is needed, then confirm
  the file is not ignored.
- Slow first index: use daemon status/coverage to inspect warming and backlog;
  routine updates are daemon-owned.

## Build

Building from a source checkout uses Bazel for Rust dependencies and builds.
Node.js 22+ and pnpm handle the JavaScript workspace. Run `pnpm install` at the
repository root to install those packages. The native CLI builds without the
dashboard. For a [local dashboard build](CONTRIBUTING.md), use
`bazel build //dashboard:workspace_package`. This creates an unpacked directory
for development and testing. Release users should install the prebuilt, checksummed GitHub archive;
workspace Cargo packages are private.

```bash
pnpm install
bazel build //...
bazel test //... --test_output=errors
```

Bazel owns workspace builds, tests, checks, and code generation. Release
workflows package its production CLI as binary archives and MCP bundles;
Rust workspace crates are private and are not published to crates.io.

On macOS `tracedecay` is ad-hoc signed as `dev.tracedecay.cli` with
designated requirement `identifier "dev.tracedecay.cli"`. macOS TCC keys
removable-volume and file grants on that requirement. The default ad-hoc
requirement is the binary's cdhash, so an Allow does not survive the next
rebuild; the linker default identifier (`tracedecay-<hash>`) changes every
build as well, and the daemon blocks in `open()` until the prompt is
answered. A release build strips after linking, which mints that identifier
again from the deps filename. The shared release build action applies
`scripts/macos-stable-codesign.sh` to the Bazel-built binary before packaging.
`install.sh` and `tracedecay update`
apply the same identity to the installed file after the archive checksum
check when the binary is unsigned or ad-hoc signed, including an ad-hoc
signature whose identifier already matches but whose requirement is still
a cdhash. A Developer ID or other team signature is left as published.
Release jobs do not Apple-sign.

## Docs

- [User guide](docs/USER-GUIDE.md)
- [Comparable tools](docs/COMPARABLE-TOOLS.md)
- [Dashboard](docs/dashboard.md)
- [V2 operating model](docs/V2-OPERATING-MODEL.md)
- [V2 roadmap](docs/plans/tracedecay-v2/00-plan-set-index.md)

## Origin

TraceDecay is a Rust port of the original [CodeGraph](https://github.com/colbymchenry/codegraph) TypeScript implementation by [@colbymchenry](https://github.com/colbymchenry).

## License

See [LICENSE](LICENSE) for the MIT License.
