# Where TraceDecay gets evidence in T3

Use T3's records for work that runs in T3. Keep standalone capture for work
done in other clients. Enabling the hosted plugin does not import those
clients' histories or retire their stores.

## Find the source of an observation

Start with the environment, project and thread. Use the checkout identity
for file and decision reads. Within the thread, match the recorded run,
item and execution owner at the same revision. A fork, resumed session or
provider transfer needs a recorded link. Similar names, branch labels and
timestamps cannot establish one. If a link is missing, leave the relationship
unknown.

The [standalone hook](../README-host-bundles.md) submits only the fields delivered by
an external host. Its consent grant, cursor, and receipts stay in the private
standalone history. It cannot acknowledge T3 delivery, recover a transcript,
or infer compaction text. Keep earlier stores intact. T3 does not read them.

### Trace a delegated edit through the host

The [release](src/release.ts) requests project evidence v2, which grants
thread evidence v3. In the project worker, open the owning thread through
`FeatureProjectEvidence.thread`. Read the workspace revision, query
`turn-item` with the `file-changes` filter and follow the page cursors.
Read a selected record at that revision. Follow its `nodeId` through the
execution nodes to the owning turn or subagent. Match the thread, run and
root node along the way. Restart the read if the revision changes.

The roster uses a bounded T3 change feed to check whether an observation
can be placed in the thread's current registered checkout. It needs the
start of the run (or thread creation if there is no run), the item's
recorded update and coverage through the roster snapshot. A workspace
change, provider switch or pruned interval can leave an older observation
with an unknown checkout. The observation keeps its ID and timestamp.
The separate checkout digest comes from T3's current filesystem binding.

A resident shows the provider that T3 records now. After a transfer, each
earlier edit and tool result carries its own `provider` field. It names the
provider from T3's run record if the work belongs to that run's current root
node. It is `null` if T3 cannot show which provider did the work. A run that
restarted on another provider keeps its ID and can keep its provider thread, so
neither identifies the author of work from the replaced attempt. Without the
field, the current provider did the work. Checkpoints never carry it because
they do not identify a writer. T3 does not update a delegation when its thread
moves to another provider, so a delegated resident shows its own thread's
provider once that thread is read.
Work recorded by the parent then names the delegation's provider. T3 keeps run
records when it prunes events, so a worker that was stopped during the transfer
reaches the same result.

A native subagent's thread has no runs. Its work takes the provider from the
delegation on the parent thread, if that record names this thread as its child.
When another account resumes the subagent, T3 replaces the provider and start
time on the delegation. Work from before that start time is therefore `null`,
as is all such work when the parent cannot be read.

An upgrade that changes attribution rebuilds the saved rows and keeps the replay
boundary. If a thread cannot be read during the rebuild, its older row stays
with `null` in place of any provider it did not record.

The [transfer replay](test/evidence/providerTransferReplay.test.ts) checks provider
transfers against records from T3's own orchestrator.

The [host integration test](test/evidence/hostEditLineage.test.ts) checks that a
completed tool's edit remains attributable, missing ancestry stays unknown,
and the parent cannot read its child's item as its own. The roster carries
a scoped observation ID and file metadata. The patch stays in T3. A
checkpoint can include other writers' changes. A file outside the bound
workspace needs a separately authorized checkout.

A code query describes the selected saved bytes. To claim that an edit
survived in a particular symbol, match the edited range and file version
to the symbol's source digest or verify the intervening revisions. Keep
that conclusion separate from who ran the tool.

### Follow a symbol back to a delegated run

1. In the parent, call `discover-delegation` with `{"paths":["src/check.ts"]}`.
   Follow `next` as `cursor` until it is null, including on empty pages.
   Each page ranks matches within a window of 96 records. Inspect coverage.
   Try an unfiltered read if the display roster omitted the path or the edit
   belongs to a secondary checkout.
