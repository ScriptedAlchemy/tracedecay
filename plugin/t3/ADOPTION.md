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
[synthetic example](test/cleanAdoption.test.mjs). This format covers current facts,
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

Run `convertForkAdoption(input, { source, target, revision, sha256, counts })`
from the [offline converter](src/adoption/fromFork.ts). Pass the exact captured
UTF-8 text without reformatting. The converter rejects inputs above 262,144 bytes,
digest or scope mismatches, missing rows or references detectable from the export,
and conflicting identities or revisions. The complete result must fit the clean
review and storage limits. The operator verifies provenance and currentness against
the source export process. The converter has no access to the source database or
canonical message bodies.

Review the returned `json` together with `loss` and the `review` receipt. Check
the raw digest and six counts in the receipt against the source operator's
capture. Check supersession links, verdicts, ordered source markers, and the
history rows against the export. History retains revisions, feedback,
references, and the surviving content and rationale. Forgotten facts retain
their tombstones and scrubbed history. Summaries retain their exact positions,
scrub state, ordered sources, UTF-16 ranges, and statement citation groups.

The loss report counts omitted mutation and search receipts, delivery receipts,
and thread views. The snapshot also omits the current fact labels, kind, origin,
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

Use a T3 source checkout with installed dependencies and the matching
TraceDecay plugin dependencies prepared. Use a disposable T3 base directory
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

The authenticated command submits only the invocation ID to the admitted
thread. T3 schedules the maintenance task and supplies its invocation and
project storage. Wait for the completed receipt. An applied receipt reports
the collection revision and whether storage replayed the approved artifact.
Task refusals return a bounded reason and a nonzero exit code. After an
interruption, restart with a new invocation ID and the same separately
approved input. Replaying a completed import returns its original collection
revision.

For metadata inspection, start with `TD_ADOPTION_ACTION=inspect` and a fresh
invocation ID. To verify an imported summary against that thread's canonical
evidence, use `TD_ADOPTION_ACTION=verify-lineage` and set
`TD_ADOPTION_SUMMARY_ID` in the host process. Inspection reports the stored
type, source revision, digest, and collection revision. Lineage verification
reports a digest, source revision, and count of verified references. It verifies
supported finalized messages and finalized command items whose canonical text
matches the fork digest. A missing, modified, scrubbed, partial, rolled-back or
unsupported source refuses the complete lineage request. Other tool item
references remain in the reviewed snapshot for reconciliation. Omit the artifact
path and approval variables for both actions. Stop the maintenance host and
artifact server when the operation is complete.

Run `node plugin/t3/src/adoption/operatorCommand.ts review <file>` to produce the
review receipt locally. Save its digest independently after reviewing the
export and any conversion loss report. Commands and receipts carry metadata.
The reviewed snapshot lives in T3's dedicated project collection.
[Maintenance feature](src/adoption/operator.ts)

The host writes one record in an atomic collection commit. The JSON input and
serialized record each have a 65,536-byte limit. The record includes the digest
and storage envelope, which reduce the usable JSON budget. An oversized export
fails before publication. Apply the complete artifact in one call.

The ordinary TraceDecay release keeps the collection out of recall, model
context, client reads, and worker indexing.

## Record a retraction

For a converted fork snapshot, use the retraction converter above. For an export
prepared directly in the clean format, use the original source and target, the
newer source revision, and `payload: { "type": "retraction" }`. Review it and apply
it with its own digest. A retraction replaces the snapshot with a metadata-only
record and permanently closes adoption for that target project. A direct
retraction without a previous revision can also close an empty target.

Keep the source quiescent through review and import. Deliver a later retraction
as an explicit reviewed artifact. The offline adapter has no way to observe a
source change on its own. Retraction removes the snapshot from the logical
collection. Physical erasure from database pages, journals, and exported files
is outside this adapter.

## Run the clean host tests

Run the source-level tests from `plugin/t3` with Node 26 and the clean T3 checkout's
installed dependencies.

```sh
TMPDIR=/tmp T3_ROOT=/path/to/clean/t3code node --test test/cleanAdoption.test.mjs test/adoptionOperator.test.mjs
```

The tests use synthetic exports and temporary SQLite databases. They cover
reopen, task revocation, concurrent publication, and stale host receipt replay.
The maintenance tests exercise T3’s feature runtime, command admission,
outbox, task worker, storage, subscriptions, and canonical evidence services.
They reopen the same temporary SQLite database between runs.

## Run the historical fork rehearsal

The [prior compatibility suite](test/compatibility/prior/adoptionMigration.test.mjs)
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
It also runs the current converter against that artifact. The clean operator
tests cover approval, task revocation, concurrent publication, restart, lineage
verification, and retraction against separate synthetic profiles.
