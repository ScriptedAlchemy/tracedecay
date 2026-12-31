import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import * as TestClock from 'effect/testing/TestClock';
import { standaloneAutomation, standaloneConversation } from '../../standalone.ts';
import { checkoutIdentity } from '../../src/core/standaloneIdentity.ts';
import { AutomationError } from '../../src/automation/contracts.ts';
import type { SummaryQueueShape } from '../../src/automation/summaryQueue.ts';
import { standaloneAutomationProgram, type StandaloneGenerator } from '../../src/standaloneAutomation.ts';
import { installStandalone, runCli } from '../standaloneFixture.mjs';

const key = { provider: 'local', sessionId: 'erasure-race' };
const run = { ...key, runId: 'target' };
const tick = { operation: 'tick' };
const answerText = 'Synthetic answer marker from a dispatched summary';
const sourceText = 'Synthetic evidence marker from a captured exchange';
type Request = Readonly<Record<string, unknown>> & { readonly operation: string };
type Entry = NonNullable<Effect.Success<ReturnType<SummaryQueueShape['read']>>>;
type Receipts = Effect.Success<ReturnType<SummaryQueueShape['receipts']>>;
type Summary = NonNullable<StandaloneGenerator['summary']>;
const answer = (sourceIds: readonly string[]) => ({ sourceIds, text: answerText, billing: 'charged' as const });

async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'td-summary-race-')));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const install = await installStandalone(dir, { withAddon: false });
  const root = join(dir, 'checkout');
  execFileSync('git', ['init', '-q', '--template=', root], { env: install.env });
  const history = join(dir, 'history.sqlite');
  const paths = { store: join(dir, 'jobs.sqlite'), config: join(dir, 'config.json'), output: join(dir, 'out') };
  const conversation = (request: Request, { file = history, status = 0 } = {}) =>
    runCli(install, dir, request.operation, [root, '--history', file, '--conversation'],
      { input: JSON.stringify({ ...key, ...request }), status });
  const automation = (request: Request) => runCli(install, dir, request.operation, [
    root, '--history', history, '--automation', JSON.stringify(request), '--automation-store', paths.store,
    '--automation-config', paths.config, '--automation-output', paths.output,
  ]);
  const grant = conversation({ operation: 'capture-grant' });
  const source = conversation({
    ...run, operation: 'record', revision: null, consentRevision: grant.consentRevision, cursor: grant.cursor,
    messages: [{ id: 'question', role: 'user', text: sourceText }],
  });
  const checkout = checkoutIdentity(root).pipe(
    Effect.map(identity => identity.checkoutId), Effect.mapError(() => new AutomationError({ reason: 'unavailable' })),
  );
  const checkoutId = await Effect.runPromise(checkout);
  const configure = (captureRevision: string) => writeFile(paths.config, JSON.stringify({
    version: 1, settings: { enabled: true, backend: 'fixture', paidGeneration: 'allowed' }, jobs: [], summaryConsent: [key],
    summaryTargets: [{ ...run, checkoutId, sourceId: source.cursor, revision: source.revision,
      captureRevision, consentRevision: 'c'.repeat(64) }],
  }));
  await configure(grant.consentRevision);
  assert.equal(automation({ ...key, operation: 'observe-source', newestSourceId: source.cursor }).entry.state, 'pending');

  const runTick = async (summary: Summary) => {
    assert.ok(standaloneAutomation);
    await standaloneAutomation({ ...paths, root, history, generators: { fixture: { summary } }, request: tick });
  };
  const entry = (): Entry => automation({ ...key, operation: 'summary' }).entry;
  const receipts = (): Receipts => automation({ ...key, operation: 'summary-receipts' }).receipts;
  const saved = () => readFile(paths.store).then(bytes => bytes.includes(Buffer.from(answerText)));
  const saveWithoutPublishing = async () => {
    const held: { lock?: DatabaseSync } = {};
    const generators: { readonly fixture: { readonly summary: Summary } } = { fixture: { summary: async ({ sourceIds }, { beforeDispatch }) => {
      await beforeDispatch();
      held.lock = new DatabaseSync(history);
      held.lock.exec('BEGIN IMMEDIATE');
      return answer(sourceIds);
    } } };
    try {
      await Effect.runPromise(TestClock.setTime(10_000).pipe(
        Effect.andThen(standaloneAutomationProgram({ ...paths, history: { file: history, checkout }, generators }, tick)),
        Effect.provide(TestClock.layer()),
      ));
    } finally {
      held.lock?.close();
    }
    assert.deepEqual(receipts().map(({ disposition, billing }) => [disposition, billing]), [['completed', 'charged']]);
    assert.equal(await saved(), true);
  };
  const assertIdle = async () => {
    const priorEntry = entry();
    const priorReceipts = receipts();
    let sends = 0;
    await runTick(async ({ sourceIds }, { beforeDispatch }) => {
      await beforeDispatch();
      sends++;
      return answer(sourceIds);
    });
    assert.equal(sends, 0);
    assert.deepEqual(entry(), priorEntry);
    assert.deepEqual(receipts(), priorReceipts);
    assert.equal(await saved(), false);
  };
  return { dir, root, history, grant, source, conversation, automation, configure, runTick, entry, receipts, saved, saveWithoutPublishing, assertIdle };
}

