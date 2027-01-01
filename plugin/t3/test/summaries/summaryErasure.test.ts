import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { rs, test, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as TestClock from 'effect/testing/TestClock';
import { jsonDigest } from '../../src/core/digest.ts';
import { standaloneAutomation } from '../../standalone.ts';
import { checkoutIdentity } from '../../src/core/standaloneIdentity.ts';
import { AutomationError } from '../../src/automation/contracts.ts';
import { makeSummaryQueue, type SummaryQueueShape } from '../../src/automation/summaryQueue.ts';
import { invalidationHead, readInvalidations, signalInvalidation, type HistoryInvalidation } from '../../src/historyFile.ts';
import { standaloneAutomationProgram, type StandaloneGenerator } from '../../src/standaloneAutomation.ts';
import { installStandalone, runCli } from '../standaloneFixture.mjs';

const key = { provider: 'local', sessionId: 'fixture' };
const run = { ...key, runId: 'one' };
const tick = { operation: 'tick' };
type Request = Readonly<Record<string, unknown>> & { readonly operation: string };
type Entry = NonNullable<Effect.Success<ReturnType<SummaryQueueShape['read']>>>;
type Receipts = Effect.Success<ReturnType<SummaryQueueShape['receipts']>>;
type Generators = { readonly fixture: { readonly summary: NonNullable<StandaloneGenerator['summary']> } };

// Node 26 has this counter, but the installed Node types do not declare it.
declare module 'node:sqlite' {
  interface StatementSync {
    stat(counter: 'vmStep'): number;
  }
}
const spyPrepare = () => rs.spyOn(DatabaseSync.prototype, 'prepare');
const vmSteps = (prepare: ReturnType<typeof spyPrepare>) => prepare.mock.results.reduce((sum, result) => {
  assert.ok(result.type === 'return');
  return sum + result.value.stat('vmStep');
}, 0);

const secret = 'Synthetic answer that erasure must remove';

async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'td-summary-erasure-')));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const install = await installStandalone(dir, { withAddon: false });
  const paths = { store: join(dir, 'jobs.sqlite'), config: join(dir, 'config.json'), output: join(dir, 'out') };
  const repo = (name: string) => {
    const root = join(dir, name);
    execFileSync('git', ['init', '-q', '--template=', root], { env: install.env });
    return root;
  };
  const scoped = (root: string, history: string) => ({
    conversation: (request: Request, status = 0) => runCli(install, dir, request.operation, [root, '--history', history, '--conversation'],
      { input: JSON.stringify(request), status }),
    automation: (request: Request, status = 0) => runCli(install, dir, request.operation, [
      root, '--history', history, '--automation', JSON.stringify(request), '--automation-store', paths.store,
      '--automation-config', paths.config, '--automation-output', paths.output,
    ], { status }),
  });
  const root = repo('repo');
  const history = join(dir, 'history.sqlite');
  const { conversation, automation } = scoped(root, history);
  const grant = conversation({ ...key, operation: 'capture-grant' });
  const source = conversation({
    ...run, operation: 'record', revision: null, consentRevision: grant.consentRevision, cursor: grant.cursor,
    messages: [{ id: 'question', role: 'user', text: 'Which name?' }, { id: 'answer', role: 'assistant', text: 'Keep it.' }],
  });
  const checkout = checkoutIdentity(root).pipe(
    Effect.map(identity => identity.checkoutId), Effect.mapError(() => new AutomationError({ reason: 'unavailable' })),
  );
  await writeFile(paths.config, JSON.stringify({
    version: 1, settings: { enabled: true, backend: 'fixture', paidGeneration: 'allowed' }, jobs: [], summaryConsent: [key],
    summaryTargets: [{ ...run, checkoutId: await Effect.runPromise(checkout), sourceId: source.cursor, revision: source.revision,
      captureRevision: grant.consentRevision, consentRevision: 'c'.repeat(64) }],
  }));
  assert.equal(automation({ ...key, operation: 'observe-source', newestSourceId: source.cursor }).entry.state, 'pending');
  const sends: (readonly string[])[] = [];
  const generators: Generators = { fixture: { summary: async ({ sourceIds }, { beforeDispatch }) => {
    await beforeDispatch();
    sends.push(sourceIds);
    return { sourceIds, text: secret, billing: 'none' };
  } } };
  const entry = (): Entry => automation({ ...key, operation: 'summary' }).entry;
  const receipts = (): Receipts => automation({ ...key, operation: 'summary-receipts' }).receipts;
  const send = async () => {
    assert.ok(standaloneAutomation);
    await standaloneAutomation({ ...paths, root, history, generators, request: tick });
  };
  return { dir, paths, repo, scoped, root, history, checkout, source, conversation, automation, generators, sends, entry, receipts, send };
}

