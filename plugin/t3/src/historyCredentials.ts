import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import * as Data from 'effect/Data';
import * as Effect from 'effect/Effect';
import * as Schedule from 'effect/Schedule';
import * as Schema from 'effect/Schema';
import { inspectCredentials, redactCredentials, type CredentialKind } from './core/credentials.ts';
import { Decision } from './core/impact.ts';
import { historySql as sql, landProject, openHistoryFile, removalTable, requireStandaloneHistory, signalInvalidation, type HistoryFile } from './historyFile.ts';
import { liveBody, redactBody } from './historyImport.ts';
import { ConversationError, conversationDigest } from './lcm/standaloneConversation.ts';
import { retracted } from './standaloneDecisions.ts';

/** Scanning is the default. `remove` must repeat the `scan` value just reported. */
export const storedCredentialsRequest = Schema.Union([
  Schema.Struct({ operation: Schema.optionalKey(Schema.Literal('scan')) }),
  Schema.Struct({ operation: Schema.Literal('remove'), scan: conversationDigest }),
]);
const decodeRequest = Schema.decodeUnknownEffect(Schema.fromJsonString(storedCredentialsRequest), { onExcessProperty: 'error' });
const decodeDecision = Schema.decodeUnknownEffect(Schema.fromJsonString(Decision), { onExcessProperty: 'error' });
const isNote = Schema.is(Decision.fields.note);

export class CredentialRemovalError extends Data.TaggedError('CredentialRemovalError')<{
  readonly reason: ConversationError['reason'];
  readonly diagnostic: { readonly recovery: string };
}> {}
const refuse = (reason: ConversationError['reason'], recovery: string) =>
  new CredentialRemovalError({ reason, diagnostic: { recovery } });

const notScanned = [
  'Secrets with no recognizable shape or label.',
  'Digests left by text that was redacted, erased or replaced before this scan, and receipts of archives imported before it.',
  'Unused space in this file. A removal that changes a record rebuilds the file and clears it.',
  'Automation stores and their output. A saved answer from an affected session is discarded by the next automation tick bound to this history.',
  'Backups, exported archives, filesystem snapshots and deleted disk blocks.',
  'Copies held by T3, the agent host or the model provider.',
];

type Kinds = readonly CredentialKind[];
type ExchangeChange = {
  readonly sequence: number; readonly scope: string;
  readonly from: string; readonly revision: string; readonly record: string;
};
type DecisionChange = { readonly project: string; readonly revision: number; readonly from: string; readonly record: string };

const kindsIn = (...texts: readonly string[]): Kinds =>
  [...new Set(texts.flatMap(text => [...inspectCredentials(text).kinds]))].sort();

const makeTally = () => ({ count: 0, kinds: {} as Partial<Record<CredentialKind, number>> });
function add(tally: ReturnType<typeof makeTally>, kinds: Kinds) {
  if (!kinds.length) return;
  tally.count++;
  for (const kind of kinds) tally.kinds[kind] = (tally.kinds[kind] ?? 0) + 1;
}

const hasTable = (db: DatabaseSync, name: string) =>
  db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name) !== undefined;

// Any other saved change also makes an earlier scan stale. An import receipt is
// a digest of original revisions, so it stays out of the printed scan value.
const coveredTables = [
  ['tracedecay_capture', 'SELECT scope, revision, cursor FROM tracedecay_capture ORDER BY scope'],
  ['tracedecay_erasures', 'SELECT scope FROM tracedecay_erasures ORDER BY scope'],
  ['tracedecay_history_imports', 'SELECT scope, remaining IS NULL AS complete FROM tracedecay_history_imports ORDER BY scope'],
  ['tracedecay_decision_feedback', 'SELECT * FROM tracedecay_decision_feedback ORDER BY project, revision'],
  ['tracedecay_invalidations', 'SELECT max(sequence) AS head FROM tracedecay_invalidations'],
] as const;

/**
 * Reads every record and prepares its clean form. Each page is its own short
 * read, so matching never holds a lock that a hook is waiting for. `scan`
 * covers the clean form of the records, never a digest of a matched text.
 */
