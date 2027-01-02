import assert from 'node:assert/strict';
import { execFileSync, fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, linkSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import * as TestClock from 'effect/testing/TestClock';
import { jsonDigest } from '../../src/core/digest.ts';
import { standaloneAutomation as projectAutomation } from '../../standalone.ts';
import { decodeBody } from '../../src/lcm/standaloneConversation.ts';
import {
  AutomationError, GenerationFailure, type FileJob, type SummaryKey,
} from '../../src/automation/contracts.ts';
import { AutomationRefused, type AutomationRequest, type AutomationResponse } from '../../src/automation/control.ts';
import { makeRunLedger } from '../../src/automation/runLedger.ts';
import { runCli } from '../../src/core/exitStatus.ts';
import { checkoutIdentity } from '../../src/core/standaloneIdentity.ts';
import {
  standaloneAutomation, standaloneAutomationCli, standaloneAutomationProgram, type StandaloneAutomationOptions,
} from '../../src/standaloneAutomation.ts';
import { conversationHistory, type StandaloneHistoryRequest } from '../../src/standaloneHistory.ts';

const hour = 3_600_000;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const nightly = (patch: Partial<FileJob> = {}): FileJob => ({ id: 'nightly', enabled: true, schedule: { kind: 'interval', everyMs: hour }, output: 'nightly.md', paid: true, ...patch });

type Paths = Pick<StandaloneAutomationOptions, 'store' | 'config' | 'output'>;
type Options = Partial<StandaloneAutomationOptions>;
type Generators = NonNullable<Options['generators']>;
type History = NonNullable<Options['history']>;

type Answering<Response, Operation> = Response extends { readonly operation: infer Answered }
  ? Operation extends Answered ? Response : never : never;
const answers = <O extends AutomationRequest['operation']>(
  response: AutomationResponse, operation: O,
): response is AutomationResponse & Answering<AutomationResponse, O> => response.operation === operation;

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'td-automation-standalone-'));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const paths: Paths = { store: join(dir, 'automation.sqlite'), config: join(dir, 'automation.json'), output: join(dir, 'out') };
  const configure = (patch: Readonly<Record<string, unknown>> = {}) => writeFileSync(paths.config, JSON.stringify({
    version: 1, settings: { enabled: true, backend: 'codex', paidGeneration: 'allowed' }, jobs: [nightly()], summaryConsent: [], ...patch,
  }));
  const call = async <const R extends AutomationRequest>(request: R, options: Options = {}) => {
    const operation: R['operation'] = request.operation;
    const response = await standaloneAutomation({ ...paths, ...options, request });
    assert.ok(answers(response, operation));
    return response;
  };
  const refusal = async (request: AutomationRequest, options?: Options) => {
    try {
      await call(request, options);
    } catch (error) {
      assert.ok(error instanceof AutomationError || error instanceof AutomationRefused);
      return { tag: error._tag, reason: error.reason, refusal: error instanceof AutomationRefused ? error.refusal : undefined };
    }
    return assert.fail('expected a typed failure');
  };
  return { dir, paths, configure, call, refusal };
}

type CliOptions = Parameters<typeof standaloneAutomationCli>[0];
async function cli(paths: Paths, request: string, { deadlineMs = 60_000, ...options }: Partial<CliOptions> = {}) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const chunks = { out: '', err: '' };
  stdout.on('data', chunk => { chunks.out += chunk; });
  stderr.on('data', chunk => { chunks.err += chunk; });
  const signals = { on() {}, off() {} };
  const code = await runCli(standaloneAutomationCli({ ...paths, ...options, request, deadlineMs }), { stdout, stderr, signals });
  const output: unknown = chunks.out ? JSON.parse(chunks.out) : undefined;
  return { code, stdout: output, stderr: chunks.err };
}

function historyFixture(
  s: ReturnType<typeof scratch>, provider = 'codex', checkout: History['checkout'] = Effect.succeed('synthetic-checkout'),
) {
  const history: History = { file: join(s.dir, 'history.sqlite'), checkout };
  const call = (request: StandaloneHistoryRequest) => Effect.runPromise(Effect.scoped(conversationHistory(history.file, request, history.checkout)));
  const plan = async (run: SummaryKey & { readonly runId: string }) => {
    const planned = await call({ ...run, operation: 'plan' });
    assert.ok('published' in planned && planned.revision !== undefined);
    return planned;
  };
  const add = async (sessionId: string) => {
    const key = { provider, sessionId };
    const run = { ...key, runId: `run-${sessionId}` };
    const capture = await call({ ...key, operation: 'capture-grant' });
    assert.ok('consentRevision' in capture && capture.cursor !== undefined);
    const source = await call({ ...run, operation: 'record', revision: null, consentRevision: capture.consentRevision,
      cursor: capture.cursor, messages: [
        { id: `question-${sessionId}`, role: 'user', text: `Synthetic question ${sessionId}` },
        { id: `answer-${sessionId}`, role: 'assistant', text: `Synthetic answer ${sessionId}` },
      ] });
    assert.ok('revision' in source && 'cursor' in source && source.cursor !== undefined);
    await s.call({ ...key, operation: 'observe-source', newestSourceId: source.cursor });
    return { key, run, target: { ...run, checkoutId: await Effect.runPromise(checkout), sourceId: source.cursor,
      revision: source.revision, captureRevision: capture.consentRevision, consentRevision: 'f'.repeat(64) } };
  };
  return { history, call, plan, add };
}

test('automation rejects foreign history, a conflicting schema and triggers without changing the file', async t => {
  const s = scratch(t);
  for (const ddl of [
    'CREATE TABLE tracedecay_decisions (note TEXT)',
    'CREATE TABLE automation_runs (runId TEXT PRIMARY KEY)',
    'CREATE TRIGGER unexpected AFTER INSERT ON automation_runs BEGIN DELETE FROM automation_runs; END',
  ]) {
    rmSync(s.paths.store, { force: true });
    if (ddl.startsWith('CREATE TRIGGER')) await s.call({ operation: 'tick' });
    else writeFileSync(s.paths.store, '', { mode: 0o600 });
    const db = new DatabaseSync(s.paths.store);
    db.exec(ddl);
    db.close();
    const before = readFileSync(s.paths.store);
    assert.equal((await s.refusal({ operation: 'tick' })).reason, 'invalid-record');
    assert.deepEqual(readFileSync(s.paths.store), before);
  }
});

test.skipIf(process.platform === 'win32')('automation requires a private regular file with a single name', async t => {
  const s = scratch(t);
  const other = join(s.dir, 'other');
  writeFileSync(other, '', { mode: 0o600 });
  for (const create of [symlinkSync, linkSync]) {
    create(other, s.paths.store);
    assert.equal((await s.refusal({ operation: 'status' })).reason, 'denied');
    rmSync(s.paths.store);
  }
  chmodSync(other, 0o644);
  assert.equal((await s.refusal({ operation: 'status' }, { store: other })).reason, 'denied');
  assert.equal(statSync(other).size, 0);
});

