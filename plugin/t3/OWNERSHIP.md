# Who owns each workflow?

TraceDecay runs one Effect v4 application in two environments. The
[standalone entry point](standalone.ts) resolves a physical Git checkout
and opens files selected by the operator. [The T3 server](src/server.ts)
takes scope, storage, evidence, and tasks from the host. Neither environment
starts a TraceDecay daemon. The [caller matrix](CALLER-MATRIX.md) links each
entry point to its tests.

## Application boundaries

| Workflow | Rule shared by both environments | Where state lives |
| --- | --- | --- |
| Source, callers and tests | The reader checks checkout identity and verifies the bytes behind displayed evidence. Receiver-name suggestions cannot establish reachability. | A bounded reader owns native generations. LSP document revisions live only in the editor connection. |
| Decisions | File impact, citation status, lexical matching, context selection and review use the same policies. | Standalone stores decisions by Git project in the selected private history file. T3 owns its project records and thread provenance. |
| Project facts | T3 only. Search joins them with decisions. Automatic recall needs the project's opt-in and uses no model. | T3 owns the records, command receipts and delivery receipts. |
| A file's change in Bramblewick | The worker compares exact Git blobs and working bytes. It runs none of the checkout's Git filters. | T3 adds recorded edits, linked PR checks and access. Only the thread's authorized T3 observations can establish that a checkpoint saved the compared bytes. Those observations carry no authorship. The page holds the lines only while its reads succeed. |
| Places on the Bramblewick map | Both hosts settle a project's gate and land with the same rules. A settled place only gains an annex. | T3 stores each place with its own project, written by that project's worker. A standalone dashboard keeps places while it runs and settles its authorized checkouts in a fixed order. |
| Conversations | Retrieval expands current, cited source revisions. A gap cannot stand in for an observed message. | Standalone binds consent and messages to the physical checkout, provider and session. T3 supplies thread events and consent. |
| Generation | Recheck the selected source and permission before dispatch. Preserve uncertainty after a possible send. | Standalone holds a lease in the automation database. T3 uses its task and generation services. |
| Clients | The CLI, MCP, LSP, SDK and local dashboard route requests through the application. | The standalone dashboard opens a private loopback listener only on request. T3 supplies its own UI and transport. |

The [Node-API addon](../../engine/node) links the [Blood engine](../../engine/blood/README.md).
Both hosts use an Effect scope per reader. The scope admits one read at a
time and retains at most two physical checkout generations. Git has a bounded
subprocess timeout and retries a failed spawn once on resource exhaustion.
[One module](src/core/readLimits.ts) sets how long a read may run and how many
may wait. Each host supplies its own values. The hosted worker allows 120
seconds and refuses an overlapping read. T3 cannot change that value yet,
because its worker envelope has no field for it. Standalone reads wait their
turn within `--deadline-ms`, which also defaults to 120 seconds. An
interrupted read keeps its turn until its native work settles, so two reads
never index at once through one reader. Interrupting a successor keeps the
published generation. If promotion won the race, the reader keeps the successor
with its matching roster and query selector, so freshness can compare it immediately.

Checkout discovery and map ownership checks run in the same read scope.
A directory scan uses up to 16 concurrent readers. When one fails, its
siblings stop taking new folders and close their iterators before the read
returns. Closing the reader during map publication interrupts the Git
lookup before the worker can hand changes to the host. A damaged saved map
fails only the read that opened it, and the worker answers the next one.
The reader releases file handles and waits for interrupted native work to
settle before the next read or before closing its engine. Each host chooses its own storage and
generation bindings. A standalone invocation cannot discover or inherit a
T3 grant.

## Native workloads