const inspect = Effect.fn('TraceDecay.inspectStoredCredentials')(function* ({ db, identity }: HistoryFile) {
  const state = createHash('sha256');
  const cover = (...values: readonly unknown[]) => state.update(JSON.stringify(values) + '\n');
  cover(identity);
  const scanned = { exchanges: 0, decisions: 0 };
  const found = { exchanges: makeTally(), summaries: makeTally(), decisions: makeTally(), identifiers: makeTally() };
  const runs: object[] = [];
  const decisions: object[] = [];
  const unreadable: { readonly kinds: Kinds }[] = [];
  const damaged = (place: object, record: string) => {
    cover(place, redactCredentials(record));
    unreadable.push({ ...place, kinds: kindsIn(record) });
  };
  const exchangeChanges: ExchangeChange[] = [];
  const decisionChanges: DecisionChange[] = [];

  let after = 0;
  while (yield* sql(() => hasTable(db, 'tracedecay_exchanges'))) {
    const rows = yield* sql(() => db.prepare(`SELECT sequence, scope, runId, revision, record FROM tracedecay_exchanges
      WHERE sequence>? ORDER BY sequence LIMIT 64`).all(after));
    if (!rows.length) break;
    for (const row of rows) {
      yield* Effect.yieldNow;
      const { sequence, scope, runId, revision, record } = row as unknown as
        { sequence: number; scope: string; runId: string; revision: string; record: string | null };
      after = sequence;
      // An identifier can itself look like a credential. Show its redacted form.
      const place = { runId: redactCredentials(runId), scope, sequence };
      if (record === null) {
        cover(place, revision);
        continue;
      }
      scanned.exchanges++;
      const body = yield* liveBody(scope, runId, revision, record, 'invalid-record').pipe(Effect.orElseSucceed(() => null));
      if (!body) {
        damaged(place, record);
        continue;
      }
      const messages = 'gap' in body ? [] : body.messages;
      const messageKinds = kindsIn(...messages.map(message => message.text));
      const summaryKinds = 'gap' in body || body.summary === null ? [] : kindsIn(body.summary);
      const identifierKinds = kindsIn(runId, ...messages.map(message => message.id));
      add(found.exchanges, messageKinds);
      add(found.summaries, summaryKinds);
      add(found.identifiers, identifierKinds);
      let current = revision;
      let withheld = false;
      if (messageKinds.length || summaryKinds.length) {
        const safe = yield* redactBody(scope, runId, revision, body);
        exchangeChanges.push({ sequence, scope, from: revision, revision: safe.revision, record: safe.record });
        current = safe.revision;
        withheld = 'gap' in JSON.parse(safe.record);
      }
      cover(place, current);
      if (messageKinds.length || summaryKinds.length || identifierKinds.length) runs.push({
        ...place, messages: messageKinds, summary: summaryKinds,
        ...(identifierKinds.length && { identifiers: identifierKinds }), ...(withheld && { withheld }),
      });
    }
  }

  let last: { project: string; revision: number } = { project: '', revision: -1 };
  while (yield* sql(() => hasTable(db, 'tracedecay_decisions'))) {
    const rows = yield* sql(() => db.prepare(`SELECT project, revision, path, record FROM tracedecay_decisions
      WHERE (project, revision) > (?, ?) AND project<>? ORDER BY project, revision LIMIT 64`).all(last.project, last.revision, landProject));
    if (!rows.length) break;
    for (const row of rows) {
      yield* Effect.yieldNow;
      const { project, revision, path, record } = row as unknown as
        { project: string; revision: number; path: string; record: string };
      last = { project, revision };
      const place = { path: redactCredentials(path), revision, project };
      if (record === retracted) {
        cover(place);
        continue;
      }
      scanned.decisions++;
      const decision = yield* decodeDecision(record).pipe(Effect.orElseSucceed(() => null));
      if (!decision) {
        damaged(place, record);
        continue;
      }
      const note = inspectCredentials(decision.note);
      const kinds = [...note.kinds].sort();
      const identifierKinds = kindsIn(path, decision.threadId ?? '');
      add(found.decisions, kinds);
      add(found.identifiers, identifierKinds);
      // A marker can outgrow the note limit. Withdraw that decision instead.
      const withdrawn = kinds.length > 0 && !isNote(note.text);
      if (kinds.length) decisionChanges.push({ project, revision, from: record,
        record: withdrawn ? retracted : JSON.stringify({ ...JSON.parse(record), note: note.text }) });
      cover(place, note.text, withdrawn);
      if (kinds.length || identifierKinds.length) decisions.push({ ...place, note: kinds,
        ...(identifierKinds.length && { identifiers: identifierKinds }), ...(withdrawn && { withdrawn }) });
    }
  }

  yield* sql(() => {
    for (const [table, select] of coveredTables)
      if (hasTable(db, table)) for (const row of db.prepare(select).iterate()) cover(table, row);
  });
  const matched = Object.values(found).some(({ count }) => count > 0) || unreadable.some(({ kinds }) => kinds.length > 0);
  return { scan: state.digest('hex'), matched, exchangeChanges, decisionChanges,
    report: { scanned, found, runs, decisions, unreadable } };
});
type Inspection = Effect.Success<ReturnType<typeof inspect>>;