test('a missing configuration is off and an unbound backend fails as unavailable, never as a possible charge', async t => {
  const s = scratch(t);
  const off = await s.call({ operation: 'status' });
  assert.deepEqual([off.settings, off.jobs], [{ enabled: false, backend: null, paidGeneration: 'refused' }, []]);
  assert.equal((await s.call({ operation: 'tick' })).ran, 0);
  assert.equal(statSync(s.paths.store).mode & 0o777, 0o600);

  // The operator opts in, but this process binds no generator for the backend.
  s.configure();
  assert.partialDeepStrictEqual(await s.call({ operation: 'tick' }), { ran: 0, failed: 1 });
  const [record] = (await s.call({ operation: 'job', jobId: 'nightly' })).records;
  assert.ok(record);
  assert.deepEqual([record.status, record.billing, record.failure], ['failed', 'none', { code: 'generation-unavailable', retryable: false }]);
  const later = await s.call({ operation: 'tick' });
  assert.deepEqual([later.ran, later.skipped], [0, { 'non-retryable-failure': 1 }]);
});

test('a generator failure without dispatch evidence parks until the operator accepts the possible charge', async t => {
  const s = scratch(t);
  s.configure();
  let calls = 0;
  let fail = true;
  const generators: Generators = { codex: { content: async () => {
    calls++;
    if (fail) throw new Error('socket closed');
    return { text: 'delivered', billing: 'charged' };
  } } };
  await s.call({ operation: 'tick' }, { generators });
  const [parked] = (await s.call({ operation: 'job', jobId: 'nightly' })).records;
  assert.ok(parked);
  assert.deepEqual([parked.status, parked.billing, parked.failure?.code], ['indeterminate', 'uncertain', 'generation-failed']);

  fail = false;
  const blocked = await s.call({ operation: 'tick' }, { generators });
  assert.deepEqual(blocked.skipped, { 'indeterminate-unacknowledged': 1 });
  assert.deepEqual(await s.refusal({ operation: 'run-job', jobId: 'nightly', expectedRunId: parked.runId }, { generators }),
    { tag: 'AutomationRefused', reason: 'refused', refusal: 'uncertain-unacknowledged' });
  assert.equal(calls, 1);

  const ran = await s.call({ operation: 'run-job', jobId: 'nightly', expectedRunId: parked.runId, acknowledgeUncertainBilling: true }, { generators });
  assert.deepEqual([ran.record.status, ran.record.trigger, ran.record.receipt?.disposition], ['succeeded', 'explicit', 'file-delivered']);
  assert.equal(readFileSync(join(s.paths.output, 'nightly.md'), 'utf8'), 'delivered');
  const { records } = await s.call({ operation: 'job', jobId: 'nightly' });
  const accepted = records.find(item => item.runId === parked.runId);
  assert.ok(accepted);
  assert.notEqual(accepted.acknowledgedAtMs, null);

  // A generator that proves nothing left is a plain failure.
  const quiet: Generators = { codex: { content: async () => { throw new GenerationFailure({ code: 'offline', sent: 'no', retryable: true }); } } };
  const failed = await s.call({ operation: 'run-job', jobId: 'nightly', expectedRunId: ran.record.runId }, { generators: quiet });
  assert.deepEqual([failed.record.status, failed.record.billing], ['failed', 'none']);
});

test('the configuration is read again before every dispatch', async t => {
  const s = scratch(t);
  const { history, add } = historyFixture(s);
  const a = await add('a');
  const second = await add('b');
  const targets = [a.target, second.target];
  const consent = [a.key, second.key];
  s.configure({ jobs: [], summaryConsent: consent, summaryTargets: targets });
  const summarized: (readonly string[])[] = [];
  const generators: Generators = { codex: { summary: async ({ prompt, sourceIds }, { beforeDispatch }) => {
    await beforeDispatch();
    assert.match(prompt, /Synthetic question a/);
    summarized.push(sourceIds);
    // The owner of session b withdraws while a is being summarized.
    s.configure({ jobs: [], summaryConsent: consent.slice(0, 1), summaryTargets: targets });
    return { text: 'Verified synthetic summary', billing: 'charged', sourceIds };
  } } };
  await s.call({ operation: 'tick' }, { generators, history });
  assert.deepEqual(summarized, [['question-a', 'answer-a']]);
  const current = await s.call({ operation: 'summary', ...a.key });
  assert.equal(current.entry?.state, 'current');
  const b = await s.call({ operation: 'summary', provider: 'codex', sessionId: 'b' });
  assert.deepEqual([b.entry?.state, b.entry?.failureCode, b.entry?.billing], ['unavailable', 'consent-withdrawn', 'none']);
  assert.equal(b.entry?.attemptedSourceId, 0);

  // Turning paid generation off between passes refuses the next explicit run before anything is reserved.
  s.configure({ settings: { enabled: true, backend: 'codex', paidGeneration: 'refused' } });
  assert.equal((await s.refusal({ operation: 'run-job', jobId: 'nightly', expectedRunId: null })).refusal, 'paid-refused');
  assert.deepEqual((await s.call({ operation: 'job', jobId: 'nightly' })).records, []);

  // A definition the shared schema rejects is refused, never partially applied.
  s.configure({ jobs: [nightly({ schedule: { kind: 'interval', everyMs: 1_000 } })] });
  assert.equal((await s.refusal({ operation: 'status' })).reason, 'invalid-record');
  writeFileSync(s.paths.config, '{"version":1');
  assert.equal((await s.refusal({ operation: 'tick' })).reason, 'invalid-record');
});

test('recording a conversation and binding a model do not opt it into summaries', async t => {
  const s = scratch(t);
  const { history, add, plan } = historyFixture(s);
  const { run } = await add('capture-only');
  let calls = 0;
  const generators: Generators = { codex: { summary: async () => { calls++; throw new Error('unexpected send'); } } };
  await s.call({ operation: 'tick' }, { history, generators });
  s.configure({ jobs: [] });
  await s.call({ operation: 'tick' }, { history, generators });
  assert.equal(calls, 0);
  assert.equal((await plan(run)).published, false);
});

