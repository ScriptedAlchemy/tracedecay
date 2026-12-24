import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import { FeatureGenerationError } from '@t3tools/plugin-api/feature-generation';
import { FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import * as Effect from 'effect/Effect';
import { digest } from '../src/lcm/hostedEvidence.ts';
import { maxSummarySteps } from '../src/lcm/hostedDefinition.ts';
import { enabledFixture, first, fixture } from './summaryWorkflowFixture.mjs';

test('hosted citations preserve mixed line endings and reject an edit after restart', async t => {
  const user = 'Keep the original 🪴.\r\n';
  const answer = '  Café\r\nCafe\u0301\rDone.\n';
  const app = enabledFixture(t, { toolCount: 0, texts: { user, answer } });
  await app.drain();
  assert.deepEqual(app.requests[0].rows.map(row => row.text), [user, answer]);
  app.restart();
  const read = await app.read();
  assert.equal(read.state, 'ready');
  assert.equal(read.summary.citationFormat, 'raw');
  assert.deepEqual(read.summary.sources.map(source => [source.start, source.end, source.digest]),
    [user, answer].map(text => [0, text.length, digest(text)]));
  app.rewriteLastAnswer(answer.replace('\rDone', '\nDone'));
  assert.equal((await app.read()).state, 'stale');
  assert.equal(app.requests.length, 1);
});

test('a beta.143 publication is served only while its LF offsets match the held text', async t => {
  const answer = 'Done 🪴.\nChecked.';
  const app = enabledFixture(t, { toolCount: 0, texts: { user: 'Keep the decision 🪴.', answer } });
  await app.drain();
  for (const [key, value] of app.rows().filter(([, value]) => value.status === 'published')) {
    const { citationFormat, ...saved } = value;
    assert.equal(citationFormat, 'raw');
    assert.equal(saved.verbatim, true);
    app.put(key, saved);
  }
  app.restart();
  const read = await app.read();
  assert.equal(read.state, 'ready');
  assert.equal(read.summary.citationFormat, undefined);
  // That release saved this same record for a CRLF answer.
  app.rewriteLastAnswer(answer.replace('\n', '\r\n'));
  assert.equal((await app.read()).state, 'stale');
  assert.equal(app.requests.length, 1);
});

test('queued leaves and rollups publish expandable ordered citations for each public source', async t => {
  const app = enabledFixture(t);
  const count = await app.drain();
  assert.ok(count > 1 && count <= 15);
  assert.equal(app.requests.length, count);
  assert.equal(app.requests.filter(({ rows }) => rows[0].key).length, (count + 1) / 2);
  const read = await app.read();
  assert.equal(read.state, 'ready');
  assert.equal(read.includeTools, true);
  assert.equal(read.multiStep, true);
  assert.equal(read.summary.sources.length, 10);
  assert.deepEqual(new Set(read.summary.statements.flatMap(statement => statement.sourceKeys)),
    new Set(read.summary.sources.map(source => source.key)));
  assert.deepEqual(await app.handoff(), { action: 'continue' }, 'the handoff must not carry opted-in tool bodies');
  const leaf = await app.history({ runId: 'run', step: 0 });
  assert.equal(leaf.state, 'ready');
  assert.equal(leaf.step.index, 0);
  const node = read.summary.workflow.nodes[0];
  assert.deepEqual(leaf.step.statements[0].sourceKeys, read.summary.sources.slice(node.start, node.end).map(({ key }) => key));
  assert.equal((await app.history({ runId: 'run', step: count - 1 })).state, 'ready');
  assert.equal(app.requests.length, count, 'expansion never calls the model');
  const completed = app.writes.flatMap(write => write.changes).filter(change =>
    change.value?.status === 'summary-step' && change.value.outcome === 'completed');
  assert.equal(completed.length, count);
  assert.equal(app.records().filter(row => row.status === 'summary-step').length, count);
  app.redact();
  const stale = await app.read();
  assert.equal(stale.state, 'stale');
  assert.equal(stale.includeTools, true);
  assert.equal(stale.multiStep, true);
  assert.equal((await app.history({ runId: 'run', step: 0 })).state, 'stale');
  assert.deepEqual(await app.handoff(), { action: 'continue' });
});

test('a saved intermediate completion retries after core movement without late revalidation or another send', async t => {
  let app;
  app = enabledFixture(t, { generate: (output, { index }) => Effect.sync(() => {
    if (index === 0) app.advanceCore();
    return output;
  }) });
  await assert.rejects(app.execute(), error => error instanceof FeatureEvidenceError && error.reason === 'stale');
  assert.equal(app.requests.length, 1);
  assert.equal(app.revalidations(), 0);
  app.restart();
  const recovered = await app.execute(first, 2);
  assert.equal(app.requests.length, 1);
  assert.equal(recovered.jobs.length, 1);
  await app.drain(recovered.jobs[0]);
  assert.equal((await app.read()).state, 'ready');
});

test('a collection CAS conflict resumes the completed step and enqueues its successor once', async t => {
  const app = enabledFixture(t);
  app.beforeSettlement(plan => { if (plan.jobs.length) app.otherWrite(); });
  await assert.rejects(app.execute(), error => error instanceof FeatureProjectStorageError && error.reason === 'conflict');
  assert.equal(app.requests.length, 1);
  assert.equal((await app.read()).generationIssue, undefined, 'a saved completion awaiting advancement is not a known failure');
  app.beforeSettlement(() => {});
  const recovered = await app.execute(first, 2);
  assert.equal(app.requests.length, 1);
  assert.equal((await app.read()).generationIssue, undefined, 'a queued step with no dispatch has no known failure');
  await app.drain(recovered.jobs[0]);
  assert.equal((await app.read()).state, 'ready');
});

for (const interrupted of ['leaf', 'rollup']) {
  test(`an uncertain ${interrupted} remains spent after restart`, async t => {
    const app = enabledFixture(t, { generate: (output, { index, rows }) =>
      (interrupted === 'rollup' ? rows[0].statements !== undefined : index === 1)
        ? Effect.fail(new FeatureGenerationError({ code: 'deadline', retryable: true })) : Effect.succeed(output) });
    let job = first;
    for (let count = 0; count < maxSummarySteps; count++) {
      const { jobs: [next] } = await app.execute(job);
      if (!next) break;
      job = next;
    }
    assert.equal((await app.read()).generationIssue, 'interrupted');
    const calls = app.requests.length;
    app.restart();
    assert.deepEqual((await app.execute(job, 2)).jobs, []);
    assert.equal(app.requests.length, calls);
    assert.deepEqual(await app.handoff(), { action: 'continue' });
  });
}

test('source withdrawal and opt-out between tasks prevent later sends and handoff', async t => {
  for (const change of ['redact', 'disable']) await t.test(change, async t => {
    const app = enabledFixture(t);
    const { jobs: [child] } = await app.execute();
    if (change === 'redact') app.redact();
    else app.configure(false);
    await app.execute(child);
    assert.equal(app.requests.length, 1);
    assert.deepEqual(await app.handoff(), { action: 'continue' });
  });
});

test('consent to multiple requests keeps tool bodies out unless the user also chooses public tools', async t => {
  const app = fixture(t);
  app.configure(true, true, false);
  assert.equal(await app.drain(), 3);
  const read = await app.read();
  assert.equal(read.state, 'ready');
  assert.deepEqual(read.summary.sources.map(({ role }) => role), ['user', 'assistant']);
  assert.ok(app.requests.every(({ request }) => !request.prompt.includes('Public test')));
});

for (const [name, options] of [
  ['more than 32 sources', { toolCount: 40, textRepeats: 1 }],
  ['more than eight full leaves', { toolCount: 18, textRepeats: 500 }],
]) {
  test(`a run with ${name} summarizes the newest evidence within the request limit and reports the rest`, async t => {
    const app = enabledFixture(t, options);
    await app.drain();
    assert.ok(app.requests.length >= 1 && app.requests.length <= maxSummarySteps);
    const { state, summary } = await app.read();
    assert.equal(state, 'ready');
    assert.ok(summary.sources.length <= 32);
    assert.ok(summary.workflow.nodes.filter(node => node.kind === 'leaf').length <= 8);
    assert.equal(summary.coverage.omittedMessages, options.toolCount + 2 - summary.sources.length);
    assert.ok(summary.coverage.omittedMessages > 0);
    assert.equal(summary.coverage.otherItems, 1, 'an omitted tool result is counted once');
    assert.deepEqual([summary.sources[0].messageId, summary.sources.at(-1).messageId], ['user', 'answer']);
    // The newest tool results stay, in conversation order.
    const tools = summary.sources.slice(1, -1).map(source => source.itemId);
    assert.deepEqual(tools, Array.from({ length: tools.length }, (_, index) => 'tool-' + (options.toolCount - tools.length + index)));
  });
}

test('a message-only opt-in without multi-step consent never expands into multiple requests', async t => {
  const app = fixture(t, { toolCount: 0, textRepeats: 700 });
  app.configure(true, false, false);
  assert.deepEqual((await app.execute()).jobs, []);
  assert.equal(app.requests.length, 1);
  const read = await app.read();
  assert.equal(read.state, 'ready');
  assert.equal(read.summary.workflow, undefined);
  assert.ok(read.summary.coverage.clippedMessages > 0);
  assert.deepEqual(await app.handoff(), { action: 'continue' });
});

test('a rollup cannot invent a citation omitted by its child summaries', async t => {
  let omitted;
  let attempted = false;
  const app = enabledFixture(t, { generate: (output, { rows }) => Effect.sync(() => {
    const keys = output.statements[0].sourceKeys;
    if (rows[0].key && rows.length > 1 && omitted === undefined) {
      omitted = keys.shift();
    } else if (!rows[0].key && omitted && !attempted) {
      attempted = true;
      keys.push(omitted);
    }
    return output;
  }) });
  await app.drain();
  assert.equal(attempted, true);
  assert.equal((await app.read()).generationIssue, 'no-publication');
  assert.deepEqual(await app.handoff(), { action: 'continue' });
});

test('a child reply exceeding the next rollup byte budget stays spent and unpublished', async t => {
  const app = enabledFixture(t, { generate: output => Effect.succeed({
    statements: Array.from({ length: 8 }, () => ({ text: '界'.repeat(600), sourceKeys: output.statements[0].sourceKeys })),
  }) });
  await app.execute();
  assert.equal((await app.read()).generationIssue, 'no-publication');
  const step = app.records().find(row => row.status === 'summary-step');
  assert.equal(step.outcome, 'completed');
  assert.equal(step.output, undefined);
  await app.execute(first, 2);
  assert.equal(app.requests.length, 1);
  assert.deepEqual(await app.handoff(), { action: 'continue' });
});

test('the final rollup can revalidate a newer thread revision and publish without further jobs', async t => {
  let app;
  app = enabledFixture(t, { generate: output => Effect.sync(() => {
    if (output.statements[0].sourceKeys.length === 10) app.advanceCore();
    return output;
  }) });
  await app.drain();
  assert.equal(app.revalidations(), 1);
  assert.equal((await app.read()).state, 'ready');
  assert.equal((await app.read()).state, 'ready');
});

test('a final publication conflict recovers the saved result and preserves expandable steps', async t => {
  const app = enabledFixture(t);
  app.beforeSettlement(plan => {
    if (plan.projectWrites?.some(write => write.changes.some(change => change.value?.status === 'published'))) app.otherWrite();
  });
  let current = first;
  for (let count = 0; ; count++) {
    assert.ok(count < maxSummarySteps);
    try {
      const { jobs: [next] } = await app.execute(current);
      assert.ok(next, 'the publication must conflict before storing its pointer');
      current = next;
    } catch (error) {
      assert.ok(error instanceof FeatureProjectStorageError && error.reason === 'conflict');
      break;
    }
  }
  const calls = app.requests.length;
  assert.equal(app.records().filter(row => row.status === 'summary-step').length, calls);
  app.restart();
  app.beforeSettlement(() => {});
  await app.execute(current, 2);
  assert.equal(app.requests.length, calls);
  assert.equal((await app.read()).state, 'ready');
  assert.equal(app.records().filter(row => row.status === 'summary-step').length, calls);
  await app.execute(current, 3);
  assert.equal(app.requests.length, calls);
});

test('the first leaf rechecks the complete interval after transport setup', async t => {
  let app;
  app = enabledFixture(t, { prepare: () => app.rewriteLastAnswer() });
  await app.execute();
  assert.equal(app.requests.length, 0);
  assert.deepEqual(app.records().filter(row => row.status === 'summary-step'), []);
  assert.equal((await app.read()).latestRun.reason, 'sources-changed');
  app.restart();
  assert.deepEqual((await app.execute(first, 2)).jobs, []);
  assert.equal(app.requests.length, 0);
});
