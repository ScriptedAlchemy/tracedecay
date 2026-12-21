import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, linkSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import * as Effect from 'effect/Effect';
import * as TestClock from 'effect/testing/TestClock';
import { GenerationFailure } from '../src/automation/contracts.ts';
import { makeRunLedger } from '../src/automation/runLedger.ts';
import { runCli } from '../src/core/exitStatus.ts';
import { standaloneAutomation, standaloneAutomationCli, standaloneAutomationProgram } from '../src/standaloneAutomation.ts';
import { conversationHistory } from '../src/standaloneHistory.ts';

const hour = 3_600_000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const nightly = (patch = {}) => ({ id: 'nightly', enabled: true, schedule: { kind: 'interval', everyMs: hour }, output: 'nightly.md', paid: true, ...patch });

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'td-automation-standalone-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = { store: join(dir, 'automation.sqlite'), config: join(dir, 'automation.json'), output: join(dir, 'out') };
  const configure = (patch = {}) => writeFileSync(paths.config, JSON.stringify({
    version: 1, settings: { enabled: true, backend: 'codex', paidGeneration: 'allowed' }, jobs: [nightly()], summaryConsent: [], ...patch,
  }));
  const call = (request, options = {}) => standaloneAutomation({ ...paths, ...options, request });
  const refusal = async (request, options) => {
    try {
      await call(request, options);
    } catch (error) {
      return { tag: error._tag, reason: error.reason, refusal: error.refusal };
    }
    return assert.fail('expected a typed failure');
  };
  return { dir, paths, configure, call, refusal };
}

async function cli(paths, request, { deadlineMs = 60_000, ...options } = {}) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const chunks = { out: '', err: '' };
  stdout.on('data', chunk => { chunks.out += chunk; });
  stderr.on('data', chunk => { chunks.err += chunk; });
  const signals = { on() {}, off() {} };
  const code = await runCli(standaloneAutomationCli({ ...paths, ...options, request, deadlineMs }), { stdout, stderr, signals });
  return { code, stdout: chunks.out ? JSON.parse(chunks.out) : undefined, stderr: chunks.err };
}

