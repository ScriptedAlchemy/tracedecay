# Native daemon file-open audit

> **Retired.** This audit measured the Rust daemon, which last shipped in
> [`v1.0.0-beta.141`](https://github.com/ScriptedAlchemy/tracedecay/tree/v1.0.0-beta.141).
> The script and workflow below exist at that tag. The dated reports stay here.

Issue [#4533](https://github.com/ScriptedAlchemy/tracedecay/issues/4533) concerns
the number of file opens paid by endpoint security. Payload byte counts and
counts of files present on disk cannot establish that cost: the daemon might
open the same packed file once per page. This audit observes real
`open`, `openat`, `openat2`, and `creat` syscalls instead.

## Recorded comparison

The [2026-11-30 qualified comparison](file-open-audit-2026-11-30.md) completed
every required scenario in beta104 and beta121. Counted daemon and CLI opens
fell from 3,994,030 to 56,623 (98.6%); daemon opens fell from 3,976,117 to 38,479.
The report preserves full phase/family counts and native completion receipts,
explains the remaining Linux transcript identity opens, and separates the later
transcript-health proof fix from the measured release binaries.

The [2026-11-29 comparison](file-open-audit-2026-11-29.md) remains the historical
beta104/beta115 result: packing reduced source-payload opens, but repeated
process/cgroup metadata opens increased the total. The later comparison includes
the retained-descriptor memory sampler that addresses that dominant cost.

## Run

Use a prebuilt binary, a clean source checkout, and an empty output directory
on Linux with a strace version that supports `--kill-on-exit`:

```sh
python3 scripts/audit-file-opens.py \
  --bin /absolute/path/to/tracedecay \
  --target-repo /absolute/path/to/clean/repository \
  --out /absolute/path/to/new/audit-directory \
  --seed-symbol CodeIndex --seed-symbol SessionSync
```

The script wraps the existing production CLI benchmark. It indexes a disposable
clone and gives the daemon its own HOME, provider roots, temporary directory,
socket, and profile. Provider relocation variables are set inside that private
home, and the temporary root is canonicalized before syscall classification.
It then drives a semantic source edit, native Codex
transcript import and unchanged rescan, response publication/retrieval, a fresh
daemon restore against the same durable profile, and a bounded maintenance and
storage-report observation. The public import command schedules background
history in both releases: its terminal Partial journal acknowledges the request
and never becomes a Completed scan. The audit retains that truthful scheduling
receipt, validates its generated operation key and exact private project through
one public sync-status read, and separately observes actual worker completion.

Each transcript phase first captures current, converged project and profile
LCM worker epochs. After import, both workers must publish strictly newer
converged epochs, with zero backlog, no blocker/retry, and convergence timestamps
after the trigger. The import wake clears quiescence before returning; the worker
advances its epoch only after historical discovery and all queued/durable work
settle. LCM's outer evidence coverage/freshness are unknown by contract, so the
explicit admitted projection state is authoritative. The audit then checks all
64 exact messages with one distinct query token per message. The public page cap
is 50 and provider diversity is four; a broad query cannot prove this coverage.
Each Codex input contains session metadata and one current
`event_msg.item_completed/UserMessage` with a stable item ID and visible text.
Both pinned parsers treat the older `event_msg.user_message` shape as unsupported.
The fixed session timestamps and exact message bodies are identical in both runs.

One shared 120-second deadline covers baseline, import acknowledgement, journal,
both fresh worker epochs, and every exact-message query. It is checked before
calls and before accepting completion. Individual CLI calls retain their native
request bounds; the 1,500-second hosted worker limit is the hard process bound.
Unchanged and restart scans cannot qualify from already-searchable rows or an
old convergence epoch. Full native stdout/stderr receipts are retained before
parsing, with bounded last-call diagnostics in worker.json on failure.

Initial publication and restore complete only after a native `callees` catalog
read succeeds under the exact current generation. The callable-code receipt's
temporal source generation and result page must
agree on that generation; temporal freshness and coverage must be current and
complete, the operation receipt must say completed, and the cost receipt must
show an actual sealed point read and adjacency query. A subsequent status read
must still name that generation. A graph released from memory may restore on this read; its `warming` status
alone never qualifies. The semantic successor must also return the exact new
symbol under its new generation. Raw status and read receipts remain in the
artifacts when any check fails; the audit does not rewrite a residency label.

The one-file semantic edit appends the same function in both runs, including a
32 KiB ASCII payload across 16 numbered comments. This adds no files to the corpus containing
324 Rust source files.
The exact extension byte count is recorded in the operation receipts, worker
record, and summary. A bounded `grep` read must return the declaration and
all numbered lines in order, identify the same graph node on every hit, and
include the function's remaining lines in the last hit's context. The normal
15,000-byte rendering limit must publish a response handle. Retrieval must
return the exact first 1,000 characters of the original serialized response,
as recorded in the renderer's retained preview. Missing handles and differing
body or page content make the audit incomplete.

The helper never builds. Build Rust artifacts through Bazel separately, or use
a checksum-verified release binary. The File-open audit workflow uses immutable
beta104 and beta121 release archives on the same runner and the same committed
corpus containing 324 Rust source files drawn from four production crate
directories at
`61dc4284692159b8dd272cf4a1fa90ba089b5341`. Beta104 precedes packed source
storage; beta121 contains packed storage and the retained-descriptor Linux
memory sampler. This comparison
includes other intervening changes and must not be described as an isolated
single-commit speedup or a measurement of an unbuilt later commit.

Before the production corpus, both pinned binaries run the same audit on a
separate one-file Rust repository. This native preflight exercises initial,
unchanged, and restarted transcript completion, all 64 exact messages, and real
source-body handle publication/retrieval. It uses one warm sample and no idle
maintenance delay; the production comparison retains three samples and its
30-second maintenance observation. Every run receives a separate private HOME,
profile, and clone. A failed preflight stops the full comparison. No Rust build
or fabricated native response is used.

## Evidence and interpretation

`summary.json` carries each phase's exact start/end wall-clock timestamps,
successful and failed open attempts, directory and write attempts, unique
path counts, and every path's count. Paths within the disposable profile and
clone are normalized in the summary. The raw per-thread strace files preserve
the original events for independent reclassification. `samples.jsonl` retains
the original benchmark's operation receipts and source-proof counters when the
selected binary exposes them. `worker.json` states whether every required
scenario completed. A successful summary also requires every expected phase
in order, a completed receipt for each phase, and non-overlapping valid time
intervals. Every sampled version/help and warm request must also succeed, with
all expected sample indices present; a refusal or absent callers measurement
keeps the audit incomplete. The general observation benchmark is unchanged.

The parser assigns the binary's daemon and CLI processes from successful
`execve` events. Native worker threads inherit that role through observed
clone/fork ancestry; a child that executes Git or another helper changes role
and is excluded. Thus Python's clone setup, source edits, inventory scans, and
summary generation do not become fictitious daemon opens. CLI opens remain a
separate process column. An unfinished, truncated, or unparseable syscall makes
the audit fail instead of silently lowering counts.

Publication and verification share a phase because the public CLI admits them
as one operation. The pre-edit predecessor catalog read has its own preceding
phase: if it reseats a released graph, those opens are not charged to successor
publication. The successor interval begins after that preflight, before the
source write and the existing edit timer. Cold restore and reseat likewise
share a phase. Independent background daemon activity is included in whichever
phase it actually occurs;
the measurement does not invent call-site attribution. Retention inventory
changes and the actual storage-report response are retained as observations,
not treated as proof that every possible retention branch ran.

File families include source payloads, native sealed graph payloads and
receipts, text artifacts, provider transcripts, SQLite databases and TEMP files,
profile controls, source/Git inputs, and runtime metadata. Anonymous temporary
opens that cannot be attributed to SQLite remain a separate family. Beta104's
flat response-handle files have their own family. Beta121's response handles
live in registered SQLite storage, so the public response phases identify
their open cost across both layouts. A successful
run with no SQLite TEMP opens records that workload's observed zero, not a
guarantee that arbitrary larger sorts never spill.

strace changes scheduling and adds overhead. Compare open counts, failure
counts, paths, and actual operation completion. Do not use these runs as latency
budgets, infer milliseconds of endpoint policy from them, or replace the
project's durability and byte-identity tests.

## Accounting controls

`python3 scripts/test-audit-file-opens.py` checks resumed syscalls, descriptor
relative paths, native thread ancestry, helper exec boundaries, separate client
accounting, failed opens, and malformed evidence. On Linux with strace it also
runs an actual process with three known main/worker-thread opens and a fourth
helper-process open, requiring exactly three attributed opens. The existing
hot-path benchmark tests continue to own its unchanged readiness, semantic-edit,
subprocess cleanup, and private-profile contracts. The two native callees receipts captured from the pinned release binaries are
retained as regression fixtures, including their run and binary provenance.
They carry temporal evidence and a CodeQueryPage, not the alternate primitive
SymbolGraphPage fields. Audit-specific controls reject incomplete or stale native graph receipts, a generation switch after
the read, unrelated edit symbols, missing transcript messages under both search
caps, stale project/profile worker epochs, malformed scheduling receipts, late
final-query success, absent handles, and changed retrieved bytes.