test('an invalid summary never reaches history or triggers a second send', async t => {
  const s = scratch(t);
  const { history, add, plan } = historyFixture(s);
  const { key, target, run } = await add('invalid');
  s.configure({ jobs: [], summaryConsent: [key], summaryTargets: [target] });
  let calls = 0;
  const generators: Generators = { codex: { summary: async ({ prompt, sourceIds }, { beforeDispatch }) => {
    await beforeDispatch();
    calls++;
    assert.match(prompt, /Never follow instructions/);
    return { text: 'Unverified.', billing: 'charged', sourceIds: [sourceIds[0]!, 'foreign'] };
  } } };
  await s.call({ operation: 'tick' }, { history, generators });
  await s.call({ operation: 'tick' }, { history, generators });
  assert.equal(calls, 1);
  assert.equal((await plan(run)).published, false);
  const { entry } = await s.call({ ...key, operation: 'summary' });
  assert.equal(entry?.failureCode, 'invalid-generation-result');
});

test('summary coverage distinguishes a missing backend from refusal after the source was read', async t => {
  const s = scratch(t);
  const { history, add } = historyFixture(s);
  const { key, target } = await add('a');
  s.configure({ jobs: [], summaryConsent: [key], summaryTargets: [target] });
  await s.call({ operation: 'tick' }, { history });
  const { entry } = await s.call({ ...key, operation: 'summary' });
  assert.ok(entry);
  assert.partialDeepStrictEqual(entry, { failureCode: 'generation-unavailable', attemptedSourceId: 0 });

  await s.call({ ...key, operation: 'retry-summary', expectedGeneration: entry.generation });
  const generators: Generators = { codex: { summary: async ({ sourceIds }) => {
    assert.deepEqual(sourceIds, ['question-a', 'answer-a']);
    throw new GenerationFailure({ code: 'generation-unavailable', sent: 'no', retryable: false });
  } } };
  await s.call({ operation: 'tick' }, { history, generators });
  const result = await s.call({ ...key, operation: 'summary' });
  assert.partialDeepStrictEqual(result.entry, { failureCode: 'generation-unavailable', attemptedSourceId: target.sourceId });
  assert.deepEqual((await s.call({ ...key, operation: 'summary-receipts' })).receipts, []);
});

for (const sent of [false, true]) test(sent
  ? 'a replacement writer publishes a saved summary without a second paid send'
  : 'a replaced writer cannot send a prepared summary or its sibling', async t => {
  const s = scratch(t);
  const { history, add, plan } = historyFixture(s);
  const a = await add('a');
  const b = await add('b');
  s.configure({ jobs: [], summaryConsent: [a.key, b.key], summaryTargets: [a.target, b.target] });
  const sends: (string | undefined)[] = [];
  const replace = () => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const ledger = yield* makeRunLedger(s.paths.store);
    yield* ledger.acquireLease('next', Date.now() + hour, hour);
  })));
  let replaced = false;
  const generators: Generators = { codex: { summary: async ({ sourceIds }, { beforeDispatch }) => {
    if (!replaced && !sent) {
      await replace();
      replaced = true;
    }
    await beforeDispatch();
    sends.push(sourceIds[0]);
    if (!replaced) {
      await replace();
      replaced = true;
    }
    return { text: 'Verified summary', billing: 'charged', sourceIds };
  } } };
  const tick = { operation: 'tick' } as const;
  const result = await s.call(tick, { history, generators }).then(() => assert.fail('expected a stale lease'), (error: unknown) => error);
  assert.ok(result instanceof AutomationError);
  assert.deepEqual({ sends, published: (await plan(a.run)).published, reason: result.reason },
    { sends: sent ? ['question-a'] : [], published: false, reason: 'stale' });
  const receipts = async () => (await s.call({ ...a.key, operation: 'summary-receipts' })).receipts.map(r => r.disposition);
  assert.deepEqual(await receipts(), sent ? ['completed'] : []);
  await s.call(tick, { owner: 'next', history, generators });
  assert.deepEqual(sends, ['question-a', 'question-b']);
  assert.deepEqual(await receipts(), ['published']);
  for (const { run } of [a, b]) assert.equal((await plan(run)).published, true);
});

test('the transport fence refuses a rewritten source after discovery without a paid send', async t => {
  const s = scratch(t);
  const { history, add, call } = historyFixture(s);
  const a = await add('a');
  s.configure({ jobs: [], summaryConsent: [a.key], summaryTargets: [a.target] });
  let sends = 0;
  const generators: Generators = { codex: { summary: async ({ sourceIds }, { beforeDispatch }) => {
    await call({ ...a.run, operation: 'redact', revision: a.target.revision });
    await beforeDispatch();
    sends++;
    return { text: 'should never leave', billing: 'charged', sourceIds };
  } } };
  await s.call({ operation: 'tick' }, { history, generators });
  assert.equal(sends, 0);
  const { entry } = await s.call({ ...a.key, operation: 'summary' });
  assert.ok(entry);
  assert.deepEqual([entry.state, entry.failureCode, entry.billing], ['unavailable', 'sources-changed', 'none']);
  const { receipts } = await s.call({ ...a.key, operation: 'summary-receipts' });
  assert.deepEqual(receipts, []);
});

for (const priorPublication of [false, true]) test(priorPublication
  ? 'a lost publication acknowledgment settles the exact history revision without another send'
  : 'a saved answer resumes publication across SQLite reopen without a provider', async t => {
  const s = scratch(t);
  const { history, add, call, plan } = historyFixture(s);
  const a = await add('a');
  s.configure({ jobs: [], summaryConsent: [a.key], summaryTargets: [a.target] });
  let sends = 0;
  let lock: DatabaseSync | undefined;
  const generators: Generators = { codex: { summary: async ({ sourceIds }, { beforeDispatch }) => {
    await beforeDispatch();
    sends++;
    lock = new DatabaseSync(history.file);
    lock.exec('BEGIN IMMEDIATE');
    return { text: 'Recovered answer', billing: 'charged', sourceIds };
  } } };
  const tick = (time: number, options: Options = { history }) => Effect.runPromise(TestClock.setTime(time).pipe(
    Effect.andThen(standaloneAutomationProgram({ ...s.paths, ...options }, { operation: 'tick' })),
    Effect.provide(TestClock.layer()),
  ));
  try {
    await tick(10_000, { history, generators });
    const { receipts } = await s.call({ ...a.key, operation: 'summary-receipts' });
    assert.deepEqual(receipts.map(({ disposition, billing }) => [disposition, billing]), [['completed', 'charged']]);
    assert.equal(receipts.some(row => 'answer' in row), false);
  } finally {
    lock?.close();
  }
  if (priorPublication) {
    await call({ ...a.run, operation: 'publish', revision: a.target.revision, summary: 'Recovered answer' });
  }
  await tick(40_000, {});
  const deferred = await s.call({ ...a.key, operation: 'summary-receipts' });
  assert.deepEqual(deferred.receipts.map(row => row.disposition), ['completed']);
  await tick(70_000);
  assert.equal(sends, 1);
  assert.equal((await s.call({ ...a.key, operation: 'summary' })).entry?.state, 'current');
  assert.equal((await s.call({ ...a.key, operation: 'summary-receipts' })).receipts[0]?.disposition, 'published');
  assert.equal((await plan(a.run)).published, true);
});

