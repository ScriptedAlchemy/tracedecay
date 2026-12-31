# Agent Notes

TraceDecay is an Effect v4 application with a native Blood and C code-intelligence engine.
It serves T3, a standalone CLI, MCP, hooks, LSP, a TypeScript SDK and an
optional npm dashboard package.

## Overall Objective

Deliver a fully integrated final-V2 product through real production journeys,
truthful typed states, maintainable crate/module boundaries, and direct
behavioral evidence, not PR choreography, gates built only to be checked, or code that merely
compiles.

## Task completion

Carry the requested change through implementation and relevant verification; fix
failures introduced by the change before reporting completion. Use focused checks
for affected behavior and broaden only for unresolved risk. Documentation-only
edits do not require application builds. Pause for a missing decision or an
unauthorized external action after completing independent, authorized work.

## Working checkout authority

- Use the checkout supplied by the current task. Resolve its root with
  `git rev-parse --show-toplevel`; never assume a machine-specific absolute path.
- Inspect `git status --short`, `git branch --show-current`, and
  `git worktree list` before changing branches or files. Honor an explicit task
  branch; otherwise stay on the current branch. For a PR, resolve its head with
  `gh pr view <number> --json headRefName,headRepositoryOwner,headRepository`.
- Do not switch branches, merge other work, or create linked worktrees merely
  because an old plan names them. If the requested checkout or branch is
  unavailable, report the mismatch instead of substituting an unrelated tree.
- Keep commands and maintained instructions repo-relative. Put machine-local
  build caches and host settings in local configuration, not mandatory
  repository guidance.
- Never run whole-disk searches, including `find /`, or recursively scan
  home directories, mounted volumes or unrelated checkouts. Start with
  `git ls-files` or `rg --files` in the checkout. For external tools, use
  `command -v` or the tool's configuration to locate the specific directory
  to search. Pass these limits to every delegated agent.
- Multiple agents may work concurrently in a checkout; preserve peer edits and
  stage only the paths owned by the current task.

## No secondary copies

- Never create or retain rollback copies, profile backups, old databases, old
  binaries, snapshot clones, or any other secondary copy of project or operator
  data or installed artifacts. Do not keep a prior version "just in case."
- This includes agent-host configuration. Never copy `~/.claude`, `~/.codex`,
  `~/.agents`, or their settings, config, plugin, or marketplace files before
  registration, update, removal or a manual edit. Use the host's registration
  process and preview changes where it supports a dry run.
- An operation that inherently requires temporary staging must remove that
  staging when it finishes; it must not leave a recoverable old copy behind.
  Never delete the sole active durable copy under the guise of this cleanup.

## Bramblewick

Never assign visual work to a Seed model, including Doubao Seed. This covers
design, layout, rendering code, animation, Blender assets, image capture and
visual review. Check the resolved model before delegating, including aliases
and fallbacks. Pass this rule to every subagent. Split mixed tasks first.
Seed models may handle only the clearly nonvisual part.

Read [the world geometry and navigation rules](dashboard/src/workspaces/agents/squad/AGENTS.md)
before changing the world, graph projection, repository survey, assets or T3
integration. One connected world uses the same addresses and geometry for
overview and play. Ownership anchors each place. Keep verified code links,
pedestrian routes, recorded execution and agent activity distinct.

## Layout

- The Cargo workspace at the repository root has no members. Only an agent
  evaluation and a script test still compile Rust, through Bazel.
- `plugin/t3/` owns the shared Effect application, hosted integration and
  standalone entry point. See `plugin/t3/OWNERSHIP.md` for data boundaries.
- `engine/node/` builds the Node-API addon, `//engine/node:addon`, from the
  Blood engine in `engine/blood/` and the parsers in `engine/grammars/`.
  `//engine/blood:extraction_test` tests the extraction and `engine/node/tests`
  the addon.
- `dashboard/` builds the optional npm package `@tracedecay/dashboard`
  (`//dashboard:npm_package`). See `docs/dashboard.md` for installation.
  T3 also consumes React components from this tree.
- `sdks/typescript/` exports the standalone client. Never hand-edit generated
  declarations in `src/standalone.d.ts`.
- `plugin/`, host bundles (Claude, Codex, Cursor, Kimi, opencode).
- `tests/`, shared fixtures, distribution suites, and shell/Python gates that
  no single package owns.