test('the transport fence refuses an erase committed after the tick drained history', async t => {
  const f = await fixture(t);
  let erased: unknown;
  let sends = 0;
  await f.runTick(async ({ sourceIds }, { beforeDispatch }) => {
    erased = f.conversation({ operation: 'erase' });
    await beforeDispatch();
    sends++;
    return answer(sourceIds);
  });
  assert.deepEqual(erased, { erased: 1 });
  assert.equal(sends, 0);
  assert.deepEqual(f.receipts(), []);
  assert.partialDeepStrictEqual(f.entry(), { state: 'unavailable', dispatchedAtMs: null, billing: 'none' });
  f.automation(tick);
  assert.partialDeepStrictEqual(f.entry(), { state: 'unavailable', newestSourceId: 0, attemptedSourceId: 0 });
  await f.assertIdle();
});

test('a paid response arriving after erasure cannot publish, and restart clears coverage', async t => {
  const f = await fixture(t);
  let erased: unknown;
  await f.runTick(async ({ sourceIds }, { beforeDispatch }) => {
    await beforeDispatch();
    erased = f.conversation({ operation: 'erase' });
    return answer(sourceIds);
  });
  assert.deepEqual(erased, { erased: 1 });
  assert.deepEqual(f.conversation({ ...run, operation: 'plan' }, { status: 1 }), { state: 'stale' });
  assert.deepEqual(f.receipts().map(({ disposition, billing }) => [disposition, billing]), [['unavailable', 'charged']]);
  f.automation(tick);
  assert.partialDeepStrictEqual(f.entry(), { state: 'unavailable', newestSourceId: 0, attemptedSourceId: 0 });
  await f.assertIdle();
});

test('a lost paid reply stays uncertain across erasure and fresh capture consent', async t => {
  const f = await fixture(t);
  let erased: unknown;
  await f.runTick(async (_input, { beforeDispatch, reportUsage }) => {
    await beforeDispatch();
    await reportUsage({ status: 'partial', inputTokens: 17 });
    erased = f.conversation({ operation: 'erase' });
    throw new Error('Synthetic lost provider reply');
  });
  assert.deepEqual(erased, { erased: 1 });
  const fresh = f.conversation({ operation: 'capture-grant' });
  assert.notEqual(fresh.consentRevision, f.grant.consentRevision);
  f.automation(tick);
  assert.partialDeepStrictEqual(f.entry(), { state: 'uncertain', newestSourceId: 0, attemptedSourceId: 0 });
  assert.deepEqual(f.receipts().map(({ disposition, billing, usage, acknowledgedAtMs }) =>
    [disposition, billing, usage, acknowledgedAtMs]), [['uncertain', 'uncertain', { status: 'partial', inputTokens: 17 }, null]]);
  await f.assertIdle();
});

