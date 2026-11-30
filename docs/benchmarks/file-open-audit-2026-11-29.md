# File-open audit: beta104 and beta115, 2026-11-29

This report preserves the earlier comparison. The
[2026-11-30 beta104/beta121 comparison](file-open-audit-2026-11-30.md) records the
subsequent memory-sampler improvement and the daemon-wide audit findings.

**The complete comparison did not reduce total file opens.** Across the full
scenario, beta115 made **4,091,141** counted daemon and CLI open attempts versus
**3,121,561** for beta104, an increase of **31.1%**. All required operations
completed successfully. Sealed source payload opens fell sharply, while process
and cgroup metadata opens remained dominant. Issue
[#4533](https://github.com/ScriptedAlchemy/tracedecay/issues/4533) remained open
after this measurement.

This is one instrumented comparison of two shipped releases with other changes
between them. The counts are observations of the complete workload, including
concurrent background activity; they do not isolate a packing commit's causal
effect. No endpoint-protection latency was measured.

## Provenance and qualification

The [successful job](https://github.com/ScriptedAlchemy/tracedecay/actions/runs/46311084058/job/141497388918)
ran on one Linux runner. The native step completed in 47 minutes 27 seconds.
It executed PR head `a5b32a8a00d8381e4258e695c11e4617cfd3735c` through merge
checkout `b336f21b29ab425653eeae424e3383fc6d834869`. The audit script and
underlying benchmark are byte-identical between that checkout and the PR head.
Later manual-dispatch cleanup `ffef355de0cf972e9910ae5729120a903aa0b8b5`
was not a new measurement.

A subsequent classifier correction includes native initialization databases
named `schema.sqlite` and their WAL, SHM, and journal sidecars. Replaying the
same immutable raw traces moved 88 successful daemon opens per run from profile
controls to SQLite databases; 48 of those opens carried write flags. Every
affected phase/path count matches the original summary. The tables and JSON
below include that correction. No binary or scenario was rerun, and total
opens, phase totals, failures, and operation receipts are unchanged.

| Input | beta104 | beta115 |
| --- | --- | --- |
| Release | `v1.0.0-beta.104` | `v1.0.0-beta.115` |
| Release commit | `57dc1d3451de98312dd1cdcf5488e1ba00fa64fa` | `4fa3ebb56ef41c9a0309fe47afd6be4b51243af3` |
| Binary SHA256 | `8d3bcbf7faae0d8ebc086650ae5183b4aaedd3c8d626fb37786abf587e78df7b` | `d03f3d8e8358a803db0179476df5ba244b531d816195be445b364d307f643b02` |

Both used corpus commit `594b51da21458648b9c3f445bffefd0a3d5aefe4`, constructed
from four complete crate directories at
`61dc4284692159b8dd272cf4a1fa90ba089b5341`. It contains 324 Rust source files;
native status reports 328 indexed files. The same semantic edit appends 32,850
bytes to `crates/tracedecay-code-index-runtime/src/code_graph_seat.rs`, including
a 32 KiB ASCII comment. Each release receives a separate private clone, daemon
profile, and provider home.

Both one-file preflights and both full-corpus runs completed all 18 required,
ordered, non-overlapping phases with no worker error, no sampled-read coverage
gap, and no phase-validation error. All 28 hosted accounting controls passed,
including the real-strace process/thread/helper control.

The full runs each contain three successful samples for all nine required
startup and warm-read operation groups. Initial publication, predecessor
preflight, successor publication, and cold restore each produced a native
catalog read with matching current generation across the result, temporal
evidence, and subsequent status, plus positive sealed-point and adjacency work.

All three transcript phases in every run verified 64 exact messages after
fresh project and profile convergence. The full comparison's epochs were:

| Phase | beta104 project / profile | beta115 project / profile |
| --- | --- | --- |
| Initial import | 11→12 / 12→13 | 17→18 / 18→19 |
| Unchanged scan | 12→13 / 13→14 | 18→19 / 19→20 |
| Scan after restart | 7→8 / 8→9 | 7→8 / 8→9 |

Each final convergence timestamp follows that phase's trigger; backlog is zero
and no blocker or retry is reported. Epochs after restart belong to the new
daemon lifecycle. The immutable Partial scheduling journal is retained as an
acknowledgement, not described as background completion.

Both full runs returned the exact 32,848-character source body, SHA256
`ff61a307e4abdcc6c4a3a88006c322c93c228bb46f5893eb35d2f0ef950bf7fc`,
published a real response handle, and retrieved the exact first 1,000 characters
of its original serialized response. The two preflights passed the same checks
in their independent profiles.

## Counted attempts

The tables below are derived from the
[retained machine-readable evidence](data/file-open-audit-2026-11-29.json).
Counts include successful opens and failed probes. They are not counts of
failed public operations; all required public operations completed.

| Process | beta104 attempts | beta115 attempts | beta104 failed opens | beta115 failed opens |
| --- | ---: | ---: | ---: | ---: |
| Daemon | 3,077,640 | 4,030,512 | 618,673 | 813,271 |
| CLI | 43,921 | 60,629 | 11,632 | 15,718 |
| Total | 3,121,561 | 4,091,141 | 630,305 | 828,989 |

Daemon attempts rose 31.0%. The separately qualified tiny preflights counted
22,408 and 23,864 total attempts; those counts are not pooled into the production
comparison.

### By phase

| Phase | beta104 daemon | beta115 daemon | beta104 CLI | beta115 CLI |
| --- | ---: | ---: | ---: | ---: |
| CLI startup | 0 | 0 | 42 | 42 |
| Daemon start | 327 | 331 | 25 | 25 |
| Initial publication and verification | 1,010,106 | 1,492,288 | 12,433 | 19,366 |
| Memory after index | 27 | 24 | 25 | 26 |
| Warm graph reads | 4,280 | 4,249 | 826 | 764 |
| Memory after requests | 35 | 24 | 25 | 26 |
| Predecessor catalog preflight | 75 | 53 | 75 | 78 |
| Successor publication and verification | 655,890 | 1,274,955 | 8,812 | 17,916 |
| Memory after edit | 877 | 24 | 25 | 26 |
| Transcript import | 90,593 | 4,514 | 2,049 | 2,074 |
| Unchanged transcript scan | 22,641 | 1,778 | 1,198 | 1,276 |
| Response-handle publication | 571 | 43 | 58 | 52 |
| Response-handle retrieval | 174 | 2 | 25 | 26 |
| Stop before restore | 36,340 | 5 | 0 | 0 |
| Cold restore and reseat | 1,254,181 | 1,250,717 | 17,000 | 17,628 |
| Transcript scan after restart | 1,354 | 1,354 | 1,235 | 1,238 |
| Maintenance and storage report | 151 | 146 | 68 | 66 |
| Shutdown | 5 | 5 | 0 | 0 |
| Between phase intervals | 13 | 0 | 0 | 0 |

The 13 beta104 opens between phase intervals remain counted explicitly.
The production phases retain three warm samples and a 30-second maintenance
observation. Phase durations under strace also differed: initial publication
and verification took 352.6 / 501.3 seconds, the successor 220.3 / 414.3 seconds,
and cold restore 391.0 / 386.5 seconds for beta104 / beta115. These are
instrumented observation windows, not latency budgets or isolated publication
times. Different background work within those windows cannot be assigned to
one implementation change from this trace alone.

### By daemon file family

| Daemon file family | beta104 attempts | beta115 attempts |
| --- | ---: | ---: |
| Process and cgroup metadata | 3,012,549 | 3,974,262 |
| Git files | 22,227 | 25,784 |
| Profile controls | 13,011 | 14,390 |
| Source files | 10,980 | 10,818 |
| Sealed source payloads | 7,073 | 23 |
| Sealed graph payloads | 24 | 24 |
| Sealed graph controls | 384 | 400 |
| Live graph files | 10 | 8 |
| Text artifacts | 43 | 45 |
| Provider transcript files | 1,985 | 1,926 |
| Provider metadata | 171 | 279 |
| SQLite databases and sidecars | 212 | 211 |
| SQLite TEMP | 300 | 234 |
| Flat response-handle files | 6,603 | 0 |
| Other runtime paths | 2,068 | 2,108 |

The complete phase/family rows preserve successes, failures, write-flagged
opens, directory opens, and distinct paths. Distinct-path totals are recomputed
from the path union, not added across phases.

The source-payload family fell from 7,073 to 23 attempts, but the complete
workload's total grew. Initial publication accounted for 5,830→13 source-payload
attempts and the successor for 1,243→10. Excluding write-flagged opens, those
pairs are 3,738→13 and 1,193→10. This component result cannot substitute for the
whole-run counts, which also include writable and temporary/control paths.

Cold restore still required about 1.25 million daemon opens in each release.
Provider transcript files also remain a real cost: the unchanged-scan window
observed 64 opens in beta104 and 387 in beta115, and each restart-scan window
observed 64. The quiescence and exact-message checks establish that the requested
scans completed; these counts include any concurrent work in the same windows.

Beta104's explicit handle-publication phase includes five flat-handle attempts
from the CLI, and its retrieval includes one from the daemon. Beta115 has no
flat-handle attempts in either phase and successfully retrieves through its
registered SQLite implementation. The phase-wide differences also include
other daemon work and cannot all be assigned to handle storage.

SQLite TEMP opens occurred in both full runs, 300 and 234. These observations
do not establish a bound for arbitrary larger sorts. During the 30-second
maintenance window, each release's native sealed-receipt inventory remained at
one and its storage report identified no collectable generation. That window
qualifies the inventory/report path, not every retention deletion branch.

## Bounded payload reads and the remaining hotspot

The source-payload result has a structural explanation in the shipped owners.
The format-25 manifest limits a generation to eight content packs; a read pass
admits those packs plus one evidence pack and deduplicates physical handles
before reading logical extents. The runtime regression interleaves 32 ranges
twice, compares every returned byte with the original payload, and asserts that
the physical-open counter does not grow with those reads. The graph pass retains
its admitted handles through proof and cold fallback.

Primary owners and regression evidence are the
[generation manifest and extent validator](https://github.com/ScriptedAlchemy/tracedecay/blob/4fa3ebb56ef41c9a0309fe47afd6be4b51243af3/crates/tracedecay-code-index/src/production/partitioned_codec.rs),
[deduplicated pack pass and byte/open-count regression](https://github.com/ScriptedAlchemy/tracedecay/blob/4fa3ebb56ef41c9a0309fe47afd6be4b51243af3/crates/tracedecay-code-index-runtime/src/code_index_scheduler/publication_store/pack_read_pass.rs),
and [graph admission, proof reuse, and cold-pass regressions](https://github.com/ScriptedAlchemy/tracedecay/blob/4fa3ebb56ef41c9a0309fe47afd6be4b51243af3/crates/tracedecay-store-runtime/src/session_registry/code_graph_manifest.rs).
These owners retain digest/extent checks and typed older-revision refusal with a
rebuild requirement. Both measured profiles were fresh; the audit does not
claim a measured old-format migration or re-prove crash durability.

Process/cgroup metadata accounted for 3,012,549 / 3,974,262 daemon attempts,
97.9% / 98.6% of the respective daemon totals. The repeated paths include
`/proc/<pid>/status`, `/proc/<pid>/cgroup`, and the applicable `memory.max`
hierarchy. For example, the hosted service's `memory.max` path was opened
601,997 / 794,233 times across the full runs.

A concrete source path still takes a fresh process-memory sample for positive
reservation growth. [Resident memory admission](https://github.com/ScriptedAlchemy/tracedecay/blob/4fa3ebb56ef41c9a0309fe47afd6be4b51243af3/crates/tracedecay-runtime-core/src/resident_memory.rs)
routes `reserve_process_shared`, `try_grow`, and additional-reservation admission
through `measure_admission_bytes`.
[Catalog build charging](https://github.com/ScriptedAlchemy/tracedecay/blob/4fa3ebb56ef41c9a0309fe47afd6be4b51243af3/crates/tracedecay-code-index/src/graph_projection/interactive/build_charge.rs)
invokes that admission for positive allocation deltas during catalog
construction. This is a source-supported explanation for the remaining hotspot,
not sampled stack attribution of every observed open to one caller.

The checkpoint sampler's cache is not interchangeable with admission: fresh
admission also observes untracked heap and other cgroup consumers outside the
reservation ledger. This audit does not replace those values with stale samples
or weaken the memory bound. Later lock-descriptor work in
[#5019](https://github.com/ScriptedAlchemy/tracedecay/pull/5019) and selected-scope
retention work in [#5029](https://github.com/ScriptedAlchemy/tracedecay/pull/5029)
are outside beta115 and receive no credit in this comparison.

The evidence therefore supports a bounded payload-read contract and an
observable source-payload improvement, while the requested constant open cost
across all hot paths remains unresolved.

## Retained evidence and repeatability

The [JSON evidence](data/file-open-audit-2026-11-29.json) retains all four runs'
phase intervals, complete phase/family rows, family totals, the most-opened
paths, successful sample receipts, native graph receipts, fresh transcript
epochs and scheduling fields, exact body/page hashes, and storage observations.
The large scheduling source-frontier inventories are represented by their
counts and canonical JSON hashes; they are not the completion fence. Raw,
unmodified journals remain in the artifact. Source `summary.json`,
`worker.json`, and `samples.jsonl` hashes bind the extract to those files.
The `family_reclassification` record identifies the corrected classifier blob,
the unchanged artifact, hashes of the affected raw trace members, and all
reclassified phase/path counts. The original `summary.json` hashes identify the
source summaries before that correction, rather than rewritten artifacts.

The [raw artifact](https://github.com/ScriptedAlchemy/tracedecay/actions/runs/46311084058/artifacts/15331703034)
contains the complete per-thread traces, path maps, stdout/stderr receipts, and
summaries: 55,213,931 bytes, SHA256
`35a4747e5e08dfed97d6913f5612ea6900f1f1ef45379ca65d4ffb57f5c211f7`.
Its configured expiration is December 13, 2026; the committed extract remains
available independently.

See [the audit method](file-open-audit.md) for commands and qualification rules.
The workflow now runs by manual dispatch. Its combined native step is capped at
55 minutes under the unchanged 60-minute job limit, with artifact upload still
configured to run on failure. Individual worker/scenario bounds are unchanged.
A timeout or absent receipt remains incomplete evidence.