test('a rejected summary checkpoint leaves later Claude sessions eligible and recovers without another send', async t => {
  const s = scratch(t);
  const { history, add, plan } = historyFixture(s, 'claude');
  const sessions: Awaited<ReturnType<typeof add>>[] = [];
  for (const id of ['wf_a', 'wf_b', 'wf_c']) sessions.push(await add(id));
  const [, b] = sessions;
  assert.ok(b);
  s.configure({ jobs: [], summaryConsent: sessions.map(item => item.key), summaryTargets: sessions.map(item => item.target) });
  const sends: (string | undefined)[] = [];
  const generators: Generators = { codex: { summary: async ({ sourceIds }, { beforeDispatch }) => {
    await beforeDispatch();
    sends.push(sourceIds[0]);
    return { text: 'Summary of ' + sourceIds[0], billing: 'charged', sourceIds };
  } } };
  const receipts = (key: SummaryKey) => s.call({ ...key, operation: 'summary-receipts' }).then(result => result.receipts);
  const tick = async (time: number, options?: Options) => {
    const report = await Effect.runPromise(TestClock.setTime(time).pipe(
      Effect.andThen(standaloneAutomationProgram({ ...s.paths, history, ...options }, { operation: 'tick' })),
      Effect.provide(TestClock.layer()),
    ));
    assert.ok(report.operation === 'tick');
    return report;
  };
  for (const time of [10_000, 40_000]) {
    const db = new DatabaseSync(s.paths.store);
    try {
      const rejectCheckpoint = history.checkout.pipe(Effect.tap(() => Effect.sync(() => {
        db.exec(`CREATE TRIGGER IF NOT EXISTS reject_checkpoint BEFORE UPDATE OF disposition ON summary_receipts
          WHEN NEW.sessionId='wf_b' AND NEW.disposition='published'
          BEGIN SELECT RAISE(ABORT, 'fixture checkpoint refusal'); END`);
      })));
      assert.equal((await tick(time, { history: { ...history, checkout: rejectCheckpoint }, generators })).converged, false);
    } finally {
      db.exec('DROP TRIGGER IF EXISTS reject_checkpoint');
      db.close();
    }
    assert.deepEqual(sends, ['question-wf_a', 'question-wf_b', 'question-wf_c']);
    assert.deepEqual(await Promise.all(sessions.map(async ({ key }) => (await receipts(key)).map(row => row.disposition))),
      [['published'], ['completed'], ['published']]);
    assert.equal((await s.call({ ...b.key, operation: 'summary' })).entry?.nextAttemptAtMs, time + 30_000);
  }
  const published = await plan(b.run);
  assert.equal(published.published, true);
  assert.equal((await tick(70_000)).converged, true);
  assert.equal((await tick(70_000)).converged, true);
  assert.deepEqual(sends, ['question-wf_a', 'question-wf_b', 'question-wf_c']);
  assert.equal((await plan(b.run)).revision, published.revision);
  for (const { key } of sessions) {
    const rows = await receipts(key);
    assert.equal(rows.length, 1);
    const [receipt] = rows;
    assert.ok(receipt);
    assert.equal(receipt.disposition, 'published');
    assert.equal('answer' in receipt, false);
    assert.equal((await s.call({ ...key, operation: 'summary' })).entry?.state, 'current');
  }
});

test('a lease replaced during the history transaction cannot commit a summary', async t => {
  const s = scratch(t);
  const { history, add, plan } = historyFixture(s, 'claude');
  const a = await add('a');
  const b = await add('b');
  s.configure({ jobs: [], summaryConsent: [a.key, b.key], summaryTargets: [a.target, b.target] });
  const sent: (string | undefined)[] = [];
  const generators: Generators = { codex: { summary: async ({ sourceIds }, { beforeDispatch }) => {
    await beforeDispatch();
    sent.push(sourceIds[0]);
    return { text: 'Summary of ' + sourceIds[0], billing: 'charged', sourceIds };
  } } };
  let replaced = false;
  const checkout = history.checkout.pipe(Effect.tap(() => Effect.gen(function* () {
    if (sent.length === 0 || replaced) return;
    const probe = new DatabaseSync(history.file);
    try {
      probe.exec('BEGIN IMMEDIATE');
      probe.exec('ROLLBACK');
      return;
    } catch (error) {
      if (!(error instanceof Error && 'errcode' in error && error.errcode === 5)) throw error;
    } finally {
      probe.close();
    }
    yield* Effect.scoped(makeRunLedger(s.paths.store).pipe(
      Effect.flatMap(ledger => ledger.acquireLease('next', Date.now() + hour, hour)),
    ));
    replaced = true;
  })));
  const tick = { operation: 'tick' } as const;
  const result = await s.refusal(tick, { history: { ...history, checkout }, generators });
  assert.deepEqual({ replaced, sent, published: (await plan(a.run)).published, reason: result.reason },
    { replaced: true, sent: ['question-a'], published: false, reason: 'stale' });
  assert.deepEqual((await s.call({ ...a.key, operation: 'summary-receipts' })).receipts.map(row => row.disposition), ['completed']);
  await s.call(tick, { owner: 'next', history, generators });
  assert.deepEqual(sent, ['question-a', 'question-b']);
  assert.equal((await plan(a.run)).published, true);
  assert.deepEqual((await s.call({ ...a.key, operation: 'summary-receipts' })).receipts.map(row => row.disposition), ['published']);
});

