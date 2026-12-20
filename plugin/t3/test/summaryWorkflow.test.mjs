import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { FeatureContextInvocation } from '@t3tools/plugin-api/feature-context';
import { FeatureDomainPlan, FeatureTaskContext } from '@t3tools/plugin-api/feature-domain';
import { FeatureEvidence, FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import { FeatureGeneration, FeatureGenerationError } from '@t3tools/plugin-api/feature-generation';
import { FeatureProjectStorage, FeatureProjectStorageError, FeatureProjectStorageWriter } from '@t3tools/plugin-api/feature-project-storage';
import { FeatureInvocation } from '@t3tools/plugin-api/feature-server';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { hostedSummary, hostedSummaryReader, hostedSummaryStorage } from '../src/lcm/hosted.ts';
import { hostedSummaryHistory } from '../src/lcm/history.ts';
import { hostedSummaryCollection, maxSummarySteps } from '../src/lcm/hostedDefinition.ts';
import { summarySchemaBytes } from '../src/lcm/hostedWorkflow.ts';
import { summaryHandoff } from '../src/lcm/transition.ts';

const scope = { environmentId: 'env', projectId: 'project', threadId: 'thread' };
const enabledAt = '2026-12-12T00:00:00.000Z';
const startedAt = '2026-12-12T00:01:00.000Z';
const completedAt = '2026-12-12T00:02:00.000Z';
const modelSelection = { instanceId: 'fixture', model: 'simulated' };
const task = hostedSummary.tasks[0];
const decodePlan = Schema.decodeUnknownSync(FeatureDomainPlan);
const decodePayload = Schema.decodeUnknownSync(task.payload);
const decodeStored = Schema.decodeUnknownSync(hostedSummaryStorage.schema);
const first = { key: 'first-task', payload: {
  phase: 'terminal', status: 'completed', runId: 'run', checkpointId: null, completedAt,
  resultText: '', resultTruncated: false, resultOmitted: true,
} };

function fixture(t, { toolCount = 8, textRepeats = 500, prepare, generate } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'summary-workflow-'));
  const file = join(directory, 'project.sqlite');
  let db = new DatabaseSync(file);
  db.exec('CREATE TABLE records (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE metadata (revision INTEGER); INSERT INTO metadata VALUES (0)');
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  let state = hostedSummary.initialState;
  let domainRevision = 0;
  let evidenceRevision = 'core-1';
  let revalidations = 0;
  let beforeSettlement = () => {};
  const requests = [];
  const writes = [];
  const snapshot = () => ({
    pluginId: 'tracedecay', domainId: 'summary', stateVersion: hostedSummary.declaration.stateVersion,
    scope, revision: domainRevision, state, relations: [],
  });
  const workspace = () => ({
    scope, revision: evidenceRevision, watermark: 1, workspaceRoot: '/fixture', cwd: '/fixture',
    worktreePath: null, branch: null, projectDeleted: false, projectArchived: false, threadDeleted: false, threadArchived: false,
  });
  const run = {
    id: 'run', threadId: scope.threadId, ordinal: 1, providerInstanceId: 'fixture', modelSelection,
    providerThreadId: 'provider', userMessageId: 'user', rootNodeId: 'root', activeAttemptId: null,
    status: 'completed', requestedAt: startedAt, startedAt, completedAt, checkpointId: null, contextHandoffId: null,
  };
  const messages = [
    { id: 'user', role: 'user', text: 'Please retain the evidence. '.repeat(textRepeats), createdBy: 'user', creationSource: 'web' },
    { id: 'answer', role: 'assistant', text: 'The public tests passed. '.repeat(textRepeats), createdBy: 'agent', creationSource: 'provider' },
  ].map(message => ({ ...message, threadId: scope.threadId, runId: run.id, nodeId: 'root', attachments: [],
    streaming: false, createdAt: startedAt, updatedAt: completedAt }));
  const common = { threadId: scope.threadId, runId: run.id, nodeId: 'root', providerThreadId: 'provider', providerTurnId: null,
    nativeItemRef: null, parentItemId: null, status: 'completed', title: null, startedAt, completedAt, updatedAt: completedAt };
  const items = [
    { ...common, id: 'user-item', messageId: 'user', ordinal: 0, type: 'user_message', text: messages[0].text,
      createdBy: 'user', creationSource: 'web', attachments: [], inputIntent: 'turn_start' },
    ...Array.from({ length: toolCount }, (_, index) => ({
      ...common, id: 'tool-' + index, ordinal: index + 1, type: 'command_execution', input: 'pnpm test',
      output: `Public test ${index} passed. `.repeat(textRepeats), exitCode: 0,
    })),
    { ...common, id: 'answer-item', messageId: 'answer', ordinal: toolCount + 1, type: 'assistant_message',
      text: messages[1].text, streaming: false, phase: 'final_answer' },
    { ...common, id: 'private-item', ordinal: toolCount + 2, type: 'reasoning', text: 'PRIVATE_REASONS_NEVER_SENT', streaming: false },
  ];
  const revision = () => db.prepare('SELECT revision FROM metadata').get().revision;
  const storage = {
    read: (_collection, key) => Effect.sync(() => {
      const row = db.prepare('SELECT value FROM records WHERE key = ?').get(key);
      return { revision: revision(), record: row ? { key, value: JSON.parse(row.value), schemaVersion: hostedSummaryCollection.schemaVersion } : null };
    }),
  };
  const commit = input => Effect.sync(() => {
    if (input.expectedRevision !== revision()) throw new FeatureProjectStorageError({ reason: 'conflict' });
    db.exec('BEGIN');
    try {
      for (const change of input.changes) {
        if (change.type === 'delete') {
          db.prepare('DELETE FROM records WHERE key = ?').run(change.key);
          continue;
        }
        assert.equal(change.type, 'put');
        decodeStored(change.value);
        const json = JSON.stringify(change.value);
        assert.ok(Buffer.byteLength(json) <= 65_536);
        db.prepare('INSERT OR REPLACE INTO records (key, value) VALUES (?, ?)').run(change.key, json);
      }
      db.exec('UPDATE metadata SET revision = revision + 1; COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    writes.push(input);
    return { revision: revision(), replayed: false };
  });
  const evidence = {
    readWorkspace: Effect.sync(workspace),
    query: ({ kind, runId, revision }) => Effect.sync(() => ({
      revision, watermark: 1, nextCursor: null, completeness: 'complete',
      items: (kind === 'message' ? messages : items).map(row => ({ id: row.id, runId,
        characters: [...JSON.stringify(row)].length,
        ...(kind === 'message' && { message: { threadId: row.threadId, createdAt: row.createdAt, role: row.role,
          createdBy: row.createdBy, creationSource: row.creationSource } }),
      })),
    })),
    readRecord: ({ kind, id, revision, offset, limit }) => Effect.sync(() => {
      const row = (kind === 'run' ? [run] : kind === 'message' ? messages : items).find(row => row.id === id);
      assert.ok(row);
      const chars = [...JSON.stringify(row)];
      const end = Math.min(chars.length, offset + limit);
      return { revision, encoding: 'orchestration-v2-json', characters: chars.length, json: chars.slice(offset, end).join(''),
        nextOffset: end === chars.length ? null : end, completeness: end === chars.length ? 'complete' : 'more' };
    }),
  };
  const provide = effect => effect.pipe(
    Effect.provideService(FeatureEvidence, evidence), Effect.provideService(FeatureProjectStorage, storage),
  );
  function configure(enabled, multiStep = true, includeTools = true) {
    const plan = Result.getOrThrow(hostedSummary.commands[0].decide({ snapshot: snapshot(), allocatedIds: [], logicalTime: enabledAt,
      command: enabled ? { enabled, modelSelection, ...(includeTools && { includeTools }), ...(multiStep && { multiStep }) } : { enabled },
    }));
    state = decodePlan(plan).state;
    domainRevision++;
  }
  async function execute(job = first, attempt = 1) {
    const initial = snapshot();
    let pinned = evidenceRevision;
    let refreshed = false;
    const before = requests.length;
    const plan = await Effect.runPromise(provide(task.run(decodePayload(job.payload))).pipe(
      Effect.provideService(FeatureTaskContext, {
        claim: { taskId: job.key, commandId: job.key, attempt, workerId: 'worker', pluginId: 'tracedecay',
          domainId: 'summary', generation: 'activation', scope }, snapshot: initial, logicalTime: completedAt, allocatedIds: [],
        beginThreadRevalidation: Effect.sync(() => { revalidations++; refreshed = true; pinned = evidenceRevision; return true; }),
      }),
      Effect.provideService(FeatureProjectStorageWriter, { commit: (_collection, input) => commit(input) }),
      Effect.provideService(FeatureGeneration, {
        withDispatchAdmission: (check, work) => Effect.sync(() => prepare?.()).pipe(Effect.andThen(check), Effect.andThen(work)),
        capabilities: () => Effect.succeed({ tools: ['none'], history: ['isolated'], workspace: ['none'], userInstructions: ['none'],
          maxPromptBytes: 65_536, maxOutputTokens: 4096, maxTimeoutMs: 30_000 }),
        generate: request => Effect.suspend(() => {
          assert.ok(Buffer.byteLength(request.prompt) + summarySchemaBytes <= 24_000);
          assert.ok(request.timeoutMs <= 18_000 && request.timeoutMs < task.timeoutMs);
          assert.ok(!request.prompt.includes('PRIVATE_REASONS_NEVER_SENT'));
          assert.deepEqual(request.policy, { tools: 'none', history: 'isolated', workspace: 'none', userInstructions: 'none' });
          const rows = JSON.parse(request.prompt.slice(request.prompt.indexOf('[')));
          requests.push({ request, rows });
          const sourceKeys = [...new Set(rows.flatMap(row => row.key ?? row.statements.flatMap(statement => statement.sourceKeys)))];
          const output = { statements: [{ text: 'The public evidence supports the recorded decision.', sourceKeys }] };
          return generate ? generate(output, { rows, index: requests.length - 1 }) : Effect.succeed(output);
        }),
      }),
      Effect.flatMap(value => Effect.gen(function* () {
        const plan = decodePlan(value);
        assert.ok(plan.jobs.length <= 1);
        if (refreshed) assert.equal(plan.jobs.length, 0, 'late revalidation cannot enqueue work');
        if (initial.revision !== domainRevision || pinned !== evidenceRevision) throw new FeatureEvidenceError({ reason: 'stale' });
        beforeSettlement(plan);
        for (const write of plan.projectWrites ?? []) yield* commit(write);
        for (const job of plan.jobs) {
          assert.equal(job.localId, task.localId);
          assert.equal(job.version, task.version);
          decodePayload(job.payload);
          assert.equal(job.payload.resultText, '');
          assert.ok(!JSON.stringify(job.payload).includes('PRIVATE_REASONS_NEVER_SENT'));
        }
        state = plan.state;
        domainRevision++;
        return plan;
      })),
    ));
    assert.ok(requests.length - before <= 1, 'each T3 task sends at most one request');
    return plan;
  }
  async function drain(job = first) {
    let count = 0;
    while (job) {
      assert.ok(++count <= maxSummarySteps);
      const plan = await execute(job);
      job = plan.jobs[0];
    }
    return count;
  }
  return {
    configure, execute, drain, requests, writes,
    history: input => Effect.runPromise(provide(hostedSummaryHistory.handle(input)).pipe(
      Effect.provideService(FeatureInvocation, { scope, readDomainSnapshot: () => Effect.sync(snapshot) }),
    )),
    read: () => Effect.runPromise(provide(hostedSummaryReader.handle({})).pipe(
      Effect.provideService(FeatureInvocation, { scope, readDomainSnapshot: () => Effect.sync(snapshot) }),
    )),
    handoff: () => Effect.runPromise(provide(summaryHandoff({
      coverage: { revision: evidenceRevision, fromRunOrdinal: 1, throughRunOrdinal: 1 }, maxSummaryBytes: 65_536,
    }, evidenceRevision)).pipe(Effect.provideService(FeatureContextInvocation, { scope, readDomainSnapshot: () => Effect.sync(snapshot) }))),
    // Keep the same workspace token to require an actual reread of later leaves.
    rewriteLastAnswer: () => { messages[1].text = items.find(row => row.id === 'answer-item').text = 'changed'; },
    advanceCore: () => { evidenceRevision += 'x'; },
    redact: () => { items.find(row => row.type === 'command_execution').output = '[redacted]'; evidenceRevision += 'x'; },
    beforeSettlement: callback => { beforeSettlement = callback; },
    otherWrite: () => db.exec('UPDATE metadata SET revision = revision + 1'),
    restart: () => { db.close(); db = new DatabaseSync(file); },
    revalidations: () => revalidations,
    records: () => db.prepare('SELECT value FROM records').all().map(row => JSON.parse(row.value)),
  };
}

test('queued leaves and rollups publish expandable ordered citations for each public source', async t => {
  const app = fixture(t);
  app.configure(true);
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
  app = fixture(t, { generate: (output, { index }) => Effect.sync(() => {
    if (index === 0) app.advanceCore();
    return output;
  }) });
  app.configure(true);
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
  const app = fixture(t);
  app.configure(true);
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
    const app = fixture(t, { generate: (output, { index, rows }) =>
      (interrupted === 'rollup' ? rows[0].statements !== undefined : index === 1)
        ? Effect.fail(new FeatureGenerationError({ code: 'deadline', retryable: true })) : Effect.succeed(output) });
    app.configure(true);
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
    const app = fixture(t);
    app.configure(true);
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

test('more than eight leaves reports no publication without dispatch or durable reservation', async t => {
  const app = fixture(t, { toolCount: 18, textRepeats: 500 });
  app.configure(true);
  await app.execute();
  assert.equal(app.requests.length, 0);
  assert.equal((await app.read()).latestRun.reason, 'prompt-limit');
  assert.deepEqual(app.records(), []);
});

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
  const app = fixture(t, { generate: (output, { rows }) => Effect.sync(() => {
    const keys = output.statements[0].sourceKeys;
    if (rows[0].key && rows.length > 1 && omitted === undefined) {
      omitted = keys.shift();
    } else if (!rows[0].key && omitted && !attempted) {
      attempted = true;
      keys.push(omitted);
    }
    return output;
  }) });
  app.configure(true);
  await app.drain();
  assert.equal(attempted, true);
  assert.equal((await app.read()).generationIssue, 'no-publication');
  assert.deepEqual(await app.handoff(), { action: 'continue' });
});

test('a child reply exceeding the next rollup byte budget stays spent and unpublished', async t => {
  const app = fixture(t, { generate: output => Effect.succeed({
    statements: Array.from({ length: 8 }, () => ({ text: '界'.repeat(600), sourceKeys: output.statements[0].sourceKeys })),
  }) });
  app.configure(true);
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
  app = fixture(t, { generate: output => Effect.sync(() => {
    if (output.statements[0].sourceKeys.length === 10) app.advanceCore();
    return output;
  }) });
  app.configure(true);
  await app.drain();
  assert.equal(app.revalidations(), 1);
  assert.equal((await app.read()).state, 'ready');
  assert.equal((await app.read()).state, 'ready');
});

test('a final publication conflict recovers the saved result and preserves expandable steps', async t => {
  const app = fixture(t);
  app.configure(true);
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
  app = fixture(t, { prepare: () => app.rewriteLastAnswer() });
  app.configure(true);
  await app.execute();
  assert.equal(app.requests.length, 0);
  const step = app.records().find(row => row.status === 'summary-step');
  assert.equal(step.outcome, 'not-dispatched');
  assert.equal(step.output, undefined);
  assert.equal((await app.read()).latestRun.reason, 'sources-changed');
  app.restart();
  assert.deepEqual((await app.execute(first, 2)).jobs, []);
  assert.equal(app.requests.length, 0);
});
