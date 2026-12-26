import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { rs, test, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import * as TestClock from 'effect/testing/TestClock';
import { standaloneAutomation } from '../../standalone.mjs';
import {
  AutomationError, AutomationSettings, RunRecord, SummaryEntry, SummaryUsage, type FileJob,
} from '../../src/automation/contracts.ts';
import type { AutomationRequest } from '../../src/automation/control.ts';
import { checkoutIdentity } from '../../src/core/standaloneIdentity.ts';
import { standaloneAutomationProgram, type StandaloneAutomationOptions } from '../../src/standaloneAutomation.ts';
import type { StandaloneHistoryRequest } from '../../src/standaloneHistory.ts';
import { installStandalone, runCli } from '../standaloneFixture.mjs';

const key = { provider: 'local', sessionId: 'fixture' };
const run = { ...key, runId: 'one' };
const tick = { operation: 'tick' } as const;
const usage = { status: 'complete', inputTokens: 12, outputTokens: 4 } as const;
type Generators = NonNullable<StandaloneAutomationOptions['generators']>;

// The CLI prints JSON. Check the fields a test reads and keep the rest for whole-value comparisons.
const reply = <S extends Schema.Top>(schema: S, value: unknown): S['Type'] => {
  assert.ok(Schema.is(schema)(value), JSON.stringify(value));
  return value;
};
const Entry = Schema.Struct({ entry: SummaryEntry });
const Receipts = Schema.Struct({ receipts: Schema.Array(Schema.Struct({
  claimId: Schema.String, disposition: Schema.String, billing: Schema.String, usage: Schema.NullOr(SummaryUsage),
})) });
const Records = Schema.Struct({ records: Schema.Array(RunRecord) });
const Tick = Schema.Struct({ converged: Schema.Boolean, skipped: Schema.Record(Schema.String, Schema.Int) });
const Grant = Schema.Struct({ consentRevision: Schema.String, cursor: Schema.Int });
const Source = Schema.Struct({ revision: Schema.String, cursor: Schema.Int });
const Plan = Schema.Struct({ revision: Schema.String, published: Schema.Boolean });
const Expanded = Schema.Struct({ summary: Schema.NullOr(Schema.String) });
const State = Schema.Struct({ state: Schema.String });
const Config = Schema.Struct({ settings: AutomationSettings });

async function captured(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'td-cli-automation-')));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const install = await installStandalone(dir, { withAddon: false });
  const root = join(dir, 'repo');
  execFileSync('git', ['init', '-q', '--template=', root], { env: install.env });
  const history = join(dir, 'history.sqlite');
  const paths = { store: join(dir, 'jobs.sqlite'), config: join(dir, 'config.json'), output: join(dir, 'out') };
  const scope = [root, '--history', history];
  const conversation = (request: StandaloneHistoryRequest): unknown => runCli(install, dir, request.operation, [...scope, '--conversation'],
    { input: JSON.stringify(request) });
  const args = (request: AutomationRequest) => [
    ...scope, '--automation', JSON.stringify(request), '--automation-store', paths.store,
    '--automation-config', paths.config, '--automation-output', paths.output,
  ];
  const automation = (request: AutomationRequest, options: readonly string[] = [], status = 0): unknown =>
    runCli(install, dir, request.operation, [...args(request), ...options], { status });
  const grant = reply(Grant, conversation({ ...key, operation: 'capture-grant' }));
  const source = reply(Source, conversation({
    ...run, operation: 'record', revision: null, consentRevision: grant.consentRevision, cursor: grant.cursor,
    messages: [{ id: 'question', role: 'user', text: 'Which name?' },
      { id: 'answer', role: 'assistant', text: 'Keep the public name.' }],
  }));
  const checkout = checkoutIdentity(root).pipe(
    Effect.map(identity => identity.checkoutId), Effect.mapError(() => new AutomationError({ reason: 'unavailable' })),
  );
  const target = {
    ...run, checkoutId: await Effect.runPromise(checkout), sourceId: source.cursor, revision: source.revision,
    captureRevision: grant.consentRevision, consentRevision: 'c'.repeat(64),
  };
  await writeFile(paths.config, JSON.stringify({
    version: 1, settings: { enabled: true, backend: 'fixture', paidGeneration: 'allowed' },
    jobs: [], summaryConsent: [key], summaryTargets: [target],
  }));
  const observed = reply(Entry, automation({ ...key, operation: 'observe-source', newestSourceId: source.cursor }));
  assert.equal(observed.entry.state, 'pending');
  const receipts = () => reply(Receipts, automation({ ...key, operation: 'summary-receipts' })).receipts;
  const entry = () => reply(Entry, automation({ ...key, operation: 'summary' })).entry;
  const plan = () => reply(Plan, conversation({ ...run, operation: 'plan' }));
  return { paths, root, history, checkout, automation, conversation, plan, entry, receipts, install, dir, args };
}