const unfinished = (db: DatabaseSync) => sql(() => hasTable(db, 'tracedecay_credential_removal')
  ? db.prepare('SELECT scan FROM tracedecay_credential_removal').get()?.scan ?? null : null);

const scanFile = Effect.fn('TraceDecay.scanStoredCredentials')(function* (file: string) {
  const store = yield* openHistoryFile(file, { create: false, write: false, busyTimeoutMs: 250 });
  const pending = (yield* unfinished(store.db)) !== null;
  const { scan, matched, report } = yield* inspect(store);
  yield* store.verifyIdentity;
  return { state: matched ? 'found' : pending ? 'removal-unfinished' : 'clean', scan,
    ...(pending && { removalUnfinished: true }), ...report, notScanned };
});

// Hooks hold the file only briefly, so wait for them rather than fail.
const patiently = <A, R>(effect: Effect.Effect<A, ConversationError, R>) => Effect.suspend(() => {
  const until = performance.now() + 5_000;
  return effect.pipe(Effect.retry({
    while: error => error.reason === 'conflict' && performance.now() < until,
    schedule: Schedule.spaced(25).pipe(Schedule.jittered),
  }));
});
const execute = (db: DatabaseSync, statement: string) => patiently(sql(() => db.exec(statement)));

const replace = Effect.fn('TraceDecay.replaceStoredCredentials')(function* (
  db: DatabaseSync, scan: string, { exchangeChanges, decisionChanges }: Inspection,
) {
  const once = (changes: number | bigint) => {
    if (changes !== 1) throw new ConversationError({ reason: 'stale' });
  };
  const scopes = new Set(exchangeChanges.map(change => change.scope));
  if (yield* sql(() => hasTable(db, 'tracedecay_history_imports'))) for (const scope of scopes) {
    if (yield* sql(() => db.prepare('SELECT 1 FROM tracedecay_history_imports WHERE scope=? AND remaining IS NOT NULL').get(scope)))
      return yield* refuse('conflict',
        'An import into an affected session is unfinished. Import its remaining pages or erase that session, then scan again.');
    // The receipt covers the original revisions and could confirm a guess.
    yield* sql(() => db.prepare('DELETE FROM tracedecay_history_imports WHERE scope=?').run(scope));
  }
  yield* sql(() => {
    const update = db.prepare('UPDATE tracedecay_exchanges SET revision=?, record=? WHERE sequence=? AND revision=?');
    for (const { revision, record, sequence, from } of exchangeChanges)
      once(update.run(revision, record, sequence, from).changes);
    if (!decisionChanges.length) return;
    const save = db.prepare('UPDATE tracedecay_decisions SET record=? WHERE project=? AND revision=? AND record=?');
    const forget = hasTable(db, 'tracedecay_decision_feedback') &&
      db.prepare('DELETE FROM tracedecay_decision_feedback WHERE project=? AND revision=?');
    for (const { project, revision, from, record } of decisionChanges) {
      once(save.run(record, project, revision, from).changes);
      if (record === retracted && forget) forget.run(project, revision);
    }
  });
  // `redact` would reopen settled summary work and could pay for it again.
  // `revoke` discards a saved answer and parks queued work until the operator
  // restores it. Capture consent is unchanged.
  for (const scope of scopes) yield* signalInvalidation(db, scope, 'revoke');
  yield* sql(() => {
    if (!hasTable(db, 'tracedecay_credential_removal')) db.exec(removalTable);
    db.exec('DELETE FROM tracedecay_credential_removal');
    db.prepare('INSERT INTO tracedecay_credential_removal(scan) VALUES (?)').run(scan);
  });
});

