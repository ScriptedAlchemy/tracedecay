# Measure installed ingestion on Linux

Use a disposable Linux guest with Node 26.8 or later, Git, procfs, and the production packages.
Run the workload from the TraceDecay root. Use a fresh home and allow only loopback during the run.
The test creates and removes its own checkouts, history, scheduler store, and T3 state.
It sends no inference requests.

## Prepare the installations

Build the Node addon with the distribution configuration. Use the same addon and digest for both packages.
Install the [standalone package](STANDALONE.md) and the [dashboard package](../../docs/dashboard.md) together.
Set `TD_INGESTION_CLI` to the absolute path of the installed `node_modules/.bin/tracedecay`.
Use the [pinned T3 checkout](README.md) to build and [install the companion](DISTRIBUTION.md).
Keep `T3_ROOT`, `T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE`, and `TD_QUALIFY_SHA256` from that installation.
Unset `T3CODE_FEATURE_PLUGINS`. A development remote cannot qualify the installation.

## Run one workload per mode

The test requires an explicit mode. Each command runs a cold start and a restart.
The test wrapper fails on skips and forwards timings from both T3 processes.

```sh
export TD_PARITY_BENCH=1
test_file=plugin/t3/test/benchmarks/ingestion.bench.ts
runner=.github/tools/remote-canary/node-test.sh
env -u TD_INGESTION_CLI TD_INGESTION_MODE=hosted bash "$runner" "$test_file"
env -u T3_ROOT -u T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE -u TD_QUALIFY_SHA256 \
  TD_INGESTION_MODE=standalone bash "$runner" "$test_file"
TD_INGESTION_MODE=both bash "$runner" "$test_file"
```

The hosted case submits authorized T3 message events to the event sink while the plugin is offline.
After activation the fixture keeps one roster panel open, including during idle measurement.
Its reads renew the project's demand for updates. The worker must stay parked between changes.
It checks delivery receipts from the installed project worker and reads the authorized message bytes.
Standalone delivers the same text through Claude and Codex Stop hooks with explicit history receipts.
The CLI has no provider archive to replay.
The driver supplies pending events on restart. In combined mode the two stores have independent grants and receipts.
Matching text cannot establish shared ownership.

Each burst edits a tracked definition and its caller. T3 must find the caller and current digest.
The CLI, MCP, and dashboard must return the current source and digest. MCP lexical search must find the edit.
LSP must find the new symbol at its file URI.
The test also checks a denied dashboard request, an ungranted linked checkout, exact citation expansion,
and the absence of private text in the T3 roster.

On restart, the test queues previously captured sources without summary consent.
The foreground scheduler must park them. A separate hook process dies immediately before commit.
After the cursor check, another process dies immediately after commit, before acknowledgement.
Replay must report stale. Erasure must remove the text, invalidate recall and advance the scheduler checkpoint.
Run the companion's `test/host/installedWorkerRecovery.test.ts` with its pinned browser for the hosted crash,
missed notification, repair and deletion cases.

## Interpret the output

Each `timings` record describes one process phase. Its `intervals` keep startup, cold backlog,
idle, each live burst, offline restart and crash recovery separate. In each interval,
`samples` are milliseconds. `rows` and `bytes` count only new inputs per store.
The hosted worker reads changes at most every five seconds, so `hosted-commit` and `visibility` can include the rest of that time.
`convergence` includes concurrent queries, ingestion and visibility verification, plus
the scheduler check on cold start and restart. It excludes the preceding startup and edit.
`readyMs` ends at T3 activation. `firstWaitMs` ends when the worker first waits for another change.
Both start when the host runtime opens, after the pending events are written. The worker can drain them
while the host is still starting, so `firstWaitMs` covers startup and backlog together.
Subtracting `readyMs` does not give the backlog time. Hosted `convergence` on cold start and restart
begins after activation and can miss work the worker has already done.
`standalone-start` includes scheduler launch, MCP and LSP initialization and dashboard authorization. At convergence, `scheduler-check` verifies the live lease
and that the scheduler parked every source lacking consent.
`hooks` covers CLI submissions, from process startup through receipt.
`crash-replay-erase-scenario` times the whole scripted recovery check, including its verification.
It is not the latency of one recovery.
`queueMs` measures the age of each pending delivery at dispatch. `visibility` includes receipt verification.
`rowsPerStore` and `bytesPerStore` are cumulative inputs verified before the crash controls.
The restart adds two rows. The runner checks interval totals against both cumulative counts.
Keep the T3 and standalone counts separate.

`idleWork` gives the driver and each direct child by role in procfs order. `selfCpuTicks` counts the process's
own user and system time. `waitedCpuTicks` counts child CPU time credited when the process waits for an
exited child. Some of that work can predate the idle interval. Divide by `ticksPerSecond` for CPU seconds.
The summary groups processes with the same role once per trial, keeping `selfCpuMs` and `waitedCpuMs`
separate. The overall `idle.cpuMs` includes both. Block bytes and logical read characters have different units of work.
The driver reads procfs itself. The foreground scheduler wakes every second even with no jobs.
A quiet T3 worker must stay parked without another change page or commit.

