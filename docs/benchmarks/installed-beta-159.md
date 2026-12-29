# Installed TraceDecay beta.159 and T3

29 December 2026 UTC · [Release comparison](https://github.com/ScriptedAlchemy/tracedecay/issues/5168)

The hosted reader and standalone CLI agreed on the files, symbols, graph sizes and
source digests in the paired Mac run. On the largest checkout, a qualified
callers query still cost 10.2 seconds in the packaged host. A separate Linux
run found one intermittent focus timeout after crossing into another project.

## Fresh installations

TraceDecay `1.0.0-beta.159` came from `1ea2e32cdb38a9970bccd21c1d0d88e95f60b907`.
The [standalone release](https://github.com/ScriptedAlchemy/tracedecay/actions/runs/52420154924)
built and tested packages on macOS arm64, Linux arm64 and x64, and Windows x64.
The [companion release](https://github.com/ScriptedAlchemy/tracedecay/actions/runs/52427484156)
checked the public bytes on those four targets. The installed journeys below
cover two of those platforms.

| Input | SHA-256 |
| --- | --- |
| Companion manifest | `12dc1b55031bf353ae3fbe783b4c1352dfc13e5e4cb413e3811f46debd238684` |
| Standalone macOS arm64 archive | `f48658bbdd315eb1f5e10faae5a93d196f314906e744a2e3b9800c10ec01f178` |
| T3 Nightly .606 macOS arm64 CLI | `f2785bbb968b026025d8a6a7418f7e507c017a0ace18a38b82fdfb3015e82e06` |
| [Nightly .616](https://github.com/ScriptedAlchemy/t3code/actions/runs/52429872853) Linux x64 CLI | `ffb1739453e4360412e279ed0ba849db6d32a43a13dc58f8a9a9c26f50d8f742` |
| Nightly .616 Linux x64 AppImage | `5dcb16b70cd2bc1a4c05119c50f9cb2c68170c0b6c15d6c09a8fd0f7b63d0f62` |
| [Nightly .619](https://github.com/ScriptedAlchemy/t3code/actions/runs/52432099280) macOS arm64 CLI | `40733f6d3790a04dd7141fc705f09aa7739af93c34ecfe2cad8a895ecb6789de` |

### Same bytes before and after a save

On an M1 Ultra, use an isolated .606 server with the companion candidate
(all 39 Mac payloads matched publication). Initialize a disposable Git repository
from T3's `packages/source-control-core` tree `b25a77c77cc1bfae96b8a73d0ee35d488193614a`
with 21 tracked files. Run the rows in order. For each row send the project
code query over the open host connection, then start a separate standalone
process with the same query via `--project-code`. Each process pays startup
and starts a new in-memory generation. Only the host retains state.

Use `src/server/mergeMessage.ts` for symbols and `removeAgentCredits` for
search, impact and tests. Qualify the latter two with that path. Append the
UTF-8 bytes represented by `"\nexport function savedEditMarker() { return 159; }\n"`
without committing. Request freshness immediately, then symbols again.

| Operation | Host ms | CLI ms | Host generation | Result |
| --- | ---: | ---: | ---: | --- |
| Symbols | 669 | 924 | 1 | 6 symbols |
| Search | 130 | 874 | 1 | 11 nodes |
| Impact | 255 | 927 | 2 | 8 nodes, 7 edges |
| Reaching tests | 152 | 953 | 2 | 7 nodes, 6 edges |
| Freshness after save | 126 | — | 2 | Stale |
| Symbols after save | 191 | 909 | 3 | 7 symbols including the marker |

The five paired calls totaled **1,397 ms hosted and 4,587 ms standalone**.
The two sequential host operations after save took 317 ms combined. Times
are individual observations. Coverage was partial with zero failed files.
Impact and tests indexed 21 files, the other graph queries 19. Independent
SHA-256 checks matched both readers before and after the edit.

- Original `a1a0ef2da15300f54c88dcb742fc57ed27a9bcb050c501bb6b9ae39bab6f23b2`
- Edited `c292517a9d44f8229584e505490327d615593be81e61f53f72ff48fb545f8a36`

Standalone MCP returned seven nodes and six edges with both source hashes.
LSP located the marker at zero-based line 73 and resolved the original
function at line 33, character 7. Both processes exited cleanly.

### Larger repositories

On Transformers `85b9bde55eb10472c52f473d81701fbde2c66998` (6,874 files),
compare callers of `get_checkpoint_shard_files` with `git grep -nw`.
The definition in `src/transformers/utils/hub.py` and the import and call in
`src/transformers/modeling_utils.py` matched. The first file-qualified .606
call took 2,577 ms, the subsequent bare name 792 ms and a fresh standalone
bare name 2,090 ms. The two paths supported one static edge.

For the 42,987-file case, initialize a new Git root from T3 commit
`093cc2f4fb470b228206ee0513c698bf51bb7a31`, tree
`6eef8644795f75ca44c03ff61dfd69c153d4b735`. Nightly .609 timed out twice
at 14,206 and 14,127 ms. [T3 change 1034](https://github.com/ScriptedAlchemy/t3code/pull/1034)
grouped checkout search alternatives by first character and checked the left
word boundary sooner. Three paired scans took 3,756/1,831, 1,996/1,415 and
1,118/859 ms before/after, with matching candidate output hashes and fallback
sets. This diagnostic used a 2 MiB cutoff. Production uses 1 MiB.

In a fresh **packaged .619** host, symbols took 2,291 ms. The subsequent
bare `shouldBundleCliDependency` callers query took 389 ms and distinguished
a test label at line 32 from the function. Selecting
`scripts/lib/cli-external-packages.ts:59` took 10,179 ms and returned one direct
caller, with a callback reference and suite label separate. Nine indexed
files, zero failures, partial coverage. The definition matched disk
(`fc7668272a45ebadff7ebfe2cf5110dab4e38d9961b2ae67841dc0626a1e49cd`).
Separate standalone processes took 4,524 and 4,848 ms for the bare and
qualified cases. Different query order and retained state limit comparisons.
Per-install rollout is tracked in [T3 issue 683](https://github.com/ScriptedAlchemy/t3code/issues/683).

## Packaged Linux clients

Linux x64, AMD EPYC 7742, .616, Chromium and Electron on a virtual display,
two disposable projects with the same file path and different contents,
scripted ACP requests. No paid provider. Open the child, inspect its
unanswered request, go back, open the file, follow the saved decision and
citation, and return to the original child. Check the project ID and that
no answer was sent.

- The web walk passed 18 checks across both projects. The combined first
  run passed 32 of 38. The driver waited for a walking position in Map,
  which has none. With that assumption removed, the two Map journeys and
  shared checks passed 20 of 20. The AppImage walk passed 13 of 13.
- [PR Lens v5](https://github.com/ScriptedAlchemy/t3-plugins/pull/69) passed
  seven checks with a local GitHub fixture. They covered clean and dirty
  heads, base checkout, refresh after editing, search, unsupported file
  explanation and opening the diff. The published manifest hash was
  `6f9a385b7a6c57e0b8ce43c3c1e21bd3e2ee5bec2554dbb36e689e60084819ae`.
- Enter to visible approval took 938 ms at the neighboring gate and 298 ms
  at its file door. Six of seven cross-project checks passed. The first
  file-door Escape timed out waiting for focus. In a fresh profile all
  five targeted checks passed. Focus left the dialog at 37,519 ms and
  returned to the same child's Open request button at 37,528 ms on the page
  clock. The earlier timeout remains unexplained.

| Region sample | Processes | Threads | FDs | DB paths | RSS KiB | JS heap bytes | Frame intervals ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Start | 9 | 80 | 2299 | 3 | 1219636 | 31657192 | 17, 17, 17, 150, 17 |
| Gate | 12 | 115 | 2388 | 3 | 1350416 | 162870680 | 17, 17, 17, 17, 17 |
| Inside | 12 | 116 | 2398 | 3 | 1289784 | 218157292 | 17, 17, 17, 17, 17 |
| Before visit | 12 | 116 | 2398 | 3 | 1293912 | 185417744 | 17, 17, 17, 17, 17 |
| Back | 12 | 116 | 2398 | 3 | 1297940 | 197873048 | 17, 17, 17, 17, 17 |

Server counts aggregate the isolated cgroup via Linux procfs. Shared pages
can contribute to RSS more than once. Chromium heap and five consecutive
animation frame intervals per point describe the renderer. No forced GC.
Twelve server processes remained immediately after closing the browser.
The server shutdown span took 275.35 ms. Six scripted provider start spans
took 264.62, 334.58, 361.87, 236.93, 231.71 and 264.91 ms. These timings
exclude live model latency.

## Earlier comparisons and their limits

- [Upgrade and rollback](https://github.com/ScriptedAlchemy/tracedecay/issues/5168)
  on Linux x64 moved .542 to .580 and beta.152 to .153 and back. Facts,
  votes, supersession and recall survived plugin rollback. The initial
  identification by identical JavaScript hashes was inconclusive. A separate
  same-source run verified the mapped native inode and digest, one worker
  per phase and none after exit. A registry source change required renewed
  opt-in. [Database upgrade](https://github.com/ScriptedAlchemy/t3code/issues/283)
  covered six historical writers and a restart at `2f919c363a`.
- [Installed parity](https://github.com/ScriptedAlchemy/tracedecay/pull/5974)
  at `71d53f71963b` with T3 `e28c05528780` compared graph queries, edits and
  cited history in 54.5 s. With T3 `7bc409b37fda`, isolated recovery and
  rotation passed after two concurrent timeouts. Across three physical
  checkouts, 21 retained edits parsed one file each, ten evicted edits
  parsed 60 each, with zero direct worker source opens. Peak RSS was 139.1 MiB.
- At `e10a90984cc0` versus `e96b0a3ff5e5`, T3 `cf5ec7bc061b`, the stale
  probe transferred 2,634 versus 201,191 checkout bytes. Both used two
  batches. The next symbols read transferred another 2,634 bytes in both.
  Stale detection took 209 versus 188 ms. In a separate 60-file rotation,
  median query times were 1,705.4 ms cold (3), 1,054.2 retained (20),
  1,158.6 after changing queries (8), 1,100.9 after retained edits (21)
  and 1,191.3 after evicted edits (10).
- [Ingestion](https://github.com/ScriptedAlchemy/tracedecay/issues/5397)
  used beta.158 with T3 `42bb2e37` on Linux x64. All 60 synthetic runs passed,
  16 met timing calibration. Idle CPU ranged from 1.2 to 2.4% of one core.
  Forty rounds in ten minutes and a restart showed one scheduler, no
  duplicate sends and stable thread and file counts. On the later
  `71d53f71963b` candidate the first and second 42,963-file name queries
  transferred 14,913 and 9,645 checkout bytes in 46 and 10 batches.
- On Mac arm64 at `431aeec9c3bb` with T3 `23ad7c5a5ad`, insert 1,000
  unrelated receipts after an uncertain and an accepted send. Reading all
  1,002 took 18.70 ms over 11 pages. Filtering by message took 3.58 and
  2.87 ms and recovered the original citation. The recorded provider journal
  showed 497 context bytes on each original and zero on either retry.
  [Live OpenCode and DeepSeek](https://github.com/ScriptedAlchemy/tracedecay/issues/5166)
  at `b3e2086c35` and T3 `071234b30c8` used 285/191 input/output tokens for a
  summary and 194/160 for review, with zero additional attempts on restart.
- [Rendered scale](https://github.com/ScriptedAlchemy/tracedecay/issues/5169)
  at `ab536b5c1c` covered 1, 10, 50 and 200 synthetic residents on keyboard
  and touch. Eight correct opens, zero missed or duplicate, zero idle and
  offscreen draws. At 200 residents event-to-open took 4.42/1.96 s.
  The separate `b20bd24ec6` journey used three live OpenCode residents and
  four distinct approvals. [Discovery](https://github.com/ScriptedAlchemy/tracedecay/issues/5208)
  measured 56 offline cases on beta.142. With history enabled and the tool
  list refreshed, 40 of 40 eligible first calls worked.

These data establish sampled parity and identify cold-start and eviction
costs. They do not measure human discovery time, sustained frame rate,
live provider latency or every unrelated-project wakeup on beta.159.

## Recovery and publication boundaries

The current CLI reads source. The old Rust installation owns interrupted
edits, their compare-and-swap checks and journal. [Reconcile an interrupted
edit](../USER-GUIDE.md#resolve-interrupted-source-edits-before-upgrading)
there before upgrading. Saving a file in the reader comparison exercises
index invalidation. It cannot verify or repair an old edit transaction.

[Packaged checks at 60d202bbac](https://github.com/ScriptedAlchemy/tracedecay/actions/runs/51886243193)
retained decisions across worktree removal, disablement and cold rebuild.
Cancellation preserved the published generation. Retraction survived
reopening and exact retries. With the [recovery fixture](https://github.com/ScriptedAlchemy/tracedecay/pull/5943)
on Linux x64, forced process loss exposed the missing events 21–257
in the panel (70 s including setup). Reconstruction cleared the gap and
verified deletion and retirement of the edited citation (53.8 s).

For the same conversation intervals, the [ingestion benchmark](https://github.com/ScriptedAlchemy/tracedecay/blob/0e9fa4930ccb5b5a2c2b4262a6c374c481fce858/plugin/t3/test/benchmarks/ingestion.bench.ts)
used TraceDecay `0e9fa4930ccb` and T3 `082ec9e5ed11`, four CPUs on a shared
Linux x64 EPYC 7742, two pairs, one burst and a single submission lane.
Each store had eight deliveries and 7,584 bytes on restart. The standalone
modes included CLI, MCP, LSP, dashboard, scheduler, crash replay and erasure.

| Mode | Cold convergence ms | Burst ms | Restart convergence ms | Crash, replay and erasure ms |
| --- | ---: | ---: | ---: | ---: |
| Hosted | 7,039 | 3,982 | 4,356 | Separate recovery case |
| Standalone | 3,511 | 3,996 | 4,886 | 11,969 |
| Both | 8,516 | 7,645 | 10,990 | 11,034 |

One observation per mode. Cold and restart exclude startup. Worker change
pages and commits stayed constant in the 2.5 s idle sample. Running both
cost more than running either alone on these inputs.

In the separate [paired-host trial](https://github.com/ScriptedAlchemy/tracedecay/issues/5209),
a Mac arm64 client and a Linux x64 peer exchanged opted-in activity. Code,
private knowledge and transcripts stayed local. One already admitted reply
finished after revocation. The next request was denied. That trial used v7
and JS-only Linux assets. It establishes the transport boundary only.

## Follow-up on the 42,987-file checkout

The Mac arm64 CLI in [Nightly .623](https://github.com/ScriptedAlchemy/t3code/releases/tag/v0.1.19-nightly.20261229.623)
at `32195580630d` matched the published archive SHA-256
`22c804852fee205fddd3e0e6183f8f0cc73df5357b0d73f5edb34a273c425e74`.
Restart the isolated server on the same profile and run the .619 sequence
above. Compare the response fields, then group the server spans by the
trace ID of each `ws.rpc.projectCode.query` call.

| Operation | .619 ms | .623 ms | File reads .619 / .623 | Byte batches .619 / .623 |
| --- | ---: | ---: | ---: | ---: |
| Symbols | 2,291 | 1,949 | 7,328 / 508 | 257 / 41 |
| Bare callers | 389 | 389 | 0 / 0 | 0 / 0 |
| Qualified callers | 10,179 | 5,864 | 0 / 0 | 0 / 0 |

The counts use the `WorkspaceFileSystem.readCheckoutFile` and
`WorkspaceFileSystem.readCheckoutBytes` spans. They count host operations,
not physical disk reads. Each sequence launched one worker channel and
recorded one worker query per request. There were no additional worker
launches in these traces. Reads of the other-project inventory still
occurred 107, 5 and 8 times in each sequence. A metadata read does not
establish that another project worker ran.

The recorded generations, candidate locations, returned names, edge counts,
coverage notes and definition digests agreed. [T3 change 1037](https://github.com/ScriptedAlchemy/t3code/pull/1037)
reduced repeated folder checks and avoided opening every matching file.
The qualified call still took several seconds despite zero byte batches.
These two runs cannot isolate the effect of OS caches or concurrent load.