test('a backend name alone cannot dispatch a summary, and only the bound adapter can retry', async t => {
  const { paths, root, history, entry, receipts, automation, plan } = await captured(t);
  assert.equal(reply(Tick, automation(tick)).converged, true);
  const refused = entry();
  assert.partialDeepStrictEqual(refused, { state: 'unavailable', billing: 'none', failureCode: 'generation-unavailable' });
  assert.deepEqual(receipts(), []);
  assert.equal(plan().published, false);
  automation({ ...key, operation: 'retry-summary', expectedGeneration: refused.generation });
  const calls: (readonly string[])[] = [];
  const generators: Generators = { fixture: { summary: async ({ sourceIds }, { beforeDispatch, reportUsage }) => {
    await beforeDispatch();
    calls.push(sourceIds);
    await reportUsage(usage);
    return { sourceIds, text: 'Preserve the name.', billing: 'none' };
  } } };
  assert.ok(standaloneAutomation);
  await standaloneAutomation({ ...paths, root, history, generators, request: tick });
  assert.deepEqual(calls, [['question', 'answer']]);
  assert.equal(entry().state, 'current');
  assert.deepEqual(receipts().map(row => [row.disposition, row.usage]), [['published', usage]]);
  assert.equal(plan().published, true);
});

test('a CLI tick resumes a saved answer after a history lock without a generator or a second send', async t => {
  const { paths, history, checkout, entry, receipts, automation, conversation, plan } = await captured(t);
  let lock: DatabaseSync | undefined;
  let sends = 0;
  const generators: Generators = { fixture: { summary: async ({ sourceIds }, { beforeDispatch }) => {
    await beforeDispatch();
    sends++;
    lock = new DatabaseSync(history);
    lock.exec('BEGIN IMMEDIATE');
    return { sourceIds, text: 'Preserve the public name.', billing: 'none' };
  } } };
  // Produce a real pending publication whose retry time has passed when the
  // separate CLI process starts. Never change a receipt or the on-disk clock.
  try {
    await Effect.runPromise(TestClock.setTime(10_000).pipe(
      Effect.andThen(standaloneAutomationProgram({
        ...paths, history: { file: history, checkout }, generators,
      }, tick)),
      Effect.provide(TestClock.layer()),
    ));
  } finally {
    lock?.close();
  }
  assert.equal(sends, 1);
  const pending = receipts();
  assert.deepEqual(pending.map(row => row.disposition), ['completed']);
  assert.equal(plan().published, false);
  assert.equal(reply(Tick, automation(tick)).converged, true);
  assert.equal(entry().state, 'current');
  assert.deepEqual(receipts().map(row => [row.claimId, row.disposition]), [[pending[0]?.claimId, 'published']]);
  const saved = plan();
  assert.equal(saved.published, true);
  const expanded = reply(Expanded, conversation({ ...run, operation: 'expand', revision: saved.revision, budget: 1000 }));
  assert.equal(expanded.summary, 'Preserve the public name.');
});

// A TCP sink accepts bytes and never implements HTTP or answers a model request.
async function loopback(t: TestContext) {
  const sockets: Socket[] = [];
  const listener = createServer(socket => { sockets.push(socket); });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  t.onTestFinished(() => {
    for (const socket of sockets) socket.destroy();
    listener.close();
  });
  const address = listener.address();
  assert.ok(address !== null && typeof address === 'object');
  const backend = 'llama.cpp:' + address.port + ':local';
  return { listener, sockets, backend, flags: ['--automation-provider', backend] };
}

const job: FileJob = {
  id: 'report', schedule: { kind: 'interval', everyMs: 60_000 }, output: 'report.md',
  enabled: true, paid: true, prompt: 'Write one sentence about a lake.',
};
const readJob = { operation: 'job', jobId: job.id } as const;
const configure = async (paths: { readonly config: string }, backend: string, jobs: readonly FileJob[]) => {
  const config = reply(Config, JSON.parse(await readFile(paths.config, 'utf8')));
  await writeFile(paths.config, JSON.stringify({ ...config, jobs, settings: { ...config.settings, backend } }));
};

test('the CLI refuses a missing local endpoint without charging a file job or a cited summary', async t => {
  const { listener, backend, flags } = await loopback(t);
  listener.close();
  await once(listener, 'close');
  const { paths, automation, entry, receipts, plan } = await captured(t);
  await configure(paths, backend, [job]);
  assert.partialDeepStrictEqual(automation(tick, flags), { ran: 0, failed: 1 });
  const [record] = reply(Records, automation(readJob)).records;
  assert.partialDeepStrictEqual(record, {
    status: 'failed', billing: 'none', failure: { code: 'generation-unavailable', retryable: false },
  });
  assert.partialDeepStrictEqual(entry(), { state: 'unavailable', billing: 'none', failureCode: 'generation-unavailable' });
  assert.deepEqual(receipts().map(row => [row.disposition, row.billing]), [['unavailable', 'none']]);
  assert.equal(plan().published, false);
  assert.deepEqual(reply(Tick, automation(tick, flags)).skipped, { 'non-retryable-failure': 1 });
  assert.equal(receipts().length, 1);
});

