import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import {
  AutomationConfig, GenerationFailure, type Billing, type FileJob, type SummaryClaim, type SummaryKey,
} from '../../src/automation/contracts.ts';
import {
  adapterJobs, automationHostLayer, automationStoreLayer, automationTick, invalidateSummarySource, observeSummarySource,
  restoreSummaryConsent, retrySummaryExplicitly, withAutomationLease, withdrawSummaryConsent,
  type AutomationHostAdapter,
} from '../../src/automation/runtime.ts';
import { RunLedger } from '../../src/automation/runLedger.ts';
import { SummaryQueue } from '../../src/automation/summaryQueue.ts';
import { summaryRequest } from '../summaryRequest.ts';

const hour = 3_600_000;
const key = { provider: 'codex', sessionId: 's1' };
const summaryOf = (session: SummaryKey) => SummaryQueue.use(queue => queue.read(session));

/** Synthetic host: real stores, scripted consent and generators, no provider. */
type Options = {
  readonly jobs?: readonly unknown[];
  readonly content?: (job: FileJob, runId: string) => Effect.Effect<{ text: string; billing: Billing }, GenerationFailure>;
  readonly summary?: (claim: SummaryClaim) => Effect.Effect<{ billing: Billing }, GenerationFailure>;
};
function host(t: TestContext, { jobs = [], content, summary }: Options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'td-automation-safety-'));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const state: {
    settings: unknown; jobs: readonly unknown[]; readonly consent: Map<string, boolean>; content: number; readonly summaries: [string, number][];
  } = {
    settings: { enabled: true, backend: 'codex', paidGeneration: 'allowed' },
    jobs, consent: new Map(), content: 0, summaries: [],
  };
  const adapter: { -readonly [K in keyof AutomationHostAdapter]: AutomationHostAdapter[K] } = {
    settings: Effect.sync(() => state.settings),
    jobs: Effect.sync(() => state.jobs),
    summaryConsent: k => Effect.sync(() => state.consent.get(k.sessionId) ?? true),
    generateContent: (job, runId) => Effect.suspend(() => {
      state.content++;
      return content ? content(job, runId) : Effect.succeed({ text: 'ok', billing: 'charged' });
    }),
    summary: summaryRequest(claim => Effect.gen(function* () {
      // A crash from here on may have been charged, so the store must already say that the request left.
      const entry = yield* Effect.promise(() => run(summaryOf(claim)));
      assert.notEqual(entry?.dispatchedAtMs ?? null, null);
      state.summaries.push([claim.sessionId, claim.newestSourceId]);
      return summary ? yield* summary(claim) : { billing: 'charged' as const };
    })),
  };
  const store = { file: join(dir, 'automation.sqlite'), outputRoot: join(dir, 'out') };
  // Each call builds fresh services over the same files, like a restarted process.
  const services = () => Layer.mergeAll(automationStoreLayer(store), automationHostLayer(adapter));
  type Services = Layer.Success<ReturnType<typeof services>>;
  const run = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.runPromise(effect.pipe(Effect.provide(services())));
  const leased = <A, E>(effect: Effect.Effect<A, E, Services>) => run(withAutomationLease({ owner: 'test', leaseTtlMs: 60_000 }, effect));
  const tick = (nowMs: number) => leased(automationTick({ nowMs, jobs: adapterJobs(adapter), summaryLimit: 8 }));
  const read = async () => {
    const entry = await run(summaryOf(key));
    assert.ok(entry);
    return entry;
  };
  return { state, adapter, run, leased, tick, read };
}

test('withdrawn consent parks queued summaries durably until consent is restored', async t => {
  const h = host(t);
  await h.run(observeSummarySource(key, 3));
  await h.run(observeSummarySource({ provider: 'codex', sessionId: 's2' }, 3));
  // A withdrawal event parks immediately; a withdrawal known only to the consent authority parks on the next pass.
  h.state.consent.set('s1', false);
  assert.deepEqual([(await h.run(withdrawSummaryConsent(key)))?.state, (await h.read()).failureCode], ['unavailable', 'consent-withdrawn']);
  h.state.consent.set('s2', false);
  await h.tick(Date.now());
  assert.deepEqual(h.state.summaries, []);
  assert.equal((await h.run(summaryOf({ provider: 'codex', sessionId: 's2' })))?.state, 'unavailable');

  // New source and later passes never resurrect a parked session.
  assert.equal((await h.run(observeSummarySource(key, 8))).state, 'unavailable');
  await h.run(invalidateSummarySource(key, { newestSourceId: 5, erasedFromSourceId: 6 }));
  await h.tick(Date.now() + hour);
  assert.deepEqual(h.state.summaries, []);
  const parked = await h.read();
  assert.deepEqual([parked.state, parked.newestSourceId], ['unavailable', 5]);

  // Restoring requires current consent and the exact parked generation.
  assert.equal((await h.run(Effect.flip(restoreSummaryConsent(key, parked.generation)))).reason, 'denied');
  h.state.consent.set('s1', true);
  assert.equal((await h.run(Effect.flip(restoreSummaryConsent(key, parked.generation - 1)))).reason, 'stale');
  assert.equal((await h.run(restoreSummaryConsent(key, parked.generation))).state, 'pending');
  await h.tick(Date.now() + 2 * hour);
  assert.deepEqual(h.state.summaries, [['s1', 5]]);
  assert.equal((await h.read()).state, 'current');
});