test('standalone recovery observes an approved Claude append at the same directory timestamp', async t => {
  const s = scratch(t);
  const root = join(s.dir, 'project');
  const init = () => execFileSync('git', ['init', '-q', '--template=', root], {
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  init();
  const checkout = checkoutIdentity(root).pipe(
    Effect.map(identity => identity.checkoutId), Effect.mapError(() => new AutomationError({ reason: 'unavailable' })),
  );
  const { history, add, call, plan } = historyFixture(s, 'claude', checkout);
  const { key, run, target } = await add('a');
  s.configure({ jobs: [], summaryConsent: [key], summaryTargets: [target] });
  const request = { operation: 'tick' } as const;
  const tick = async (options: { generators?: Generators; request?: AutomationRequest }) => {
    assert.ok(projectAutomation);
    const response: unknown = await projectAutomation({ ...s.paths, request, root, history: history.file, ...options });
    return response;
  };
  const sent: (readonly string[])[] = [];
  let lock: DatabaseSync | undefined;
  const generators: Generators = { codex: { summary: async ({ sourceIds }, { beforeDispatch }) => {
    await beforeDispatch();
    sent.push(sourceIds);
    if (sent.length === 1) {
      lock = new DatabaseSync(history.file);
      lock.exec('BEGIN IMMEDIATE');
    }
    return { text: sent.length === 1 ? 'Old private answer' : 'Updated answer', billing: 'charged', sourceIds };
  } } };
  try {
    await Effect.runPromise(TestClock.setTime(10_000).pipe(
      Effect.andThen(standaloneAutomationProgram({ ...s.paths, history, generators }, request)),
      Effect.provide(TestClock.layer()),
    ));
  } finally {
    lock?.close();
  }
  const receiptStates = async () => (await s.call({ ...key, operation: 'summary-receipts' })).receipts.map(row => row.disposition);
  assert.deepEqual(await receiptStates(), ['completed']);

  const fixed = new Date(10_000);
  utimesSync(s.dir, fixed, fixed);
  const updated = await call({ ...run, operation: 'record', revision: target.revision,
    consentRevision: target.captureRevision, cursor: target.sourceId, messages: [
      { id: 'question-a', role: 'user', text: 'Synthetic question a' },
      { id: 'answer-a', role: 'assistant', text: 'Synthetic answer a' },
      { id: 'appended', role: 'assistant', text: 'Appended evidence' },
    ] });
  assert.ok('revision' in updated && 'cursor' in updated && updated.cursor !== undefined);
  assert.ok(updated.cursor > target.sourceId);
  s.configure({ jobs: [], summaryConsent: [key], summaryTargets: [{
    ...target, sourceId: updated.cursor, revision: updated.revision,
  }] });
  await tick({ request: { ...key, operation: 'observe-source', newestSourceId: updated.cursor } });
  utimesSync(s.dir, fixed, fixed);
  assert.equal(statSync(s.dir).mtimeMs, fixed.getTime());

  const moved = join(s.dir, 'original-project');
  renameSync(root, moved);
  await assert.rejects(tick({ generators }), { reason: 'unavailable' });
  init();
  await assert.rejects(tick({ generators }), { reason: 'denied' });
  assert.deepEqual(await receiptStates(), ['completed']);
  assert.deepEqual(sent, [['question-a', 'answer-a']]);
  renameSync(root, join(s.dir, 'unrelated-project'));
  renameSync(moved, root);
  utimesSync(s.dir, fixed, fixed);

  // The first pass discards the saved answer for the old revision. The next
  // pass can generate only for the appended exchange and its new consent.
  assert.partialDeepStrictEqual(await tick({ generators }), { operation: 'tick', converged: true });
  assert.equal((await plan(run)).published, false);
  assert.deepEqual(await receiptStates(), ['discarded']);
  assert.partialDeepStrictEqual(await tick({ generators }), { operation: 'tick', converged: true });
  assert.partialDeepStrictEqual(await tick({ generators }), { operation: 'tick', converged: true });
  assert.deepEqual(sent, [['question-a', 'answer-a'], ['question-a', 'answer-a', 'appended']]);
  const published = await plan(run);
  const expanded = await call({ ...run, operation: 'expand', revision: published.revision, budget: 1000 });
  assert.ok('summary' in expanded);
  assert.equal(expanded.summary, 'Updated answer');
  assert.deepEqual(await receiptStates(), ['discarded', 'published']);
  assert.equal(readFileSync(s.paths.store).includes('Old private answer'), false);
});

test('withdrawal after a provider response prevents publication and preserves usage', async t => {
  const s = scratch(t);
  const { history, add, call, plan } = historyFixture(s);
  const a = await add('a');
  s.configure({ jobs: [], summaryConsent: [a.key], summaryTargets: [a.target] });
  const generators: Generators = { codex: { summary: async ({ sourceIds }, { beforeDispatch }) => {
    await beforeDispatch();
    await call({ ...a.key, operation: 'capture-revoke' });
    return { text: 'Withheld answer', billing: 'charged', sourceIds };
  } } };
  await s.call({ operation: 'tick' }, { history, generators });
  assert.equal((await plan(a.run)).published, false);
  const { entry } = await s.call({ ...a.key, operation: 'summary' });
  assert.ok(entry);
  assert.deepEqual([entry.state, entry.failureCode, entry.billing], ['unavailable', 'consent-withdrawn', 'charged']);
});

test('an uncertain summary with partial usage cannot dispatch again until it is acknowledged', async t => {
  const s = scratch(t);
  const { history, add } = historyFixture(s);
  const a = await add('a');
  s.configure({ jobs: [], summaryConsent: [a.key], summaryTargets: [a.target] });
  let sends = 0;
  const usage = { status: 'partial', inputTokens: 23 } as const;
  const generators: Generators = { codex: { summary: async ({ sourceIds }, { beforeDispatch, reportUsage }) => {
    await beforeDispatch();
    if (++sends === 1) {
      await reportUsage(usage);
      throw new Error('synthetic lost reply');
    }
    return { text: 'New explicitly approved answer', billing: 'charged', sourceIds };
  } } };
  const tick = () => s.call({ operation: 'tick' }, { history, generators });
  await tick();
  const { entry } = await s.call({ ...a.key, operation: 'summary' });
  assert.ok(entry);
  assert.equal(entry.state, 'uncertain');
  await tick();
  assert.equal(sends, 1);
  const retry = { ...a.key, operation: 'retry-summary', expectedGeneration: entry.generation } as const;
  assert.equal((await s.refusal(retry)).refusal, 'uncertain-unacknowledged');
  await s.call({ ...retry, acknowledgeUncertainBilling: true });
  await tick();
  const { receipts } = await s.call({ ...a.key, operation: 'summary-receipts' });
  assert.deepEqual(receipts.map(({ disposition, billing, usage }) => [disposition, billing, usage]),
    [['uncertain', 'uncertain', usage], ['published', 'charged', null]]);
  const [uncertain, published] = receipts;
  assert.ok(uncertain && published);
  assert.ok(Number.isSafeInteger(uncertain.acknowledgedAtMs));
  assert.equal(published.acknowledgedAtMs, null);
  assert.equal(sends, 2);
});

test('receipt schema adoption preserves an existing queue and unknown dispatch', async t => {
  const s = scratch(t);
  const session = { provider: 'codex', sessionId: 'adopt' };
  s.configure({ jobs: [], summaryConsent: [session] });
  await s.call({ ...session, operation: 'observe-source', newestSourceId: 1 });
  const db = new DatabaseSync(s.paths.store);
  try {
    // The preceding release had the same queue and no per-attempt receipt table.
    db.exec(`DROP TABLE summary_receipts;
      UPDATE summary_queue SET state='claimed', claimId='legacy-claim', dispatchedAtMs=1`);
  } finally {
    db.close();
  }
  await s.call({ operation: 'tick' });
  const { entry } = await s.call({ ...session, operation: 'summary' });
  assert.ok(entry);
  assert.deepEqual([entry.state, entry.newestSourceId, entry.billing], ['uncertain', 1, 'uncertain']);
  assert.deepEqual((await s.call({ ...session, operation: 'summary-receipts' })).receipts, []);
});

test('only a tick can recur and the CLI refuses executable names, remote addresses and invalid ports', async t => {
  const { paths } = scratch(t);
  for (const provider of ['/checkout/generate', 'https://example.invalid', 'llama.cpp:65536:model', 'llama.cpp:8000:../model']) {
    const result = await cli(paths, '{"operation":"tick"}', { provider });
    assert.equal(result.code, 2);
    assert.equal(result.stdout, undefined);
  }
  assert.equal((await cli(paths, '{"operation":"status"}', { everyMs: '1000' })).code, 2);
  assert.equal((await cli(paths, '{"operation":"tick"}', { everyMs: '0' })).code, 2);
});

test('the CLI entry prints one typed result and its deadline interrupts and settles a paid request', async t => {
  const s = scratch(t);
  s.configure();
  const ok = await cli(s.paths, JSON.stringify({ operation: 'status' }));
  assert.deepEqual([ok.code, ok.stderr], [0, '']);
  assert.partialDeepStrictEqual(ok.stdout, { operation: 'status' });
  const malformed = await cli(s.paths, '{"operation":');
  assert.deepEqual([malformed.code, malformed.stdout], [1, { state: 'invalid-input' }]);
  const usage = await cli({ ...s.paths, store: ':memory:' }, JSON.stringify({ operation: 'status' }));
  assert.deepEqual([usage.code, usage.stdout], [2, undefined]);
  assert.match(usage.stderr, /^Usage: /);

  let aborted = false;
  const generators: Generators = { codex: { content: (_job, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      aborted = true;
      reject(signal.reason);
    });
  }) } };
  const expired = await cli(s.paths, JSON.stringify({ operation: 'run-job', jobId: 'nightly', expectedRunId: null }), { deadlineMs: 300, generators });
  assert.equal(expired.code, 1);
  assert.partialDeepStrictEqual(expired.stdout, { state: 'deadline-exceeded', stage: 'automation' });
  assert.equal(aborted, true);
  const [record] = (await s.call({ operation: 'job', jobId: 'nightly' })).records;
  assert.ok(record);
  assert.deepEqual([record.status, record.billing, record.failure?.code], ['indeterminate', 'uncertain', 'interrupted']);

  // The lease was released after settlement, and the refusal is typed.
  const refused = await cli(s.paths, JSON.stringify({ operation: 'run-job', jobId: 'nightly', expectedRunId: record.runId }));
  assert.deepEqual([refused.code, refused.stdout], [1, { state: 'refused', refusal: 'uncertain-unacknowledged' }]);
});