test('regranting capture before a restart cannot resurrect a saved answer', async t => {
  const f = await fixture(t);
  await f.saveWithoutPublishing();
  assert.equal(f.conversation({ operation: 'capture-revoke' }).state, 'disabled');
  const fresh = f.conversation({ operation: 'capture-grant' });
  assert.notEqual(fresh.consentRevision, f.grant.consentRevision);
  await f.configure(fresh.consentRevision);
  assert.equal(f.entry().state, 'claimed');
  assert.equal(await f.saved(), true);

  f.automation(tick);
  assert.partialDeepStrictEqual(f.entry(), { state: 'unavailable', failureCode: 'consent-withdrawn', claimId: null });
  assert.deepEqual(f.receipts().map(({ disposition, billing }) => [disposition, billing]), [['discarded', 'charged']]);
  assert.equal(f.conversation({ ...run, operation: 'plan' }).published, false);
  await f.assertIdle();
});

test('an old archive replay cannot restore a redacted source or its saved answer', async t => {
  const f = await fixture(t);
  const { archive } = f.conversation({ operation: 'export' });
  assert.ok(archive.entries[0].record.includes(sourceText));
  await f.saveWithoutPublishing();
  assert.equal(f.conversation({ ...run, operation: 'redact', revision: f.source.revision }).redacted, true);
  assert.equal(f.conversation({ operation: 'import', archive }).suppressed, 1);
  assert.equal(f.conversation({ operation: 'export' }).archive.entries[0].record, null);
  assert.equal(f.entry().state, 'claimed');
  assert.equal(await f.saved(), true);

  f.automation(tick);
  assert.deepEqual(f.receipts().map(({ disposition, billing }) => [disposition, billing]), [['discarded', 'charged']]);
  assert.equal(f.conversation({ ...run, operation: 'plan' }, { status: 1 }).state, 'stale');
  await f.assertIdle();
});

test('an erased archive prefix committed inside the tick fences dispatch before the target tombstone arrives', async t => {
  const f = await fixture(t);
  const origin = join(f.dir, 'archive-origin.sqlite');
  const { archive: live } = f.conversation({ operation: 'export' });
  const grant = f.conversation({ operation: 'capture-grant' }, { file: origin });
  let { cursor } = grant;
  assert.ok(standaloneConversation);
  // Fill the first export page with evidence gaps so the actual target's
  // tombstone is in the continuation of the same scope-erased archive.
  for (let i = 0; i < 256; i++) {
    const gap = await standaloneConversation({ root: f.root, history: origin, request: {
      ...key, operation: 'capture-gap', runId: `gap-${i}`, revision: null,
      consentRevision: grant.consentRevision, cursor, gap: 'source-unavailable',
    } }) as { cursor: number };
    cursor = gap.cursor;
  }
  assert.equal(f.conversation({ operation: 'import', archive: live }, { file: origin }).inserted, 1);
  assert.equal(f.conversation({ operation: 'erase' }, { file: origin }).erased, 257);
  const prefix = f.conversation({ operation: 'export' }, { file: origin });
  const tail = f.conversation({ operation: 'export', after: prefix.nextAfter }, { file: origin });
  assert.equal(prefix.archive.scopeErased, true);
  assert.deepEqual(tail.archive.entries.map(({ runId, record }: Record<string, unknown>) => [runId, record]), [[run.runId, null]]);

  let imported: unknown;
  let sends = 0;
  await f.runTick(async ({ sourceIds }, { beforeDispatch }) => {
    imported = f.conversation({ operation: 'import', archive: prefix.archive });
    await beforeDispatch();
    sends++;
    return answer(sourceIds);
  });
  assert.deepEqual(f.conversation({ ...run, operation: 'plan' }, { status: 1 }), { state: 'stale' });
  {
    using history = new DatabaseSync(f.history, { readOnly: true });
    const retained = history.prepare('SELECT revision, record FROM tracedecay_exchanges WHERE runId=?').get(run.runId);
    assert.ok(retained && typeof retained.record === 'string');
    assert.equal(retained.revision, f.source.revision);
    assert.equal(JSON.parse(retained.record).summary, null);
  }
  const receipts = f.receipts();
  assert.partialDeepStrictEqual(imported, { inserted: 256 });
  assert.equal(f.conversation({ operation: 'import', archive: tail.archive }).tombstoned, 1);
  f.automation(tick);
  assert.partialDeepStrictEqual(f.entry(), { newestSourceId: 0, attemptedSourceId: 0 });
  assert.deepEqual({ sends, receipts }, { sends: 0, receipts: [] });
});
