import assert from 'node:assert/strict';
import { describe, test } from '@rstest/core';
import { FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import { FeatureGenerationError } from '@t3tools/plugin-api/feature-generation';
import { FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import * as Effect from 'effect/Effect';
import { digest } from '../../src/lcm/hostedEvidence.ts';
import { maxSummarySteps } from '../../src/lcm/hostedDefinition.ts';
import { enabledFixture, first, fixture } from '../summaryWorkflowFixture.mjs';

type App = ReturnType<typeof fixture>;
type Row = { readonly key?: string; readonly text?: string; readonly statements?: unknown };
type Answer = { readonly statements: readonly { readonly text: string; readonly sourceKeys: string[] }[] };
type Call = { readonly index: number; readonly rows: readonly Row[] };
type Source = {
  readonly key: string; readonly role: string; readonly itemId: string;
  readonly start: number; readonly end: number; readonly digest: string;
};
type Write = { readonly changes: readonly { readonly value?: { readonly status?: string } }[] };
type Plan = { readonly jobs: readonly unknown[]; readonly projectWrites?: readonly Write[] };
/** The fixture calls `act` only while a task runs, after its app exists. */
function appThat(create: (app: () => App) => App) {
  const app: App = create(() => app);
  return app;
}
const keysOf = ({ statements: [statement] }: Answer) => {
  assert.ok(statement);
  return statement.sourceKeys;
};

test('hosted citations preserve mixed line endings and reject an edit after restart', async t => {
  const user = 'Keep the original 🪴.\r\n';
  const answer = '  Café\r\nCafe\u0301\rDone.\n';
  const app = enabledFixture(t, { toolCount: 0, texts: { user, answer } });
  await app.drain();
  assert.deepEqual(app.requests[0]?.rows.map((row: Row) => row.text), [user, answer]);
  app.restart();
  const read = await app.read();
  assert.equal(read.state, 'ready');
  assert.equal(read.summary.citationFormat, 'raw');
  assert.deepEqual(read.summary.sources.map((source: Source) => [source.start, source.end, source.digest]),
    [user, answer].map(text => [0, text.length, digest(text)]));
  app.rewriteLastAnswer(answer.replace('\rDone', '\nDone'));
  assert.equal((await app.read()).state, 'stale');
  assert.equal(app.requests.length, 1);
});

const lf = (text: string) => text.replace(/\r\n?/g, '\n');
const releases = { 'beta.141': { verbatim: false }, 'beta.143': { verbatim: true } };
type Release = keyof typeof releases;
/** Rewrites the saved records as that release wrote them. It had read the messages in LF form. */
function savedBy(app: App, release: Release) {
  let count = 0;
  for (const [key, value] of app.rows()) {
    if (value.citationFormat === undefined) continue;
    const { citationFormat, verbatim, ...saved } = value;
    assert.deepEqual([citationFormat, verbatim], ['raw', true]);
    app.put(key, { ...saved, ...(releases[release].verbatim && { verbatim }) });
    count++;
  }
  assert.ok(count > 0);
}
const crlf = {
  user: 'Keep the decision 🪴.\r\nThen continue.\r\n',
  answer: Array.from({ length: 530 }, (_, index) => `Line ${String(index).padStart(3, '0')}: the public tests passed again 🪴.`).join('\r\n'),
};
const crlfAsLf = { user: lf(crlf.user), answer: lf(crlf.answer) };
const edits = {
  'inside the cited span': crlf.answer.replace('Line 000: the public tests passed', 'Line 000: the public tests failed'),
  'past the cut': crlf.answer.replace('Line 529: the public tests passed', 'Line 529: the public tests failed'),
};

for (const release of ['beta.141', 'beta.143'] as const) {
  test(`a ${release} publication expands to the held CRLF text until that text is edited`, async t => {
    const texts = { user: 'Keep the decision 🪴.', answer: 'Done 🪴.\r\nChecked.' };
    const app = enabledFixture(t, { toolCount: 0, texts: { user: texts.user, answer: lf(texts.answer) } });
    await app.drain();
    savedBy(app, release);
    app.rewriteTexts(texts);
    app.restart();
    const read = await app.read();
    assert.equal(read.state, 'ready');
    assert.equal(read.summary.citationFormat, undefined);
    const { state, excerpts } = await app.history({ runId: 'run' });
    assert.equal(state, 'ready');
    assert.deepEqual(excerpts.map(({ text }: { readonly text: string }) => text), [texts.user, texts.answer]);
    app.rewriteLastAnswer(texts.answer.replace('Checked', 'Skipped'));
    assert.equal((await app.read()).state, 'stale');
    assert.equal((await app.history({ runId: 'run' })).state, 'stale');
    assert.equal(app.requests.length, 1);
  });

  test(`an unfinished ${release} plan over CRLF messages keeps its paid step and finishes in LF form`, async t => {
    const app = enabledFixture(t, { toolCount: 0, texts: crlfAsLf });
    const { jobs: [next] } = await app.execute();
    assert.ok(next);
    savedBy(app, release);
    app.rewriteTexts(crlf);
    app.restart();
    assert.equal(await app.drain(next), 2, 'the second leaf and the rollup remain');
    assert.equal(app.requests.length, 3);
    const read = await app.read();
    assert.equal(read.state, 'ready');
    assert.equal(read.summary.citationFormat, undefined);
    assert.equal(read.summary.coverage.clippedMessages, 1);
    const { end } = read.summary.sources[1];
    assert.ok(end < crlfAsLf.answer.length);
    assert.deepEqual(app.requests.slice(0, 2).map(({ rows }) => rows.map((row: Row) => row.text)),
      [[crlfAsLf.user], [crlfAsLf.answer.slice(0, end)]]);
    const { excerpts } = await app.history({ runId: 'run' });
    assert.equal(excerpts[0].text, crlf.user);
    assert.ok(excerpts[1].text.includes('\r\n') && crlf.answer.startsWith(excerpts[1].text));
  });

  test(`a saved ${release} answer over CRLF messages is published without another request`, async t => {
    const options = { toolCount: 0, texts: crlfAsLf };
    const app = fixture(t, options);
    app.configure(true, false, false);
    app.beforeSettlement(() => app.otherWrite());
    await assert.rejects(app.execute(), error => error instanceof FeatureProjectStorageError && error.reason === 'conflict');
    app.beforeSettlement(() => {});
    savedBy(app, release);
    app.rewriteTexts(crlf);
    app.restart();
    await app.execute(first, 2);
    assert.equal(app.requests.length, 1);
    assert.equal((await app.read()).state, 'ready');
  });

  for (const [place, answer] of Object.entries(edits)) {
    test(`an edit ${place} stops an unfinished ${release} plan and a saved answer`, async t => {
      assert.notEqual(answer, crlf.answer);
      const plan = enabledFixture(t, { toolCount: 0, texts: crlfAsLf });
      const { jobs: [next] } = await plan.execute();
      savedBy(plan, release);
      plan.rewriteTexts({ ...crlf, answer });
      plan.restart();
      assert.deepEqual((await plan.execute(next)).jobs, []);
      assert.equal(plan.requests.length, 1);
      assert.equal((await plan.read()).state, 'empty');

      const options = { toolCount: 0, texts: crlfAsLf };
      const saved = fixture(t, options);
      saved.configure(true, false, false);
      saved.beforeSettlement(() => saved.otherWrite());
      await assert.rejects(saved.execute(), error => error instanceof FeatureProjectStorageError && error.reason === 'conflict');
      saved.beforeSettlement(() => {});
      savedBy(saved, release);
      saved.rewriteTexts({ ...crlf, answer });
      saved.restart();
      await saved.execute(first, 2);
      assert.equal(saved.requests.length, 1);
      assert.equal((await saved.read()).state, 'empty');
    });
  }
}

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
  assert.deepEqual(new Set(read.summary.statements.flatMap((statement: Answer['statements'][number]) => statement.sourceKeys)),
    new Set(read.summary.sources.map((source: Source) => source.key)));
  assert.deepEqual(await app.handoff(), { action: 'continue' }, 'the handoff must not carry opted-in tool bodies');
  const leaf = await app.history({ runId: 'run', step: 0 });
  assert.equal(leaf.state, 'ready');
  assert.equal(leaf.step.index, 0);
  const node = read.summary.workflow.nodes[0];
  assert.deepEqual(leaf.step.statements[0].sourceKeys, read.summary.sources.slice(node.start, node.end).map(({ key }: Source) => key));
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
  const app = appThat(running => enabledFixture(t, { generate: (output: Answer, { index }: Call) => Effect.sync(() => {
    if (index === 0) running().advanceCore();
    return output;
  }) }));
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
  app.beforeSettlement((plan: Plan) => { if (plan.jobs.length) app.otherWrite(); });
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
    const app = enabledFixture(t, { generate: (output: Answer, { index, rows }: Call) =>
      (interrupted === 'rollup' ? rows[0]?.statements !== undefined : index === 1)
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

describe('source withdrawal and opt-out between tasks prevent later sends and handoff', () => {
  for (const change of ['redact', 'disable']) test(change, async t => {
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
  assert.deepEqual(read.summary.sources.map(({ role }: Source) => role), ['user', 'assistant']);
  assert.ok(app.requests.every(({ request }) => !request.prompt.includes('Public test')));
});

for (const [name, options] of Object.entries({
  'more than 32 sources': { toolCount: 40, textRepeats: 1 },
  'more than eight full leaves': { toolCount: 18, textRepeats: 500 },
})) {
  test(`a run with ${name} summarizes the newest evidence within the request limit and reports the rest`, async t => {
    const app = enabledFixture(t, options);
    await app.drain();
    assert.ok(app.requests.length >= 1 && app.requests.length <= maxSummarySteps);
    const { state, summary } = await app.read();
    assert.equal(state, 'ready');
    assert.ok(summary.sources.length <= 32);
    assert.ok(summary.workflow.nodes.filter((node: { readonly kind: string }) => node.kind === 'leaf').length <= 8);
    assert.equal(summary.coverage.omittedMessages, options.toolCount + 2 - summary.sources.length);
    assert.ok(summary.coverage.omittedMessages > 0);
    assert.equal(summary.coverage.otherItems, 1, 'an omitted tool result is counted once');
    assert.deepEqual([summary.sources[0].messageId, summary.sources.at(-1).messageId], ['user', 'answer']);
    // The newest tool results stay, in conversation order.
    const tools = summary.sources.slice(1, -1).map((source: Source) => source.itemId);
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
  let omitted: string | undefined;
  let attempted = false;
  const app = enabledFixture(t, { generate: (output: Answer, { rows }: Call) => Effect.sync(() => {
    const keys = keysOf(output);
    const [row] = rows;
    assert.ok(row);
    if (row.key && rows.length > 1 && omitted === undefined) {
      omitted = keys.shift();
    } else if (!row.key && omitted && !attempted) {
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
  const app = enabledFixture(t, { generate: (output: Answer) => Effect.succeed({
    statements: Array.from({ length: 8 }, () => ({ text: '界'.repeat(600), sourceKeys: keysOf(output) })),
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
  const app = appThat(running => enabledFixture(t, { generate: (output: Answer) => Effect.sync(() => {
    if (keysOf(output).length === 10) running().advanceCore();
    return output;
  }) }));
  await app.drain();
  assert.equal(app.revalidations(), 1);
  assert.equal((await app.read()).state, 'ready');
  assert.equal((await app.read()).state, 'ready');
});

test('a final publication conflict recovers the saved result and preserves expandable steps', async t => {
  const app = enabledFixture(t);
  app.beforeSettlement((plan: Plan) => {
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
  const app = appThat(running => enabledFixture(t, { prepare: () => running().rewriteLastAnswer() }));
  await app.execute();
  assert.equal(app.requests.length, 0);
  assert.deepEqual(app.records().filter(row => row.status === 'summary-step'), []);
  assert.equal((await app.read()).latestRun.reason, 'sources-changed');
  app.restart();
  assert.deepEqual((await app.execute(first, 2)).jobs, []);
  assert.equal(app.requests.length, 0);
});
