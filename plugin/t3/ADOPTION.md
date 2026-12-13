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
tombstones, and ordered summary references. History, verdicts, search and
delivery receipts, and standalone data need a separate migration. Message
references remain unverified until the canonical owner resolves them.

## Convert an offline export from the prior T3 fork

Capture the complete `t3-project-adoption-v1` value returned by the prior host's
`withAdoptionSnapshot` as UTF-8 JSON. Keep the source quiescent. At capture, record
the exact artifact's SHA-256 and the six row counts (`facts`, `history`, `commands`,
`deliveries`, `views`, `summaries`) separately in the trusted operator path. The prior
wire carries neither a project revision nor a completeness or freshness stamp.
The source operator assigns a positive, increasing revision for the export and
verifies that it is still current before approval. Use the exact source and
target environment and project IDs, with the same project ID in both.

Run `convertForkAdoption(input, { source, target, revision, sha256, counts })`
from the [offline converter](src/adoption/fromFork.ts). Pass the exact captured
UTF-8 text without reformatting. The converter rejects inputs above 262,144 bytes,
digest or scope mismatches, missing rows or references detectable from the export,
and conflicting identities or revisions. The complete result must fit the clean
review and storage limits. The operator verifies provenance and currentness against
the source export process. The converter has no access to the source database or
canonical message bodies.

Review the returned `json` together with `loss` and the `review` receipt. The loss
report binds the captured SHA-256, counts the omitted history, mutation and search
receipts, delivery receipts, and thread views, and lists affected facts with
supersession links, verdicts, or user-source markers. The clean snapshot omits
fact labels, kind, origin, trust, retrieval counts, and timestamps. Retained
summaries keep their exact positions, scrub state, and ordered references. Their
statement citation groups, model metadata, creation time, and publication token
are omitted. The report identifies each summary omitted for a tool-item reference
or an omitted child and counts its tool-item, message, and child references. All
fact tombstones remain. The raw wire also omits standalone stores, including
learning and curation queues, assisted-run state, search indexes, and canonical
transcripts. Those stores cannot be measured from this artifact.

Keep the clean digest separately after the operator approves the artifact and its
losses. Conversion and review prepare the artifact for the authorized application
step below. For a source retraction, use `convertForkRetraction({ source, target,
previousRevision, revision })` with the previous source revision from the
operator's records and the source's newer retraction revision. Review and approve
that metadata-only artifact independently.

## Bind the task and apply the reviewed input

1. Use an isolated host. Release v3 declares the `project-adoption` collection
   and registers its storage schema on the server. It has no public import command,
   MCP tool, or automatic import job. A trusted operator task must supply the
   reviewed artifact and approval separately.
2. Run `applyAdoption(json, reviewedDigest)` inside the plugin's authorized task.
   Use the task's `FeatureServiceInvocation`, `FeatureProjectStorage`, and
   `FeatureProjectStorageWriter` provided by T3. The invocation must own the exact
   target environment and project. Project and thread task scopes are supported.
3. Keep the offline JSON and `readAdoption(target)` results inside the trusted
   operator path. Pass the approved digest separately. Use only receipts or
   metadata in durable task payloads, results, and logs.
4. After interruption, apply the same reviewed input again. An exact retry
   returns the original collection revision with `replayed: true`. A changed
   export, foreign record, or conflicting snapshot stops publication.

The host writes one record in an atomic collection commit. The JSON input and
serialized record each have a 65,536-byte limit. The record includes the digest
and storage envelope, which reduce the usable JSON budget. An oversized export
fails before publication. Apply the complete artifact in one call.

The adapter exports the task functions and collection. The operator-only input
path and release registration are integration steps. Keep this collection out
of recall, model context, client reads, and worker indexing.

## Record a retraction

For a source retraction, prepare a separate export with the original source and
target, the newer source revision, and `payload: { "type": "retraction" }`. Review
it and apply it with its own digest. A retraction replaces the snapshot with a
metadata-only record and permanently closes adoption for that target project.
An approved retraction can also close a target before any snapshot is imported.

Keep the source quiescent through review and import. Deliver a later retraction
as an explicit reviewed artifact. The offline adapter has no way to observe a
source change on its own. Retraction removes the snapshot from the logical
collection. Physical erasure from database pages, journals, and exported files
is outside this adapter.

## Run the clean host tests

Run the source-level tests from `plugin/t3` with Node 26 and the clean T3 checkout's
installed dependencies.

```sh
TMPDIR=/tmp T3_ROOT=/path/to/clean/t3code node --test test/cleanAdoption.test.mjs
```

The tests use synthetic exports and temporary SQLite databases. They cover
reopen, task revocation, concurrent publication, and stale host receipt replay.
They exercise the clean host's storage adapter directly.

## Run the historical fork rehearsal

The [prior compatibility suite](test/compatibility/prior/adoptionMigration.test.mjs)
tests the raw fork format against a different, disposable host. It uses the
prepared `t3code-tracedecay-282` checkout at
`f43faaadad01125a4b1466add2f7025c2d688ef9` with its local adoption exporter and
installed dependencies. See the [runner](test/compatibility/prior/run.sh) for
requirements.

```sh
PRIOR=../../../t3code-tracedecay-282
TMPDIR=/tmp sh test/compatibility/prior/run.sh "$PRIOR"
```

The historical fixture captures fork migration behavior, including facts,
history, command and delivery receipts, and ordered summary ranges. It uses the
fork's `withAdoptionSnapshot` for fresh export and readback. The clean adapter
takes the normalized offline format described above.
