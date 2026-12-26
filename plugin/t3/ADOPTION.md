# Adopt a reviewed project export on a clean T3 host

Use the explicit adoption adapter with a trusted offline export and an authorized
task on an isolated clean host. The adapter stores one project snapshot for
operator inspection and reconciliation. T3 continues to own canonical messages
and source verification. [Adoption adapter](src/adoption/store.ts)

## Prepare and review the export

- Prepare JSON in the `tracedecay-project-adoption-v1` format. Include `source` and
  `target` objects, each with `environmentId` and `projectId`. Preserve the project
  ID across environments. Use the source's positive integer `revision` for the
  complete export. Verify its provenance and completeness before review.
- Set `payload.type` to `snapshot` and include `counts`, `facts`, and `summaries`.
  The two counts must match the arrays. Preserve original fact IDs and revisions.
  A saved fact carries its content and message references. A forgotten fact
  carries only its ID, revision, and status.
- Preserve original summary IDs, thread IDs, positions, and scrub state. List
  child summaries before their parents and keep each summary's source array in
  its original order. Each child reference must resolve in the same thread.
  Preserve message, run, thread, and project IDs, source digests, and any original
  UTF-16 ranges. Send references without transcript text or generated prose.
- Run `reviewAdoption(json)`. Compare the source, target, revision, and record
  counts with the export you reviewed. Keep the returned digest separately in
  the operator's approval. The digest binds the decoded JSON including the
  ordered arrays. The export and the digest both need trusted provenance.

See the [export schema](src/adoption/schema.ts) and the
[synthetic example](test/adoption/cleanAdoption.test.ts). This format covers current facts,
tombstones, and ordered summary references. Converted fork exports also carry
reconciliation records for fact history, feedback, verdicts, supersession, and
summary citations. The clean host verifies message and tool references against
its canonical records.

## Convert an offline export from the prior T3 fork

Capture the complete `t3-project-adoption-v1` value returned by the prior host's
`withAdoptionSnapshot` as UTF-8 JSON. Keep the source quiescent. At capture, record
the exact artifact's SHA-256 and the six row counts (`facts`, `history`, `commands`,
`deliveries`, `views`, `summaries`) separately in the trusted operator path. The prior
wire carries neither a project revision nor a completeness or freshness stamp.
The source operator assigns a positive, increasing revision for the export and
verifies that it is still current before approval. Use distinct environments and
preserve the original project ID in both. Canonical evidence needs the original
thread, message, and tool item IDs in the target. The adoption adapter imports
references, so a missing or changed canonical record blocks lineage verification.

Use the [offline converter](src/adoption/fromFork.ts) on the exact captured
UTF-8 text. Feed the trusted T3 receipt on stdin and choose a new private directory.

```sh
node plugin/t3/src/adoption/operatorCommand.ts convert project.json review < trusted-receipt.json
```

Only the review receipt goes to stdout. The new directory contains
`adoption.json` and a private `reconciliation.json` with the loss report and
mutation receipts. Discard partial output if the command fails. Reviewers
using the Effect API can call `convertForkAdoption(input, receipt)` directly.
The converter rejects captures or converted artifacts above 64 MiB,
digest or scope mismatches, missing rows or references detectable from the export,
and conflicting identities or revisions. A fact with all its history, or a single summary, must fit in 40,000 UTF-8 bytes.
A snapshot can reference at most 1,024 threads. The operator verifies provenance and currentness against
the source export process. The converter has no access to the source database or
canonical message bodies.

The converter returns `competing-revision` for the following conflicts.

- Two content rows were recorded for the same fact revision.
- A history row's content digest does not match its content.
- A saved fact's current content or sources differ from its latest recorded
  revision.
- A summary uses an ID derived from another captured summary with different sources.

The converter cannot merge these conflicts. Stop writes, reconcile the source,
and capture it again.

Review the returned `json` together with `loss` and the `review` receipt. Check
the raw digest and six counts in the receipt against the source operator's
capture. Check supersession links, verdicts, ordered source markers, and the
history rows against the export. History retains revisions, feedback,
references, and the surviving content and rationale. Forgotten facts retain
their tombstones and scrubbed history. Summaries retain their exact positions,
scrub state, ordered sources, UTF-16 ranges, and statement citation groups.

