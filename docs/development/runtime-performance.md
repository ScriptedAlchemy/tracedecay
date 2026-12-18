# Runtime performance harness

The runtime harness measures TraceDecay through the same process boundaries that
agent hosts use. It is a regression instrument, not an SLO gate. Raw samples
remain regression observations until a matching population reaches the
declared percentile threshold; artifacts must keep ineligible percentiles
unavailable.

Its scope is the final V2 runtime: both per-crate lanes and integrated
user-visible journeys. Scenario and artifact identities must not depend on
delivery sequencing. Three stable identities locate every measurement:

- **Crate identity** is the final Cargo package that owns the measured runtime
  boundary, such as the root `tracedecay` crate or an extracted V2 workspace
  crate.
- **Journey identity** is the durable runtime path, such as CLI tool execution,
  persistent MCP, hook handling, host activation, daemon contention, or daemon
  recovery.
- **Workload identity** is the exact operation and fixture input within that
  journey.

Renaming a branch, splitting delivery work, or integrating the same crate later
must not change those identities.

## Safety and prerequisites

Supply an already-built TraceDecay executable explicitly. The harness never
builds with Cargo and never resolves a `tracedecay` executable from `PATH`.
Single-binary commands require `--binary`; `paired` requires explicit
`--baseline` and `--treatment` executable paths. `compare` reads existing
artifacts and does not execute a binary.

Run the harness through:

```sh
scripts/run-runtime-performance.sh capture \
  --binary /absolute/path/to/tracedecay \
  --output /tmp/tracedecay-runtime/capture.json
```

The wrapper preserves every argument byte-for-byte, including spaces and glob
characters. It clears `TRACEDECAY_HOME`, `TRACEDECAY_PROFILE`, and
`TRACEDECAY_PROFILE_DIR` before invoking the standard-library Python runner.
The runner creates disposable homes and profiles beneath the selected output
root. It must not read or mutate the operator's profile, use a live semantic
model, download models, or start a second daemon against an operator profile.
The harness does not run Cargo benchmarks. Build or Cargo benchmarking is a
separate activity and is performed only when separately requested.

Stable and beta release archives compile only the `production` feature profile.

Instrumentation is unconditional. `tracing` spans ship in every binary. There
is no profiler feature lane and no profiler HTTP or MCP surface.

Span timings come from the shipped `tracedecay` binary. Enable spans with
`RUST_LOG` and set `TRACEDECAY_SPAN_TIMINGS=1`. Each enabled span then logs a
`close` line to stderr with `time.busy` and `time.idle`. Most spans are
`trace` level.

```sh
RUST_LOG=tracedecay=trace TRACEDECAY_SPAN_TIMINGS=1 tracedecay <command>
```

CPU attribution is external tooling, not a shipped feature: attach `perf
record -g -p <daemon pid>` while a lane runs, or attach `samply` when a
flamegraph is wanted. Release archives bundle no sampler, so their absence is
reported as an unavailable CPU profiler rather than treated as CPU evidence.

`prepare` only validates and copies deterministic fixtures. It must not launch
a daemon. Prepared data includes the checked-in project history and native
Codex, Claude, and Cursor provider layouts so session ingestion is exercised
without reading real host data.

## Commands

- `prepare --binary BIN --output DIR` creates a reusable, immutable fixture
  snapshot in an explicit location.
- `capture --binary BIN --output REPORT` records one variant and writes its raw
  samples as JSONL alongside the aggregate report.
- `paired --baseline A --treatment B --samples-per-variant N --output REPORT`
  runs isolated same-input ABBA rounds (`A, B, B, A`) and retains every raw
  sample. `N` is a positive even count per binary; four is the default and
  remains below percentile eligibility.
- `compare --baseline REPORT --treatment REPORT --output REPORT` checks schema,
  fixture, machine, correctness, and paired latency evidence without executing
  either binary.
- `smoke --binary BIN --output REPORT` runs the smallest contract-complete
  capture for development and CI wiring.
- `incidents --output REPORT` writes the machine-readable final incident
  catalog. Pending product routes remain explicitly unavailable.