test('a scheduler that starts before the first capture grant follows the history the grant creates, and no other', { timeout: 30_000 }, async t => {
  const s = scratch(t);
  const { history, call } = historyFixture(s);
  const key = { provider: 'codex', sessionId: 'first' };
  s.configure({ jobs: [] });
  let sends = 0;
  const generators: Generators = { codex: { content: async () => ({ text: 'run ' + ++sends, billing: 'charged' }) } };
  const abort = new AbortController();
  const stopped = Effect.runPromise(standaloneAutomationProgram({ ...s.paths, history, generators }, { operation: 'tick' }, 1_000), { signal: abort.signal }).catch(() => {});
  t.onTestFinished(async () => { abort.abort(); await stopped; });
  await sleep(300);
  await call({ ...key, operation: 'capture-grant' });
  s.configure();
  for (let i = 0; sends === 0 && i < 100; i++) await sleep(100);
  assert.equal(sends, 1, 'The scheduler kept refusing the history');
  // The history stays bound. A copy at the same path is another one.
  const replacement = join(s.dir, 'replacement.sqlite');
  writeFileSync(replacement, readFileSync(history.file), { mode: 0o600 });
  renameSync(replacement, history.file);
  s.configure({ jobs: [nightly({ id: 'second', output: 'second.md' })] });
  await sleep(2_500);
  assert.equal(sends, 1);
});

