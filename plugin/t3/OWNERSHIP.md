# Who owns each workflow?

TraceDecay runs one Effect v4 application in two environments. The
[standalone entry point](standalone.mjs) resolves a physical Git checkout
and opens files selected by the operator. [The T3 server](src/server.ts)
takes scope, storage, evidence, and tasks from the host. Neither environment
starts a TraceDecay daemon. The [caller matrix](CALLER-MATRIX.md) links each
entry point to its tests.

## Application boundaries

| Workflow | Rule shared by both environments | Where state lives |
| --- | --- | --- |
| Source, callers and tests | The reader checks checkout identity and verifies the bytes behind displayed evidence. Receiver-name suggestions cannot establish reachability. | A bounded reader owns native generations. LSP document revisions live only in the editor connection. |
| Decisions | File impact, citation status, lexical matching, context selection and review use the same policies. | Standalone stores decisions by Git project in the selected private history file. T3 owns its project records and thread provenance. |
| Places on the Bramblewick map | Both hosts settle a project's gate and land with the same rules. A settled place only gains an annex. | T3 stores each place with its own project, written by that project's worker. A standalone dashboard keeps places while it runs and settles its authorized checkouts in a fixed order. |
| Conversations | Retrieval expands current, cited source revisions. A gap cannot stand in for an observed message. | Standalone binds consent and messages to the physical checkout, provider and session. T3 supplies thread events and consent. |
| Generation | Recheck the selected source and permission before dispatch. Preserve uncertainty after a possible send. | Standalone holds a lease in the automation database. T3 uses its task and generation services. |
| Clients | The CLI, MCP, LSP, SDK and local dashboard route requests through the application. | The standalone dashboard opens a private loopback listener only on request. T3 supplies its own UI and transport. |

Rust builds the [Node-API addon](../../crates/tracedecay-engine-node).
Both hosts use an Effect scope per reader. The scope admits one read at a
time and retains at most two physical checkout generations. Git has a bounded
subprocess timeout and retries a failed spawn once on resource exhaustion.
[One module](src/core/readLimits.ts) sets how long a read may run and how many
may wait. Each host supplies its own values. The hosted worker allows 120
seconds and refuses an overlapping read. T3 cannot change that value yet,
because its worker envelope has no field for it. Standalone reads wait their
turn within `--deadline-ms`, which also defaults to 120 seconds. An
interrupted read keeps its turn until its native work settles, so two reads
never index at once through one reader.
The reader releases file handles and waits for interrupted native work to
settle before releasing its engine. Each host chooses its own storage and
generation bindings. A standalone invocation cannot discover or inherit a
T3 grant.

## Retained Rust workloads

| Work | Production caller | Reproducible evidence |
| --- | --- | --- |
| Parse supplied sources and publish a sealed generation | The shared reader sends changed source bodies and unchanged digests to `indexRetained`. The addon uses the same extraction and publication code as the Rust index. It preserves the active generation until the replacement has built and decoded successfully. | [Addon conformance](../../crates/tracedecay-engine-node/tests/conformance.cjs) extracts symbols across three grammar tiers, compares a retained update with a full rebuild, and reads the incumbent after a failed or cancelled update. |
| Join graph edges and select bounded rows | File impact and the project reader share one native selector and one breadth-first walk. The reader asks the addon for status, symbols, callers, callees, references, impact, reaching tests, affected declarations or a call path from the retained generation. | [Native selector tests](test/nativeSelector.test.mjs) use a 64-file, 498-node fixture. A caller query transfers two files, two symbols and one edge. Status transfers no graph rows. Repeated reads reuse the generation, and an equal-length edit sends one source body and 63 digests. [Graph selection tests](test/graphSelection.test.mjs) check that these traversals copy no graph, that overlapping routes share edges, and that file impact and project queries name the same reaching tests. |
| Score project-memory candidates | [Decision search](src/decisionSearch.ts) selects candidates in Effect and sends batches of up to 32 to `rankBatch`. The addon computes MAP-C scores off the event loop and opens no store. | [Addon conformance](../../crates/tracedecay-engine-node/tests/conformance.cjs) checks the score components, bounded admission, cancellation and event-loop progress during a full batch. |

The Rust workspace cannot discover or scan a checkout. The
reader uses Git and the filesystem to discover and verify saved source. Project
code search scores symbol names in JavaScript. Search, file dependencies and
unused-code hints still send facts to JavaScript, which ranks or lists them
without following edges. World maps also read facts for display.

[The native walk](../../crates/tracedecay-engine-node/src/traversal.rs) decides
which evidence can be followed. It admits edges resolved by syntax, by name or
by a compiler. Reaching tests, callers, callees and paths follow only calls.
Impact also follows other dependencies and imports. An import, a type mention
or a containing declaration never makes a test reach a symbol. File impact
has no hop limit. Project queries stop at the requested depth and after 2,000
visited declarations. Neighbors are visited in source order.

Heuristic candidates never enter that walk. For a method, the addon returns
its same-name count. The shared reader decides whether to request receiver
sites and supplies the name filter. Callers and references use the same filter
to display possible receivers beside the verified edges.
The operation counts above establish how much data crosses the addon boundary.

### Native work against JavaScript