- `incident --binary BIN --workload missing-daemon-after-shell --samples N
  --output REPORT` invokes the committed `hook-cursor-after-shell` product
  command against an intentionally absent disposable socket, retaining typed
  unavailable samples and process-tree cleanup evidence. It also measures a
  same-binary `--version` startup control, a direct product-command invocation,
  and the process-owning lifecycle-wrapper invocation. It reports direct hook
  wall time, the non-negative direct-minus-startup residual, and lifecycle
  wrapper overhead separately. The residual reconciles process-launch cost but
  is not claimed as authoritative internal handler timing.
- `incident --binary BIN --workload diagnostic-dedup-batch-rate --events N
  --samples N --output REPORT` starts one disposable owned daemon per sample,
  floods the production `lsp bridge --stdio` route with bounded identical-save
  events, and records observed diagnostic publications, deduplication, queue
  depth, and complete process cleanup. `--authority-test` instead requires the
  explicitly supplied prebuilt `diagnostic_publication_stress` test executable;
  its committed authority fixes `--events` at 10,000 and proves one retained
  publication under backpressure without claiming production-route latency.

All output paths are explicit. Existing output must fail safely rather than be
overwritten or receive another capture. Runner-generated capture identifiers
must remain unique even for back-to-back invocations whose wall clock
timestamps are equal. A host may emit the same capture identifier more than
once for one operation; those occurrences remain separate raw samples with
unique sample identifiers. Conflicting capture identifiers for one operation
are a hard failure.

## Measurement contract

Artifacts use a strict, versioned schema. Raw samples are canonical UTF-8 JSONL
with one complete sample per line and a trailing newline; aggregate reports
carry the raw JSONL digest. Malformed JSON, unknown schema versions, missing
fields, non-finite numbers, digest mismatches, and count inconsistencies are
errors.

Every sample identifies its capture, run, crate, journey, workload, variant,
machine fingerprint, ABBA round and position, surface, and runtime state. The
four surfaces are:

- **CLI**: executable start through complete stdout/stderr drain and exit.
- **MCP**: JSON-RPC request write through matched response receipt.
- **Hook**: host event submission through the complete hook result.
- **Host**: host launch or activation through the user-visible operation.

The harness records these measurements without substituting zero or success for
missing evidence:

- End-to-end wall time from immediately before boundary invocation through
  complete response and stream drain.
- Handler middle-slice time when the transport exposes authoritative handler
  timing. It is nullable when unavailable and is never inferred by subtracting
  unrelated phases.
- Process count for the measured operation, including persistent-process reuse.
- UTF-8 request bytes, response bytes, and their combined payload size.
- Availability as a typed state: available, unavailable, or unsupported.
- Timeout phase, distinguishing activation/readiness, request/handler,
  concurrent stream drain, and shutdown.
- Activation and restart state, including whether activation was already warm,
  newly performed, or required a restart.
- Daemon survival evidence after each success, error, or timeout. Survival is
  verified from process/status evidence, not assumed from a wrapper exit code.
- Linux daemon CPU time, peak RSS, PSS, process disk-read/write bytes, SQLite
  WAL bytes, and integer write-amplification parts per million when `/proc`
  exposes authoritative counters. Unsupported memory-peak and profiler
  overhead counters remain null.
- Typed queue depth/enqueue/shed/cancel/retry, generation, diagnostic
  generated/deduplicated/batch, indexing no-op/coalesced, and
  renderer/consumer event counters. A journey without an authoritative
  production counter remains unavailable rather than recording zero.

An unavailable measurement remains unavailable. An unsupported surface remains
unsupported. Neither may be rendered as a successful zero-duration or
zero-result sample.

## Final V2 lanes and scenarios

The scenario catalog covers cold, first, warm, repeat, and persistent MCP
states and explicitly includes no-op, contention, and recovery journeys:

- **Cold** uses a fresh disposable profile and includes required startup or
  activation.
- **First** is the first operation after readiness and captures one-time lazy
  work.
- **Warm** repeats the operation after caches and indexes are ready.
- **Repeat** detects drift and accidental per-call process or activation work.
- **No-op** proves that an already-satisfied activation, registration, or
  synchronization request performs no unnecessary process or write work.
- **Contention** exercises concurrent callers competing for the same daemon,
  profile lease, MCP process, or bounded resource.
- **Recovery** measures the final V2 path from a typed unavailable, dirty, or
  interrupted state back to readiness without corrupting foreign state.
- **Persistent MCP** sends multiple and concurrent requests through one
  initialized MCP process and correlates out-of-order responses by request ID.