test('a configured backend cannot send without a CLI binding or with withdrawn consent', async t => {
  const { sockets, backend, flags } = await loopback(t);
  const { paths, automation, entry, receipts, conversation } = await captured(t);
  await configure(paths, backend, [job]);
  automation(tick);
  assert.equal(reply(Records, automation(readJob)).records[0]?.failure?.code, 'generation-unavailable');
  assert.deepEqual(receipts(), []);
  automation({ operation: 'retry-summary', ...key, expectedGeneration: entry().generation });
  conversation({ ...key, operation: 'capture-revoke' });
  await configure(paths, backend, [{ ...job, id: 'free', paid: false }]);
  automation(tick, [...flags, '--deadline-ms', '3000']);
  assert.equal(reply(Records, automation({ operation: 'job', jobId: 'free' })).records[0]?.billing, 'none');
  assert.equal(entry().state, 'unavailable');
  assert.deepEqual(receipts(), []);
  assert.equal(sockets.length, 0);
});

test('a foreground scheduler reloads opt-in, aborts its socket and blocks replay after restart', { timeout: 120_000 }, async t => {
  const { listener, sockets, backend, flags } = await loopback(t);
  const { dir, install, args, paths, automation } = await captured(t);
  const configureJob = (enabled: boolean) => writeFile(paths.config, JSON.stringify({
    version: 1, settings: { enabled, backend, paidGeneration: 'allowed' }, jobs: [job], summaryConsent: [],
  }));
  await configureJob(false);
  const child = spawn(process.execPath, [install.cli, ...args(tick), ...flags, '--automation-every-ms', '1000'], {
    cwd: dir, env: install.env, stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.onTestFinished(() => { child.kill('SIGKILL'); });
  const exited = once(child, 'exit');
  let stdout = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  const received = once(listener, 'connection').then(([socket]) => once(socket, 'data'));
  await rs.waitFor(async () => {
    const db = new DatabaseSync(paths.store, { readOnly: true });
    try {
      assert.ok(db.prepare('SELECT owner FROM automation_lease WHERE expiresAtMs > ?').get(Date.now()));
    } finally {
      db.close();
    }
  }, { timeout: 30_000 });
  assert.deepEqual(automation(tick, [], 1), { state: 'busy' });
  // The scheduler shares this database. A read that meets its lock for half a second reports `busy`.
  await rs.waitFor(() => assert.deepEqual(reply(Records, automation(readJob)).records, []), { timeout: 30_000 });
  assert.equal(sockets.length, 0);
  await configureJob(true);
  const [data] = await received;
  assert.match(String(data), /^POST \/v1\/chat\/completions /);
  const [socket] = sockets;
  assert.ok(socket);
  const closed = once(socket, 'close');
  child.kill('SIGTERM');
  assert.deepEqual(await exited, [143, null]);
  await closed;
  assert.deepEqual(JSON.parse(stdout), { state: 'cancelled' });
  const [record] = reply(Records, automation(readJob)).records;
  assert.partialDeepStrictEqual(record, { status: 'indeterminate', billing: 'uncertain', failure: { code: 'interrupted' } });
  await configure(paths, backend, [{ ...job, prompt: 'Changed after restart' }]);
  assert.deepEqual(reply(Tick, automation(tick, flags)).skipped, { 'indeterminate-unacknowledged': 1 });
  assert.equal(reply(Records, automation(readJob)).records.length, 1);
  assert.equal(sockets.length, 1);
});

test('the CLI deadline closes a summary request and the restarted tick preserves its uncertain receipt', { timeout: 120_000 }, async t => {
  const { listener, sockets, backend, flags } = await loopback(t);
  const { paths, automation, entry, receipts, args, install, dir } = await captured(t);
  await configure(paths, backend, []);
  const received = once(listener, 'connection').then(([socket]) => once(socket, 'data'));
  const child = spawn(process.execPath, [install.cli, ...args(tick), ...flags, '--deadline-ms', '1500'], {
    cwd: dir, env: install.env, stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.onTestFinished(() => { child.kill('SIGKILL'); });
  const exited = once(child, 'exit');
  let stdout = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  const [data] = await received;
  assert.match(String(data), /^POST \/v1\/chat\/completions /);
  const [socket] = sockets;
  assert.ok(socket);
  const closed = once(socket, 'close');
  assert.deepEqual(await exited, [1, null]);
  await closed;
  assert.equal(reply(State, JSON.parse(stdout)).state, 'deadline-exceeded');
  assert.partialDeepStrictEqual(entry(), { state: 'uncertain', billing: 'uncertain' });
  const before = receipts();
  assert.deepEqual(before.map(row => [row.disposition, row.billing, row.usage]), [['uncertain', 'uncertain', null]]);
  automation(tick, flags);
  assert.deepEqual(receipts(), before);
  assert.equal(sockets.length, 1);
});
