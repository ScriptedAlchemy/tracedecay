import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { toUSVString } from 'node:util';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { ConversationError } from './lcm/standaloneConversation.ts';

// Capture consent is a per-scope ledger row. A grant is a fresh random
// revision; recording must present it together with the scope's cursor. The
// cursor belongs to the scope, not to a grant, so it stays monotone through
// revocation and regrant and a replayed record can never be accepted twice.
const ledger = 'tracedecay_capture';
const ledgerDefinition = `CREATE TABLE IF NOT EXISTS ${ledger} (
  scope TEXT PRIMARY KEY NOT NULL,
  revision TEXT CHECK (revision IS NULL OR (length(revision) = 64 AND revision NOT GLOB '*[^0-9a-f]*')),
  cursor INTEGER NOT NULL CHECK (cursor BETWEEN 0 AND 9007199254740991)
) STRICT, WITHOUT ROWID`;

// SQLite stores its own normalization of the definition. Derive it from SQLite
// rather than restating it, so any other table under this name is refused.
const canonicalDefinition = (() => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(ledgerDefinition);
    return db.prepare('SELECT sql FROM sqlite_schema WHERE type=? AND name=?').get('table', ledger)!.sql;
  } finally {
    db.close();
  }
})();

const id = Schema.String.check(Schema.isTrimmed(), Schema.isNonEmpty(), Schema.isMaxLength(256),
  Schema.isPattern(/^[^\x00-\x1f]+$/u), Schema.makeFilter(value => toUSVString(value) === value));
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const cursor = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));
const session = { provider: id, sessionId: id };

export const captureRequest = Schema.Union([
  Schema.Struct({ ...session, operation: Schema.Literal('capture-status') }),
  Schema.Struct({ ...session, operation: Schema.Literal('capture-grant') }),
  Schema.Struct({ ...session, operation: Schema.Literal('capture-revoke') }),
]);
export type CaptureRequest = typeof captureRequest.Type;

const row = Schema.Struct({ revision: Schema.NullOr(digest), cursor });
const decodeRow = Schema.decodeUnknownEffect(row, { onExcessProperty: 'error' });
const validArguments = Schema.is(Schema.Struct({ revision: digest, cursor }));

export type CaptureState =
  | { readonly state: 'disabled'; readonly cursor: number }
  | { readonly state: 'enabled'; readonly revision: string; readonly cursor: number };

const fail = (reason: ConversationError['reason']) => new ConversationError({ reason });
const database = <A>(work: () => A) => Effect.try({ try: work, catch: () => fail('unavailable') });

// Writes join the caller's transaction so consent and the recorded exchange
// commit or roll back together.
const requireTransaction = (db: DatabaseSync) =>
  db.isTransaction ? Effect.void : Effect.fail(fail('unavailable'));

// `false` means no ledger exists. Any other table under the ledger's name fails.
const ledgerPresent = Effect.fn('TraceDecay.captureLedgerPresent')(function* (db: DatabaseSync) {
  const found = yield* database(() =>
    db.prepare('SELECT sql FROM sqlite_schema WHERE name=?').all(ledger));
  if (!found.length) return false;
  if (found.length !== 1 || found[0]!.sql !== canonicalDefinition) return yield* fail('invalid-record');
  return true;
});

const readState = Effect.fn('TraceDecay.readCaptureState')(function* (db: DatabaseSync, scope: string) {
  if (!(yield* ledgerPresent(db))) return { revision: null, cursor: 0 };
  const found = yield* database(() =>
    db.prepare(`SELECT revision, cursor FROM ${ledger} WHERE scope=?`).get(scope));
  if (!found) return { revision: null, cursor: 0 };
  return yield* decodeRow(found).pipe(Effect.mapError(() => fail('invalid-record')));
});

const present = ({ revision, cursor }: typeof row.Type): CaptureState =>
  revision === null ? { state: 'disabled', cursor } : { state: 'enabled', revision, cursor };

export const ensureCaptureSchema = Effect.fn('TraceDecay.ensureCaptureSchema')(function* (db: DatabaseSync) {
  yield* requireTransaction(db);
  if (yield* ledgerPresent(db)) return;
  yield* database(() => db.exec(ledgerDefinition));
  yield* ledgerPresent(db);
});

export const handleCaptureRequest = Effect.fn('TraceDecay.handleCaptureRequest')(function* (
  db: DatabaseSync, scope: string, input: CaptureRequest,
) {
  if (input.operation === 'capture-status') return present(yield* readState(db, scope));
  if (input.operation === 'capture-revoke') {
    yield* requireTransaction(db);
    // Without a ledger there is nothing to revoke and no file to create.
    if (!(yield* ledgerPresent(db))) return present({ revision: null, cursor: 0 });
    yield* database(() => db.prepare(`UPDATE ${ledger} SET revision=NULL WHERE scope=?`).run(scope));
    return present(yield* readState(db, scope));
  }
  yield* ensureCaptureSchema(db);
  const revision = randomBytes(32).toString('hex');
  yield* database(() => db.prepare(`INSERT INTO ${ledger}(scope, revision, cursor) VALUES (?, ?, 0)
    ON CONFLICT(scope) DO UPDATE SET revision=excluded.revision`).run(scope, revision));
  return present(yield* readState(db, scope));
});

export const checkCapture = Effect.fn('TraceDecay.checkCapture')(function* (
  db: DatabaseSync, scope: string, consentRevision: string, cursor: number,
) {
  if (!validArguments({ revision: consentRevision, cursor })) return yield* fail('invalid-input');
  const current = yield* readState(db, scope);
  if (current.revision !== consentRevision) return yield* fail('denied');
  if (current.cursor !== cursor) return yield* fail('stale');
});

// Returns the cursor the next record must present.
export const advanceCapture = Effect.fn('TraceDecay.advanceCapture')(function* (
  db: DatabaseSync, scope: string, consentRevision: string, cursor: number,
) {
  yield* requireTransaction(db);
  yield* checkCapture(db, scope, consentRevision, cursor);
  const result = yield* database(() => db.prepare(`UPDATE ${ledger} SET cursor=cursor+1
    WHERE scope=? AND revision=? AND cursor=?`).run(scope, consentRevision, cursor));
  if (result.changes !== 1) return yield* fail('stale');
  return cursor + 1;
});