Workloads cover exact lookup, lexical search, graph traversal, query/context,
session and LCM retrieval, provider ingestion, and payload stress. CLI and MCP
include serial and concurrent throughput cases. Hook and host cases measure
their full external boundary rather than reporting only an internal handler
timer.

The final incident catalog also covers missing-daemon after-shell
failure and descendant reaping, sustained edit/commit indexing coalescence,
foreground work under maintenance, diagnostic deduplication/batching, daemon
steady-state CPU/memory/WAL/I/O/queue/generation, and renderer-consumer event
counts. The missing-daemon after-shell and diagnostic-flood drivers are
available through committed product commands. Diagnostic-flood sends a bounded
set of identical saves through `lsp bridge --stdio` and counts observed
diagnostic publications after the flood. The remaining entries stay `n=1`,
unavailable, and non-gating until their production routes are mounted. The
paired executable driver currently records the integrated CLI exact-query
lane; MCP, dashboard, storage, maintenance, and renderer-consumer entries
remain truthfully unavailable until their real driver and authoritative
evidence are observable.

Correctness is part of every performance sample. Stable expected-result digests
ignore explicitly volatile timing metadata while preserving each workload's
declared ordering semantics.

Per-crate lanes and integrated journeys use the same raw-sample shape. An
integrated sample may identify multiple participating crates in its metadata,
but its primary crate, journey, and workload identities remain stable and
comparable across captures.

## Runtime-only JUnit normalization

Runtime-only JUnit cases use the stable crate, journey, and workload identities,
then normalize results by **platform**, **shard**, **storage mode**,
**concurrency**, and **cold/warm** state. Two samples match only when all of
those dimensions, the fixture digest, and the comparable-machine identity
match. The harness never pools a cold sample with a warm sample, one concurrency
level with another, or results from different storage modes, shards, or
platforms.

JUnit retention preserves pass/fail diagnostics and links to raw artifacts. It
is not percentile history and must not be treated as the source population for
latency statistics. Raw JSONL is the measurement authority. A p95 requires at
least **40 matching samples**. A p99 is unavailable below **100 matching samples**.
Missing sample counts remain unavailable; the renderer must not
manufacture a percentile from retained JUnit cases or from a smaller,
non-matching population.

## Adversarial fake-host coverage

The fake host is hermetic and uses only disposable state. It must exercise:

- A warming daemon that changes from starting to ready. Capture waits within a
  bounded readiness phase, avoids a duplicate restart, and records that the
  original daemon survived.
- An unresponsive daemon. Capture terminates at the declared timeout phase,
  drains or closes child streams concurrently, and preserves truthful daemon
  survival evidence.
- Dashboard responses with malformed bodies, HTTP 204, and HTTP 404. Each is a
  typed unavailable/error result, never a successful empty dashboard.
- A child that writes enough data to both stdout and stderr to fill ordinary
  pipe buffers, followed by a hang. Both streams are drained concurrently and
  the timeout kills only the disposable process group.
- Repeated identical capture identifiers from one host operation. Each
  occurrence is retained as a separate raw sample; conflicting identifiers are
  rejected. Back-to-back runner captures still receive unique identifiers, and
  output collisions fail before artifacts are changed.

These cases are black-box: they invoke the runner and fake executable through
real subprocess, JSON-RPC, hook, and HTTP boundaries. Tests must remain bounded
and must never connect to a live profile or download semantic data.

Readiness polling, bounded deadlines, concurrent stdout/stderr drain, process
group ownership, and reaping remain in the harness. Product code is not changed
to make a benchmark pass, and harness cleanup must not reap a daemon or process
group it does not own.

## Remote integrated journeys

A remote final-V2 journey becomes eligible only after its committed production
route is mounted in the executable under test and is reachable through the real
CLI, MCP, hook, or host boundary. A catalog entry, schema declaration, mock-only
handler, or passing contract test is not route evidence. The hermetic benchmark
may substitute loopback fixtures for an external service, but it still invokes
the mounted production route.

Contract-only unwired success is a correctness failure. Capture and comparison
must reject it instead of recording an available zero, empty result, or
successful latency sample. Until route mounting is proven, availability is
truthfully unavailable or unsupported and the journey contributes no latency
distribution.

## `n=1` versus distribution policy

Paired comparisons use ABBA ordering and paired log ratios with a seeded
bootstrap confidence interval. Every ABBA position remains present in the raw
samples; aggregates never replace that evidence. A machine-fingerprint mismatch
makes the result descriptive only.