const removeFrom = Effect.fn('TraceDecay.removeStoredCredentials')(function* (file: string, scan: string) {
  const stale = () => refuse('stale', 'The history changed after that scan and nothing was removed. Scan again and confirm the new result.');
  const store = yield* openHistoryFile(file, { create: false, write: true, busyTimeoutMs: 250 });
  const { db, verifyIdentity } = store;
  // SQLite otherwise writes copies of changed pages to a temporary file.
  yield* sql(() => db.exec('PRAGMA temp_store = MEMORY'));
  const dataVersion = sql(() => db.prepare('PRAGMA data_version').get()?.data_version);
  const before = yield* dataVersion;
  const pending = yield* unfinished(db);
  let removed;
  if (pending !== scan) {
    const plan = yield* inspect(store);
    if (plan.scan !== scan) return yield* stale();
    const { found, runs, decisions } = plan.report;
    if (!plan.exchangeChanges.length && !plan.decisionChanges.length && pending === null)
      return { state: plan.matched ? 'incomplete' : 'unchanged', remaining: plan.report, notScanned };
    yield* execute(db, 'BEGIN IMMEDIATE');
    // Matching ran without a lock. Another commit since then is refused here.
    if ((yield* dataVersion) !== before) return yield* stale();
    yield* requireStandaloneHistory(db);
    yield* replace(db, scan, plan);
    yield* verifyIdentity;
    yield* execute(db, 'COMMIT');
    removed = { exchanges: found.exchanges.count, summaries: found.summaries.count, decisions: found.decisions.count,
      withheld: runs.filter(run => 'withheld' in run).length, withdrawn: decisions.filter(row => 'withdrawn' in row).length };
  }
  // The records are clean from here on. Free pages and page slack may not be.
  yield* Effect.gen(function* () {
    yield* verifyIdentity;
    yield* execute(db, 'VACUUM');
    yield* execute(db, 'BEGIN IMMEDIATE');
    // Another removal may have started and still needs its own rebuild.
    if ((yield* unfinished(db)) === scan) yield* sql(() => db.exec('DROP TABLE tracedecay_credential_removal'));
    yield* execute(db, 'COMMIT');
  }).pipe(Effect.mapError(({ reason }) => refuse(reason,
    'The records were cleaned, but unused space in the file may still hold the original text. ' +
    'Check free disk space and other users of the file, then run the same command again.')));
  const { matched, report } = yield* inspect(store).pipe(Effect.mapError(({ reason }) => refuse(reason,
    'The removal finished, but the file could not be read again to check it. Scan again.')));
  return { state: matched ? 'incomplete' : 'removed', ...(removed ? { removed } : { resumed: true }), remaining: report, notScanned };
});

/**
 * Finds credentials that were saved before capture filtered them, in the one
 * history file the caller names. Only `remove` with a current `scan` writes.
 */
export const storedCredentials = Effect.fn('TraceDecay.storedCredentials')(function* (file: string, request: string) {
  const input = yield* decodeRequest(request).pipe(Effect.mapError(() => new ConversationError({ reason: 'invalid-input' })));
  return yield* (input.operation === 'remove' ? removeFrom(file, input.scan) : scanFile(file));
});
