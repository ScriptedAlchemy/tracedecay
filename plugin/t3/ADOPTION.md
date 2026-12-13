# Rehearse a project import from the prior T3 fork

This compatibility test copies a synthetic project into a disposable `adoption` collection. The fork owns the SQLite database, knowledge, summaries, and receipts. The active plugin never registers the collection or loads the [import adapter](test/compatibility/prior/adoption/store.ts).

**Use only the disposable fixture.** Forgetting a fact in the fork blocks readback of a stale snapshot but leaves the old bytes in the copy. Never point the rehearsal at a live profile.

## Run the compatibility tests

Use Node 26 and the dashboard's TypeScript installation. [Build the plugin with `--engine`](README.md#inspect-a-worktree-and-save-a-decision) against the clean host first.

The tests require the prepared `t3code-tracedecay-282` checkout at `f43faaadad01125a4b1466add2f7025c2d688ef9` with its local rehearsal changes and installed dependencies. The commit alone lacks the adoption exporter. Run these commands from `plugin/t3`. Adjust `PRIOR` if the checkout lives elsewhere.

```sh
PRIOR=../../../t3code-tracedecay-282
TMPDIR=/tmp sh test/compatibility/prior/run.sh "$PRIOR"
```

The [runner](test/compatibility/prior/run.sh) checks the fork revision and exporter. It creates a temporary mirror, resolves dependencies against the fork, and sets `T3_ROOT` for host imports. It typechecks the adapter and runs the adoption, memory, recall, summary, and recovery tests. The runner removes the mirror on exit. The active plugin keeps its clean host links.

The default `node --test test/*.test.mjs` command covers portable policies and generic host behavior. Set `T3_ROOT` to the clean checkout for the host tests. The prior fork supplies `ProjectKnowledge`, `ConversationSummaries`, and the old request schemas only to the compatibility tests.

## Inspect the import

The [migration test](test/compatibility/prior/adoptionMigration.test.mjs) creates a fork database at migration 69, records a fact, and upgrades through migration 159. It writes edits, feedback, a replacement, a forget, receipts, ordered summary ranges, and a rollup. The test uses the fork's policy fixtures for ranking and source expansion. It then runs the remaining migrations and opens new connections for import and restart checks.

The fixture binds `adoptionCollection` through T3 project storage for `tracedecay/workspace`. The fork's `withAdoptionSnapshot` checks the project task and obtains the environment and project from the host. It opens one transaction for the fresh export and collection operation, then checks the task again before commit.

1. Run `withAdoptionSnapshot(reviewAdoption)`. Inspect the returned environment, project, row counts, commit size and SHA-256 digest. This step writes nothing.
2. After review, run `withAdoptionSnapshot(snapshot => adoptProject(snapshot, reviewedDigest))`. Supply the saved digest. A changed export fails with `review-changed`.
3. Reopen the database. Run `withAdoptionSnapshot(readAdoption)`. The result is the verified snapshot or `null` for an empty collection. A different current export fails with `different-snapshot`. Keep stale copies out of recall.

The host exporter checks every migration ID and name against the paired manifest. A gap, a pilot ledger, an unknown migration or a pending upgrade blocks export. Only T3 runs migrations. The test adapter accepts the host's in-memory export. It has no database path or private server imports. A digest detects changes to a reviewed export. The task and host supply its authority.

## Record ownership

| Data | What survives the copy |
| --- | --- |
| Facts and history | Original IDs, revisions, distinct competing facts, supersession links, verdicts, trust, retrieval counts, actor, sequence, feedback and curation records. A baseline can start above revision one. Forgotten facts keep their tombstones. |
| Command, search and delivery receipts | Original command IDs, request digests, search ranking and positions, per-thread views, and deliveries keyed by both attempt and message. Delivery text is omitted. T3 alone executes commands, expires cursors and delivers context. |
| Summary lineage | Summary ID, position, model, publication token when present, ordered sources, UTF-16 ranges, digests, citations and scrub state. T3 retains generated prose and source bodies. |
| Source authority | Resolve message references through T3 `ProjectKnowledge.readSource` and summary references through `ConversationSummaries.expand`. A missing child can survive as an unavailable external reference. An edit, removal or inaccessible source cannot be repaired from this copy. |
| Other stores | TraceDecay standalone facts, assertions, feedback, payload purges and retrieval anchor aliases stay with their existing owner. Standalone summary nodes, ordered sources and generation visibility stay in the session store. Panel decisions, caches, indexes, scheduling and learning queues are outside this import. |

The key is the host environment and project. Never infer an alias from a checkout path, identical files, branch name, matching text or a provider's native thread ID. Cross-project references and ambiguous citation keys block import.

## Retry and size limits

A single host commit at revision zero writes the manifest and all parts. Each record must fit in 65,536 bytes. The commit allows 64 changes and 262,144 bytes including its envelope. An oversized import fails before publication. Do not split the export manually.

After interruption, repeat the reviewed call. A rollback leaves the collection empty. A lost response after commit returns the original revision with `replayed: true` on retry. A different snapshot, occupied collection or corrupt readback stops the operation. No call clears or overwrites the first import.

The proof ends at verified project storage. It does not migrate standalone memory, route existing clients to the copy, replace the fork writer or establish support for historical pilot upgrades.
