import assert from 'node:assert/strict';
import { test, type TestContext } from '@rstest/core';
import { PluginOperationScope } from '@t3tools/contracts';
import { FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import { FeatureGenerationError } from '@t3tools/plugin-api/feature-generation';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { type HostedSummaryState, SummaryCitation } from '../../src/lcm/hostedDefinition.ts';
import { citationKey, digest, scopeKey } from '../../src/lcm/hostedEvidence.ts';
import { planHostedSummary, workflowSourceBytes } from '../../src/lcm/hostedWorkflow.ts';
import { enabledAt, enabledFixture, first, fixture, modelSelection, scope as fixtureScope, small } from '../summaryWorkflowFixture.mjs';

type App = ReturnType<typeof fixture>;
const stateOf = (app: App): typeof HostedSummaryState.Type => app.state();
type Generated = { readonly index: number };
type Texts = { user: string; outputs: string[]; answer: string };
type Change = keyof typeof secrets;
type Saved = ReturnType<typeof savedByPriorRelease>;
type Seeded = { readonly output?: boolean; readonly generate?: (output: unknown, call: Generated) => Effect.Effect<unknown, unknown> };
type StoppedRun = Readonly<Record<string, unknown>> & { readonly runId: string; readonly reason: string };
const scope = Schema.decodeUnknownSync(PluginOperationScope)(fixtureScope);
const decodeCitation = Schema.decodeUnknownSync(SummaryCitation);

// The released version cited and planned the original text. `savedByPriorRelease`
// writes the records it leaves after `sent` finished steps. Its state had no paused or stopped runs.
const promptLimit = 24_000;
const budget = workflowSourceBytes(promptLimit);
const checkout = digest(['/fixture', '/fixture', null, null]);
const secrets = { longer: 'password=482913', shorter: 'sk-' + 'proj4Zt9QmX2vLb7RwKc8NdYpHs3JfGa6Te1'.repeat(3) };
const toolText = (output: string) => JSON.stringify({ type: 'command_execution', status: 'completed', input: 'pnpm test', output, exitCode: 0 });
const row = (role: string | undefined, provenance: string, text: string) => JSON.stringify({ key: 'a'.repeat(64), role, provenance, text });
const roles = ['user', 'tool', 'tool', 'tool', 'tool', 'assistant'] as const;
const bodies = ({ user, outputs, answer }: Texts) => [user, ...outputs.map(toolText), answer];
function planFor(texts: Texts) {
  const plan = planHostedSummary(bodies(texts).map((text, index) =>
    row(roles[index], index ? 'provider' : 'web', text)), roles, promptLimit);
  assert.ok(plan);
  return plan;
}

/** Two neighbours that fill one request to within a few bytes, so replacing the credential moves the boundary. */
function boundaryTexts(change: Change, at: number) {
  const texts: Texts = { user: 'Keep the evidence. ', outputs: ['', '', '', ''].map((_, index) => `Check ${index} passed. `), answer: 'Recorded. ' };
  const grow = (text: string, length: number) => (text + 'Detail stays public. '.repeat(1_000)).slice(0, length);
  texts.user = grow(texts.user, 10_000);
  texts.outputs = texts.outputs.map(text => grow(text, 10_000));
  texts.answer = grow(texts.answer, 10_000);
  const secret = ' ' + secrets[change] + ' ';
  if (at === 0) texts.user += secret; else texts.outputs[at - 1] += secret;
  const size = (value: Texts) => bodies(value).slice(at, at + 2).reduce((total, text, index) =>
    total + Buffer.byteLength(row(roles[at + index], at + index ? 'provider' : 'web', text)) + 1, 0);
  const spare = budget - size(texts) + (change === 'longer' ? -4 : 4);
  texts.outputs[at] += '.'.repeat(spare);
  assert.equal(size(texts), budget + (change === 'longer' ? -4 : 4));
  const resize = (text: string) => text.replace(secrets[change], 'x'.repeat(34));
  const filtered = { user: resize(texts.user), outputs: texts.outputs.map(resize), answer: texts.answer };
  assert.notDeepEqual(planFor(filtered), planFor(texts), 'a new plan would group the sources differently');
  return texts;
}

// The previous release also stored what the model repeated.
const priorAnswer = 'The recorded decision used ' + secrets.shorter + '.';
function savedByPriorRelease(app: App, texts: Texts, sent: number, { output = false }: Seeded = {}) {
  const { optInRevision } = stateOf(app);
  const items = ['user-item', 'tool-0', 'tool-1', 'tool-2', 'tool-3', 'answer-item'];
  const sources = bodies(texts).map((text, ordinal) => {
    const citation = decodeCitation({ key: '0'.repeat(64), itemId: items[ordinal], runId: 'run', nodeId: 'root', ordinal,
      ...(roles[ordinal] === 'tool' ? { role: 'tool', provenance: 'provider', itemType: 'command_execution' }
        : ordinal ? { messageId: 'answer', role: 'assistant', provenance: 'provider' } : { messageId: 'user', role: 'user', provenance: 'web' }),
      digest: digest(text), start: 0, end: text.length });
    return { ...citation, key: citationKey(citation) };
  });
  const coverage = { omittedMessages: 0, clippedMessages: 0, excludedMessages: 0, otherItems: 1 };
  const interval = digest([2, scopeKey(scope), checkout, sources.map(source => source.key), enabledAt, optInRevision, 'public-tools', 'multi-step', coverage]);
  const nodes = planFor(texts);
  const runKey = 'run/' + digest([scopeKey(scope), 'run']);
  app.put('latest-attempt/' + scopeKey(scope), { status: 'latest-attempt', runId: 'run', ordinal: 1 });
  app.put(runKey, { status: 'reserved', scope, checkout, interval, policyVersion: 2, sources, coverage,
    runId: 'run', ordinal: 1, modelSelection, workflow: { current: output ? sent - 1 : sent, nodes, promptLimit } });
  for (const [index, node] of nodes.slice(0, sent).entries()) app.put(`step/${interval}/${index}`, { status: 'summary-step', interval, index, outcome: 'completed',
    output: { statements: [{ text: priorAnswer,
      sourceKeys: sources.slice(node.start, node.end).map(source => source.key) }] } });
  return { steps: nodes.length, nodes, runKey, stepKey: (index: number) => `step/${interval}/${index}` };
}

const seed = (t: TestContext, change: Change, at: number, sent: number, options: Seeded = {}) => {
  const texts = boundaryTexts(change, at);
  const app = enabledFixture(t, { toolCount: 4, texts, ...options });
  const saved = savedByPriorRelease(app, texts, sent, options);
  // Simulate a saved request whose available bytes are smaller than today's source rows.
  if (change === 'longer') {
    const found = app.rows().find(([key]) => key === saved.runKey);
    assert.ok(found);
    const [, record] = found;
    app.put(saved.runKey, { ...record, workflow: { ...record.workflow, promptLimit: promptLimit - 16 } });
  }
  const { configuration, enabledSince, optInRevision } = stateOf(app);
  app.setState({ configuration, enabledSince, optInRevision });
  return { app, texts, saved };
};
const checkCitations = (app: App) => {
  const publications = app.records().filter(({ status }) => status === 'published');
  assert.ok(publications.length);
  for (const publication of publications) for (const statement of publication.statements)
    assert.ok(statement.sourceKeys.every((key: string) => publication.sources.some((source: { readonly key: string }) => source.key === key)));
};
const queuedIn = (app: App) => app.setState({ ...stateOf(app), through: 0, runs: {
  run: { place: 'waiting', reason: 'daily-limit', runId: 'run', ordinal: 1, completedAt: first.payload.completedAt },
} });
async function stoppedRuns(app: App) {
  const { stopped }: { readonly stopped?: readonly StoppedRun[] } = await app.read();
  return stopped?.map(({ calls: _calls, ...run }) => run);
}

for (const found of ['step records', 'the paused queue']) for (const change of ['longer', 'shorter'] as const) {
  test(`an unfinished plan found through ${found} uses its paid steps when the replaced text is ${change}`, async t => {
    const { app, saved } = seed(t, change, 0, 1);
    if (found === 'the paused queue') queuedIn(app);
    await app.work(app.addRun(2, small));
    assert.equal(app.requests.length, saved.steps - 1 + 1, 'only the unpaid steps and the later run are sent');
    const report = await app.read();
    assert.deepEqual([report.state, report.summary.runId, report.paused, report.stopped], ['ready', 'run-2', undefined, undefined]);
    assert.deepEqual(stateOf(app).previousPublications?.map(({ ordinal }) => ordinal), [1]);
    assert.equal((await app.history({ runId: 'run', step: 0 })).state, 'ready');
    checkCitations(app);
  });

  test(`text that is ${change} in an unpaid step found through ${found} ${change === 'longer' ? 'stops only that run' : 'still fits'}`, async t => {
    const { app, texts, saved } = seed(t, change, 2, 1);
    if (found === 'the paused queue') queuedIn(app);
    await app.work(app.addRun(2, small));
    if (change === 'shorter') {
      assert.equal(app.requests.length, saved.steps);
      assert.equal(await stoppedRuns(app), undefined);
      return checkCitations(app);
    }
    assert.equal(app.requests.length, 1, 'only the later run is sent');
    const stopped = [{ runId: 'run', saved: 1, reason: 'text-changed' }];
    assert.deepEqual([(await app.read()).summary.runId, await stoppedRuns(app)], ['run-2', stopped]);
    // Later runs, Continue, a replayed task and a host restart never start it again.
    for (const ordinal of [3, 4]) await app.work(app.addRun(ordinal, small));
    assert.equal(app.resume(), 'nothing-paused');
    await app.work({ ...first, key: 'replayed', payload: { ...first.payload, step: 1 } });
    app.restart();
    assert.equal(app.requests.length, 3);
    assert.deepEqual(await stoppedRuns(app), stopped);
    assert.equal(stateOf(app).publication?.ordinal, 4);

    // Only the user's choice pays again, once per step of a new plan, and keeps the history in order.
    await app.work(...app.resume(undefined, { restart: 'run' }));
    assert.equal(app.requests.length, 3 + planFor(texts).length);
    assert.equal(await stoppedRuns(app), undefined);
    assert.equal((await app.read()).summary.runId, 'run-4');
    assert.deepEqual([stateOf(app).publication, ...stateOf(app).previousPublications ?? []].map(entry => entry?.ordinal), [4, 3, 2, 1]);
    assert.equal((await app.history({ runId: 'run' })).state, 'ready');
    assert.equal(app.resume(undefined, { restart: 'run' }), 'nothing-paused');
    checkCitations(app);
  });
}

test('a saved answer publishes even when its own request would no longer fit', async t => {
  const { app, saved } = seed(t, 'longer', 0, 1, { output: true });
  await app.work(app.addRun(2, small));
  assert.equal(app.requests.length, saved.steps - 1 + 1);
  assert.equal(await stoppedRuns(app), undefined);
  assert.equal((await app.history({ runId: 'run' })).state, 'ready');
});

const breakCitation = (app: App, { stepKey }: Saved) => {
  const found = app.rows().find(([key]) => key === stepKey(0));
  assert.ok(found);
  app.put(stepKey(0), { ...found[1], output: { statements: [{ text: 'Foreign.', sourceKeys: ['f'.repeat(64)] }] } });
};
const damage: Record<string, (app: App, saved: Saved) => void> = {
  'an unreadable finished step': (app, { stepKey }) => app.put(stepKey(0), { status: 'summary-step', broken: true }),
  'an unreadable run record': (app, { runKey }) => app.put(runKey, { status: 'reserved', broken: true }),
  'a finished step that cites another source': breakCitation,
  'an unreadable current step': (app, { stepKey }) => app.put(stepKey(2), { status: 'summary-step', broken: true }),
};
for (const [name, change] of Object.entries(damage)) for (const found of ['step records', 'the paused queue']) {
  test(`${name} found through ${found} stops that run before another request and lets later runs continue`, async t => {
    const { app, saved } = seed(t, 'shorter', 0, 2);
    change(app, saved);
    if (found === 'the paused queue') queuedIn(app);
    await app.work(app.addRun(2, small));
    assert.equal(app.requests.length, 1);
    const [stopped, ...others] = await stoppedRuns(app) ?? [];
    assert.deepEqual([stopped?.runId, stopped?.reason, others], ['run', 'records-unreadable', []]);
    await app.work(app.addRun(3, small));
    app.restart();
    assert.equal(app.requests.length, 2);
    assert.equal((await app.read()).summary.runId, 'run-3');
    await app.work(...app.resume(undefined, { restart: 'run' }));
    assert.equal(await stoppedRuns(app), undefined);
    assert.equal((await app.history({ runId: 'run' })).state, 'ready');
    checkCitations(app);
  });
}

test('a saved answer that no longer passes its checks stops only that run', async t => {
  const { app, saved } = seed(t, 'shorter', 0, 1, { output: true });
  breakCitation(app, saved);
  await app.work(app.addRun(2, small));
  assert.equal(app.requests.length, 1);
  assert.deepEqual(await stoppedRuns(app), [{ runId: 'run', saved: 1, reason: 'records-unreadable' }]);
});

test('temporary read errors keep the waiting run and T3 retries it', async t => {
  const { app, saved } = seed(t, 'shorter', 0, 1);
  queuedIn(app);
  const [job] = app.resume();
  app.failNextRead(new FeatureEvidenceError({ reason: 'unavailable' }));
  await app.work(job);
  assert.equal(app.requests.length, saved.steps - 1);
  assert.equal(await stoppedRuns(app), undefined);
  assert.equal((await app.read()).state, 'ready');
});

test('a run T3 can no longer return is retried, then stopped, and the next run continues', async t => {
  const { app } = seed(t, 'shorter', 0, 1);
  queuedIn(app);
  app.breakRun('run');
  await app.work(app.addRun(2, small));
  assert.deepEqual(app.attempts.filter(({ runId }) => runId === 'run').map(({ attempt }) => attempt), [1, 2, 3]);
  assert.equal(app.requests.length, 1);
  assert.deepEqual(await stoppedRuns(app), [{ runId: 'run', saved: 1, reason: 'records-unreadable' }]);
});

test('an unfinished run that vanished from T3 does not hold back the next run', async t => {
  const { app } = seed(t, 'shorter', 0, 1);
  app.breakRun('run');
  await app.work(app.addRun(2, small));
  assert.deepEqual(app.attempts.map(({ runId, attempt }) => [runId, attempt]), [['run-2', 1], ['run-2', 2], ['run-2', 3]]);
  assert.equal(app.requests.length, 1);
  assert.equal((await app.read()).summary.runId, 'run-2');
  assert.deepEqual(await stoppedRuns(app), [{ runId: 'run', saved: 1, reason: 'sources-missing' }]);
  app.breakRun(undefined);
  assert.equal((await app.read()).paused.savedSteps, 1);
  await app.work(...app.resume());
  assert.equal((await app.history({ runId: 'run', step: 0 })).state, 'ready');
});

test('a summary saved with omitted tool results counted twice stays visible with the corrected count', async t => {
  const app = fixture(t, { toolCount: 60, textRepeats: 1 });
  app.configure(true, false, true);
  await app.work(first);
  const { summary } = await app.read();
  assert.deepEqual([summary.coverage.omittedMessages, summary.coverage.otherItems], [50, 1]);
  // The previous release counted the fifty omitted results as other items too.
  const found = app.rows().find(([name]) => name.startsWith('run/'));
  assert.ok(found);
  const [key, value] = found;
  const coverage = { ...value.coverage, otherItems: 51 };
  const interval = digest([2, scopeKey(scope), checkout, value.sources.map((source: { readonly key: string }) => source.key), enabledAt, stateOf(app).optInRevision, 'public-tools', coverage]);
  const revision = digest([interval, modelSelection.instanceId, modelSelection.model, value.statements.map(({ text, sourceKeys }: { readonly text: string; readonly sourceKeys: readonly string[] }) => [text, sourceKeys])]);
  app.put(key, { ...value, coverage, interval, revision });
  app.setState({ ...stateOf(app), publication: { ...stateOf(app).publication, revision } });
  const saved = await app.read();
  assert.deepEqual([saved.state, saved.summary.revision, saved.summary.coverage], ['ready', revision, summary.coverage]);
  assert.deepEqual((await app.history({ query: 'evidence' })).summaries[0].coverage, summary.coverage);
  assert.equal((await app.history({ runId: 'run' })).summary.coverage.otherItems, 1);
  await app.work({ ...first, key: 'again' });
  assert.equal(app.requests.length, 1);
  app.redact();
  assert.equal((await app.read()).state, 'stale', 'a real change still hides it');
});

test('an unreadable start record is repaired before dispatch', async t => {
  const app = enabledFixture(t);
  app.put('latest-attempt/' + scopeKey(scope), { status: 'latest-attempt', broken: true });
  await app.work(first);
  assert.ok(app.requests.length > 0);
  assert.equal((await app.read()).state, 'ready');
  assert.ok(app.records().some(row => row.status === 'latest-attempt' && row.starts));
});

test('Continue cannot authorize an entire new plan when only Start again was offered', async t => {
  const { app } = seed(t, 'longer', 2, 1);
  await app.work(app.addRun(2, small));
  const { stopped, continuation, choices } = await app.read();
  assert.equal(stopped[0].reason, 'text-changed');
  assert.equal(app.resume(undefined, { action: 'continue', continuation, target: choices[0] }), 'nothing-paused');
  assert.equal(app.requests.length, 1);
  assert.equal((await app.read()).stopped[0].saved, 1);
});

test('a refused restart waits like any other run and pays once', async t => {
  const { app } = seed(t, 'longer', 2, 1);
  await app.work(app.addRun(2, small));
  Object.assign(app.policy, { code: 'daily-limit' });
  await app.work(...app.resume(undefined, { restart: 'run' }));
  assert.equal(app.requests.length, 1);
  assert.deepEqual([(await app.read()).paused.reason, await stoppedRuns(app)], ['daily-limit', undefined]);
  app.policy.code = undefined;
  await app.work(...app.resume());
  const prompts = app.requests.map(({ request }) => request.prompt);
  assert.equal(new Set(prompts).size, prompts.length);
  assert.equal((await app.history({ runId: 'run' })).state, 'ready');
});

test('a restarted run that loses an answer keeps its new steps and never repeats itself', async t => {
  const { app } = seed(t, 'longer', 2, 1, { generate: (output, { index }) => index === 2
    ? Effect.fail(new FeatureGenerationError({ code: 'deadline', retryable: true })) : Effect.succeed(output) });
  await app.work(app.addRun(2, small));
  await app.work(...app.resume(undefined, { restart: 'run' }));
  assert.equal(app.requests.length, 3);
  assert.deepEqual(await stoppedRuns(app), [{ runId: 'run', saved: 1, reason: 'answer-lost' }]);
  await app.work(app.addRun(3, small));
  assert.equal(app.requests.length, 4);
  assert.equal((await app.read()).summary.runId, 'run-3');
});

test('a crash after a restarted request was sent never sends it twice', async t => {
  let crash = false;
  const { app } = seed(t, 'longer', 2, 1, { generate: output => crash ? Effect.die('crashed') : Effect.succeed(output) });
  await app.work(app.addRun(2, small));
  crash = true;
  const [job] = app.resume(undefined, { restart: 'run' });
  await assert.rejects(app.execute(job, 1));
  crash = false;
  await app.execute(job, 2);
  assert.equal(app.requests.length, 2);
  assert.deepEqual(await stoppedRuns(app), [{ runId: 'run', saved: 0, reason: 'answer-lost' }]);
});

test('a replayed first task cannot consume an older unlisted paid plan during migration', async t => {
  const { app, saved } = seed(t, 'shorter', 0, 1);
  app.remove('latest-attempt/' + scopeKey(scope));
  assert.equal((await app.read()).paused.savedSteps, 1);
  const plan = await app.execute(first, 2);
  app.restart();
  assert.equal(app.requests.length, 0);
  assert.equal((await app.read()).paused?.savedSteps, 1);
  await app.work(...(plan.jobs.length ? plan.jobs : app.resume()));
  assert.equal(app.requests.length, saved.steps - 1);
  assert.equal((await app.read()).state, 'ready');
});

test('a released writer can replace the index without hiding older pauses or a possible charge', async t => {
  const app = enabledFixture(t, { toolCount: 0, generate: (output: unknown, { index }: Generated) => index === 2
    ? Effect.fail(new FeatureGenerationError({ code: 'deadline', retryable: true })) : Effect.succeed(output) });
  const long = { tools: 0, repeats: 500 };
  Object.assign(app.policy, { code: 'daily-limit', after: 1 });
  await app.work(first);
  app.policy.after = 2;
  await app.work(app.addRun(2, long));
  app.policy.after = 3;
  await app.work(app.addRun(3, small));
  app.policy.code = undefined;
  assert.equal((await app.read()).paused.savedSteps, 2);
  const { configuration, enabledSince, optInRevision, latestRun } = stateOf(app);
  app.setState({ configuration, enabledSince, optInRevision, latestRun });
  app.put('latest-attempt/' + scopeKey(scope), { status: 'latest-attempt', runId: 'run-3', ordinal: 3 });
  app.restart();
  const view = await app.read();
  assert.deepEqual([view.paused.runs, view.paused.savedSteps, view.stopped[0].reason], [2, 2, 'answer-lost']);
  await app.work(...app.resume());
  await app.work(...app.resume());
  assert.equal((await app.read()).stopped[0].runId, 'run-3');
  assert.equal(app.requests.length, 7);
  assert.equal(new Set(app.requests.map(({ request }) => request.prompt)).size, 7);
});

test('idle refresh after adoption checks the publication without listing or reading other runs', async t => {
  const reads: [operation: string, key: string][] = [];
  const app = enabledFixture(t, { toolCount: 0, textRepeats: 1, onStorageRead: (op: string, key: string) => reads.push([op, key]) });
  const { configuration, enabledSince, optInRevision } = stateOf(app);
  app.setState({ configuration, enabledSince, optInRevision });
  await app.work(first, app.addRun(2, small));
  reads.length = 0;
  for (let i = 0; i < 2; i++) assert.equal((await app.read()).state, 'ready');
  assert.ok(reads.every(([op]) => op === 'read'));
  const publication = 'run/' + digest([scopeKey(scope), 'run-2']);
  assert.deepEqual(reads.filter(([, key]) => key.startsWith('run/')).map(([, key]) => key), [publication, publication]);
});

test('upgrade recovery only offers unfinished completions from this opt-in', async t => {
  const app = enabledFixture(t, { toolCount: 0 });
  const { configuration, enabledSince, optInRevision } = stateOf(app);
  app.addRun(2, { ...small, status: 'failed' });
  app.addRun(3, small);
  app.setState({ configuration, enabledSince: first.payload.completedAt, optInRevision });
  assert.equal((await app.read()).paused, undefined);
  app.setState({ configuration, enabledSince, optInRevision, latestRun: { runId: 'run', ordinal: 1, status: 'skipped', reason: 'prompt-limit' } });
  const view = await app.read();
  assert.deepEqual([view.paused?.runs, view.next?.runId, view.paused?.savedSteps, app.requests.length], [1, 'run-3', 0, 0]);
  await app.work(...app.resume());
  assert.deepEqual([(await app.read()).summary.runId, app.requests.length], ['run-3', 1]);
});