Vary `TD_INGESTION_PAIRS` for the initial pair count, `TD_INGESTION_ROUNDS` for burst pairs,
and `TD_INGESTION_WIDTH` for one or two concurrent hook processes. Defaults are 4, 3, and 1.
Keep both pair counts positive and their sum at most 14 to stay within the published receipt window.
`TD_INGESTION_IDLE_MS` defaults to 15000. Use 2000 to 60000 and keep the full phase within the test deadline.

Run a separate diagnostic trial with `TD_INGESTION_PROBE=1`. It counts asynchronous child launches,
Git launches and SQLite VM steps for completed Node statement `get`, `all`, and `run` calls.
It excludes SQLite `exec`, iterators, native engine work and killed processes. The driver also verifies rows with SQL.
Keep diagnostic runs out of timing samples. For a core comparison, prefix the commands with `taskset -c 0`
and `taskset -c 0-3` in a four-CPU guest. Alternate order over five fresh runs per side.
Record load, other processes and whole-command resource use separately. Reject runs that fail or change neighbors.

## Repeat the comparison

Run the matrix with Python 3 and util-linux in a quiet four-CPU guest. Set both installations as above.
The runner sets the mode, removes unused installation settings, and alternates affinity order across five pairs.

```sh
TD_INGESTION_PAIRS=2 TD_INGESTION_ROUNDS=1 TD_INGESTION_IDLE_MS=2500 \
  python3 scripts/bench-installed-ingestion.py > ingestion.jsonl
```

Each JSON line records either a complete run or a summary for one mode and CPU count.
The timer covers the entire test command, including setup, sleep, crash checks and cleanup.
Linux `wait4` reports user and system CPU seconds, peak RSS of the largest process in KiB,
and block I/O in 512-byte units. The runner stops on a failed workload, missing phase, wrong
CPU count or change in the guest process list. Compare the load readings before reporting a difference.
Summaries report the sample count, median and range for each stage separately.
They add a nearest-rank p95 only with at least 40 samples.
`scenario.*` holds the whole-command time, CPU, memory and I/O readings. `scenario.wallS` is not ingestion latency.
`cliSubmissionsPerSec` and `cliSubmissionBytesPerSec` divide acknowledged inputs by the `hooks` time.
They include a CLI process launch per input and do not measure the store's write capacity.
`cold.startupAndBacklog.firstWaitMs` and its `restart` counterpart are durations with overlapping startup.
The runner derives no hosted backlog throughput from them.
`burst.hostedPerSec` covers the event sink write through the next worker wait.
`idle.cpuPercentOfOneCore` uses the observed idle duration and can exceed 100 across processes.
A startup or restart outlier cannot enter the live query distribution.
Pass `--iterations 1` for a short check of all three modes on one and four CPUs.
Each reading also carries `stealTicks` and `calibrationMs`, the time for a fixed CPU loop.
Reject a comparison whose calibration moved. The host was busy even if the guest was quiet.

## Check the installed standalone workload in CI

The Linux SDK conformance job installs the standalone and dashboard tarballs together offline
and runs `python3 scripts/bench-installed-ingestion.py --check-standalone`. It requires the same
receipt, visibility, idle, crash, replay and erasure checks as a standalone matrix trial.
The job records one run on up to four available CPUs without collecting the runner's process list.
Its `checkOnly` summary is a functional check. Use the controlled guest matrix for speed comparisons.

## Run the soak

[ingestionSoak.bench.ts](test/benchmarks/ingestionSoak.bench.ts) keeps both installations open and repeats one round until time runs out.
It needs both installations. A short run takes about three minutes with the defaults.
The [long-run workflow](../../.github/workflows/long-run.yml) runs it for half an hour every week and keeps its report.

```sh
TD_PARITY_BENCH=1 TD_INGESTION_SOAK_MS=3600000 TD_INGESTION_ROUND_MS=15000 \
TD_INGESTION_REPORT="$PWD/soak.jsonl" pnpm exec rstest run --root plugin/t3 --include test/benchmarks/ingestionSoak.bench.ts
```

Each round reads one unedited symbol through every surface, first with nothing else running and then while hooks,
T3 events and context sends arrive. It then edits the checkout, verifies the new events and rests.
`latency` keeps `quiet`, `busy` and `edited` reads apart. `ratio` divides the busy median by the quiet one.
`TD_INGESTION_BURST` sets the pairs per round, 2 by default. The report gets one JSON line per round and a summary per phase.
A loopback server stands in for the model. It counts requests, so a repeated send is visible.

`ownership` is one record of who did the work, taken from outside the installed processes:

- `writers` lists the roles that held each store open for writing, with the most seen at once.
  `writersAtOnce` adds the roles together. Only one process may hold the job store or T3's database.
- `indexers` lists the roles with the native engine loaded. `projectWorkers` is T3's own count,
  the most that run under one worker ID.
- `schedulers` is the most schedulers alive at once. A second one is started on purpose and must stop.
  The first is then killed, and `takeoverMs` is the wait for its successor.
- `receipts.checks` counts roster reads. Each one requires the newest T3 deliveries of a thread with up to 10,000 messages.
  `receipts.behind` counts replies that T3 marked as saved because its worker had not caught up. A roster must be complete within ten seconds.
- `duplicateSends` compares what left with what was recorded, for context, file jobs and summaries.

The run fails on a second indexer or scheduler, a duplicate send, a lost event, a worker that wakes with nothing changed,
or a surface whose busy median is four times its quiet one. After eight rounds it also compares the first and last quarter
for descriptors, threads, memory and latency.
