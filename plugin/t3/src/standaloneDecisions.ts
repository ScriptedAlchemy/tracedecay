import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { readCheckoutFile } from './core/codeSource.ts';
import { citationSource, Decision, FeedbackVerdict } from './core/impact.ts';
import { feedbackTable, historySql as database, openHistoryFile, readDecisionHistoryFile, requireStandaloneHistory } from './historyFile.ts';
import { ConversationError } from './lcm/standaloneConversation.ts';
import { selectDecisionContext } from './recall/context.ts';
import { reviewVerdicts, type Verdict } from './recall/memory.ts';
import { decisionCandidates, DecisionQuery, queryTokens } from './recall/rank.ts';

// A retracted decision keeps its row so its revision is never reused. Writers
// enable secure_delete, so replacing the record overwrites the note's bytes.
export const retracted = '{"retracted":true}';

const { path, revision } = Decision.fields;
const decisionRevision = revision.check(Schema.isGreaterThan(0));
const maxScan = 1024;
const maxContext = 4;

export const decisionReadRequest = Schema.Union([
  Schema.Struct({
    operation: Schema.Literal('recall'), query: DecisionQuery, path: Schema.optionalKey(path),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16 }))),
  }),
  Schema.Struct({ operation: Schema.Literal('context'), path }),
]);
export const decisionRequest = Schema.Union([
  ...decisionReadRequest.members,
  Schema.Struct({
    operation: Schema.Literal('feedback'), path, revision: decisionRevision, verdict: Schema.NullOr(FeedbackVerdict),
    feedbackRevision: revision.check(Schema.isLessThan(Number.MAX_SAFE_INTEGER)),
  }),
  Schema.Struct({ operation: Schema.Literal('retract'), path, revision: decisionRevision }),
]);
type Request = typeof decisionRequest.Type;
const decodeRequest = Schema.decodeUnknownEffect(decisionRequest, { onExcessProperty: 'error' });
const decodeRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(Decision));
const isVerdict = Schema.is(Schema.NullOr(FeedbackVerdict));

// The project shares decisions across worktrees. `worktree` and `checkoutId`
// name the physical checkout that cites them and must be unchanged at commit.
export type DecisionCheckout = {
  readonly projectId: string;
  readonly checkoutId: string;
  readonly worktree: string;
  readonly root: string;
};

const fail = (reason: ConversationError['reason']) => new ConversationError({ reason });
type Saved = Decision & { readonly verdict: Verdict; readonly feedbackRevision: number };

const hasTable = (db: DatabaseSync, name: string) => database(() =>
  Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)));

// Live decisions, newest first, with their feedback, from one transaction.
const readSaved = Effect.fn('TraceDecay.readSavedDecisions')(function* (
  db: DatabaseSync, project: string, path: string | undefined, limit: number,
) {
  if (!(yield* hasTable(db, 'tracedecay_decisions'))) return { projectRevision: 0, rows: [] as Saved[] };
  const feedback = yield* hasTable(db, 'tracedecay_decision_feedback');
  const { projectRevision, rows } = yield* database(() => ({
    projectRevision: db.prepare('SELECT coalesce(max(revision), 0) AS latest FROM tracedecay_decisions WHERE project=?')
      .get(project)?.latest,
    rows: db.prepare(`SELECT d.revision, d.path, d.record, ${feedback ? 'f.verdict, f.feedbackRevision' : 'NULL AS verdict, NULL AS feedbackRevision'}
      FROM tracedecay_decisions d ${feedback ? 'LEFT JOIN tracedecay_decision_feedback f ON f.project=d.project AND f.revision=d.revision' : ''}
      WHERE d.project=? AND d.record<>? ${path === undefined ? '' : 'AND d.path=?'}
      ORDER BY d.revision DESC LIMIT ?`).all(project, retracted, ...(path === undefined ? [] : [path]), limit),
  }));
  if (typeof projectRevision !== 'number') return yield* fail('invalid-record');
  const saved = yield* Effect.forEach(rows, row => Effect.gen(function* () {
    const item = yield* decodeRecord(row.record).pipe(Effect.mapError(() => fail('invalid-record')));
    const feedbackRevision = row.feedbackRevision ?? 0;
    if (item.revision !== row.revision || item.path !== row.path || item.revision > projectRevision ||
      !isVerdict(row.verdict) || !Number.isSafeInteger(feedbackRevision) || (feedbackRevision as number) < 0)
      return yield* fail('invalid-record');
    return { ...item, verdict: row.verdict, feedbackRevision } as Saved;
  }));
  return { projectRevision, rows: saved };
});

