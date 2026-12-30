import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { rs, test, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import { decisionKey } from '../../src/impactHost.ts';
import { receiptKey, withoutAnswer } from '../../src/curation/reviewReceipt.ts';
import { identity } from '../../src/schema.ts';
import { fixtureHost } from '../fixtureHost.mjs';

const projectId = 'leftovers';
const collections = ['decisions', 'decision-feedback', 'decision-review-attempts'] as const;
const note = 'Use a persistent store.';
type Receipt = { checkpoint?: unknown };
type Server = Awaited<ReturnType<typeof open>>;
type Stored = ReturnType<Server['stored']>;
type Row = { revision: number; live?: boolean | { note: number }; vote?: boolean; voted?: object; value?: unknown };
const citation = { path: 'src/cited.ts', worktree: 'a'.repeat(64), digest: 'b'.repeat(64) };
const explain = (revision: number) => `Leftover ${revision}: name the "owner"\n— naïve 🔒 plan.`;

async function open(t: TestContext, root?: string) {
  const host = await fixtureHost(t, projectId, undefined, root);
  const file = join(dirname(host.workspaceRoot), 'host.sqlite');
  const sql = <A>(work: (db: DatabaseSync) => A) => {
    const db = new DatabaseSync(file, { timeout: 5000 });
    try { return work(db); } finally { db.close(); }
  };
  const stored = () => sql(db => ({
    revisions: db.prepare(`SELECT collection_id AS id, revision FROM plugin_project_collections
      WHERE collection_id LIKE 'decision%' ORDER BY id`).all().map(row => ({ id: String(row.id), revision: Number(row.revision) })),
    receipts: Object.fromEntries(db.prepare(`SELECT record_key AS key, value_json AS value FROM plugin_project_records
      WHERE collection_id = 'decision-review-attempts' AND json_valid(value_json)`).all().map((row): [string, Receipt] => [String(row.key), JSON.parse(String(row.value))])),
  }));
  return { host, file, sql, stored };
}

const receipt = (revision: number, explanation = explain(revision)) => ({ attempt: 'attempt-' + revision, outcome: 'completed' as const,
  checkpoint: { binding: 'c'.repeat(64), output: { recommendation: 'revise' as const, explanation } } });
const cleared = (revision: number, value = receipt(revision)) => withoutAnswer(value);
const keyOf = (revision: number) => receiptKey({ ...citation, decisionRevision: revision });

// A row without `live` had its decision retracted.
function seed({ sql }: Server, rows: Row[], revision: number) {
  sql(db => {
    db.exec('BEGIN');
    for (const id of collections)
      db.prepare('INSERT INTO plugin_project_collections VALUES (?,?,?,?,?,?,?)')
        .run(identity.pluginId, id, projectId, revision, 1, 1, '[]');
    const put = (id: typeof collections[number], key: string, value: unknown) => db.prepare('INSERT INTO plugin_project_records VALUES (?,?,?,?,?,?)')
      .run(identity.pluginId, id, projectId, key, 1, JSON.stringify(value));
    for (const { revision: decisionRevision, live, vote = true, voted, value = receipt(decisionRevision) } of rows) {
      const key = decisionKey(citation.path, decisionRevision);
      if (live) put('decisions', key, { ...citation, note, threadId: 'author', authoredAt: '2026-12-20T00:00:00.000Z', revision: decisionRevision, ...(live === true ? {} : live) });
      if (vote) put('decision-feedback', key, { ...citation, decisionRevision, verdict: 'unhelpful', feedbackRevision: 1, ...voted });
      if (value) put('decision-review-attempts', keyOf(decisionRevision), value);
    }
    db.exec('COMMIT');
  });
}

const receiptAt = ({ receipts }: Stored, revision: number) => {
  const found = receipts[keyOf(revision)];
  assert.ok(found);
  return found;
};
const until = (check: () => boolean) => Effect.gen(function* () {
  const deadline = performance.now() + 45_000;
  while (performance.now() < deadline) {
    if (check()) return;
    yield* Effect.sleep('50 millis');
  }
  assert.fail('The project worker did not finish the cleanup.');
});
const settled = Effect.sleep('2 seconds');
const answered = ({ receipts }: Stored) => Object.values(receipts).filter(value => value.checkpoint).length;

async function rawText(file: string) {
  const parts = await Promise.all(['', '-wal'].map(suffix => readFile(file + suffix).catch(() => Buffer.alloc(0))));
  return Buffer.concat(parts).toString('latin1');
}

test('a cleared receipt keeps its stored length and nothing of the answer', () => {
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  for (const explanation of ['x', 'plain text', 'a "quoted" \\ line\nand\ttab', 'naïve — 漢字 🔒🔒', 'bell\u0007here', 'lone \ud800 half', '🔒'.repeat(180)]) {
    const saved = receipt(1, explanation);
    const { cleared: filler, ...kept } = withoutAnswer(saved);
    assert.equal(bytes({ ...kept, cleared: filler }), bytes(saved));
    assert.ok(filler !== undefined);
    assert.match(filler, /^\.+$/);
    assert.deepEqual(kept, { attempt: 'attempt-1', outcome: 'completed' });
  }
  const settled = { attempt: 'attempt-1', outcome: 'completed' as const };
  assert.deepEqual(withoutAnswer(settled), settled);
});

const hosted = { timeout: 120000 };

test.skipIf(!process.env.T3_ROOT)('startup clears answers left for retracted decisions and nothing else', hosted, async t => {
  const f = await open(t);
  const { host, stored } = f;
  await host.run(host.createProject, host.infrastructure);
  const dispatched = { attempt: 'attempt-5', outcome: 'dispatched' as const };
  seed(f, [
    { revision: 1 },
    // The same note saved again, still live, with a review that has not settled.
    { revision: 2, live: true },
    // No vote names this answer's decision.
    { revision: 3, vote: false },
    // Records nobody can read: a vote, a receipt, and a decision that therefore still exists.
    { revision: 4, voted: { verdict: 7 } },
    { revision: 6, value: { attempt: 'attempt-6', outcome: 'completed', checkpoint: 'Leftover 6: damaged' } },
    { revision: 7, live: { note: 7 } },
    { revision: 8 },
    { revision: 11, live: true },
    { revision: 5, value: dispatched },
    // This decision was never saved, so its absence is not a retraction.
    { revision: 99 },
    { revision: 9 },
    { revision: 10, value: 'Leftover 10: damaged' },
  ], 11);
  f.sql(db => {
    const corrupt = db.prepare('UPDATE plugin_project_records SET value_json = ? WHERE collection_id = ? AND record_key = ?');
    corrupt.run('{', 'decisions', decisionKey(citation.path, 11));
    corrupt.run('{', 'decision-review-attempts', keyOf(10));
  });
  const before = stored();
  const logged: unknown[][] = [];
  for (const method of ['log', 'warn', 'error', 'info', 'debug'] as const) rs.spyOn(console, method).mockImplementation((...args: unknown[]) => { logged.push(args); });
  await host.run(Effect.gen(function* () {
    yield* until(() => [1, 8, 9].every(revision => !receiptAt(stored(), revision).checkpoint));
    yield* settled;
  }));
  const after = stored();
  assert.deepEqual(after.receipts, { ...before.receipts, [keyOf(1)]: cleared(1), [keyOf(8)]: cleared(8), [keyOf(9)]: cleared(9) });
  const revision = ({ revisions }: Stored, id: string) => revisions.find(row => row.id === id)!.revision;
  for (const id of ['decisions', 'decision-feedback']) assert.equal(revision(after, id), revision(before, id));
  assert.equal(revision(after, 'decision-review-attempts'), 14, 'one write for each cleared answer');
  const log = JSON.stringify(logged);
  assert.ok(!log.includes('Leftover'));
  assert.match(log, /skipped unreadable records/);
  assert.equal(f.sql(db => db.prepare('SELECT count(*) AS n FROM t3_feature_provider_dispatches').get()?.n), 0);

  await host.run(settled);
  assert.deepEqual(stored(), after, 'a second start changes nothing');
});

test.skipIf(!process.env.T3_ROOT)('a cleared answer leaves no bytes in the database file or its log', hosted, async t => {
  const f = await open(t);
  await f.host.run(f.host.createProject, f.host.infrastructure);
  // Later writes reuse part of any space the answer frees. Every fragment must be gone.
  const answer = receipt(1, 'ZEBRA'.repeat(72));
  seed(f, [{ revision: 1, value: answer }], 1);
  assert.ok((await rawText(f.file)).includes('ZEBRA'));
  await f.host.run(until(() => answered(f.stored()) === 0));
  assert.deepEqual(f.stored().receipts, { [keyOf(1)]: cleared(1, answer) });
  assert.ok(!(await rawText(f.file)).includes('ZEBRA'));
});

test.skipIf(!process.env.T3_ROOT)('a killed server resumes without repeating finished work', hosted, async t => {
  const f = await open(t);
  await f.host.run(f.host.createProject, f.host.infrastructure);
  const leftovers = Array.from({ length: 100 }, (_, index) => index + 1);
  seed(f, leftovers.map(revision => ({ revision })), 100);
  const child = fork(join(import.meta.dirname, '../leftoverAnswersChild.mjs'), [projectId, dirname(f.host.workspaceRoot)],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(child, 'exit');
  try {
    const [ready] = await Promise.race([
      once(child, 'message', { signal: AbortSignal.any([t.signal, AbortSignal.timeout(60_000)]) }),
      exited.then(([code, signal]) => assert.fail('Cleanup stopped before the first commit: ' + (code ?? signal))),
    ]);
    assert.equal(ready, 'answer-cleared');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  }
  assert.equal((await exited)[1], 'SIGKILL');
  const left = answered(f.stored());
  assert.equal(left, leftovers.length - 1, `the kill landed with ${left} answers left`);
  await f.host.run(until(() => answered(f.stored()) === 0));
  const { receipts, revisions } = f.stored();
  for (const revision of leftovers) assert.deepEqual(receipts[keyOf(revision)], cleared(revision));
  assert.equal(revisions.find(row => row.id === 'decision-review-attempts')?.revision, 100 + leftovers.length);
});

test.skipIf(!process.env.T3_ROOT)('two servers and many votes clear each leftover once', hosted, async t => {
  const f = await open(t);
  await f.host.run(f.host.createProject, f.host.infrastructure);
  const leftovers = [1, 64, 65, 129, 199];
  const all = Array.from({ length: 200 }, (_, index) => index + 1);
  const kept = all.filter(revision => !leftovers.includes(revision));
  seed(f, all.map(revision => ({ revision, live: kept.includes(revision) })), 200);
  // Both scans have an unreadable key before later pages with confirmed retractions.
  f.sql(db => {
    const put = db.prepare('INSERT INTO plugin_project_records VALUES (?,?,?,?,?,?)');
    put.run(identity.pluginId, 'decision-feedback', projectId, '0', 1, '{');
    put.run(identity.pluginId, 'decision-review-attempts', projectId, '0'.repeat(64), 1, '{');
  });
  const other = await open(t, dirname(f.host.workspaceRoot));
  const both = Effect.gen(function* () {
    yield* until(() => answered(f.stored()) === kept.length);
    yield* settled;
  });
  await Promise.all([f.host.run(both), other.host.run(both)]);
  const { receipts, revisions } = f.stored();
  for (const revision of leftovers) assert.deepEqual(receipts[keyOf(revision)], cleared(revision));
  for (const revision of kept) assert.deepEqual(receipts[keyOf(revision)], receipt(revision));
  assert.equal(revisions.find(row => row.id === 'decision-review-attempts')?.revision, 200 + leftovers.length);
});