One observation is `n=1`. It may reproduce a regression or preserve a historical
fact, but it must not be presented as a percentile, distribution, baseline, or
gate. Distribution summaries require repeated raw samples with the same stable
crate, journey, workload, fixture, and comparable-machine identities. Only then
may p50, p95, p99, variance, or confidence evidence be described as a
distribution.

## Comparison and gate policy

Correctness regressions are hard failures: malformed artifacts, digest
mismatches, unexpected errors, increased timeout/error rates, missing required
surfaces, false availability, leaked processes, overwritten captures, or a
daemon that should have survived but did not. Latency budgets and proposed SLOs
are advisory. They must not affect the process exit status until the advisory
baseline policy has been met with repeated representative captures, comparable
machine and fixture identity, reviewed variance/confidence evidence, and an
explicit decision to promote a budget.

Relative comparison margins are not accepted from measured output. They live
in the independently versioned and hashed
`benchmark_data/runtime/policies/journey-margins-v1.json` artifact, separately for
CLI, MCP, query, dashboard, host, storage, daemon steady-state, and foreground
under maintenance. Policy loading rejects modified journey identities,
eligibility counts, or margins. Paired reports hash both acceptance and journey
policy artifacts into receipts.

Current shutdown observations are historical `n=1` regression samples:

- One trace lasted **89 seconds total**, with abort beginning at **+81
  seconds** from trace start.
- One trace lasted **57 seconds total**, with abort beginning at **+52
  seconds** from trace start.

The abort values are offsets from trace start, not total durations and not time
remaining after abort. These four observations are evidence for targeted
regression checks only; they are not percentiles, baselines, SLOs, or gates.

## Real-repository hot-path observation

`scripts/bench-hot-paths.py` measures a prebuilt binary against a real
repository. The paired harness uses fixtures, so it cannot show indexing,
edit-reconcile, or graph memory cost at production scale. This script records
those observations. It does not gate anything.

```sh
bazel build --config=release //crates/tracedecay-cli:tracedecay
scripts/bench-hot-paths.py \
  --bin bazel-bin/crates/tracedecay-cli/tracedecay \
  --out target/bench-hot-paths/base
```

The script never builds. It clones `--target-repo` (by default, this checkout)
into a run directory that is private to the current user. It points HOME, XDG,
the profile, and the daemon socket into that directory, starts a private
daemon, and deletes the directory on exit. The edit lane adds a unique,
parseable function to one tracked regular `.rs` or `.py` file in the disposable
clone. It records the lane as unavailable when no such file exists. The target
must be clean before output is created; the harness records its `HEAD` and
verifies the clone has the same revision.

`--seed-symbol NAME` is repeatable and defaults to `DaemonHandshake`,
`default_socket_path`, `call_default_tool`, and `TraceDecay`. All supplied seeds
are tried for callers-node discovery. The first seed drives `search_symbol`;
the second drives `search_identifier` and `grep`, or the first is reused when
only one seed is supplied.

| Lane | What is measured |
| --- | --- |
| `cli_startup` | `--version` and `--help`: wall time, client CPU, and client max RSS from `wait4` |
| `daemon_start` | Spawn until the socket binds, and until the daemon answers a status request. Before enrollment, the answer is a typed refusal. |
| `index` | `init` until the status reports a current generation with a `ready` graph. A fast return from `init` does not mean the index is done. |
| `request` | Sequential warm `status`, `search`, `grep`, `callers`, `context`, and plan `context` requests. Each sample records wall time and, on Linux, the daemon's CPU delta from `/proc`. |
| `memory` | Daemon RSS, profile size on disk, and retained owner bytes from `status`; Linux also supplies anonymous/file memory, thread count, and the process RSS high-water mark. |
| `edit_reconcile` | One semantic symbol edit and `sync`, until a new current, ready generation serves the edited symbol under that exact generation identity. Elapsed time and sampled peak daemon RSS cover the edit through verified readiness. |

The edit lane runs once per invocation. `--samples` controls repeated startup
and request operations. The lane records the current, ready generation before
editing, requires the symbol lookup's `code_generation` to match a different
current, ready generation, and rechecks that generation's readiness after the
lookup. Its timer and RSS sampler start before the source edit, so file-watcher
work during the write is included. The sampler polls about every 100 ms on
Linux and 500 ms on macOS.