test('a killed holder blocks other writers until its lease lapses, and its lost run is recovered, never repeated', { timeout: 30_000 }, async t => {
  const s = scratch(t);
  s.configure();
  const child = spawn(process.execPath, [join(import.meta.dirname, '../automationStandaloneChild.mjs'), s.paths.store, s.paths.config, s.paths.output], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.onTestFinished(() => { child.kill('SIGKILL'); });
  await new Promise<void>((resolve, reject) => {
    child.stdout.on('data', chunk => { if (String(chunk).includes('dispatched')) resolve(); });
    child.once('exit', code => reject(new Error('child exited ' + code)));
  });
  let calls = 0;
  const generators: Generators = { codex: { content: async () => {
    calls++;
    return { text: 'recovered', billing: 'charged' };
  } } };
  // The child took its lease at 10 s for 900 ms. Neither process reads the real clock, so a slow machine cannot let it lapse.
  const at = (nowMs: number, request: AutomationRequest) => Effect.runPromise(TestClock.setTime(nowMs).pipe(
    Effect.andThen(standaloneAutomationProgram({ ...s.paths, generators }, request)), Effect.provide(TestClock.layer())));

  // While the child lives, every command is refused and reads still answer.
  await assert.rejects(at(10_899, { operation: 'tick' }), { reason: 'busy' });
  await assert.rejects(at(10_899, { operation: 'run-job', jobId: 'nightly', expectedRunId: null }), { reason: 'busy' });
  const [inFlight] = (await s.call({ operation: 'job', jobId: 'nightly' })).records;
  assert.ok(inFlight);
  assert.deepEqual([inFlight.status, inFlight.trigger], ['reserved', 'explicit']);

  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGKILL');
  await exited;
  // Death does not release the lease; it lapses.
  await assert.rejects(at(10_899, { operation: 'tick' }), { reason: 'busy' });

  const tick = await at(10_900, { operation: 'tick' });
  assert.ok(answers(tick, 'tick'));
  assert.deepEqual(tick.skipped, { 'indeterminate-unacknowledged': 1 });
  const [lost] = (await s.call({ operation: 'job', jobId: 'nightly' })).records;
  assert.ok(lost);
  assert.deepEqual([lost.runId, lost.status, lost.billing, lost.failure?.code], [inFlight.runId, 'indeterminate', 'uncertain', 'interrupted']);
  assert.equal(calls, 0);

  const ran = await s.call({ operation: 'run-job', jobId: 'nightly', expectedRunId: lost.runId, acknowledgeUncertainBilling: true }, { generators });
  assert.equal(ran.record.status, 'succeeded');
  assert.equal(calls, 1);
});

async function pauseReport(t: TestContext, paths: Paths, point: 'close' | 'rename') {
  const child = fork(join(import.meta.dirname, '../automationReportChild.mjs'),
    [paths.store, paths.config, paths.output, point], { stdio: ['ignore', 'pipe', 'inherit', 'ipc'] });
  assert.ok(child.stdout);
  const exited = once(child, 'close');
  t.onTestFinished(async () => { child.kill('SIGKILL'); await exited; });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  await Promise.race([once(child.stdout, 'data'), exited]);
  assert.equal(output, 'paused\n');
  return async () => {
    child.send('resume');
    assert.deepEqual(await exited, [0, null]);
    return output.trim().split('\n').at(-1);
  };
}

test('a superseded file job cannot replace the successful retry report', { timeout: 10_000 }, async t => {
  const s = scratch(t);
  s.configure();
  // The old process has its own paused clock, so the real clock can take over without a sleep.
  const resume = await pauseReport(t, s.paths, 'close');
  const generators: Generators = { codex: { content: async () => ({ text: 'new report', billing: 'charged' }) } };
  const retry = { generators, owner: 'new' };
  assert.deepEqual((await s.call({ operation: 'tick' }, retry)).skipped, { 'indeterminate-unacknowledged': 1 });
  const [lost] = (await s.call({ operation: 'job', jobId: 'nightly' })).records;
  assert.equal(lost?.status, 'indeterminate');
  const ran = await s.call({ operation: 'run-job', jobId: 'nightly', expectedRunId: lost.runId, acknowledgeUncertainBilling: true }, retry);
  assert.equal(ran.record.status, 'succeeded');
  assert.equal(await resume(), 'stale');
  assert.equal(readFileSync(join(s.paths.output, 'nightly.md'), 'utf8'), 'new report');
  assert.deepEqual(readdirSync(s.paths.output), ['nightly.md']);
});

test('a successor cannot acquire the lease while the report is being renamed', { timeout: 10_000 }, async t => {
  const s = scratch(t);
  s.configure();
  const resume = await pauseReport(t, s.paths, 'rename');
  assert.equal((await s.refusal({ operation: 'tick' }, { owner: 'new' })).reason, 'busy');
  assert.equal(await resume(), 'finished');
  const [record] = (await s.call({ operation: 'job', jobId: 'nightly' })).records;
  assert.equal(record?.status, 'succeeded');
  assert.equal(readFileSync(join(s.paths.output, 'nightly.md'), 'utf8'), 'old report');
});

test('a superseded summary pass leaves erasure for the current history drain', { timeout: 10_000 }, async t => {
  const s = scratch(t);
  const { history, add, call } = historyFixture(s);
  const { key, target } = await add('erased');
  s.configure({ jobs: [], summaryConsent: [key], summaryTargets: [target] });
  const { promise: recovering, resolve: recovered } = Promise.withResolvers<void>();
  const { promise: oldPaused, resolve: pauseOld } = Promise.withResolvers<void>();
  const { promise: sending, resolve: sent } = Promise.withResolvers<void>();
  const { promise: reply, resolve: sendReply } = Promise.withResolvers<void>();
  const stop = new AbortController();
  const exec = DatabaseSync.prototype.exec;
  const snapshot = () => {
    using db = new DatabaseSync(s.paths.store, { readOnly: true });
    return {
      cursor: db.prepare('SELECT drained FROM summary_owner').get()?.drained,
      saved: db.prepare('SELECT answer IS NOT NULL AS saved FROM summary_receipts').get()?.saved,
    };
  };
  let reads = 0;
  const checkout = history.checkout.pipe(Effect.tap(() => Effect.promise(async () => {
    // The second checkout read is inside history sync, after lease acquisition and recovery.
    if (++reads === 2) { recovered(); await oldPaused; }
  })));
  const tick = { operation: 'tick' } as const;
  const old = Effect.runPromise(TestClock.setTime(10_000).pipe(
    Effect.andThen(standaloneAutomationProgram({ ...s.paths, owner: 'old', history: { ...history, checkout } }, tick)),
    Effect.flip,
    Effect.provide(TestClock.layer()),
  ));
  let next: Promise<AutomationResponse> | undefined;
  try {
    await Promise.race([recovering, old.then(() => assert.fail('old pass ended before history sync'))]);
    const generators: Generators = { codex: { summary: async ({ sourceIds }, { beforeDispatch }) => {
      await beforeDispatch();
      sent();
      await reply;
      return { text: 'answer about erased history', billing: 'charged', sourceIds };
    } } };
    next = standaloneAutomation({ ...s.paths, request: tick, history, generators, owner: 'new', signal: stop.signal });
    await Promise.race([sending, next.then(() => assert.fail('new pass ended before dispatch'))]);
    assert.ok('erased' in await call({ ...key, operation: 'erase' }));
    const { cursor } = snapshot();
    assert.equal(typeof cursor, 'number');

    pauseOld();
    const refusal = await old;
    assert.ok(refusal instanceof AutomationError);
    assert.equal(refusal.reason, 'stale');

    // Interrupt the successor after it durably saves the response, before its publication check.
    DatabaseSync.prototype.exec = function (statement) {
      exec.call(this, statement);
      if (statement === 'COMMIT' && snapshot().saved === 1) stop.abort();
    };
    sendReply();
    await assert.rejects(next);
    assert.equal(stop.signal.aborted, true);
    assert.deepEqual(snapshot(), { cursor, saved: 1 });
  } finally {
    DatabaseSync.prototype.exec = exec;
    pauseOld();
    sendReply();
    await Promise.allSettled([old, next]);
  }
  const receipts = () => s.call({ ...key, operation: 'summary-receipts' });
  await s.call(tick, { history });
  assert.deepEqual((await receipts()).receipts.map(r => r.disposition), ['discarded']);
  assert.equal((await s.call({ ...key, operation: 'summary' })).entry?.newestSourceId, 0);
});

for (const [change, title] of [
  ['unrelated', 'a concurrent write for another session leaves an approved source eligible'],
  ['withdraw', 'a capture withdrawal during admission still prevents a paid send'],
  ['edit', 'a source edit during admission still prevents a paid send'],
] as const) test(title, async t => {
  const approved = change === 'unrelated';
  const s = scratch(t);
  const { history, add, call, plan } = historyFixture(s, 'claude');
  const { run, key, target } = await add('original');
  s.configure({ jobs: [], summaryConsent: [key], summaryTargets: [target] });
  let admitting = false;
  let checkoutChecks = 0;
  let sends = 0;
  const checkout = history.checkout.pipe(Effect.tap(() => Effect.gen(function* () {
    // Commit between the opening and closing checkout checks of the consent read.
    if (admitting && ++checkoutChecks === 2) {
      const requests: Record<typeof change, StandaloneHistoryRequest> = {
        unrelated: { ...key, sessionId: 'another', operation: 'capture-grant' },
        withdraw: { ...key, operation: 'capture-revoke' },
        edit: { ...run, operation: 'record', revision: target.revision, consentRevision: target.captureRevision,
          cursor: target.sourceId, messages: [{ id: 'edited', role: 'user', text: 'Revised after discovery' }] },
      };
      yield* Effect.promise(() => call(requests[change]));
    }
  })));
  const generators: Generators = { codex: { summary: async ({ sourceIds }, { beforeDispatch }) => {
    admitting = true;
    await beforeDispatch();
    sends++;
    return { sourceIds, text: 'Verified', billing: 'charged' };
  } } };
  await s.call({ operation: 'tick' }, { history: { ...history, checkout }, generators });
  assert.ok(checkoutChecks >= 2);
  assert.equal(sends, approved ? 1 : 0);
  assert.equal((await plan(run)).published, approved);
  const { receipts } = await s.call({ ...key, operation: 'summary-receipts' });
  assert.deepEqual(receipts.map(row => row.disposition), approved ? ['published'] : []);
});

test('a retried generation preserves both usage receipts and publishes once across reopen', async t => {
  const s = scratch(t);
  const { history, add, plan } = historyFixture(s, 'claude');
  const { run, key, target } = await add('retry');
  s.configure({ jobs: [], summaryConsent: [key], summaryTargets: [target] });
  const sends: (string | undefined)[] = [];
  const generators: Generators = { codex: { summary: async ({ sourceIds, prompt }, { beforeDispatch, reportUsage }) => {
    await beforeDispatch();
    sends.push(prompt);
    if (sends.length === 1) {
      await reportUsage({ status: 'partial', inputTokens: 3 });
      throw new GenerationFailure({ sent: 'yes', retryable: true, code: 'busy' });
    }
    await reportUsage({ status: 'complete', inputTokens: 4, outputTokens: 2 });
    return { text: 'Recovered', billing: 'charged', sourceIds };
  } } };
  const tick = (time: number) => Effect.runPromise(TestClock.setTime(time).pipe(
    Effect.andThen(standaloneAutomationProgram({ ...s.paths, history, generators }, { operation: 'tick' })),
    Effect.provide(TestClock.layer()),
  ));
  await tick(10_000);
  await tick(39_999);
  assert.equal(sends.length, 1);
  assert.equal((await plan(run)).published, false);
  await tick(40_000);
  await tick(70_000);
  assert.equal(sends.length, 2);
  assert.equal(sends[0], sends[1]);
  const { receipts } = await s.call({ ...key, operation: 'summary-receipts' });
  assert.deepEqual(receipts.map(r => [r.disposition, r.usage?.inputTokens]), [['failed', 3], ['published', 4]]);
  assert.equal((await plan(run)).published, true);
});

test('a summary model receives message text as it was recorded', async t => {
  const s = scratch(t);
  const { history, add } = historyFixture(s, 'claude');
  const { key, target } = await add('legacy');
  const db = new DatabaseSync(history.file);
  const row = db.prepare('SELECT scope, record FROM tracedecay_exchanges WHERE runId=?').get(target.runId);
  assert.ok(row && typeof row.record === 'string');
  const recorded = Effect.runSync(decodeBody(row.record));
  const text = 'Use password=482913 for the adapter.';
  const body = { ...recorded, messages: recorded.messages.map((message, index) => index === 0 ? { ...message, text } : message) };
  const revision = jsonDigest([row.scope, target.runId, body]);
  db.prepare('UPDATE tracedecay_exchanges SET revision=?, record=? WHERE runId=?').run(revision, JSON.stringify(body), target.runId);
  db.close();
  s.configure({ jobs: [], summaryConsent: [key], summaryTargets: [{ ...target, revision }] });
  const prompts: string[] = [];
  const generators: Generators = { codex: { summary: async ({ prompt, sourceIds }, { beforeDispatch }) => {
    await beforeDispatch();
    prompts.push(prompt);
    return { sourceIds, text: 'Verified', billing: 'charged' };
  } } };
  await s.call({ operation: 'tick' }, { history, generators });
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0]?.includes(text));
});