const readDigest = (root: string, path: string) => readCheckoutFile(root)(path).pipe(
  Effect.map(bytes => createHash('sha256').update(bytes).digest('hex')),
  Effect.orElseSucceed(() => null),
);

// Each decision reports whether the current bytes of this checkout still match
// its citation, and whether curation recommends reviewing it.
const cite = Effect.fn('TraceDecay.citeDecisions')(function* (checkout: DecisionCheckout, items: readonly Saved[]) {
  const paths = [...new Set(items.map(item => item.path))];
  const digests = new Map(yield* Effect.forEach(paths, path =>
    Effect.map(readDigest(checkout.root, path), digest => [path, digest] as const), { concurrency: 8 }));
  const cited = items.map(item => {
    const digest = digests.get(item.path) ?? null;
    return { ...item, source: citationSource(item, digest === null ? null : { worktree: checkout.worktree, digest }) };
  });
  const matching = cited.filter(item => item.source === 'matching');
  const review = new Set(reviewVerdicts(matching.map(item => item.verdict)).map(index => matching[index]!.revision));
  return cited.map(item => ({ ...item, review: review.has(item.revision) }));
});

const read = Effect.fn('TraceDecay.readDecisions')(function* (
  db: DatabaseSync | undefined, checkout: DecisionCheckout,
  input: Extract<Request, { operation: 'recall' | 'context' }>,
) {
  const scan = input.operation === 'recall' ? maxScan : 64;
  const { projectRevision, rows } = db
    ? yield* readSaved(db, checkout.projectId, input.path, scan + 1)
    : { projectRevision: 0, rows: [] };
  if (db) yield* database(() => db.exec('COMMIT'));
  const more = rows.length > scan;
  if (input.operation === 'recall') {
    const found = decisionCandidates(queryTokens(input.query), rows.slice(0, scan));
    if (!found) return yield* fail('unavailable');
    const ranked = found.sort((a, b) => b.candidate.fts - a.candidate.fts || b.decision.revision - a.decision.revision)
      .slice(0, input.limit ?? 8).map(match => match.decision);
    return { projectRevision, coverage: more ? 'partial' : 'complete', decisions: yield* cite(checkout, ranked) } as const;
  }
  const selected = yield* selectDecisionContext({
    intent: { kind: 'recall', path: input.path },
    checkout: { worktree: checkout.worktree, evidenceRevision: checkout.checkoutId },
  }, {
    readScoutEdit: Effect.succeed(undefined),
    readDecisions: () => Effect.succeed({ revision: projectRevision, items: rows.slice(0, scan) }),
  });
  if (selected.state === 'unavailable' || selected.state === 'stale') return yield* fail(selected.state);
  const decisions = selected.state === 'selected' ? selected.decisions : [];
  return {
    projectRevision, more: more || decisions.length > maxContext,
    decisions: yield* cite(checkout, decisions.slice(0, maxContext)),
  };
});