- `benchmark_data/`, engine benchmark fixtures and provenance.
- `evals/agent_adoption/`, installed MCP comparisons.
- `docs/`, architecture decisions and guides.
- `scripts/`. CI/dev gates (commit-msg check, bundle checks, release drift).

## Heavy work runs on the fleet

If the `fleet` command is installed, run test suites, builds, lint and typechecks through it instead of on this machine: `fleet -- bazel test //scripts/...`. It sends your exact files, including uncommitted and new ones, to a free machine, streams the output and returns the exit status. Use `--on linux` or `--on mac` when the platform matters, `fleet -- sh -c '...'` for pipes and `&&`, and separate `fleet` commands at the same time for independent suites. Dependencies install automatically when a lockfile or manifest changes; if you changed `package.json`, install locally first. Use `--clean` if a reused workspace may be the problem. The machines have Node, npm, pnpm and Bazel, but not cargo, uv, bun or yarn. Keep quick single-file checks, simulators, signing and anything that needs a screen local. If `fleet` itself fails, say so and run the command locally. Pass this on to every subagent.

## Build & test

- Bazel is the sole workspace build, test, check, run, benchmark, and
  code-generation authority. Run `bazel build //...` and
  `bazel test //... --test_output=errors`. Never invoke `cargo` directly; route
  every build, test, check, run, bench, and codegen through Bazel.
- For remote-brain retirement and unused tool context, run `bazel test` on
  `//scripts:remote_brain_retirement_check_test` and
  `//scripts:unused_tool_context_measure_test`.
- pnpm (pinned by `packageManager`) manages JavaScript packages only. Run
  `pnpm install` after cloning and after `pnpm-lock.yaml` changes.
- Regenerate SDK declarations with
  `pnpm --dir dashboard run contracts:generate`.
  Verify with `pnpm --dir dashboard run contracts:check`.
- Dashboard: `pnpm --dir dashboard run build` (rsbuild), `pnpm --dir dashboard run typecheck` (`tsc --noEmit`),
  `pnpm --dir dashboard test` (vitest).
- libtest `--exact` requires the full module path and exits 0 when a filter
  matches nothing. That is a vacuous "0 passed" green. For name-filtered runs prefer
  the ad-hoc anti-vacuity helper `scripts/require-exact-test.sh`; it is not a
  reason to ossify CI or test names. Otherwise pass the full path
  (`module::path::test_name`) and confirm the reported count is non-zero before
  treating a run as evidence.
- Before pushing Rust changes, confirm `git config core.hooksPath` points to
  `.githooks` for staged formatting. Set it up with `scripts/install-git-hooks.sh`
  if needed. Run `bazel build //:rustfmt_check` and
  `bazel build --config=clippy //...`.
- The standalone CLI runs without the dashboard. Verify dashboard consumers
  with the standalone package and `//dashboard:npm_package` installed
  together in a disposable directory. Never point a test at the operator's
  profile or fetch a package from a registry.
- Existing linked worktrees may be cleaned up only through
  `scripts/worktree-gc.py` (install its hourly user timer with
  `scripts/install-worktree-gc-timer.sh`), or by unlocking and removing the
  exact owned path. Never remove another lane, select cleanup targets by name
  prefix, or treat a clean integration-tip lane as abandoned.
- Never re-run tests that are known-red under another active lane; cite the
  owner instead.

## Verify installed fixes

- For releases, confirm the published artifact contains the fix. For local
  changes, build `//engine/node:addon` with Bazel
  and pack the application using the instructions in
  `plugin/t3/STANDALONE.md`. Exercise the installed package offline.
- Confirm the installed command exposes the intended operation with
  `--list-operations`, then reproduce the affected journey in an isolated
  Git checkout. For scheduled work, distinguish a manual tick from an
  automatic run.

## Conventions

- Commits: `<type>(<scope>): <subject>` (scope optional; full header ≤ 72 chars)
  with one of
  `build`, `chore`, `ci`, `docs`, `feat`, `fix`, `perf`, `refactor`, `revert`,
  `simplify`, `style`, `test`. `simplify` is a behavior-preserving deletion
  or dedup; like `refactor` it is hidden from generated release notes. Every non-merge commit message must pass commitlint
  (`pnpm run lint:commit`, configured in `commitlint.config.cjs`; the
  `.githooks/commit-msg` hook runs it locally via
  `scripts/install-git-hooks.sh`).