[The timing script](../../scripts/bench-native-engine.mjs) runs each query
through the addon and through JavaScript that returns the same answer. It
compares every answer before timing. Each time runs from the call in
JavaScript to the result in JavaScript. Two runs used the release build, two
source samples of this repository (61 and 17 files, about 500 KB each) and
commit messages as decisions. They ran on 22 December 2026 in Linux arm64
Fabric guests with 4 CPUs. Other guests shared the machine, so the arms ran in
rotation. Ranges cover both samples and both runs.

| Work | Median | 95th percentile | Main thread, median | Peak memory |
| --- | --- | --- | --- | --- |
| Graph query, native | 1.2 to 1.8 ms | 3.3 to 4.9 ms | 0.1 to 0.2 ms | 153 to 172 MiB |
| Graph query, JavaScript copying the graph each time | 9.3 to 19.3 ms | 13.5 to 33.0 ms | 6.0 to 16.5 ms | 287 to 323 MiB |
| Graph query, JavaScript keeping one copy | 0.10 to 0.19 ms | 0.35 to 0.67 ms | 0.10 to 0.19 ms | 167 to 208 MiB |
| Rank up to 128 decisions, native | 151 to 174 ms | 193 ms | 0.8 to 0.9 ms | 117 to 139 MiB |
| Rank up to 128 decisions, JavaScript | 2,346 to 2,598 ms | 3,134 to 3,295 ms | 2,346 to 2,598 ms | 198 to 229 MiB |

Ranking belongs in Rust: it is about 15 times faster and leaves the main
thread free. The native walk is 8 to 12 times faster than copying the graph for
each query, which the reader did before.

The native walk does not beat JavaScript that keeps the graph. After 11 to
24 ms of preparation for each generation, those queries are 9 to 12 times
faster and hold 2 to 4 MiB more. The native walk stays because it avoids a
second copy to invalidate and a second set of traversal rules. A saving of 1 to
2 ms per query is small beside the second it takes to index either sample.
Parsing needs the addon in every case.

### Crates that remain

`//crates/tracedecay-engine-node:addon` is the only Rust artifact shipped.
Every other workspace crate stays because that build links it.

| Crate | What the addon uses it for |
| --- | --- |
| `tracedecay-engine-node` | The Node-API surface and its admission limits. |
| `tracedecay-code-extraction` | Grammars and extractors for every advertised language. |
| `tracedecay-code-index` | Chunks, symbol identity, edge resolution, test attribution and the in-memory sealed generation. |
| `tracedecay-graph-db`, `tracedecay-store`, `tracedecay-private-fs` | Sealing a generation encodes one graph page per file and sizes its rows. That code uses the graph identity and row types. The addon opens no graph database, and no query reads those pages. |
| `tracedecay-memory-ranking` | MAP-C scores for `rankBatch`. |
| `tracedecay-privacy` | Redaction of source before it is indexed or returned. |
| `tracedecay-process-resources` | The memory budget that admits each generation. |
| `tracedecay-domain` | Validated identities, spans, digests and sanitization receipts shared by the crates above. |

The persistent half of the graph crates (publication, recovery and the
interactive reader) has tests but no shipped caller. Removing it changes the
sealed generation format, which lives only in memory. That is the next Rust
code to retire.

The storage runtimes, application contracts, tool catalog, routing policy,
temporal query engine and checkout scanner were removed with the Rust
application. Nothing current reads a native profile. Use the
[owning release](../../docs/REMOTE-BRAIN-RETIREMENT.md#get-the-owning-release)
to read, export or erase one.

Build `//crates/tracedecay-engine-node:addon` with Bazel through `scripts/dev`.
Set `TRACEDECAY_ENGINE_ADDON` to the built file and run the conformance and
native selector tests with `node --test` in the same guest. The
[portable lifecycle tests](test/workerLifecycleNative.test.mjs) bundle the
reader and stage that addon. The [checkout retention tests](test/checkoutRetention.test.mjs)
exercise tracked and untracked writes made during a query with HEAD fixed.

## User data, consent and erasure

Use a new private history file for each trust boundary. Linked worktrees
share project decisions when given the same file. Every citation records
the originating worktree. Conversation grants and summary targets remain
specific to one checkout. The history writer commits a revocation, redaction
or erasure and its invalidation record together. The automation writer
consumes those records at the next command or scheduler pass using the
same checkout and history. Reads never perform that cleanup.

If a scheduler is stopped, run a bound [tick](STANDALONE.md#automation)
to discard any checkpointed answer. An interrupted attempt that may have
reached the provider still needs an explicit acknowledgement. A new capture
grant cannot authorize a summary prepared against an earlier revision.
Withdrawing capture stops future collection. To remove content, redact the
exchange, erase the session or retract the decision.

### Existing installations

Finish pending deliveries and any required export, erasure, source edit
reconciliation or remote spool processing **with the owning installation**
before retiring it. Stop its services and remove old hook registrations.
The standalone application refuses native profiles and foreign databases.
It leaves their bytes, receipts, tombstones and spools in place. It cannot
read or selectively erase those records. There is no automatic import.
The standalone history transfer commands cover Effect history only.

## Retired entry points

The Rust CLI, daemon, updater, service manager, HTTP API, SDK bridge and
host installer have been removed. Register each [external host](../README-host-bundles.md)
using its own configuration. The CLI does not apply source edits, manage
agent profiles, sync Remote Brain, or expose daemon administration.
Standalone decisions replace manual knowledge notes. Automatic extraction,
reflection and scheduled skill writing have been retired. See
[automation and recovery](AUTOMATION.md) for the jobs and providers that run.
