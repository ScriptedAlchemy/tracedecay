# File-open audit: beta104 and beta121, 2026-11-30

**The complete comparison reduced counted daemon and CLI open attempts from
3,994,030 to 56,623 (98.6%).** Daemon attempts fell from **3,976,117 to 38,479
(99.0%)**. All required native operations completed in both releases. Packed
source payloads retained their small open count, and the retained-descriptor
Linux memory sampler removed the dominant repeated process/cgroup opens found
in the [previous beta115 audit](file-open-audit-2026-11-29.md).

This is one instrumented comparison of shipped releases, including other
intervening changes. It measures kernel open attempts, not endpoint-protection
latency or the isolated causal effect of one commit. The bounded-open claim
concerns generation storage and its read passes. External provider files,
discovery identity checks, source files, SQLite sidecars, and TEMP files still
have real costs, recorded below. There is no daemon-wide zero-open claim.

## Provenance and qualification

The [successful hosted job](https://github.com/ScriptedAlchemy/tracedecay/actions/runs/46454563580/job/141973873584)
ran on one x86_64 Ubuntu 26.04.1 runner, image `ubuntu-26.04` version
`20261122.9.1`, with strace 6.19. The native comparison step ran from
15:48:58 to 16:03:12 UTC on November 30. PR head
`01b4bb295b9742dea1f54a3623fef5686fc7210a` was executed through merge checkout
`c0f040d9d7426180261079848b20669ede34d24e` against
`0788d980a06b2ac8fcc2db2ea2a6fd71fadd41eb`.

The audit and underlying benchmark were unchanged from the base checkout:
Git blobs `2963ff2b966d752b9007db5ccdffe53f85c839cb` and
`2162cbec43112bc9535e2cf1709dea17d2f58b0a`, respectively. The workflow selected
beta121 as the candidate; it did not build or measure the later health-proof
change described below. Removing the temporary PR trigger is workflow cleanup,
not another measurement.

| Input | beta104 | beta121 |
| --- | --- | --- |
| Release | `v1.0.0-beta.104` | `v1.0.0-beta.121` |
| Release commit | `57dc1d3451de98312dd1cdcf5488e1ba00fa64fa` | `0788d980a06b2ac8fcc2db2ea2a6fd71fadd41eb` |
| Archive SHA256 | `db7ffd72e02c51aa2966145a4c183429e02b0fd8f46d2f7a12de319a50c4ea0f` | `778cc01085ffbc9f428329ddad9e025207c988c169694289a18788bcbe394352` |
| Binary SHA256 | `8d3bcbf7faae0d8ebc086650ae5183b4aaedd3c8d626fb37786abf587e78df7b` | `5fad2d9d51f4a7119fd48982ac25319838d5348ea2fcb653b3f9d38e4320d9f2` |

Both releases used corpus commit `594b51da21458648b9c3f445bffefd0a3d5aefe4`,
constructed from the same four complete production crate directories at
`61dc4284692159b8dd272cf4a1fa90ba089b5341`. It contains 324 Rust source files.
The same one-file semantic edit appended 32,850 bytes to
`crates/tracedecay-code-index-runtime/src/code_graph_seat.rs`, including a
32 KiB ASCII comment. Each run had its own clone, daemon, profile, provider home,
socket, and temporary directory.

All 29 hosted accounting controls passed, including actual process/thread/helper
syscalls. Both one-file preflights and both full-corpus runs completed all
18 ordered, non-overlapping phases with no worker error, sampled-read coverage
gap, or phase-validation error. The raw traces were independently recounted
after download: every path count, process role, phase/family row, failure,
directory/write flag, and total matched the original summaries in all four
runs. No reclassification was needed.

The full runs each contain three successful samples for all nine required
startup and warm-read groups. Initial publication, predecessor preflight,
successor publication, and cold restore each returned a native catalog page
with a completed operation receipt, current/complete temporal evidence, positive
sealed-point and adjacency work, and the same generation in subsequent status.
The successor also returned the exact new symbol under its new generation.

All three transcript phases verified 64 exact messages after fresh project and
profile convergence. Both full runs observed these epoch transitions:

| Phase | Project epoch | Profile epoch |
| --- | ---: | ---: |
| Initial import | 4→5 | 5→6 |
| Unchanged scan | 5→6 | 6→7 |
| Scan after daemon restart | 2→3 | 3→4 |

Each convergence timestamp followed its import trigger; backlog was zero and
no blocker or retry was reported. Restart epochs belong to a fresh daemon
lifecycle. The immutable Partial import journal remains a scheduling receipt,
separate from actual worker convergence and exact-message verification.

Both full runs returned the exact 32,848-character source body, SHA256
`ff61a307e4abdcc6c4a3a88006c322c93c228bb46f5893eb35d2f0ef950bf7fc`,
published a real response handle, and retrieved the exact first 1,000 characters
of its original serialized response. Both preflights passed the same checks.

## Counted attempts

All tables derive from the [committed evidence](data/file-open-audit-2026-11-30.json).
Attempts include successful opens and failed probes. A missing optional path is
an open attempt even when the public operation succeeds.

| Process | beta104 attempts | beta121 attempts | beta104 failed opens | beta121 failed opens |
| --- | ---: | ---: | ---: | ---: |
| Daemon | 3,976,117 | 38,479 | 797,288 | 11,673 |
| CLI | 17,913 | 18,144 | 4,382 | 4,315 |
| Total | 3,994,030 | 56,623 | 801,670 | 15,988 |

The separately qualified tiny preflights counted 21,822 and 19,476 total attempts;
they are not pooled into the full-corpus comparison.

### By phase

| Phase | beta104 daemon | beta121 daemon | beta104 CLI | beta121 CLI |
| --- | ---: | ---: | ---: | ---: |
| CLI startup | 0 | 0 | 42 | 42 |
| Daemon start | 326 | 315 | 25 | 25 |
| Initial publication and verification | 1,473,259 | 10,117 | 4,881 | 4,803 |
| Memory after index | 27 | 19 | 25 | 26 |
| Warm graph reads | 3,674 | 3,571 | 816 | 754 |
| Memory after requests | 35 | 19 | 25 | 26 |
| Predecessor catalog preflight | 75 | 43 | 75 | 78 |
| Successor publication and verification | 1,254,574 | 7,571 | 3,985 | 4,290 |
| Memory after edit | 36 | 19 | 25 | 26 |
| Transcript import | 5,072 | 4,966 | 1,605 | 1,618 |
| Unchanged transcript scan | 1,286 | 1,339 | 1,198 | 1,200 |
| Response-handle publication | 41 | 51 | 58 | 52 |
| Response-handle retrieval | 3 | 2 | 25 | 26 |
| Stop before restore | 4 | 4 | 0 | 0 |
| Cold restore and reseat | 1,236,273 | 9,009 | 3,825 | 3,874 |
| Transcript scan after restart | 1,293 | 1,294 | 1,235 | 1,238 |
| Maintenance and storage report | 134 | 135 | 68 | 66 |
| Shutdown | 5 | 5 | 0 | 0 |

No counted opens fell between the recorded intervals. The three warm samples,
30-second maintenance observation, and original scenario/worker limits were
unchanged. Background daemon work belongs to the interval in which it occurred.
For example, the publication/verification windows were 129.043/122.763 seconds,
the successor 89.944/90.696 seconds, and cold restore 83.130/81.078 seconds for
beta104/beta121. These strace windows are not application latency measurements.

### By daemon file family

| Daemon file family | beta104 attempts | beta121 attempts |
| --- | ---: | ---: |
| Process and cgroup metadata | 3,928,731 | 1,413 |
| Git files | 15,562 | 15,379 |
| Source files | 12,070 | 12,074 |
| Profile controls | 6,373 | 5,359 |
| Sealed source payloads | 7,076 | 23 |
| Sealed graph payloads | 24 | 24 |
| Sealed graph controls | 377 | 399 |
| Live graph files | 8 | 8 |
| Text artifacts | 40 | 41 |
| Provider transcript files | 1,345 | 1,345 |
| Provider metadata | 95 | 155 |
| SQLite databases and sidecars | 210 | 210 |
| SQLite TEMP | 299 | 233 |
| Flat response-handle files | 2,079 | 0 |
| Other runtime paths | 1,828 | 1,816 |

The evidence retains complete phase/family rows with successes, failures,
write-flagged opens, directory opens, and unique paths. Family distinct-path
counts use the union of paths rather than summing per-phase counts.

## Findings by operation and owner

### Packed publication, verification, and restore

Initial publication/verification source-payload attempts fell from **5,830 to
13**, and the successor from **1,246 to 10**. Excluding write-flagged opens,
the corresponding comparisons are **3,738→13** and **1,194→10**. All 23 candidate
source-payload attempts succeeded; other phases, including cold restore, opened
no source-payload file. Native sealed graph payload opens remained **6 / 11 / 7**
for initial publication, successor, and cold restore in each release.

The [manifest owner][manifest] bounds each generation to eight content packs.
The [read-pass owner][pack-pass] admits that bounded roster plus one evidence
pack and deduplicates actual handles. Its regression interleaves 32 ranges
twice, verifies returned bytes, and checks that physical opens do not grow with
logical range reads. The [graph owner][graph-pass] preserves byte-exact rows and
digests across independent cold passes with fixed pack opens and rejects corrupt
payloads. These fixed roster and handle-lifetime contracts explain why the
native counts no longer grow with logical segments/pages.

The candidate's single successor source-proof receipt reports **3 pack opens,
85 range reads, 4,493,837 range bytes, 28 hashed segments, and 1,047 reused
segments**. That receipt counts one proof's work; it is not substituted for the
complete successor phase's ten source-payload opens. Beta104 does not expose
this telemetry, so its corresponding value is unavailable, not zero.

### Fresh process-memory admission

Process/cgroup metadata attempts fell from **3,928,731 to 1,413**. Initial
publication fell from 1,456,691 to 458 in that family, successor publication from
1,245,182 to 368, and cold restore from 1,226,658 to 458. The
[Linux memory sampler][memory-sampler] retains bounded descriptors while still
reading fresh values for admission. Its existing regression compares 32 fresh
samples with varying values: 224 opens for the reopened baseline and seven for
retained inputs, with matching sampled values. The process-wide handle bound is
64; replacement, missing inputs, cgroup movement, and PID changes remain checked.

The candidate still observes pressure, CPU limits, mount information, and other
runtime metadata. Its most frequent remaining daemon paths include the first
daemon's `/proc/<pid>/cgroup` (316), service `memory.pressure` (295), and each of
three `cpu.max` hierarchy paths (147). The raw trace has no sampled call stacks;
the admission/sampler explanation is supported by the source and its measured
regression, rather than attributing every metadata syscall to one caller.

### Retention and lock waits

The 30-second maintenance/report window made **134→135 daemon opens** and no
source-payload opens. Both storage reports identified no collectable generation;
their inventories were unchanged within the window. Beta104 retained 1,047 source
payload files and beta121 three. Inventory size is reported separately from
open counts. This native scenario qualifies inventory/report observation, not
an execution of every deletion branch.

Deletion and validation have a separate actual-kernel-open regression in the
[retention tests][retention-tests]: `segment_mark_reads_a_generation_manifest_with_one_kernel_open`
observes one manifest open for planning and one for an applied mark/sweep,
removes an orphan, preserves exact referenced bytes, and refuses a mutated
content-addressed manifest. [Selected-scope retention][scope-roots] has a
331-scope observer regression that replaces the eager 109,561 record opens with
331 selected-record opens across a complete round; the directory census opens
no root record. [Contended lock waits][locking] retain one actual lock descriptor
through repeated waits while preserving cancellation and writer fencing.

### Native transcript identity versus settled reads

Provider transcript totals are **1,345→1,345**, not an improvement in this
scenario. Each release records 897 opens during first import, 320 during cold
restore, 64 during the explicit unchanged import, and 64 during the post-restart
import. First admission and restart have separate identity, metadata, prefix,
and scope-admission work; the open-only trace does not assign every initial
open to a specific caller.

The candidate's unchanged phase is more specific: each of the 64 exact Codex
paths is opened once, successfully, read-only, by daemon thread 9820. All those
opens occur at **+0.157303 to +0.162767 seconds** relative to the phase start,
after `sessions import` starts at +0.126312 seconds. They precede `sync-status`
at +0.216561 seconds, the subsequent convergence reads, and the first exact-message
search at +0.388906 seconds. There are no transcript opens during those 64
searches. The committed evidence retains all 64 path events, command boundaries,
and the original trace-member hash.

The corresponding [Codex discovery owner][codex-discovery] revalidates its
bounded retained active-file roster through `codex_corpus_identity`, which calls
`hash_linux_inode_generation`. On Linux that operation opens the path to read
`FS_IOC_GETVERSION`. The [inode-allocation witness][inode-generation] distinguishes
same-number inode reuse inside a coarse filesystem timestamp quantum; omitting
it would weaken discovery's replacement contract. The shared discovery hub
also avoids duplicating the scan for the project and profile consumers. This
source-supported explanation accounts for the explicit-import identity pass;
it is not a syscall-stack capture. These external-source identity opens remain
intentional and are not claimed to be constant for an arbitrary provider corpus.

The settled [JSONL reader][jsonl-reader] addressed in
[#5044](https://github.com/ScriptedAlchemy/tracedecay/pull/5044) is a different
operation: a byte-verified EOF proof can bypass opening an unchanged Unix source.
Its registered-scope regression observes zero source opens for 32 polls while
varying prepared-page budgets, with append/rewrite/rotation/deletion controls.
That narrower result does not turn this native discovery pass's 64 opens into
zero.

### Additional transcript-health correction after this measurement

Source audit also found that [transcript progress health][transcript-health]
checked its existing per-store proof only after opening each file. It avoided
rehashing a known prefix but still paid a kernel open on every unchanged health
walk. [PR #5049](https://github.com/ScriptedAlchemy/tracedecay/pull/5049) moves that
Unix proof check before the open, using the same memo and exact committed
checkpoint list. Native device/inode, size, and settled ctime must match twice;
an intervening change falls back to the existing opened prefix verifier. The
clock is sampled before the first stat. Windows keeps its opened-handle identity
path, and store retirement and failed-walk publication retain their existing
ownership rules. No parallel cache or durable authority is introduced.

This correction is **not included in beta121 or the totals above**. Its separate
[kernel-open regression][source-polling] requires one cold health open per
registered store, then zero opens for 32 unchanged health calls in each of two
stores. A 32-open positive control with intervening close events checks the
observer. Deterministic unit controls change the source between the two metadata
observations: same-length rewrite with restored mtime, identical-byte rotation,
truncation, deletion, and replacement by a directory must invalidate reuse.
Existing tests retain changed-checkpoint, retirement, failed-walk, and refusal
coverage.

At report preparation, this new Rust change awaits the normal hosted Bazel
checks on #5049. The relevant targets are
`//crates/tracedecay-sessions:unit_test`,
`//crates/tracedecay:transcript_ingest_suite`, and
`//crates/tracedecay:session_suite`. The successful release-comparison job is
not evidence that those later source changes have passed.

### SQLite TEMP and response handles

SQLite database and sidecar attempts are **210→210**; TEMP attempts are
**299→233**, including **277→210** in the first transcript-import phase.
They are actual file attempts, including write flags, retained in their own
families. This workload does not establish a universal bound for larger sorts
or every statement's spill behavior, and it does not force TEMP storage into
unbounded memory to improve the count.

The [registered response-handle store][response-handles] has no flat-handle
files in beta121. The whole scenario falls from 2,079 daemon flat-handle opens
to zero, with CLI flat-handle opens separately falling from 66 to zero. The
explicit publication/retrieval journey verifies the exact source body and
returned page under both layouts. Publication's daemon-wide count is 41→51 and
retrieval's 3→2; unrelated concurrent work is included, so those complete phase
counts are not presented as isolated database-call costs.

## Limits and retained evidence

The comparison uses one Linux runner and a 324-Rust-file source corpus. It
does not measure macOS Endpoint Security authorization time, Windows scanning,
every provider format, or the full-repository deadline from #4507. The default
source and worker limits are unchanged. Failed or absent native operations
remain incomplete evidence; there is no relaxed acceptance gate.

Both measured profiles were fresh. The packed owners retain byte-range/digest
validation and typed older-revision refusal with a rebuild requirement; this
audit does not claim an observed old-format migration or re-prove crash
durability. The later health-proof correction changes no persisted format,
write ordering, generation identity, or memory budget.

The [JSON extract](data/file-open-audit-2026-11-30.json) preserves four complete
runs' intervals, phase/family totals, most-opened paths, successful sample
receipts, graph generations, transcript convergence and scheduling fields,
body/page hashes, source-proof counters, and native storage observations.
Large scheduling frontier inventories retain their counts and canonical JSON
hashes; full originals remain in the artifact. Hashes of `summary.json`,
`worker.json`, and `samples.jsonl` bind every extract to its source bytes.

The [raw artifact](https://github.com/ScriptedAlchemy/tracedecay/actions/runs/46454563580/artifacts/15396817331)
is 30,309,641 bytes, SHA256
`1c66652e4cef5a4886165eea8176ddd068a9bfb4cb15d498aac1f83de96a1c11`.
It contains the full per-thread traces, per-path maps, stdout/stderr receipts,
and summaries. Its configured expiration is December 14, 2026; the committed
extract remains available independently. See [the audit method](file-open-audit.md)
for reproduction and qualification rules. The retained workflow uses manual
dispatch with the same 55-minute native-step and 60-minute job bounds.

[manifest]: https://github.com/ScriptedAlchemy/tracedecay/blob/7742513fc959fad4a270327984decb7542c82b20/crates/tracedecay-code-index/src/production/partitioned_codec.rs
[pack-pass]: ../../crates/tracedecay-code-index-runtime/src/code_index_scheduler/publication_store/pack_read_pass.rs
[graph-pass]: ../../crates/tracedecay-store-runtime/src/session_registry/code_graph_manifest.rs
[memory-sampler]: ../../crates/tracedecay-process-resources/src/resident_memory/linux.rs
[retention-tests]: ../../crates/tracedecay-code-index-retention/src/code_index_generations/tests.rs
[scope-roots]: ../../crates/tracedecay-code-index-retention/src/code_index_generations/scope_roots.rs
[locking]: ../../crates/tracedecay-code-index-retention/src/code_index_generations/locking.rs
[codex-discovery]: ../../crates/tracedecay-sessions/src/runtime/hosts/codex.rs
[inode-generation]: ../../crates/tracedecay-private-fs/src/inode_generation.rs
[jsonl-reader]: ../../crates/tracedecay-sessions/src/runtime/source/jsonl.rs
[transcript-health]: ../../crates/tracedecay-sessions/src/runtime/store_access/sessions.rs
[source-polling]: ../../crates/tracedecay/tests/transcript_ingest_suite/source_polling.rs
[response-handles]: ../../crates/tracedecay-global-db/src/response_handles.rs