- Integration branch is `master` (GitHub: ScriptedAlchemy/tracedecay); CI
  lives in `.github/workflows` (hidden, search with `rg --hidden`).
- `.github/`, `.githooks/`, and nested `AGENTS.md` files may carry more
  specific guidance; the deeper file wins.

## Engineering Hygiene

- When `ripwire` is installed, use its CLI where it shortens the work:
  orient in unfamiliar subsystems, find and reuse existing symbols, trace
  callers and impact, select relevant tests, and check a diff before landing
  (`--pr-context`, `--edit-check`, or `--quality-delta` as appropriate).
  Ripwire's static graph is coverage-bounded navigation and risk evidence, not
  final correctness; confirm decisions with focused source reads, compiler
  checks, and production-behavior tests. Do not block work when it is absent
  or stale.
- Limits are symptoms, not knobs. For a deadline, admission, memory, or backoff
  failure, measure the operation (the native engine's Blood spans are the
  instrumentation surface, and `TRACEDECAY_SPAN_TIMINGS=1` logs their close
  timings) and fix mis-sized work
  such as N+1 queries, unbatched writes, or accidental serialization. Change a
  budget only when measurement shows the cost is irreducible, in its own
  commit with the evidence. Remove investigative overrides before merge.
  Native steps run inside `timed`, and `log_state` and `log_error` write
  operator events (`engine/blood/telemetry.blood`).
  Errors are always logged. Remove temporary logging before merging.
- Reuse canonical TraceDecay authorities and maintained libraries first.
  Custom parsers, cursors, caches, retries, transports, registries, schedulers,
  crypto/auth/policy stores, or filesystem durability layers require a concrete
  TraceDecay-specific boundary and must delete more complexity than they add;
  otherwise skip the machinery. Prefer existing workspace dependencies, add a
  maintained dependency only for clear deletion/complexity benefit, avoid
  overlapping libraries, and remove a dependency with its last production
  caller.
- Do not create parallel or shadow authorities, contract-only phases,
  test-only production ports, mountless features, or availability claims
  without a real production caller and user journey.
- Accept direct behavior, not bureaucracy. Do not use source-shape/string
  scans, exact-test-name inventories, PR-specific
  snapshots/receipts/manifests/attestations, synthetic provider lookalikes,
  giant Cartesian matrices, or hard-coded gate counts as acceptance. Preserve
  runtime receipts, migration journals, compare-and-swap, hosted release
  provenance, and `--no-tests=fail`.
- Complete cutovers in one delivery slice: migrate every caller and datum,
  then delete compatibility façades, duplicate routes, old flags, dead aliases,
  and support code left from the move.
- Keep no legacy or backward-compatibility code. When a shape changes,
  migrate every caller and delete the old one in the same slice. Old stores,
  clients, and hosts are refused through the typed reset and refusal paths,
  never shimmed: no compatibility aliases, deprecation paths, version floors
  that branch to old behavior, or data migrations.
- Keep boundaries explicit: use top-level explicit imports/reexports, avoid
  wildcard parent-child cycles and inline imports, maintain one generated wire
  authority, and do not hand-write duplicate DTOs.
- Keep production failures typed: add no `unwrap`, `expect`, `panic`, silent
  fallback, fabricated timestamp/default, empty success, or swallowed error.
  Tests may use assertions and unwraps where appropriate.
- Do not stage dead code or fake readiness with `allow(dead_code)`,
  placeholders, unreachable enum variants, or feature flags for unfinished
  production behavior. Wire it now or omit it truthfully.
- Comments and docs explain invariants and why; remove narration, stale PR
  language, and superseded plan authority.
- Name production modules, APIs, tests, scripts, and CI jobs for durable product
  capabilities, not PR numbers, milestones, phases, or temporary gates. Keep
  PR/milestone labels only in clearly archival plans and benchmark provenance.
- Tests must be falsifiable and cover failure, denial, staleness, isolation,
  cancellation, and rollback where relevant, without duplicating the same
  base across every host × OS combination.

## Shared work

- Never mention GitHub users in a pull request that you open or edit. Leave `@name` out of its
  title, description and comments, and out of its commit messages. Write package names without
  the `@`, because GitHub can read a scope as a user.
