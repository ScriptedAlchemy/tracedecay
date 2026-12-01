# Full-repository incremental indexing

The `Incremental index benchmark` workflow runs the existing
`scripts/bench-hot-paths.py` journey against the complete TraceDecay checkout.
Each sample starts a private daemon with an empty profile, indexes the same
immutable corpus, performs ordinary reads, and appends a new semantic symbol to
one tracked source file. The edit finishes only when a new current, ready
generation serves that exact symbol under the same generation identity.

Run the workflow manually with two published beta release tags, a complete
40-character corpus commit, and one through five repetitions. Both release
binaries run sequentially on the same GitHub-hosted runner, independently on
Linux x86-64 and macOS ARM64. Their order
alternates between repetitions. Each sample uses a new profile and disposable
clone; operating-system page caches are not flushed.

The workflow verifies downloaded archive bytes against the release asset's
published SHA-256. Its `inputs.json` records the archive and executable digests,
embedded versions, release target refs, harness digest, complete corpus
revision, tracked file count and bytes, runner memory, and logical CPU count.
No binary is built by this observation workflow.

## Evidence

Each platform's `incremental-index-benchmark-<target>` artifact contains one
directory per release and repetition:

- `samples.jsonl` retains individual calls and phase observations.
- `summary.json` and `summary.md` summarize those observations.
- `daemon.log` retains the actual daemon events after its owned process group
  has stopped, including source-proof telemetry and any failure diagnostics.

The `index/init_to_ready` and `edit_reconcile/edit_to_ready` rows measure wall
time and sampled daemon peak RSS from before their initiating operation through
generation readiness. The edit's timer includes the source mutation and the
search that verifies its symbol. A daemon that released its resident engine or
catalog for memory restores it only on a graph read, so each readiness poll that
observes `warming` issues one search; `rewarm_reads` counts those reads and
their wall time stays inside the measured window. Both lanes also report
`sealed_source_work`:
completed proofs, reused and hashed segments, authentication range reads and
bytes, content-pack authentication bytes, and physical pack open attempts.
Missing or incomplete telemetry is reported as unavailable, never zero.
Each source-work row records byte offsets into `daemon.log`; its window ends
at readiness before the RSS sampler stops. A window ending inside a log event
is unavailable rather than accepting truncated counter fields.

These byte counters measure authentication reads issued by completed proofs,
not unique device I/O, total process I/O, extraction work, or total bytes written.
Cold versus successor observations establish which source work is reused;
same-corpus release comparisons measure the complete edit-to-serving journey.
Report individual samples as well as medians, and preserve unavailable fields.
The historical macOS incident is a separate observation. Compare releases only
within a platform; the hosted macOS runner does not reproduce a managed
machine's endpoint-security policy. These runs make no Windows cache-reuse
guarantee.

The harness keeps its existing readiness deadlines and source identity checks.
The workflow makes no wall-time threshold into a correctness gate. Native
proof, corruption, cancellation, replacement, and generation-boundary regression
tests remain the correctness authority.