test('withdrawal between the sweep and claim preserves prior summary coverage across restart', async t => {
  const h = host(t);
  await h.run(observeSummarySource(key, 2));
  await h.tick(100);
  await h.run(observeSummarySource(key, 4));

  let checks = 0;
  h.adapter.summaryConsent = () => Effect.sync(() => ++checks === 1);
  await h.tick(200);
  assert.equal(checks, 2);
  assert.deepEqual(h.state.summaries, [['s1', 2]]);
  assert.partialDeepStrictEqual(await h.read(), {
    state: 'unavailable', failureCode: 'consent-withdrawn', newestSourceId: 4, attemptedSourceId: 2,
  });
});

test('erasure and source regression reopen covered summaries instead of being skipped', async t => {
  let release: (() => void) | undefined;
  const h = host(t, {
    summary: claim => claim.newestSourceId === 20
      ? Effect.promise(() => new Promise<void>(resolve => { release = resolve; })).pipe(Effect.as({ billing: 'charged' as const }))
      : Effect.succeed({ billing: 'charged' }),
  });
  await h.run(observeSummarySource(key, 10));
  await h.tick(Date.now());
  assert.deepEqual([(await h.read()).state, (await h.read()).attemptedSourceId], ['current', 10]);

  // A lower newest id is never silently accepted.
  assert.equal((await h.run(Effect.flip(observeSummarySource(key, 7)))).reason, 'stale');
  // Erasing only source the summary never covered leaves it current.
  const untouched = await h.run(invalidateSummarySource(key, { newestSourceId: 10, erasedFromSourceId: 11 }));
  assert.deepEqual([untouched.state, untouched.attemptedSourceId], ['current', 10]);
  // Erasing covered source lowers coverage and reconverges on what remains.
  const erased = await h.run(invalidateSummarySource(key, { newestSourceId: 6, erasedFromSourceId: 7 }));
  assert.deepEqual([erased.state, erased.attemptedSourceId, erased.newestSourceId], ['pending', 6, 6]);
  await h.tick(Date.now() + 1);
  assert.deepEqual(h.state.summaries.at(-1), ['s1', 6]);

  // Erasure during an attempt: the result cannot become current or count erased source as covered.
  await h.run(observeSummarySource(key, 20));
  const running = h.tick(Date.now() + 2);
  while (!release) await new Promise(resolve => setTimeout(resolve, 5));
  await h.run(invalidateSummarySource(key, { newestSourceId: 14, erasedFromSourceId: 15 }));
  release();
  await running;
  const after = await h.read();
  assert.deepEqual([after.state, after.attemptedSourceId, after.newestSourceId], ['pending', 14, 14]);
  await h.tick(Date.now() + 3);
  assert.deepEqual([(await h.read()).state, h.state.summaries.at(-1)], ['current', ['s1', 14]]);
});

test('ambiguous dispatch defaults to uncertain and an accepted charge survives a restart', async t => {
  let fail = true;
  // The adapter cannot tell whether the request was sent, so it omits `sent`.
  const failure = () => new GenerationFailure({ code: 'connection-lost', retryable: true });
  const h = host(t, {
    jobs: [{ id: 'nightly', enabled: true, schedule: { kind: 'interval', everyMs: hour }, output: 'n.md', paid: true }],
    content: () => fail ? Effect.fail(failure()) : Effect.succeed({ text: 'ok', billing: 'charged' }),
    summary: () => fail ? Effect.fail(failure()) : Effect.succeed({ billing: 'charged' }),
  });
  await h.run(observeSummarySource(key, 2));
  const base = Date.now();
  await h.tick(base);
  const [job] = await h.run(RunLedger.use(ledger => ledger.records('user_job:nightly')));
  assert.deepEqual([job?.status, job?.billing], ['indeterminate', 'uncertain']);
  const uncertain = await h.read();
  assert.deepEqual([uncertain.state, uncertain.billing, uncertain.acknowledgedAtMs], ['uncertain', 'uncertain', null]);
  fail = false;
  for (let hours = 1; hours <= 6; hours++) await h.tick(base + hours * hour);
  assert.deepEqual([h.state.content, h.state.summaries.length], [1, 1]);

  // Bypassing the policy cannot clear an uncertain charge.
  assert.equal((await h.run(Effect.flip(SummaryQueue.use(queue => queue.reopen(key, uncertain.generation))))).reason, 'denied');
  // Acceptance is written with the reopen; a process that restarts before the next attempt still sees it.
  const queued = await h.leased(retrySummaryExplicitly({ key, expectedGeneration: uncertain.generation, acknowledgeUncertainBilling: true }));
  assert.equal(queued.status, 'queued');
  const restarted = await h.read();
  assert.equal(restarted.state, 'pending');
  assert.equal(typeof restarted.acknowledgedAtMs, 'number');
  await h.tick(base + 7 * hour);
  const converged = await h.read();
  assert.deepEqual([converged.state, converged.acknowledgedAtMs], ['current', restarted.acknowledgedAtMs]);
});