- Enable squash auto-merge when opening a PR, including follow-up and release
  PRs (`gh pr merge <number> --auto --squash`). Required checks gate the merge.
- Honor active file ownership, preserve peer edits, and stage only coherent
  owned paths. Coordinate overlap with the owner.
- For shared host behavior, audit every supported integration. For divergent
  lanes, recover intent from relevant transcripts, plans, and history; compare
  patch identities and owned paths, discard superseded duplicates, and
  regenerate canonical outputs after integration.
- Preserve byte-exact identity contracts. Do not weaken assertions, raise
  timeouts, ignore tests, or mask gate failures.

## Enforced rules

Each rule names what enforces it. When a correction repeats a rule that
nothing enforces, enforce it in the same change instead of adding prose.

| Rule | Enforced by |
| --- | --- |
| The T3 companion release rejects unregistered npm names before it rehearses or publishes. The npm owner connects the trusted publisher shortly before the first publication. | `scripts/publish-npm-packages.mjs` shares preflight between check and publish. `scripts/check-sdk-publish-workflow.py` enforces tokenless publication. |
| Committed Bazel BUILD files match a fresh build of master. | `.github/workflows/regenerate-generated-outputs.yml` opens an auto-merging regeneration PR after any push to master that leaves them stale; the Repository gates check fails a PR that commits stale ones. |
| A name-filtered libtest run executes the test it names. | `scripts/require-exact-test.sh` fails when the filter matches no test. |
| Nothing records a companion release by hand. Its identity comes from the tested packages, and the previous release from npm's attestations. | `scripts/companion-publication.mjs` derives both, and `scripts/release-draft.py attach` refuses a different `t3-companion.json`. |
| Every Blood model test (`*_model_tests.blood`, `engine/blood/models/`) calls the shipped engine code it models and keeps its own independent expected answer. Each model file names that code in a `// Subjects:` line, and in a file with several subjects each test names its own above it. A copy of production logic is not a subject, even beside an unrelated production call or another subject of its file. | `//engine/blood:model_subjects_test` reads the Blood compiler's call graph. Each test must reach every subject it names through test code alone, every file subject must be a production function that some test names, and no test function may repeat a production body. Its fixture proves that a copy, a copy beside a fixture call or beside another subject, an uncalled helper and an unnamed test are refused. |
| Every TLA-ts model imports the production code it checks, and one of its rules catches a fault planted in that code. No plain TLA+ module sits among the models. The xyOps bridge, which is Python, has its models in `.github/tools/xyops/bridge-models.py`, which runs `bridge.py` itself and plants its faults there. | `plugin/t3/tla/checkModels.mjs`, run by the Repository gates check on every model of the repository. `plugin/t3/test/workers/checkModels.test.ts` covers its refusals. CI runs `bridge-models.py` beside `test-bridge.py`. |
| A panel mount, reconnect or unmount resolves after React commits the change. | `createPanelRenderer` in `plugin/t3/test/hostSurface.mjs` owns both the panel and project navigation roots. `panelOperatorPresence.test.ts` checks that withdrawing a session removes its marker before the mount resolves. |

## Learned Workspace Facts

- Durable facts are project-wide and must survive branch or worktree deletion;
  branch stores are not their authoritative home.
- Linked worktrees share the primary checkout's project/store identity while
  retaining exact worktree snapshot authority.
- Historical convergence, repair/rebuilds, semantic model acquisition, and
  indexing run as bounded background work after required fail-closed checks;
  they must not block admission or exact, lexical, graph, or ordinary retrieval.
- Test fixtures must use shared production identity and enrollment authorities,
  isolate home, profile, project, and session inputs, and never read or mutate
  the operator's real TraceDecay or agent-host data.
- Missing registries and unavailable authorities are typed states, not
  transport errors or successful empty results.
- LCM retrieval, including paginated summary sources, hydrates through canonical
  redaction/content authority from each message's owning store; raw rows and
  ranked candidate metadata are not authoritative backfill.
- Cross-project memory selectors open the selected registered project's durable
  store with exact project/profile/store identity; they never alias the active
  project's memory database.
- Hosted follow-up reads use T3's checkout authority. Linked-worktree
  requests retain registered identity and never fall back to the active graph.
- Recovery may clear only the exact dirty marker adopted under its sync lease;
  compare-and-swap must preserve foreign or newer markers.