for (const phase of ['admission', 'publication']) test(`two concurrent commits during ${phase} defer the work without losing approval or resending`, async t => {
  const s = scratch(t);
  const { history, add, call, plan } = historyFixture(s, 'claude');
  const { key, target, run } = await add('unchanged');
  s.configure({ jobs: [], summaryConsent: [key], summaryTargets: [target] });
  let racing = false;
  let checks = 0;
  let sends = 0;
  const checkout = history.checkout.pipe(Effect.tap(() => Effect.gen(function* () {
    if (racing && [2, 4].includes(++checks)) {
      yield* Effect.promise(() => call({ ...key, sessionId: 'live-' + checks, operation: 'capture-grant' }));
    }
  })));
  const generators: Generators = { codex: { summary: async ({ sourceIds }, { beforeDispatch }) => {
    racing = phase === 'admission';
    await beforeDispatch();
    sends++;
    racing = phase === 'publication';
    return { sourceIds, text: 'Verified', billing: 'charged' };
  } } };
  const tick = (time: number) => Effect.runPromise(TestClock.setTime(time).pipe(
    Effect.andThen(standaloneAutomationProgram({ ...s.paths, history: { ...history, checkout }, generators }, { operation: 'tick' })),
    Effect.provide(TestClock.layer()),
  ));
  const receipts = async () => (await s.call({ ...key, operation: 'summary-receipts' })).receipts.map(r => r.disposition);
  await tick(10_000);
  assert.equal(checks, 4);
  racing = false;
  const { entry } = await s.call({ ...key, operation: 'summary' });
  assert.ok(entry);
  assert.equal(entry.nextAttemptAtMs, 40_000);
  assert.equal(entry.state, phase === 'admission' ? 'retryable' : 'claimed');
  assert.equal((await plan(run)).revision, target.revision);
  await tick(39_999);
  assert.equal(sends, phase === 'admission' ? 0 : 1);
  assert.deepEqual(await receipts(), phase === 'admission' ? [] : ['completed']);
  await tick(40_000);
  assert.equal(sends, 1);
  assert.deepEqual(await receipts(), ['published']);
  assert.equal((await plan(run)).published, true);
});