test('the host adapter refuses invalid definitions at its boundary', async t => {
  const h = host(t, { jobs: [{ id: 'fast', enabled: true, schedule: { kind: 'interval', everyMs: 1_000 }, output: 'f.md', paid: false }] });
  assert.equal((await h.run(Effect.flip(adapterJobs(h.adapter)))).reason, 'invalid-record');
  assert.equal((await h.run(Effect.flip(AutomationConfig.use(config => config.job('fast'))))).reason, 'invalid-record');
  const first = { id: 'a', enabled: true, schedule: { kind: 'manual' }, output: 'a.md', paid: false };
  h.state.jobs = [
    first,
    { id: 'a', enabled: true, schedule: { kind: 'manual' }, output: 'b.md', paid: false },
  ];
  assert.equal((await h.run(Effect.flip(adapterJobs(h.adapter)))).reason, 'invalid-record');
  h.state.jobs = [first];
  assert.equal((await h.run(adapterJobs(h.adapter))).length, 1);
  h.state.settings = { enabled: 'yes', backend: 'codex', paidGeneration: 'allowed' };
  assert.equal((await h.run(Effect.flip(AutomationConfig.use(config => config.settings)))).reason, 'invalid-record');
});

test('erasing all source stops paid attempts and retries until new source arrives', async t => {
  const h = host(t);
  await h.run(observeSummarySource(key, 9));
  await h.tick(100);
  await h.run(invalidateSummarySource(key, { newestSourceId: 0, erasedFromSourceId: 1 }));
  await h.tick(200);
  const empty = await h.read();
  assert.deepEqual(h.state.summaries, [['s1', 9]]);
  assert.deepEqual([empty.state, empty.failureCode, empty.attemptedSourceId], ['unavailable', 'source-erased', 0]);
  const retried = await h.leased(retrySummaryExplicitly({
    key, expectedGeneration: empty.generation, acknowledgeUncertainBilling: false,
  }));
  assert.deepEqual(retried, { status: 'refused', reason: 'not-retryable' });
  await h.run(observeSummarySource(key, 10));
  await h.tick(300);
  assert.deepEqual(h.state.summaries, [['s1', 9], ['s1', 10]]);
});

test('erasure and withdrawal revoke undispatched claims in the same batch', async t => {
  const erased = { ...key, sessionId: 's2' };
  const withdrawn = { ...key, sessionId: 's3' };
  const h = host(t, {
    summary: claim => Effect.gen(function* () {
      if (claim.sessionId === key.sessionId) {
        yield* Effect.promise(() => h.run(invalidateSummarySource(erased, { newestSourceId: 3, erasedFromSourceId: 4 })));
        yield* Effect.promise(() => h.run(withdrawSummaryConsent(withdrawn)));
      }
      return { billing: 'charged' as const };
    }),
  });
  for (const session of [key, erased, withdrawn]) await h.run(observeSummarySource(session, 6));
  await h.tick(100);
  assert.deepEqual(h.state.summaries, [['s1', 6]]);
  const parked = await h.run(summaryOf(withdrawn));
  assert.ok(parked);
  assert.deepEqual([parked.state, parked.failureCode, parked.claimId], ['unavailable', 'consent-withdrawn', null]);
  assert.deepEqual(await h.leased(retrySummaryExplicitly({
    key: withdrawn, expectedGeneration: parked.generation, acknowledgeUncertainBilling: false,
  })), { status: 'refused', reason: 'consent-withdrawn' });
  await h.tick(200);
  assert.deepEqual(h.state.summaries, [['s1', 6], ['s2', 3]]);
});

test('erasure after dispatch preserves uncertain billing across restarts and new source', async t => {
  const h = host(t, {
    summary: () => Effect.gen(function* () {
      yield* Effect.promise(() => h.run(invalidateSummarySource(key, { newestSourceId: 0, erasedFromSourceId: 1 })));
      return yield* new GenerationFailure({ code: 'lost-reply', retryable: true });
    }),
  });
  await h.run(observeSummarySource(key, 5));
  await h.tick(100);
  const entry = await h.read();
  assert.deepEqual([entry.state, entry.billing, entry.attemptedSourceId], ['uncertain', 'uncertain', 0]);
  await h.run(observeSummarySource(key, 6));
  await h.tick(200);
  const observed = await h.read();
  assert.deepEqual(await h.leased(retrySummaryExplicitly({
    key, expectedGeneration: observed.generation, acknowledgeUncertainBilling: false,
  })), { status: 'refused', reason: 'uncertain-unacknowledged' });
  assert.deepEqual(h.state.summaries, [['s1', 5]]);
});