Use `mutationReceipts` from the conversion result for offline reconciliation.
Each entry pairs the original command ID with its fact ID and request digest
in source order. The converter checks the command IDs, fact references, and
digest format. Compare the entries against the trusted capture, including
the commands that created and forgot a fact.

The stored snapshot binds the complete capture through `fork.sourceSha256`
and the six row counts. It omits the receipt rows. The installed v8 reader
rejects a snapshot with a `fork.receipts` field. To check a receipt again,
verify the source digest and rerun the converter on the original capture.
Keep the prior store authoritative for command replay. The clean host cannot
recognize a retried legacy command or reconstruct its original result. Do not
reissue those commands on the clean host.

To route a command retried after cutover, run
`resolveForkCommand(input, attestation, approvedDigest, { commandId, requestDigest })`
with the original capture, the same attestation, and the approved clean digest. It
reconverts the capture and refuses `snapshot-changed` unless it reproduces that
digest. A captured mutation returns `owner: 'predecessor'` with its fact ID, the
fact's status, and `request: 'same'` or `'conflict'` for a different request under
the same command ID. A captured search returns `owner: 'predecessor'` with
`kind: 'search'`. Replay or refuse these on the prior store only. `not-captured`
means only that the capture lacks the command. A command that reached the prior
store after capture also reads this way, so check the source's currentness before
you treat it as new. A retraction of the clean snapshot leaves these commands with
the prior store.

The prior host's forget clears a fact's history text, sources, and rationale but
keeps each row's content digest, which fingerprints the erased text. The converter
sets those digests to `null` and counts them in `loss.scrubbedContentDigests`.
Review and apply refuse a clean export that carries a content digest on any
history row of a forgotten fact. A record stored by an earlier converter still
opens, and the adopted readers withhold those digests. Replaying that earlier
artifact returns `invalid-export`. Releases built before this check still
display them. The prior store and its command receipts keep them until the
source operator erases them there.

Review these fields in `loss` before approval.

- `summaryIdentities` counts the ID forms. Current IDs match the prior host's
  versioned digest of the thread and sources. Legacy IDs match its earlier
  digest for message-only summaries. Opaque IDs match neither. The snapshot
  keeps all original IDs.
- `summaryAliases` lists pairs of IDs for the same ordered sources when one
  matches a derived ID. Both summaries remain separate.
- `divergentReferences` lists messages and tool items cited with more than one
  digest. At most one digest can match the current canonical record.
- `scrubbedContentDigests` counts the forgotten facts' history digests the
  converter removed.

The loss report counts omitted mutation, search, and delivery receipts and
thread views. Search receipts are short-lived paging state that the prior host
expires by age. The snapshot also omits the current fact labels, kind, origin,
trust, retrieval counts, timestamps, and history actor details beyond kind.
Summary prose, model metadata, creation time, and publication tokens are
excluded. The capture lacks standalone learning and curation queues, assisted-run
state, search indexes, and canonical transcripts. Keep those source stores
authoritative until the callers and remaining data have an approved cutover.

Keep the clean digest separately after the operator approves the artifact and its
losses. Conversion and review prepare the artifact for the authorized application
step below. For a source retraction, use `convertForkRetraction({ source, target,
previousRevision, revision })` with the previous source revision from the
operator's records and the source's newer retraction revision. Review and approve
that metadata-only artifact independently. The stored snapshot must match the
approved previous source revision.

## Run adoption on a disposable host

Use a T3 checkout that admits format 29 feature releases with evidence v3,
thread reads, domains, tasks and project storage. Prepare the TraceDecay
plugin dependencies against that same checkout. Setting `T3_ROOT` alone
does not change existing SDK links. Use a disposable T3 base directory
with the intended environment ID, a registered target project, and an existing
thread in that project. To verify lineage, use the thread that owns the cited
messages. Keep external networking and provider credentials out of the host.