/** A real paid answer that could not be published because another writer held the history. */
async function savedAnswer(s: Awaited<ReturnType<typeof fixture>>) {
  const held: { lock?: DatabaseSync } = {};
  const generators: Generators = { fixture: { summary: async (input, context) => {
    const answer = await s.generators.fixture.summary(input, context);
    held.lock = new DatabaseSync(s.history);
    held.lock.exec('BEGIN IMMEDIATE');
    return answer;
  } } };
  try {
    await Effect.runPromise(TestClock.setTime(10_000).pipe(
      Effect.andThen(standaloneAutomationProgram({ ...s.paths, history: { file: s.history, checkout: s.checkout }, generators }, tick)),
      Effect.provide(TestClock.layer()),
    ));
  } finally {
    held.lock?.close();
  }
  assert.deepEqual(s.receipts().map(row => row.disposition), ['completed']);
}

test('erasing a session discards its saved answer before a later CLI tick can publish or resend it', async t => {
  const s = await fixture(t);
  await savedAnswer(s);
  assert.equal(s.sends.length, 1);
  assert.equal(s.conversation({ ...key, operation: 'erase' }).erased, 1);
  // A read reports the store as it is and never applies the erasure itself.
  assert.equal(s.entry().state, 'claimed');

  assert.equal(s.automation(tick).converged, true);
  const erased = s.entry();
  assert.partialDeepStrictEqual(erased, { state: 'unavailable', failureCode: 'consent-withdrawn', newestSourceId: 0, claimId: null });
  assert.deepEqual(s.receipts().map(row => [row.disposition, row.billing]), [['discarded', 'none']]);
  await s.send();
  assert.equal(s.sends.length, 1);
  assert.equal(s.entry().generation, erased.generation);
  assert.equal((await readFile(s.paths.store)).includes(Buffer.from(secret)), false);
  assert.equal(s.conversation({ ...run, operation: 'plan' }, 1).state, 'stale');
});

test('redacting a summarized run reopens coverage without resending the approved exchange', async t => {
  const s = await fixture(t);
  await s.send();
  const summarized = s.entry();
  assert.partialDeepStrictEqual(summarized, { state: 'current', attemptedSourceId: s.source.cursor });
  const plan = s.conversation({ ...run, operation: 'plan' });
  assert.equal(s.conversation({ ...run, operation: 'redact', revision: plan.revision }).redacted, true);

  await s.send();
  assert.equal(s.sends.length, 1);
  assert.partialDeepStrictEqual(s.entry(), {
    state: 'unavailable', failureCode: 'sources-changed', attemptedSourceId: 0, revision: summarized.revision + 1,
  });
  assert.deepEqual(s.receipts().map(row => row.disposition), ['published']);
});

test('withdrawing capture consent parks queued summary work before any dispatch', async t => {
  const s = await fixture(t);
  s.conversation({ ...key, operation: 'capture-revoke' });
  await s.send();
  assert.equal(s.sends.length, 0);
  assert.partialDeepStrictEqual(s.entry(), { state: 'unavailable', failureCode: 'consent-withdrawn' });
  assert.deepEqual(s.receipts(), []);
});

test('a running scheduler drains erasure on its next pass without sending again', async t => {
  const s = await fixture(t);
  const controller = new AbortController();
  const running = Effect.runPromiseExit(standaloneAutomationProgram({
    ...s.paths, history: { file: s.history, checkout: s.checkout }, generators: s.generators,
  }, tick, 1000), { signal: controller.signal });
  const waitUntil = async (predicate: (entry: Entry) => boolean) => {
    for (let i = 0; i < 30; i++) {
      if (predicate(s.entry())) return;
      await delay(100);
    }
    assert.fail('scheduler did not converge');
  };
  try {
    await waitUntil(entry => entry.state === 'current');
    s.conversation({ ...key, operation: 'erase' });
    await waitUntil(entry => entry.newestSourceId === 0);
    assert.equal(s.sends.length, 1);
  } finally {
    controller.abort();
    await running;
  }
  assert.equal(s.automation(tick).converged, true);
});