| Work | Production caller | Reproducible evidence |
| --- | --- | --- |
| Parse supplied sources and publish a sealed generation | The shared reader sends changed source bodies and unchanged digests to `indexRetained`. Blood indexes them and publishes the resulting generation. It preserves the active generation until the replacement has passed validation, selector construction and memory admission. | [Addon conformance](../../engine/node/tests/conformance.cjs) extracts symbols across three grammar tiers, compares a retained update with a full rebuild, and reads the incumbent after a failed or cancelled update. |
| Join graph edges and select bounded rows | File impact and the project reader share one native selector and one breadth-first walk. The reader asks the addon for status, symbols, callers, callees, references, impact, reaching tests, affected declarations or a call path from the retained generation. | [Native selector tests](test/code/nativeSelector.test.ts) use a 64-file, 498-node fixture. A caller query transfers two files, two symbols and one edge. Status transfers no graph rows. Repeated reads reuse the generation, and an equal-length edit sends one source body and 63 digests. [Graph selection tests](test/code/graphSelection.test.ts) check that these traversals copy no graph, that overlapping routes share edges, and that file impact and project queries name the same reaching tests. |
| Finish the rows of an answer | Searches, dependencies, unused functions, selections, repository maps and the rooms of a file leave the addon as their readers see them, with editor positions, in their final order and cut to the bytes of one frame. The reader adds what only it knows: Git state, coverage and notes. For a review of unused functions it counts with `git grep` how often the checkout spells the names that the addon proposes. | [Page tests](../../engine/node/tests/pages.cjs) check property order, positions and every frame around an answer. The [models](../../engine/blood/README.md#formal-models) compare each choice with an independent rule. |
| Choose the files that can use a declaration | Before a walk indexes anything, `users` follows imports, exports and modules from file to file. The addon cannot read the checkout, so it asks the reader for paths, words and sources until it knows enough. | [Name uses](test/code/nameUses.test.ts) ask for callers with and without more files than one sample holds. [Addon tests](../../engine/node/tests/users.cjs) answer the search like a host. |
| Name the declarations in candidate files | When a query needs names to choose its sample, [the reader](engine.mjs) sends bounded source batches to `declarationNames`. It uses the index's own extractors, so discovery and indexing cannot disagree about a declaration. It leaves the sealed graph alone. | [Addon conformance](../../engine/node/tests/conformance.cjs) checks discovery beside a sealed graph, its limits and its cancellation. |
| Supply syntax for a file's rooms | Opening a file in Bramblewick reads `syntax` for the indexed file. The rows come from the parser that located its declarations. JavaScript matches the source digest, then arranges the operations. | [Interior tests](test/village/interiors.test.ts) |
| Stop native work | Effect owns the decision to cancel. Interrupting a read calls `cancel()`, waits for the job to settle, then closes the engine. Blood provides the checkpoints and 30-second work budget. Blood commits only after a successful completion claim within that budget. Only the running job can stop its own parser safely. | [Addon conformance](../../engine/node/tests/conformance.cjs) cancels indexing and discovery. [Portable cancellation](test/release/portableCancellation.test.ts) interrupts T3 and the CLI while Git lists the checkout, before native work starts, then queries both again. |
| Score project-memory candidates | [Decision search](src/decisionSearch.ts) selects candidates in Effect and sends batches of up to 32 to `rankBatch`. The addon computes MAP-C scores off the event loop and opens no store. | [Addon conformance](../../engine/node/tests/conformance.cjs) checks the score components, bounded admission, cancellation and event-loop progress during a full batch. |

The hosted addon receives saved source bytes through T3's checkout reader.
Git supplies listings and stored objects. For standalone reads, the reader
opens working files directly. Project
code search scores symbol names in JavaScript. Search, file dependencies and
unused-code hints still send facts to JavaScript, which ranks or lists them
without following edges. World maps also read facts for display.

[The native walk](../../engine/blood/traversal.blood) decides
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
Comparative end-to-end timings for native ranking and graph joins remain open.

Build `//engine/node:addon` with Bazel.
Set `TRACEDECAY_ENGINE_ADDON` to the built file and run the conformance and
native selector tests. The
[portable lifecycle tests](test/workers/workerLifecycleNative.test.ts) bundle the
reader and stage that addon. The [checkout retention tests](test/checkout/checkoutRetention.test.ts)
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

In T3, retracting a decision also clears any answer its model review saved.
Earlier releases could leave that answer in project storage. Each project's
worker looks for such answers when it starts and clears those whose decision
was retracted. It asks for no confirmation, because the retraction already
did, and it makes no model call. The record that a review ran stays. An
answer is kept if its decision still exists or cannot be identified. A
record with unexpected contents is counted and skipped with a warning. T3's
collection scan continues past unreadable records, including invalid JSON. The worker does not run for an archived project until
it is restored.

An answer is replaced by filler of the same length, so SQLite overwrites the
stored copy in the database file. That happens when SQLite next copies its
write-ahead log into the file. Until then the file still holds the answer, and
the log can hold an older copy until T3 reuses that space or closes. SQLite may
have made other copies earlier, while moving records between pages. Only
rebuilding the file clears those, and a plugin cannot rebuild T3's database.
`t3 doctor` rebuilds it when it offers to reclaim database space. Backups and
filesystem snapshots are not changed. The standalone history file has never
held review answers.

Forgetting a [project fact](README.md#project-memory) deletes its record and
erases it from the context T3 stored for the project's threads. Command
receipts hold a digest of a fact, never its text. T3's own conversation history
keeps the text of any tool call that saved or returned the fact. The plugin
cannot erase that history. The limits above on older
copies in the database file, backups and filesystem snapshots apply here too.

### Existing installations

Finish pending deliveries and any required export, erasure, source edit
reconciliation or remote spool processing **with the owning installation**
before retiring it. Stop its services and remove old hook registrations.
The standalone application refuses native profiles and foreign databases.
It leaves their bytes, receipts, tombstones and spools in place. It cannot
read or selectively erase those records. There is no automatic import.
See the [upgrade steps](../../docs/USER-GUIDE.md#upgrade-from-the-rust-application).
The standalone history transfer commands cover Effect history only.

## Retired entry points

The Rust CLI, daemon, updater, service manager, HTTP API, SDK bridge and
host installer have been removed. Register each [external host](../README-host-bundles.md)
using its own configuration. The CLI does not apply source edits, manage
agent profiles, sync Remote Brain, or expose daemon administration.
Standalone decisions replace manual knowledge notes. Automatic extraction,
reflection and scheduled skill writing have been retired. See
[automation and recovery](AUTOMATION.md) for the jobs and providers that run.

## Type checking

The plugin checks its TypeScript sources, entry points and packaging scripts.
It allows JavaScript imports without enabling `checkJs` globally because that
would also check the engine worker, search helpers, dashboard index, test
fixtures and repository scripts. The npm launcher stays in JavaScript so it
can explain the Node version requirement before loading TypeScript.