From the TraceDecay repository root, build the maintenance remote into an
empty scratch directory. It reads the operator's file at activation. The
build takes only the output directory.

```sh
adoption_work=$(mktemp -d)
node plugin/t3/src/adoption/operatorBuild.ts "$adoption_work"
python3 -m http.server 17691 --bind 127.0.0.1 --directory "$adoption_work/adoption-node"
```

In the shell used to start the disposable host, set the exact canonical IDs
and generate a fresh invocation ID. Use a private read-only copy of the
reviewed JSON. Supply its path and the independently approved digest in the
host process environment.

```sh
export TD_ADOPTION_TARGET='{"environmentId":"…","projectId":"…","threadId":"…"}'
export TD_ADOPTION_RUN=$(node --input-type=module -e 'import {randomUUID} from "node:crypto"; console.log(randomUUID())')
export TD_ADOPTION_ACTION=apply
export TD_ADOPTION_ARTIFACT=/operator-input/reviewed-adoption.json
export TD_ADOPTION_APPROVAL_SHA256='<independently approved digest>'
export T3CODE_FEATURE_PLUGINS=$(node plugin/t3/src/adoption/operatorCommand.ts selection http://127.0.0.1:17691/mf-manifest.json)
T3CODE_TELEMETRY_ENABLED=false T3CODE_TAILSCALE_SERVE=false \
  node "$T3_ROOT/apps/server/src/bin.ts" serve --mode desktop \
  --base-dir "$adoption_base" --host 127.0.0.1 --port 17692
```

Set `adoption_base` to the dedicated base directory and `T3_ROOT` to the
compatible T3 checkout. The maintenance and ordinary TraceDecay releases use
the same plugin ID and project collection. Select the maintenance release by
itself.

From a second trusted terminal with the same `T3_ROOT`, `adoption_base`,
`TD_ADOPTION_TARGET` and `TD_ADOPTION_RUN`, issue a short-lived local session and
pass the bearer token directly to the command over stdin.

```sh
node "$T3_ROOT/apps/server/src/bin.ts" auth session issue --base-dir "$adoption_base" \
  --token-only --scope orchestration:read --scope orchestration:operate \
  --label adoption-maintenance --ttl '5 minutes' | \
  node plugin/t3/src/adoption/operatorCommand.ts run http://127.0.0.1:17692
```

The client obtains an RPC ticket on loopback and checks the
maintenance release, generation, command and status operation in T3’s catalog.
The command payload contains only the invocation ID. T3’s queued receipt
confirms admission. The client then reads `adoption-status` in the same
thread, checking the invocation and command IDs against that activation.
It polls only while the outcome is pending. The status contains metadata
and excludes the artifact, message text and model selection.

Wait for the final outcome. An applied result reports the collection revision
and whether storage replayed the approved artifact. A refusal returns a bounded
reason and a nonzero exit code. A disconnect or the 45-second RPC timeout
leaves the outcome uncertain. The client never resubmits automatically.
Stop the old host, inspect the collection with a fresh invocation ID, and
compare the stored digest and revision with the approval before deciding
whether to run again. Use a fresh invocation ID for each activation.
Replaying a completed import returns the current collection revision while
the approved snapshot remains stored. Handoff advances the collection by one revision.

For metadata inspection, start with `TD_ADOPTION_ACTION=inspect` and a fresh
invocation ID. To verify an imported summary against that thread's canonical
evidence, use `TD_ADOPTION_ACTION=verify-lineage` and set
`TD_ADOPTION_SUMMARY_ID` in the host process. Inspection reports the stored
type, source revision, digest, and collection revision. Lineage verification
reports a digest, source revision, and count of verified references. It verifies
supported finalized messages and finalized command items whose canonical text
matches the fork digest. A missing, modified, scrubbed, partial, rolled-back or
unsupported source refuses the complete lineage request. T3 retains some
undelivered user input in its projections. A queued run or a cancellation
before the run started cannot establish a delivered user message. Workflow
scripts, idle compaction messages, guest messages whose attribution is
absent from the historical digest, and commands marked as unexecuted or
deferred also fail verification. Other tool item references remain in the
reviewed snapshot for reconciliation. Omit the artifact path and approval
variables for both actions. Stop the maintenance host and
artifact server when the operation is complete.