test('a summary store refuses a sibling checkout and another history file without changing either', async t => {
  const s = await fixture(t);
  const before = s.entry();
  const sibling = s.scoped(s.repo('sibling'), s.history);
  const other = join(s.dir, 'other-history.sqlite');
  s.scoped(s.root, other).conversation({ ...key, operation: 'capture-grant' });
  for (const scope of [sibling, s.scoped(s.root, other)]) {
    for (const request of [{ ...key, operation: 'summary' }, tick, { ...key, operation: 'erase-source', newestSourceId: 0, erasedFromSourceId: 1 }])
      assert.equal(scope.automation(request, 1).state, 'denied');
  }
  assert.deepEqual(s.entry(), before);
});

test('a native profile is refused as history with its typed diagnostic', async t => {
  const s = await fixture(t);
  const native = s.scoped(s.root, join(s.dir, 'sessions.db')).automation(tick, 1);
  assert.equal(native.state, 'incompatible');
  assert.equal(native.diagnostic.format, 'native-profile');
});

test('the history drain applies each signal once, ignores another checkout and refuses a replayed cursor', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'td-summary-drain-')));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const owner = { owner: 'a'.repeat(64), checkoutId: 'checkout' };
  const outcome = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const queue = yield* makeSummaryQueue(join(dir, 'store.sqlite'));
    yield* queue.observe(key, 3);
    const unbound = yield* queue.verifyOwner(owner.owner);
    const cursor = yield* queue.bindOwner(owner.owner);
    const signals: HistoryInvalidation[] = [
      { sequence: 4, scope: jsonDigest(['other-checkout', key.provider, key.sessionId]), kind: 'erase' },
      { sequence: 9, scope: jsonDigest([owner.checkoutId, key.provider, key.sessionId]), kind: 'redact' },
    ];
    const drained = yield* queue.drain(owner, cursor, signals);
    const after = yield* queue.read(key);
    const replay = yield* Effect.flip(queue.drain(owner, cursor, signals));
    const foreign = yield* Effect.flip(queue.verifyOwner('b'.repeat(64)));
    return { unbound, cursor, drained, after, replay: replay.reason, foreign: foreign.reason, final: yield* queue.read(key) };
  })));
  assert.deepEqual([outcome.unbound, outcome.cursor, outcome.drained, outcome.replay, outcome.foreign], [null, 0, 9, 'stale', 'denied']);
  assert.partialDeepStrictEqual(outcome.after, { newestSourceId: 3, revision: 2, state: 'pending' });
  assert.deepEqual(outcome.final, outcome.after);
});

test('a history pass drains its original pages and leaves concurrent invalidations for the next pass', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'td-live-drain-'));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const owner = { owner: 'a'.repeat(64), checkoutId: 'here' };
  const scope = jsonDigest([owner.checkoutId, key.provider, key.sessionId]);
  const history = new DatabaseSync(join(dir, 'history.sqlite'));
  t.onTestFinished(() => history.close());
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const queue = yield* makeSummaryQueue(join(dir, 'queue.sqlite'));
    yield* queue.observe(key, 2);
    const start = yield* queue.bindOwner(owner.owner);
    history.exec('BEGIN IMMEDIATE');
    yield* signalInvalidation(history, scope, 'redact');
    yield* signalInvalidation(history, scope, 'redact');
    history.exec('COMMIT');
    const head = yield* invalidationHead(history);
    const cursor = yield* queue.drain(owner, start, yield* readInvalidations(history, start, head, 1));
    history.exec('BEGIN IMMEDIATE');
    yield* signalInvalidation(history, scope, 'erase');
    history.exec('COMMIT');
    const end = yield* queue.drain(owner, cursor, yield* readInvalidations(history, cursor, head, 64));
    assert.equal(end, head);
    assert.equal((yield* queue.read(key))?.newestSourceId, 2);
    const next = yield* invalidationHead(history);
    assert.ok(next > head);
    assert.equal(yield* queue.drain(owner, end, yield* readInvalidations(history, end, next, 64)), next);
    assert.equal((yield* queue.read(key))?.newestSourceId, 0);
  })));
});

