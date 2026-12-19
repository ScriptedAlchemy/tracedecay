import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, linkSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { GenerationFailure } from '../src/automation/contracts.ts';
import { runCli } from '../src/core/exitStatus.ts';
import { standaloneAutomation, standaloneAutomationCli } from '../src/standaloneAutomation.ts';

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

async function cli(paths, request, { deadlineMs = 60_000, generators } = {}) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const chunks = { out: '', err: '' };
  stdout.on('data', chunk => { chunks.out += chunk; });
  stderr.on('data', chunk => { chunks.err += chunk; });
  const signals = { on() {}, off() {} };
  const code = await runCli(standaloneAutomationCli({ ...paths, generators, request, deadlineMs }), { stdout, stderr, signals });
  return { code, stdout: chunks.out ? JSON.parse(chunks.out) : undefined, stderr: chunks.err };
}

test('automation rejects foreign history, a conflicting schema and triggers without changing the file', async t => {
  const s = scratch(t);
  for (const ddl of [
    'CREATE TABLE tracedecay_decisions (note TEXT)',
    'CREATE TABLE automation_runs (runId TEXT PRIMARY KEY)',
    'CREATE TRIGGER unexpected AFTER INSERT ON automation_runs BEGIN DELETE FROM automation_runs; END',
  ]) {
    rmSync(s.paths.store, { force: true });
    if (ddl.startsWith('CREATE TRIGGER')) await s.call({ operation: 'status' });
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
  assert.equal((await s.call({ operation: 'tick' })).ran, 1);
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
  const consent = [{ provider: 'codex', sessionId: 'a' }, { provider: 'codex', sessionId: 'b' }];
  s.configure({ jobs: [], summaryConsent: consent });
  const summarized = [];
  const generators = { codex: { summary: async claim => {
    summarized.push(claim.sessionId);
    // The owner of session b withdraws while a is being summarized.
    s.configure({ jobs: [], summaryConsent: consent.slice(0, 1) });
    return { billing: 'charged' };
  } } };
  for (const sessionId of ['a', 'b']) await s.call({ operation: 'observe-source', provider: 'codex', sessionId, newestSourceId: 2 });
  await s.call({ operation: 'tick' }, { generators });
  assert.deepEqual(summarized, ['a']);
  const b = await s.call({ operation: 'summary', provider: 'codex', sessionId: 'b' });
  assert.deepEqual([b.entry.state, b.entry.failureCode, b.entry.billing], ['unavailable', 'consent-withdrawn', 'none']);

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