Run `node plugin/t3/src/adoption/operatorCommand.ts review <file>` to produce the
review receipt locally. Save its digest independently after reviewing the
export and any conversion loss report. Commands and receipts carry metadata.
The reviewed snapshot lives in T3's dedicated project collection.
[Maintenance feature](src/adoption/operator.ts)

Apply the complete artifact in one call. Use the v2 maintenance remote and
ordinary companion v42 or later for large snapshots. Small records retain
their original representation. Large snapshots use compressed parts in the
same collection. Every commit respects the host's record and transaction
limits. Ordinary readers see nothing until the complete snapshot verifies
and a separate handoff commits.

After an interrupted import, repeat the same approved artifact in a fresh
maintenance invocation. Only an identical prefix can resume. A partial
snapshot is invisible to ordinary reads and appears empty to inspection.
A separately approved retraction clears the parts and retains a tombstone.
Keep the prior store authoritative until verification succeeds.

The ordinary TraceDecay release exposes the snapshot to clients through
adoption-specific reads after the reviewed handoff below.

## Hand the snapshot to the ordinary release

A handoff binds one stored snapshot to the ordinary release's read operations.
It never copies records into the ordinary decision or summary collections, and
the ordinary release has no command that writes the adoption collection.

Draft the handoff from the reviewed snapshot artifact, then review it separately.

```sh
node plugin/t3/src/adoption/operatorCommand.ts prepare-handoff /operator-input/reviewed-adoption.json > handoff.json
node plugin/t3/src/adoption/operatorCommand.ts review-handoff handoff.json
```

The handoff names the target, the snapshot digest and source revision, and an
identity mapping for the project and every thread the snapshot cites. Only
preserved identities are supported. A renamed, missing, or extra project or
thread refuses as `unsupported-mapping`. A handoff for a different digest or
revision, or one applied before its snapshot, refuses as `stale-handoff`. Check
that `preserved` is `true`, that the identity counts match the export, and that
each cited thread already exists in the target project. Keep the handoff digest
separately in the operator's approval.

If the snapshot cites threads, set `TD_ADOPTION_TARGET` to one of those
threads. An unrelated thread in the same project returns
`unadmitted-destination`. For a snapshot without thread references, use any
active thread of the target project.

The task checks the invoking thread and project against T3's canonical
workspace. An archived destination or a change in the observed workspace
revision before the write returns `stale-destination`. A deleted or mismatched
destination returns `missing-destination` if the task runs. T3 can reject the
scope or stop the task earlier. A replay checks the destination again.

Keep the project quiescent during handoff. The workspace check and the
collection commit are separate operations. The task cannot inspect sibling
threads. Check each remaining destination independently before approval.

Select the maintenance release by itself and run it with
`TD_ADOPTION_ACTION=handoff`, `TD_ADOPTION_ARTIFACT` set to the reviewed handoff
file, and `TD_ADOPTION_APPROVAL_SHA256` set to its approved digest. The command
and receipt flow is the same as for apply. A completed handoff reports
`handed-off` at the next collection revision. Replaying it returns that same
revision. A second,
different handoff or a competing snapshot refuses as `conflict`. Inspection then
also reports `handoffDigest`. A handoff task interrupted before it commits leaves
nothing visible. If completion is uncertain, inspect the stored binding
before retrying with a new invocation ID.

Then stop the maintenance host and unset `T3CODE_FEATURE_PLUGINS` and the
`TD_ADOPTION_*` variables before restarting with the installed ordinary
release. A configured selection takes precedence over installed artifacts.
Both releases use the plugin ID `tracedecay/workspace`, so only one of them
can be selected at a time. The ordinary release exposes two
thread-scoped client read operations.
[Adopted readers](src/adoption/read.ts)