`edit_reconcile` also records `sealed_source_work` from complete source-proof
events observed during its measurement window, including any concurrent
generation's proof events. Byte counters count reads issued by authentication
and can count the same bytes more than once. Missing complete telemetry stays
unavailable.

Session capture and read keep their fixture-backed harness,
`scripts/run-session-temporal-benchmark.sh --run`. This script records that lane
as delegated.

The script writes three files to `--out`: `samples.jsonl` (raw samples, the
measurement authority), `summary.json`, and `summary.md`. A p90 needs at least
20 samples. With fewer samples it stays null. Daemon CPU, anonymous/file memory,
thread count, and the process RSS high-water mark come from Linux `/proc`.
Current RSS and sampled peak RSS also work on macOS through the existing
`resident_memory_kib` reader's `ps` fallback. The Linux-only fields remain null
on macOS; unavailable readings are reported explicitly. A failed request
records its typed problem code. The exit status is 0 when the run finishes,
whatever the numbers. It is 2 for a preflight or harness error, including a
daemon that died during the run.

To compare two builds, run each binary against the same `--target-repo`
revision on the same machine. Compare the `samples.jsonl` files, not single
runs. On Linux, attach `perf record -g -p <daemon pid>` while a lane runs for
CPU attribution, and use `/proc/<pid>/status` and `perf stat` for OS-level
counters.

## Bounded MCP catalog audit

The existing `large_repos` benchmark also provides a finite audit through the
production composition. Build it with
`bazel build //crates/tracedecay:large_repos //dashboard:workspace_package`, then pass
`$(bazel info bazel-bin)/crates/tracedecay/large_repos` explicitly to the wrapper.
Set `TRACEDECAY_DASHBOARD_PACKAGE_DIR` if the workspace dashboard package directory
lives outside `bazel-bin/dashboard`. The build uses assertion-enabled
optimization levels from Cargo's `perf` profile.

```sh
TRACEDECAY_BENCH_PROFILE=perf scripts/run-tool-performance.sh \
  --bin /absolute/path/to/large_repos-executable \
  --samples 1 \
  --report /absolute/path/to/tool-audit.json
```

The wrapper stages the checked-in runtime fixture in a disposable Git repository
and isolates home, profile, and host transcript inputs. It removes staging after
confirming that the owned process group has stopped. A cleanup failure exits
nonzero and reports the staging path while the child may still be alive.
It never selects a binary from `PATH` or builds one.

The report compares exercised query groups with the live maximal MCP catalog.
The catalog snapshot includes canonical application surface bindings across
MCP, CLI, HTTP, LSP, and dashboard surfaces. This audit measures
the MCP binding projection only; `measured_surface` identifies that scope, and
the other bindings require their own transport measurements. The catalog
is an authority and provenance value, not a claim that this benchmark
executed every binding.
It retains first arguments and responses, direct dispatch timings, optional
server duration telemetry, typed failures, setup omissions, and cleanup errors.
The report lists catalog entries without a timed sample and entries without a
passing behavioral assertion separately from missing query groups. Each gap
or failed call makes the run fail. Asynchronous effects retain their admission
timing and a separate completion measurement with the actual terminal record;
an admission receipt alone does not count as completed functionality.
Truncated results are verified after fetching the complete stored response
through public MCP retrieval pages. The original timed response remains in the
report; retrieval timing and the completed body are recorded separately.
Setup, file-content assertions,
and cleanup are outside the measured dispatch interval. Generation-dependent
reads obtain a current symbol claim during setup.
Work fixtures exercise admission, execution, cancellation, and evidence hydration
with a configured local executable. Model and host execution require their own
production journeys and measurements.
Nonrepeatable effects, such as removing an owned linked worktree, receive one
sample and record that limit in `samples_target`. Criterion omits these groups
before warmup because later iterations would lack their real precondition.

One sample is a coverage diagnostic. Dispatch success does not prove semantic
correctness, and samples from different query variants or first/repeat states
must not be pooled into a tail-latency claim. Pair the audit with the functional
MCP and production transport journeys before claiming that tools work. Set
`TRACEDECAY_SPAN_TIMINGS=1` and `RUST_LOG=large_repos=trace` for setup and dispatch
span diagnostics; retain a separate run without diagnostic logging for latency
comparison. The supplied profile label and checkout identity are report metadata;
the executable SHA-256 identifies the measured artifact.