const write = Effect.fn('TraceDecay.writeDecision')(function* (
  db: DatabaseSync, checkout: DecisionCheckout, input: Extract<Request, { operation: 'feedback' | 'retract' }>,
) {
  const { projectId } = checkout;
  const row = (yield* hasTable(db, 'tracedecay_decisions')) ? yield* database(() =>
    db.prepare('SELECT path, record FROM tracedecay_decisions WHERE project=? AND revision=?').get(projectId, input.revision))
    : undefined;
  if (!row || row.path !== input.path) return yield* fail('conflict');
  const feedback = yield* hasTable(db, 'tracedecay_decision_feedback');
  if (input.operation === 'retract') {
    // Retracting again returns the same receipt. Feedback about the erased note goes with it.
    yield* database(() => {
      db.prepare('UPDATE tracedecay_decisions SET record=? WHERE project=? AND revision=?')
        .run(retracted, projectId, input.revision);
      if (feedback) db.prepare('DELETE FROM tracedecay_decision_feedback WHERE project=? AND revision=?')
        .run(projectId, input.revision);
    });
    return { path: input.path, revision: input.revision, retracted: true } as const;
  }
  if (row.record === retracted) return yield* fail('conflict');
  const saved = yield* decodeRecord(row.record).pipe(Effect.mapError(() => fail('invalid-record')));
  if (saved.revision !== input.revision || saved.path !== input.path) return yield* fail('invalid-record');
  // Judge only the decision as cited: this checkout's file must still have the cited bytes.
  const digest = yield* readDigest(checkout.root, input.path);
  if (digest === null) return yield* fail('unavailable');
  if (citationSource(saved, { worktree: checkout.worktree, digest }) !== 'matching') return yield* fail('stale');
  if (!feedback) yield* database(() => db.exec(feedbackTable));
  const current = yield* database(() => db.prepare(
    'SELECT feedbackRevision FROM tracedecay_decision_feedback WHERE project=? AND revision=?',
  ).get(projectId, input.revision)?.feedbackRevision ?? 0);
  if (current !== input.feedbackRevision) return yield* fail('conflict');
  const next = input.feedbackRevision + 1;
  yield* database(() => db.prepare(`INSERT INTO tracedecay_decision_feedback (project, revision, verdict, feedbackRevision)
    VALUES (?,?,?,?) ON CONFLICT (project, revision) DO UPDATE SET verdict=excluded.verdict, feedbackRevision=excluded.feedbackRevision`)
    .run(projectId, input.revision, input.verdict, next));
  return { path: input.path, revision: input.revision, verdict: input.verdict, feedbackRevision: next };
});

const fence = Effect.fn('TraceDecay.fenceDecisions')(function* <E>(
  checkout: Effect.Effect<DecisionCheckout, E>, scope: DecisionCheckout, verifyIdentity: Effect.Effect<unknown, ConversationError>,
) {
  if ((yield* checkout).checkoutId !== scope.checkoutId) return yield* fail('stale');
  yield* verifyIdentity;
});

// Recall, context, feedback and retraction of saved decisions in one private
// history file. Writes hold the SQLite writer lock until the checkout and the
// file are verified again, so a moved checkout or replaced file commits nothing.
export const decisionHistory = Effect.fn('TraceDecay.decisionHistory')(function* <E>(
  file: string, request: unknown, checkout: Effect.Effect<DecisionCheckout, E>,
) {
  const input = yield* decodeRequest(request).pipe(Effect.mapError(() => fail('invalid-input')));
  const scope = yield* checkout;
  let result;
  if (input.operation === 'feedback' || input.operation === 'retract') {
    const store = yield* openHistoryFile(file, { create: false, write: true });
    yield* database(() => store.db.exec('BEGIN IMMEDIATE'));
    yield* requireStandaloneHistory(store.db);
    result = yield* write(store.db, scope, input);
    yield* fence(checkout, scope, store.verifyIdentity);
    yield* database(() => store.db.exec('COMMIT'));
  } else {
    const store = yield* readDecisionHistoryFile(file);
    if (store) {
      yield* database(() => store.db.exec('BEGIN'));
      yield* requireStandaloneHistory(store.db);
    }
    result = yield* read(store?.db, scope, input);
    yield* fence(checkout, scope, store?.verifyIdentity ?? Effect.void);
  }
  return result;
});