- `adopted-decisions` lists every adopted fact with its original ID and
  revision. Saved facts carry their content and message references. Forgotten
  facts carry only their tombstone. Converted fork snapshots add supersession
  links, verdicts, and the scrubbed history rows, including set and cleared
  feedback.
- `adopted-summaries` lists summaries owned by the calling thread in source
  order with ordered references and citation groups. `{ "summaryId": … }`
  verifies one of them against that thread's canonical evidence, as
  `verify-lineage` does. Another thread's summary reads as `not-found`.

In the command palette, enter `adopted: <query>` from the thread that owns
the citations. The search lists matching IDs and revisions for saved decisions
whose canonical evidence still verifies. Opening a result repeats that
verification against the reviewed snapshot digest.

Pages hold at most 64 entries and about 48 KB. To continue, pass `offset` from
`next` and the page's `adoption.digest`. A changed snapshot reads `stale`. Before
a handoff or in a project without its own reviewed snapshot, both operations
return `unavailable`. T3 can reject an invalid scope, missing read grant or
stale release generation before the operation runs. Losing access or the
active release during verification hides the listed snapshot. After a
reviewed retraction both operations return `retracted` with
its source revision, collection revision, and digest. A missing, moved,
changed, or redacted canonical source refuses verification as
`evidence-unavailable` without hiding the record.

### Explicitly recall one adopted decision

In the thread that owns every cited message, send
`tracedecay recall-adopted <factId>` as a direct web or mobile user message.
The adopted-history panel shows this command for saved, current records with
message references in the selected thread. The command uses the ordinary T3
context delivery and receipt path. It leaves the project collection unchanged.
A recall sent from a selected context record must also match the reviewed
snapshot and handoff digests, collection revision and fact revision. A fresh
read verifies its citations at the current thread revision.

Delivery requires the reviewed handoff, a saved fact without a successor, and
current canonical message digests. The reader checks run state and source
redaction, then rechecks the adoption collection and thread revision. T3 repeats
that validation before sending and fences accepted or uncertain prior deliveries.
Retractions, tombstones, changed sources, other-thread sources, and commands
authored by agents or automation contribute no context. Facts without message
evidence and facts too large to fit with their complete provenance remain
available in the inspection panel. The context labels the fact as imported
historical data. Verification establishes the citations. The operator still
needs to assess correctness.

Existing path-based recall, search ranking and automatic context do not consume
adopted facts. Their exports do not contain the file citations, timestamps and
ranking metadata those callers require.

## Record a retraction

For a converted fork snapshot, pass the retraction binding above on stdin to
`node plugin/t3/src/adoption/operatorCommand.ts convert-retraction new-directory`.
Review the resulting `adoption.json` independently. For an export
prepared directly in the clean format, use the original source and target, the
newer source revision, and `payload: { "type": "retraction" }`. Review it and apply
it with its own digest. A retraction replaces the snapshot with a metadata-only
record and permanently closes adoption for that target project. It also removes
a handoff, so ordinary reads return `retracted`. A direct retraction without a
previous revision can also close an empty target.

Keep the source quiescent through review and import. Deliver a later retraction
as an explicit reviewed artifact. The offline adapter has no way to observe a
source change on its own. Retraction removes the snapshot from the logical
collection. Physical erasure from database pages, journals, and exported files
is outside this adapter. In a local rehearsal, no logical table held the adopted
text after retraction. Freed SQLite pages still held it. The host commit ledger
keeps the approved snapshot digest as a mutation ID.

## Roll back the plugin on the same host

Keep the T3 host and its database together. Stop the maintenance release before
you select an ordinary release. If you select `tracedecay-v7`, both adopted
operations return `incompatible`. Leave the collection in place. Do not repeat
the import or turn on a second writer.

To restore access, select the compatible release that declares both adopted
operations. Read the same project and thread again. Check the snapshot digest,
handoff digest, and collection revision against the approved receipts. Verify
the cited summaries against the canonical thread. If you applied a retraction,
expect only its metadata from both operations. A plugin rollback cannot undo
that retraction.