function historyFixture(s) {
  const history = { file: join(s.dir, 'history.sqlite'), checkout: Effect.succeed('synthetic-checkout') };
  const call = request => Effect.runPromise(Effect.scoped(conversationHistory(history.file, request, history.checkout)));
  const add = async sessionId => {
    const key = { provider: 'codex', sessionId };
    const run = { ...key, runId: `run-${sessionId}` };
    const capture = await call({ ...key, operation: 'capture-grant' });
    const source = await call({ ...run, operation: 'record', revision: null, consentRevision: capture.consentRevision,
      cursor: capture.cursor, messages: [
        { id: `question-${sessionId}`, role: 'user', text: `Synthetic question ${sessionId}` },
        { id: `answer-${sessionId}`, role: 'assistant', text: `Synthetic answer ${sessionId}` },
      ] });
    await s.call({ ...key, operation: 'observe-source', newestSourceId: source.cursor });
    return { key, run, target: { ...run, checkoutId: 'synthetic-checkout', sourceId: source.cursor,
      revision: source.revision, captureRevision: capture.consentRevision, consentRevision: 'f'.repeat(64) } };
  };
  return { history, call, add };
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

test('automation requires a private regular file with a single name', { skip: process.platform === 'win32' }, async t => {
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
  assert.deepEqual([record.status, record.billing, record.failure], ['failed', 'none', { code: 'generation-unavailable', retryable: false }]);
  const later = await s.call({ operation: 'tick' });
  assert.deepEqual([later.ran, later.skipped], [0, { 'non-retryable-failure': 1 }]);
});

test('a generator failure without dispatch evidence parks until the operator accepts the possible charge', async t => {
  const s = scratch(t);
  s.configure();
  let calls = 0;
  let fail = true;
  const generators = { codex: { content: async () => {
    calls++;
    if (fail) throw new Error('socket closed');
    return { text: 'delivered', billing: 'charged' };
  } } };
  await s.call({ operation: 'tick' }, { generators });
  const [parked] = (await s.call({ operation: 'job', jobId: 'nightly' })).records;
  assert.deepEqual([parked.status, parked.billing, parked.failure.code], ['indeterminate', 'uncertain', 'generation-failed']);

  fail = false;
  const blocked = await s.call({ operation: 'tick' }, { generators });
  assert.deepEqual(blocked.skipped, { 'indeterminate-unacknowledged': 1 });
  assert.deepEqual(await s.refusal({ operation: 'run-job', jobId: 'nightly', expectedRunId: parked.runId }, { generators }),
    { tag: 'AutomationRefused', reason: 'refused', refusal: 'uncertain-unacknowledged' });
  assert.equal(calls, 1);

  const ran = await s.call({ operation: 'run-job', jobId: 'nightly', expectedRunId: parked.runId, acknowledgeUncertainBilling: true }, { generators });
  assert.deepEqual([ran.record.status, ran.record.trigger, ran.record.receipt.disposition], ['succeeded', 'explicit', 'file-delivered']);
  assert.equal(readFileSync(join(s.paths.output, 'nightly.md'), 'utf8'), 'delivered');
  const { records } = await s.call({ operation: 'job', jobId: 'nightly' });
  assert.notEqual(records.find(item => item.runId === parked.runId).acknowledgedAtMs, null);

  // A generator that proves nothing left is a plain failure.
  const quiet = { codex: { content: async () => { throw new GenerationFailure({ code: 'offline', sent: 'no', retryable: true }); } } };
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
  const summarized = [];
  const generators = { codex: { summary: async ({ prompt, sourceIds }, { beforeDispatch }) => {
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
  assert.equal(current.entry.state, 'current');
  const b = await s.call({ operation: 'summary', provider: 'codex', sessionId: 'b' });
  assert.deepEqual([b.entry.state, b.entry.failureCode, b.entry.billing], ['unavailable', 'consent-withdrawn', 'none']);
  assert.equal(b.entry.attemptedSourceId, 0);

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

test('summary coverage distinguishes a missing backend from refusal after the source was read', async t => {
  const s = scratch(t);
  const { history, add } = historyFixture(s);
  const { key, target } = await add('a');
  s.configure({ jobs: [], summaryConsent: [key], summaryTargets: [target] });
  await s.call({ operation: 'tick' }, { history });
  const { entry } = await s.call({ ...key, operation: 'summary' });
  assert.partialDeepStrictEqual(entry, { failureCode: 'generation-unavailable', attemptedSourceId: 0 });

  await s.call({ ...key, operation: 'retry-summary', expectedGeneration: entry.generation });
  const generators = { codex: { summary: async ({ sourceIds }) => {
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
  const { history, add, call } = historyFixture(s);
  const a = await add('a');
  const b = await add('b');
  s.configure({ jobs: [], summaryConsent: [a.key, b.key], summaryTargets: [a.target, b.target] });
  const sends = [];
  const replace = () => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const ledger = yield* makeRunLedger(s.paths.store);
    yield* ledger.acquireLease('next', Date.now() + hour, hour);
  })));
  let replaced = false;
  const generators = { codex: { summary: async ({ sourceIds }, { beforeDispatch }) => {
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
  const tick = { operation: 'tick' };
  const result = await s.call(tick, { history, generators }).catch(error => error);
  assert.deepEqual({ sends, published: (await call({ ...a.run, operation: 'plan' })).published, reason: result.reason },
    { sends: sent ? ['question-a'] : [], published: false, reason: 'stale' });
  const receipts = async () => (await s.call({ ...a.key, operation: 'summary-receipts' })).receipts.map(r => r.disposition);
  assert.deepEqual(await receipts(), sent ? ['completed'] : []);
  await s.call(tick, { owner: 'next', history, generators });
  assert.deepEqual(sends, ['question-a', 'question-b']);
  assert.deepEqual(await receipts(), ['published']);
  for (const { run } of [a, b]) assert.equal((await call({ ...run, operation: 'plan' })).published, true);
});

test('the transport fence refuses a rewritten source after discovery without a paid send', async t => {
  const s = scratch(t);
  const { history, add, call } = historyFixture(s);
  const a = await add('a');
  s.configure({ jobs: [], summaryConsent: [a.key], summaryTargets: [a.target] });
  let sends = 0;
  const generators = { codex: { summary: async ({ sourceIds }, { beforeDispatch }) => {
    await call({ ...a.run, operation: 'redact', revision: a.target.revision });
    await beforeDispatch();
    sends++;
    return { text: 'should never leave', billing: 'charged', sourceIds };
  } } };
  await s.call({ operation: 'tick' }, { history, generators });
  assert.equal(sends, 0);
  const { entry } = await s.call({ ...a.key, operation: 'summary' });
  assert.deepEqual([entry.state, entry.failureCode, entry.billing], ['unavailable', 'sources-changed', 'none']);
  const { receipts } = await s.call({ ...a.key, operation: 'summary-receipts' });
  assert.deepEqual(receipts, []);
});

for (const priorPublication of [false, true]) test(priorPublication
  ? 'a lost publication acknowledgment settles the exact history revision without another send'
  : 'a saved answer resumes publication across SQLite reopen without a provider', async t => {
  const s = scratch(t);
  const { history, add, call } = historyFixture(s);
  const a = await add('a');
  s.configure({ jobs: [], summaryConsent: [a.key], summaryTargets: [a.target] });
  let sends = 0;
  let lock;
  const generators = { codex: { summary: async ({ sourceIds }, { beforeDispatch }) => {
    await beforeDispatch();
    sends++;
    lock = new DatabaseSync(history.file);
    lock.exec('BEGIN IMMEDIATE');
    return { text: 'Recovered answer', billing: 'charged', sourceIds };
  } } };
  const tick = (time, extra) => Effect.runPromise(TestClock.setTime(time).pipe(
    Effect.andThen(standaloneAutomationProgram({ ...s.paths, history, ...extra }, { operation: 'tick' })),
    Effect.provide(TestClock.layer()),
  ));
  try {
    await tick(10_000, { generators });
    const { receipts } = await s.call({ ...a.key, operation: 'summary-receipts' });
    assert.deepEqual(receipts.map(({ disposition, billing }) => [disposition, billing]), [['completed', 'charged']]);
    assert.equal(receipts.some(row => 'answer' in row), false);
  } finally {
    lock?.close();
  }
  if (priorPublication) {
    await call({ ...a.run, operation: 'publish', revision: a.target.revision, summary: 'Recovered answer' });
  }
  await tick(40_000, { history: undefined });
  const deferred = await s.call({ ...a.key, operation: 'summary-receipts' });
  assert.deepEqual(deferred.receipts.map(row => row.disposition), ['completed']);
  await tick(70_000);
  assert.equal(sends, 1);
  assert.equal((await s.call({ ...a.key, operation: 'summary' })).entry.state, 'current');
  assert.equal((await s.call({ ...a.key, operation: 'summary-receipts' })).receipts[0].disposition, 'published');
  assert.equal((await call({ ...a.run, operation: 'plan' })).published, true);
});

test('withdrawal after a provider response prevents publication and preserves usage', async t => {
  const s = scratch(t);
  const { history, add, call } = historyFixture(s);
  const a = await add('a');
  s.configure({ jobs: [], summaryConsent: [a.key], summaryTargets: [a.target] });
  const generators = { codex: { summary: async ({ sourceIds }, { beforeDispatch }) => {
    await beforeDispatch();
    await call({ ...a.key, operation: 'capture-revoke' });
    return { text: 'Withheld answer', billing: 'charged', sourceIds };
  } } };
  await s.call({ operation: 'tick' }, { history, generators });
  assert.equal((await call({ ...a.run, operation: 'plan' })).published, false);
  const { entry } = await s.call({ ...a.key, operation: 'summary' });
  assert.deepEqual([entry.state, entry.failureCode, entry.billing], ['unavailable', 'consent-withdrawn', 'charged']);
});

test('an uncertain summary with partial usage cannot dispatch again until it is acknowledged', async t => {
  const s = scratch(t);
  const { history, add } = historyFixture(s);
  const a = await add('a');
  s.configure({ jobs: [], summaryConsent: [a.key], summaryTargets: [a.target] });
  let sends = 0;
  const usage = { status: 'partial', inputTokens: 23 };
  const generators = { codex: { summary: async ({ sourceIds }, { beforeDispatch, reportUsage }) => {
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
  assert.equal(entry.state, 'uncertain');
  await tick();
  assert.equal(sends, 1);
  const retry = { ...a.key, operation: 'retry-summary', expectedGeneration: entry.generation };
  assert.equal((await s.refusal(retry)).refusal, 'uncertain-unacknowledged');
  await s.call({ ...retry, acknowledgeUncertainBilling: true });
  await tick();
  const { receipts } = await s.call({ ...a.key, operation: 'summary-receipts' });
  assert.deepEqual(receipts.map(({ disposition, billing, usage }) => [disposition, billing, usage]),
    [['uncertain', 'uncertain', usage], ['published', 'charged', null]]);
  assert.ok(Number.isSafeInteger(receipts[0].acknowledgedAtMs));
  assert.equal(receipts[1].acknowledgedAtMs, null);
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
  assert.deepEqual([ok.code, ok.stdout.operation, ok.stderr], [0, 'status', '']);
  const malformed = await cli(s.paths, '{"operation":');
  assert.deepEqual([malformed.code, malformed.stdout], [1, { state: 'invalid-input' }]);
  const usage = await cli({ ...s.paths, store: ':memory:' }, JSON.stringify({ operation: 'status' }));
  assert.deepEqual([usage.code, usage.stdout], [2, undefined]);
  assert.match(usage.stderr, /^Usage: /);

  let aborted = false;
  const generators = { codex: { content: (_job, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      aborted = true;
      reject(signal.reason);
    });
  }) } };
  const expired = await cli(s.paths, JSON.stringify({ operation: 'run-job', jobId: 'nightly', expectedRunId: null }), { deadlineMs: 300, generators });
  assert.equal(expired.code, 1);
  assert.deepEqual([expired.stdout.state, expired.stdout.stage], ['deadline-exceeded', 'automation']);
  assert.equal(aborted, true);
  const [record] = (await s.call({ operation: 'job', jobId: 'nightly' })).records;
  assert.deepEqual([record.status, record.billing, record.failure.code], ['indeterminate', 'uncertain', 'interrupted']);

  // The lease was released after settlement, and the refusal is typed.
  const refused = await cli(s.paths, JSON.stringify({ operation: 'run-job', jobId: 'nightly', expectedRunId: record.runId }));
  assert.deepEqual([refused.code, refused.stdout], [1, { state: 'refused', refusal: 'uncertain-unacknowledged' }]);
});

test('a killed holder blocks other writers until its lease lapses, and its lost run is recovered, never repeated', { timeout: 30_000 }, async t => {
  const s = scratch(t);
  s.configure();
  const leaseTtlMs = 900;
  const child = spawn(process.execPath, [join(import.meta.dirname, 'automationStandaloneChild.mjs'), s.paths.store, s.paths.config, s.paths.output, String(leaseTtlMs)], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => child.kill('SIGKILL'));
  await new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => String(chunk).includes('dispatched') && resolve());
    child.once('exit', code => reject(new Error('child exited ' + code)));
  });
  let calls = 0;
  const generators = { codex: { content: async () => {
    calls++;
    return { text: 'recovered', billing: 'charged' };
  } } };

  // While the child lives, every command is refused and reads still answer.
  assert.equal((await s.refusal({ operation: 'tick' }, { generators })).reason, 'busy');
  assert.equal((await s.refusal({ operation: 'run-job', jobId: 'nightly', expectedRunId: null }, { generators })).reason, 'busy');
  const [inFlight] = (await s.call({ operation: 'job', jobId: 'nightly' })).records;
  assert.deepEqual([inFlight.status, inFlight.trigger], ['reserved', 'explicit']);

  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGKILL');
  await exited;
  // Death does not release the lease; it lapses.
  assert.equal((await s.refusal({ operation: 'tick' }, { generators })).reason, 'busy');
  await sleep(leaseTtlMs + 200);

  const tick = await s.call({ operation: 'tick' }, { generators });
  assert.deepEqual(tick.skipped, { 'indeterminate-unacknowledged': 1 });
  const [lost] = (await s.call({ operation: 'job', jobId: 'nightly' })).records;
  assert.deepEqual([lost.runId, lost.status, lost.billing, lost.failure.code], [inFlight.runId, 'indeterminate', 'uncertain', 'interrupted']);
  assert.equal(calls, 0);

  const ran = await s.call({ operation: 'run-job', jobId: 'nightly', expectedRunId: lost.runId, acknowledgeUncertainBilling: true }, { generators });
  assert.equal(ran.record.status, 'succeeded');
  assert.equal(calls, 1);
});