test('late and missing scopes stay bounded after interrupted indexing, reopen and competing drains', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'td-scope-index-')));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'store.sqlite');
  const owner = { owner: 'd'.repeat(64), checkoutId: 'Private CHECKOUT' };
  const target = { provider: 'z', sessionId: 'MixedCase' };
  const scope = jsonDigest([owner.checkoutId, target.provider, target.sessionId]);
  const open = <A, E>(work: (queue: SummaryQueueShape) => Effect.Effect<A, E>, signal?: AbortSignal) =>
    Effect.runPromise(Effect.scoped(Effect.flatMap(makeSummaryQueue(file), work)), signal && { signal });
  await open(Effect.fnUntraced(function* (queue: SummaryQueueShape) {
    yield* queue.observe(target, 3);
    yield* queue.observe({ ...target, sessionId: 'mixedcase' }, 4);
    yield* queue.bindOwner(owner.owner);
  }));
  const db = new DatabaseSync(file);
  t.onTestFinished(() => db.close());
  db.exec('DROP TABLE IF EXISTS summary_scopes');
  const grow = db.prepare(`WITH RECURSIVE rows(i) AS (VALUES(?) UNION ALL SELECT i+1 FROM rows WHERE i<?)
    INSERT INTO summary_queue(provider,sessionId,state,newestSourceId,attemptedSourceId)
    SELECT 'a','done-'||i,'current',1,1 FROM rows`);
  grow.run(1, 512);
  const signal = (sequence: number): HistoryInvalidation => ({ sequence, scope, kind: 'redact' });
  const integer = (sql: string) => {
    const value = db.prepare(sql).get()?.n;
    assert.ok(typeof value === 'number');
    return value;
  };
  const cursor = () => integer('SELECT drained AS n FROM summary_owner');
  const abort = new AbortController();
  const exec = DatabaseSync.prototype.exec;
  await open(q => q.verifyOwner(owner.owner));
  const commits = rs.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql) {
    const result = exec.call(this, sql);
    if (sql === 'COMMIT' && this.location() === file) abort.abort();
    return result;
  });
  await assert.rejects(open(q => q.drain(owner, 0, [signal(1)]), abort.signal));
  commits.mockRestore();
  assert.equal(abort.signal.aborted, true);
  assert.equal(cursor(), 0);
  const indexed = integer('SELECT count(*) AS n FROM summary_scopes');
  assert.ok(indexed > 0 && indexed < 512);
  const compete = () => open(q => Effect.result(q.drain(owner, 0, [signal(1)])));
  const results = await Promise.all([compete(), compete()]);
  assert.deepEqual(results.map(r => Result.isSuccess(r) ? r.success : r.failure.reason).sort(), [1, 'stale']);
  const prepare = spyPrepare();
  const measure = () => open(Effect.fnUntraced(function* (q: SummaryQueueShape) {
    const after = cursor();
    prepare.mockClear();
    const end = yield* q.drain(owner, after, [signal(after + 1),
      { ...signal(after + 2), scope: scope.toUpperCase(), kind: 'erase' }]);
    const steps = vmSteps(prepare);
    assert.equal(end, after + 2);
    assert.equal((yield* q.read(target))?.newestSourceId, 3);
    assert.equal((yield* q.read({ ...target, sessionId: 'mixedcase' }))?.revision, 1);
    return steps;
  }));
  const small = await measure();
  grow.run(513, 4096);
  await open(Effect.fnUntraced(function* (queue: SummaryQueueShape) {
    const next = { provider: 'codex', sessionId: 'new' };
    yield* queue.observe(next, 1);
    yield* queue.drain(owner, 3, [{ sequence: 4, scope: jsonDigest([owner.checkoutId, next.provider, next.sessionId]), kind: 'erase' }]);
    assert.equal((yield* queue.read(next))?.newestSourceId, 0);
  }));
  const large = await measure();
  assert.ok(small > 0 && large < 2 * small, `SQLite VM steps grew from ${small} to ${large}`);
  await open(Effect.fnUntraced(function* (queue: SummaryQueueShape) {
    const before = yield* queue.read(target);
    assert.equal(before?.revision, 4);
    for (const sequence of [7, Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal((yield* Effect.flip(queue.drain(owner, 6, [signal(7), signal(sequence)]))).reason, 'invalid-input');
    }
    assert.equal((yield* Effect.flip(queue.drain({ ...owner, owner: 'other' }, 6, [signal(7)]))).reason, 'denied');
    assert.equal((yield* Effect.flip(queue.drain({ ...owner, checkoutId: 'other' }, 6, [signal(7)]))).reason, 'denied');
    assert.equal(cursor(), 6);
    assert.deepEqual(yield* queue.read(target), before);
  }));
  assert.equal((await readFile(file)).includes(owner.checkoutId), false);
});