Check the host migration history separately. Compare migration names as
well as numbers against the target T3 build. The current host records
`134_SupersededRunAttemptIndex`, `153_CleanMessageSearchIndex`,
`154_WorkflowRunResultPreviews` and `158_RefreshLinkLabelSearchText`.
Older federation builds used `134_FeaturePluginState`,
`153_FeatureProviderDispatches` and `154_RefreshLinkLabelSearchText`.
These receipts describe different operations at the same IDs.

Only T3 can reconcile a recognized history. If it rejects the database, use
the build that wrote it or a compatible successor. For a divergent history,
export on the matching host and review the export for a separate clean
destination. Never edit migration receipts or point a clean host at the
original user database to test compatibility.

## Run the clean host tests

Run the source-level tests from the repository root with Node 26 and the clean T3 checkout's
installed dependencies.

```sh
export T3_ROOT=/path/to/clean/t3code
pnpm exec rstest run --root plugin/t3 --pool.maxWorkers 1 --include 'test/adoption/adopt*.test.ts' --include test/adoption/cleanAdoption.test.ts
```

The tests use synthetic exports and temporary SQLite databases. They cover
reopen, task revocation, concurrent publication, and stale host receipt replay.
The maintenance tests exercise T3’s feature runtime, command admission,
outbox, task worker, storage, scoped status reads and canonical evidence services.
They reopen the same temporary SQLite database between runs. The handoff tests
then select the ordinary read operations by themselves on that database and cover
mapping refusal, interruption, replay, collision, scope, redaction, and
retraction. [Shared host fixture](test/adoptionHost.mjs)

For the installed reader test, use a matching packaged distribution and the
trusted SHA-256 of its companion manifest. Leave `T3CODE_FEATURE_PLUGINS`
unset. Run from the same prepared checkout and an isolated temporary home.

```sh
export T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE=/path/to/distribution/plugin-artifacts
export TD_QUALIFY_SHA256='<trusted companion manifest SHA-256>'
pnpm exec rstest run --root plugin/t3 test/adoption/installedAdoption.test.ts
```

The [installed reader](test/adoptionInstalled.mjs) starts a fresh host for each
phase and reopens the maintenance fixture’s database before handoff, after
handoff and after retraction. It also sends `tracedecay recall-adopted` through
T3's delivery path and checks the text the provider would receive. This exercises the installed ordinary remote
against synthetic data. Keep the original store authoritative until a separate
existing-user rehearsal verifies the source export, destination and callers.

The [conversion tests](test/adoption/adoptionConversion.test.ts) cover the prior host's
multi-revision history and both summary ID forms. They check the refusal of
competing revisions, the divergent-reference report, and receipt validation.
They verify the source digest after reopen and replay, refuse a competing
snapshot, and confirm that a retraction removes the source binding.

## Run the historical fork rehearsal

The [prior compatibility suite](test/compatibility/prior/adoptionMigration.test.ts)
tests the raw fork format against a different, disposable host. It uses the
prepared `t3code-tracedecay-282` checkout at
`f43faaadad01125a4b1466add2f7025c2d688ef9` with its local adoption exporter and
installed dependencies. The [runner](test/compatibility/prior/run.sh) stages
TraceDecay source at `254e8b8243c273a4e1c9fbd6eff43453935e482f` and checks every
file in the pinned `tracedecay-v2` artifact inventory before running the fork
caller baselines.

```sh
PRIOR=../../../t3code-tracedecay-282
V2_ARTIFACTS=/path/to/pinned/v2/plugin-artifacts
TMPDIR=/tmp sh test/compatibility/prior/run.sh "$PRIOR" "$V2_ARTIFACTS"
```

The historical fixture captures fork migration behavior, including facts,
history, command and delivery receipts, and ordered message and tool ranges. It
uses the fork's `withAdoptionSnapshot` to export from a synthetic SQLite profile.
It also runs the current converter against that artifact. It checks that the
converter withholds the forgotten fact's content digest, that every captured
command resolves to the prior store, and that export and conversion leave the
fork rows unchanged. The clean operator tests cover approval, task revocation,
concurrent publication, restart, lineage verification, and retraction against
separate synthetic profiles.
