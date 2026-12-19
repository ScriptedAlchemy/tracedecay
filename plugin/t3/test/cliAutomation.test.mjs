import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import * as Effect from 'effect/Effect';
import * as TestClock from 'effect/testing/TestClock';
import { standaloneAutomation } from '../standalone.mjs';
import { checkoutIdentity } from '../src/core/standaloneIdentity.ts';
import { standaloneAutomationProgram } from '../src/standaloneAutomation.ts';
import { installStandalone, runCli } from './standaloneFixture.mjs';

const key = { provider: 'local', sessionId: 'fixture' };
const run = { ...key, runId: 'one' };
const tick = { operation: 'tick' };
const usage = { status: 'complete', inputTokens: 12, outputTokens: 4 };

async function captured(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'td-cli-automation-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const install = await installStandalone(dir, { withAddon: false });
  const root = join(dir, 'repo');
  execFileSync('git', ['init', '-q', '--template=', root], { env: install.env });
  const history = join(dir, 'history.sqlite');
  const paths = { store: join(dir, 'jobs.sqlite'), config: join(dir, 'config.json'), output: join(dir, 'out') };
  const scope = [root, '--history', history];
  const conversation = request => runCli(install, dir, request.operation, [...scope, '--conversation'],
    { input: JSON.stringify(request) });
  const automation = request => runCli(install, dir, request.operation, [
    ...scope, '--automation', JSON.stringify(request), '--automation-store', paths.store,
    '--automation-config', paths.config, '--automation-output', paths.output,
  ]);
  const grant = conversation({ ...key, operation: 'capture-grant' });
  const source = conversation({
    ...run, operation: 'record', revision: null, consentRevision: grant.consentRevision, cursor: grant.cursor,
    messages: [{ id: 'question', role: 'user', text: 'Which name?' },
      { id: 'answer', role: 'assistant', text: 'Keep the public name.' }],
  });
  const checkout = Effect.map(checkoutIdentity(root), identity => identity.checkoutId);
  const target = {
    ...run, checkoutId: await Effect.runPromise(checkout), sourceId: source.cursor, revision: source.revision,
    captureRevision: grant.consentRevision, consentRevision: 'c'.repeat(64),
  };
  await writeFile(paths.config, JSON.stringify({
    version: 1, settings: { enabled: true, backend: 'fixture', paidGeneration: 'allowed' },
    jobs: [], summaryConsent: [key], summaryTargets: [target],
  }));
  const observed = automation({ ...key, operation: 'observe-source', newestSourceId: source.cursor });
  assert.equal(observed.entry.state, 'pending');
  const receipts = () => automation({ ...key, operation: 'summary-receipts' }).receipts;
  const entry = () => automation({ ...key, operation: 'summary' }).entry;
  return { paths, root, history, checkout, automation, conversation, entry, receipts };
}

test('a backend name alone cannot dispatch a summary, and only the bound adapter can retry', async t => {
  const { paths, root, history, entry, receipts, automation, conversation } = await captured(t);
  assert.equal(automation(tick).converged, true);
  const refused = entry();
  assert.partialDeepStrictEqual(refused, { state: 'unavailable', billing: 'none', failureCode: 'generation-unavailable' });
  assert.deepEqual(receipts(), []);
  assert.equal(conversation({ ...run, operation: 'plan' }).published, false);
  automation({ ...key, operation: 'retry-summary', expectedGeneration: refused.generation });
  const calls = [];
  const generators = { fixture: { summary: async ({ sourceIds }, { beforeDispatch, reportUsage }) => {
    await beforeDispatch();
    calls.push(sourceIds);
    await reportUsage(usage);
    return { sourceIds, text: 'Preserve the name.', billing: 'none' };
  } } };
  await standaloneAutomation({ ...paths, root, history, generators, request: tick });
  assert.deepEqual(calls, [['question', 'answer']]);
  assert.equal(entry().state, 'current');
  assert.deepEqual(receipts().map(row => [row.disposition, row.usage]), [['published', usage]]);
  assert.equal(conversation({ ...run, operation: 'plan' }).published, true);
});

test('a CLI tick resumes a saved answer after a history lock without a generator or a second send', async t => {
  const { paths, history, checkout, entry, receipts, automation, conversation } = await captured(t);
  let lock;
  let sends = 0;
  const generators = { fixture: { summary: async ({ sourceIds }, { beforeDispatch }) => {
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
  assert.equal(conversation({ ...run, operation: 'plan' }).published, false);
  assert.equal(automation(tick).converged, true);
  assert.equal(entry().state, 'current');
  assert.deepEqual(receipts().map(row => [row.claimId, row.disposition]), [[pending[0].claimId, 'published']]);
  const plan = conversation({ ...run, operation: 'plan' });
  assert.equal(plan.published, true);
  const expanded = conversation({ ...run, operation: 'expand', revision: plan.revision, budget: 1000 });
  assert.equal(expanded.summary, 'Preserve the public name.');
});