2. Call `expand-delegation` with `{"threadId":"…","read":"repositories","input":{}}`.
   The reply lists all authorized checkouts. Use the child’s IDs only in its own scope. Omit
   `repository` for its primary checkout. A provider’s temporary checkout
   grant cannot authorize another thread.
3. With the same thread, use `"read":"lineage"` and
   `"input":{"filePath":"src/check.ts","symbol":"check"}`. Inspect the owner,
   run, item and coverage. Follow `hunks[].symbolChanges[].symbolIds` into
   `symbols`. The worker verifies the exact saved lines at their recorded
   coordinates and checks changed columns against current declaration spans.
   A historical or repeated hunk, an unmapped deletion or missing checkout
   history can leave an edit without a current symbol. A checkpoint alone
   cannot identify a writer. When a file has many declarations, a named
   query can reach a symbol outside the first page. A named query needs
   complete coverage to disambiguate the name. If coverage is partial,
   omit `symbol` to inspect the saved hunk and any verified ranges. A
   range can belong to an enclosing function when a nested declaration
   has no separate symbol.
4. For an edit with a recorded run, call the `project-summary` tool with
   `{"threadId":"…","runId":"…","source":1}` for the run’s
   [conversation summary](README.md#conversation-summaries) and its original
   messages, if one was saved. This read never starts a model. The edit and
   the conversation are separate evidence about what happened and why.

T3 supplies up to 1,024 local delegation links within the same project,
up to 16 edges deep. It reports partial coverage when it reaches the depth
limit or omits links. [Discovery](src/delegation/discover.ts) checks up to
96 eligible links per window against the synchronized roster. An archived,
revoked or unrelated thread cannot be expanded. The
[hosted test](test/host/hostDelegation.test.ts) covers
a grandchild, a sibling repository, a stale edit and a refused reverse read.

[Conversation summaries](src/lcm/turnEvidence.ts) require the project’s
opt-in and a T3 host with `messageTurnItems` support. T3 selects user and
assistant items before pagination, so tool calls and reasoning do not count
against the 512-item limit. The summary reader checks each selected item's
text against the original message. It excludes progress between tool calls
and labels messages that no person typed as an agent’s.

### Interpreting native hook events

Clients deliver different events. The [event coverage table](../README-host-bundles.md#event-coverage)
lists what each one supplies, and the [hook adapters](src/core/providerHook.ts)
define the accepted fields. Check both before comparing two clients. The rows
below group those events by what they can establish.

| Event family | What to check in T3 |
| --- | --- |
| Session start and end | Inspect the thread, run and provider thread for recorded lifecycle and lineage. A completed run can trigger a summary if the project has them on. It does not prove the provider session ended. |
| Submitted prompt | A direct user message can request Scout or recall at turn start or steer. T3 revalidates the selected sources before delivery. There is no automatic injection on every prompt. |
| Tool activity | Match the turn item with its node, subagent and run. Open a pending request in its owning thread. If T3 recorded which nested subagent asked, and its delegations lead back to that thread, the request names it. Otherwise it names the owning thread’s own child. Only T3 can approve it. Tool labels alone do not establish ownership or completion. |
| Saved edit | [Scout](src/scout.ts) checks file-change items. Impact and caller queries use saved bytes from the authorized checkout. A tool name cannot prove a write. |
| Test run | Inspect recorded tool activity for observed execution. A candidate returned by the code engine only describes static relationships. It cannot establish a test result. |

The host can report an explicitly declined tool without running it. Such
records remain in T3 and are omitted from replay activity.

A parent can retain its delegation record after a child leaves the project.
The roster verifies child thread membership at the same collection revision,
including children on another page. It omits unverified delegations and
reports incomplete coverage when its lookup budget runs out. A native task
without a child thread remains visible. T3 still owns any pending request.

Use the explicit PR link for forge observations. The final workspace read
checks the local PR revision, which stays stable across ordinary messages.
On older hosts any change to the workspace revision invalidates the result.
Preserve each part's observation time, missing fields and truncation.
Verify both Git revisions independently before attributing a patch or check
to a particular change.
A branch name or a green check alone says nothing about unsaved edits.

### Check provider compaction coverage

The [canonical feed test](test/history/canonicalFeedCoverage.test.ts) replays
T3's recorded provider transcripts through T3's own adapters. It then
reads them through the project worker. CI runs it against the built plugin
and again against the installed package. No live provider is contacted. The
roster status must match the host's bounded latest-compaction read, and no provider
summary text may appear in derived records. The panel shows status only for its
own thread. The provider stays unconfirmed unless T3 can identify the originating
provider instance. The current host does not persist that identity on the item,
and a restart on a different provider can reuse the run ID. An unreadable thread
shows no compaction status until its next successful read.

| Provider | Recorded inputs | Roster result |
| --- | --- | --- |
| Claude Agent SDK | `claude_compact_after_peer_turn`, `claude_compact_after_resume_wake`, `claude_compact_after_peer_turn_no_echo` | Completed status and time. The no-echo replay runs `/compact` but records no compaction item, so the status stays blank and no gap is reported. |
| Kiro | `kiro_compaction` | Completed status and time. |
| OpenCode v2 | `opencode2_compaction` | Completed status and time. The summary stays in T3. |
| Pi | `pi_compaction` | A failed attempt, then a completed one. The roster shows the completion. Hosts that cap evidence identifiers at 512 characters fail the whole read for this thread, because its nested item IDs are longer. The thread is marked as incomplete while the rest of the project stays current. |
| Codex, Cursor, Fx, Muse, OpenCode v1, Antigravity, ACP registry | None | Not verified. See the next table. |

The remaining providers need a recording from the real client. A transcript
written by hand would only test T3's mapping. The second column describes the
T3 revision pinned in the [remotes workflow](../../.github/workflows/td-remote-t3-bazel.yml).

| Provider | What its T3 adapter does | Recording that would verify it |
| --- | --- | --- |
| Codex | Writes a compaction item for the app server's `contextCompaction` item. | A session that runs `/compact`, for the existing Codex replay harness. |
| Cursor | Writes no compaction item. `/compact` calls the SDK's `summarize`, and T3 records an ordinary run. The roster status stays blank and no gap is reported. | A session that runs `/compact`, expecting the blank status. Showing a status first needs a T3 change. |
| Fx | Uses the shared ACP adapter, which writes an item for `compaction_update`. We have not seen Fx send one. | A session long enough to compact. If Fx sends no update, the expected status is blank. |
| Muse | Writes an item for each `compaction` item Muse reports. | A session that runs `/compact`, including one Muse declines. |
| OpenCode v1 | Writes an item for the client's compaction part. The recorded v1 sessions contain none. | A v1 session that compacts, for the existing v1 replay harness. The v2 recording uses another adapter. |
| Antigravity | Uses the shared ACP adapter. We have not seen it send `compaction_update`. T3 has no replay harness for it. | A session long enough to compact, and a replay harness in T3. |
| ACP registry | Uses the shared ACP adapter. Copilot reports its own `session.compaction_complete` event instead. | One session per agent. A recording from one agent says nothing about another. |

Each case also archives, restores and deletes the replayed thread. An
archived or deleted thread leaves the derived roster. T3 can find the latest
status even when a thread has more than 100 compaction items. Conflicting statuses
at the latest timestamp or unavailable metadata leave a coverage gap. The release
requires T3's latest-compaction capability. T3's evidence
API has no redaction event, so TraceDecay cannot tell a redacted record
from any other edit. A record that changes during a read fails as stale.
Oversized records and history beyond the display budget are omitted with
a named coverage gap. Delegated
children that leave the project are covered by the
[roster membership check](#interpreting-native-hook-events).

### When the worker reads

The worker reads threads for the squad and delegation reads, and only until about
30 seconds after the last of them. With no reader it makes no evidence calls. An open
panel refreshes a changing thread at most every five seconds. The workers of all
projects take turns for each thread. A first scan also rests after each thread.

T3 trims its change events about once a day and then asks every project to
resynchronize. The worker keeps a saved row if T3's revision shows that neither the
thread nor its project changed since the last complete pass, if the thread's path
still leads to the same checkout, and if a delegated thread's parent did not change
since the row was read. It reads all other threads again, including those that are
new, unreadable, partly scanned or without a verified checkout. In case a change has
no event, the worker still reads every thread once a week. It also does so after a
project change, an upgrade of the row format, or when it has no usable checkpoint. A
kept row can name the checkout and provider of earlier work whose events T3 has
deleted since. A full read can no longer verify those. It also keeps the revision of
its own read, although a trim raises the revision that T3 reports.

A delegation query waits up to seven seconds for the threads it needs. Otherwise its
`roster` is `rebuilding` and it is not `complete`. The [models](test/model) cover a
resumed scan and the answers to readers.

### Unreadable threads

One thread that cannot be read does not hold back the others. The worker
publishes the readable threads and keeps the last known row for the failed one
with a named coverage gap. A thread that was never read appears without actors.
The checkpoint lists these threads and commits with the change cursor, so a
restart reads them again. Retries slow from 100 ms to one minute and publish
nothing until the thread can be read. When more than 64 threads fail, the worker
treats the source as unavailable and the project stays in `retrying`.

### Reproduce hosted worker reads

Run the [hosted evidence test](test/evidence/hostedEvidenceReads.test.ts) against
the pinned T3 host and the built remotes. Use the same test with
`T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE` and `TD_QUALIFY_SHA256` set to exercise
the verified package. The [build guide](README.md#build-and-check-a-development-release)
covers both setups. Set `TD_HOSTED_EVIDENCE_SIZE` to `short`, `long`, or `paged`.
The test writes synthetic events through T3, then reports evidence responses
and confirmed cache writes before the worker returns to `awaitChange`.
Response bytes are the UTF-8 size of the JSON values at the host API boundary.
Record bytes count the UTF-8 bodies returned by `readRecord` and `readRecords`. The test
records process CPU time and elapsed time through publication and the first
successful roster read. The test fails if the host leaves the record revision
out of any finished tool header. Set `TD_HOSTED_EVIDENCE_LEGACY=1` to suppress
the revisions before the worker sees them, which measures the reads a host
without them would need.

A message append can advance the thread revision while leaving finished
tools intact. The test also changes tool exit codes without changing their
record IDs, run IDs, or lengths. Older hosts return identical finished-tool
headers for different bodies. The project change page names the thread and event
type, without identifying the affected record. A coalesced invalidation
can cover more than one kind of change.

A revision-capable T3 host includes an opaque record revision in filtered
file and tool headers and their body chunks. The worker queries the headers
at the current thread revision. It reuses decoded history only for the same
authorized scope, checkout, item, run, and record revision. A changed record
or a header without a revision requires a fresh body read. The worker still
applies the same source budgets, recomputes ancestry, checkout attribution
and coverage, and verifies the workspace snapshot before publication.

At most eight threads retain decoded history per project worker. Every
retained item passed the same bounded history read needed for a cold start.
Removal, resync, or the end of a worker follow attempt discards the affected
memory. The durable collection still contains the derived roster and cursor.
T3 owns the source records.

## Keep external data reachable

Paired thread activity returns counts, revision and coverage. It cannot drain
a Remote Brain spool, replay an observation, transfer a fact or answer an
exact shared-history query. Keep the enrolled node and its writer available
for those workflows. A successful paired read is insufficient evidence for
deleting or disabling a standalone store.

Keep project and profile facts, feedback, tombstones, session sources and
summary references with their current writer until a reviewed export and
reopen test covers them. For independent local queries, see
[standalone operation](STANDALONE.md).
