import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { PluginOperationJson } from '@t3tools/contracts';
import { FeatureDomainPlan, FeatureTaskContext, validateFeatureDomainImplementation } from '@t3tools/plugin-api/feature-domain';
import { FeatureEvidence, FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import { FeatureGeneration } from '@t3tools/plugin-api/feature-generation';
import { FeatureProjectStorage, FeatureProjectStorageError, FeatureProjectStorageWriter } from '@t3tools/plugin-api/feature-project-storage';
import { FeatureInvocation } from '@t3tools/plugin-api/feature-server';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { hostedSummaryHistory } from '../src/lcm/history.ts';
import { hostedSummary, hostedSummaryReader } from '../src/lcm/hosted.ts';
import {
  hostedSummaryCollection, hostedSummaryDomain, hostedSummaryHistoryDefinition, hostedSummaryHistoryTool,
} from '../src/lcm/hostedDefinition.ts';

const scope = { environmentId: 'env', projectId: 'project', threadId: 'thread' };
const enabledAt = '2026-12-12T00:00:00.000Z';
const completedAt = '2026-12-12T00:02:00.000Z';
const modelSelection = { instanceId: 'fixture', model: 'simulated' };
const domain = validateFeatureDomainImplementation(hostedSummary, hostedSummaryDomain);
const decodePlan = Schema.decodeUnknownSync(FeatureDomainPlan);
const decodeInput = Schema.decodeUnknownSync(hostedSummaryHistoryDefinition.input);
const decodeOutput = Schema.decodeUnknownSync(hostedSummaryHistoryDefinition.output);

function fixture() {
  const runs = new Map();
  const runPages = [];
  const records = new Map();
  let state = domain.initialState;
  let domainRevision = 0;
  let storageRevision = 0;
  let generationCalls = 0;
  let checkout = '/fixture';
  let onLastWorkspaceRead;
  const snapshot = () => ({
    pluginId: 'tracedecay', domainId: 'summary', scope, stateVersion: hostedSummaryDomain.stateVersion,
    revision: domainRevision, state, relations: [],
  });
  const workspace = () => ({
    scope, revision: checkout, watermark: 1, projectTitle: 'Project', threadTitle: 'Thread',
    workspaceRoot: '/fixture', cwd: checkout, worktreePath: checkout === '/fixture' ? null : checkout,
    branch: null, projectDeleted: false, threadDeleted: false, projectArchived: false, threadArchived: false,
  });
  const evidence = {
    readWorkspace: Effect.sync(workspace),
    query: ({ kind, runId, revision, activeOnly, cursor }) => Effect.sync(() => {
      assert.equal(revision, workspace().revision);
      if (activeOnly) return { revision, watermark: 1, completeness: 'complete', nextCursor: null, items: [] };
      if (kind === 'run' && runPages.length) {
        const { cursor: expected, ...page } = runPages.shift();
        assert.equal(cursor, expected);
        return { revision, watermark: 1, items: [], ...page };
      }
      const rows = kind === 'run' ? [...runs.values()].map(item => item.run) : runs.get(runId)[kind];
      return {
        revision, watermark: 1, completeness: 'complete', nextCursor: null,
        items: rows.map(row => ({
          id: row.id, runId, characters: [...JSON.stringify(row)].length,
          ...(kind === 'message' && { message: {
            threadId: row.threadId, createdAt: row.createdAt, role: row.role,
            createdBy: row.createdBy, creationSource: row.creationSource,
          } }),
        })),
      };
    }),
    readRecord: ({ kind, id, revision, offset, limit }) => Effect.suspend(() => {
      assert.equal(revision, workspace().revision);
      const row = kind === 'run' ? runs.get(id)?.run :
        [...runs.values()].flatMap(records => records[kind]).find(row => row.id === id);
      if (!row) return Effect.fail(new FeatureEvidenceError({ reason: 'not-found' }));
      const chars = [...JSON.stringify(row)];
      const nextOffset = offset + limit < chars.length ? offset + limit : null;
      return Effect.succeed({
        revision, encoding: 'orchestration-v2-json', characters: chars.length,
        completeness: nextOffset === null ? 'complete' : 'more', nextOffset, json: chars.slice(offset, offset + limit).join(''),
      });
    }),
  };
  const commit = ({ expectedRevision, changes }) => Effect.sync(() => {
    assert.equal(expectedRevision, storageRevision);
    for (const { type, key, value } of changes) {
      assert.equal(type, 'put');
      records.set(key, { key, schemaVersion: hostedSummaryCollection.schemaVersion, value });
    }
    return { revision: ++storageRevision, replayed: false };
  });
  const withStorage = effect => effect.pipe(Effect.provideService(FeatureProjectStorage, {
    read: (collectionId, key) => Effect.sync(() => {
      assert.equal(collectionId, hostedSummaryCollection.localId);
      return { revision: storageRevision, record: records.get(key) ?? null };
    }),
  }));
  function configure(enabled) {
    const command = enabled ? { enabled, modelSelection } : { enabled };
    const plan = Result.getOrThrow(domain.commands[0].decide({
      command, snapshot: snapshot(), logicalTime: enabledAt, allocatedIds: [],
    }));
    state = decodePlan(plan).state;
    domainRevision++;
  }
  function publish(ordinal, label, userText = 'What did we decide?', answer = 'Record our choice.') {
    const id = 'run-' + ordinal;
    const nodeId = id + '/node';
    const userMessageId = id + '/zzz-user';
    const providerThreadId = 'provider-thread';
    const { threadId } = scope;
    const run = {
      id, threadId, ordinal, providerInstanceId: 'fixture', modelSelection, providerThreadId, userMessageId,
      rootNodeId: nodeId, activeAttemptId: null, status: 'completed', requestedAt: enabledAt,
      startedAt: enabledAt, completedAt, checkpointId: null, contextHandoffId: null,
    };
    const messages = [
      { id: id + '/aaa-answer', role: 'assistant', text: answer, createdBy: 'agent', creationSource: 'provider' },
      { id: userMessageId, role: 'user', text: userText, createdBy: 'user', creationSource: 'web' },
      { id: id + '/zzz-second-answer', role: 'assistant', text: 'This answer is uncited.', createdBy: 'agent', creationSource: 'provider' },
    ].map(message => ({
      ...message, threadId, nodeId, runId: id, attachments: [], streaming: false, createdAt: enabledAt, updatedAt: completedAt,
    }));
    const items = messages.map(({ id: messageId, role, text, createdBy, creationSource }, index) => ({
      id: messageId + '/item', messageId, threadId, nodeId, runId: id, providerThreadId, providerTurnId: null,
      nativeItemRef: null, parentItemId: null, ordinal: [3, 2, 4][index], status: 'completed', title: null,
      startedAt: enabledAt, completedAt, updatedAt: completedAt, text,
      ...(role === 'user'
        ? { type: 'user_message', createdBy, creationSource, attachments: [], inputIntent: 'turn_start' }
        : { type: 'assistant_message', streaming: false, phase: 'final_answer' }),
    }));
    runs.set(id, { run, message: messages, 'turn-item': items });
    const claim = { taskId: id, commandId: id, attempt: 1, workerId: 'worker', pluginId: 'tracedecay', domainId: 'summary', generation: 'activation', scope };
    return Effect.runPromise(withStorage(domain.tasks[0].run({
      phase: 'terminal', status: 'completed', runId: id, completedAt, checkpointId: null, resultText: null, resultTruncated: false,
    })).pipe(
      Effect.provideService(FeatureTaskContext, { claim, snapshot: snapshot(), logicalTime: completedAt, allocatedIds: [] }),
      Effect.provideService(FeatureEvidence, evidence),
      Effect.provideService(FeatureProjectStorageWriter, { commit: (_collection, input) => commit(input) }),
      Effect.provideService(FeatureGeneration, {
        withDispatchAdmission: (check, work) => check.pipe(Effect.andThen(work)),
        capabilities: () => Effect.succeed({
          tools: ['none'], history: ['isolated'], workspace: ['none'], userInstructions: ['none'],
          maxPromptBytes: 65_536, maxOutputTokens: 4096, maxTimeoutMs: 30_000,
        }),
        generate: ({ prompt }) => Effect.sync(() => {
          generationCalls++;
          const [user, assistant] = JSON.parse(prompt.slice(prompt.indexOf('[')));
          return { statements: [label].flat().map(text => ({ text, sourceKeys: [assistant.key, user.key] })) };
        }),
      }),
      Effect.flatMap(plan => Effect.gen(function* () {
        const { projectWrites, state: next } = decodePlan(plan);
        for (const write of projectWrites ?? []) yield* commit(write);
        state = next;
        domainRevision++;
      })),
    ));
  }
  function invoke(handler, input, requestedScope = scope) {
    let workspaces = 0;
    return Effect.runPromise(withStorage(handler.handle(input)).pipe(
      Effect.provideService(FeatureInvocation, { scope: requestedScope, readDomainSnapshot: () => Effect.sync(snapshot) }),
      Effect.provideService(FeatureEvidence, {
        ...evidence,
        readWorkspace: Effect.sync(() => {
          if (++workspaces === 2) onLastWorkspaceRead?.();
          return workspace();
        }),
      }),
    ));
  }
  return {
    configure, publish, runPages,
    history: (input, requestedScope) => invoke(hostedSummaryHistory, decodeInput(input), requestedScope).then(decodeOutput),
    active: () => invoke(hostedSummaryReader, {}),
    changedCheckout: () => { checkout = '/fixture-worktree'; },
    redact: id => {
      runs.get(id).message[0].text = '[redacted]';
      runs.get(id)['turn-item'][0].text = '[redacted]';
    },
    removeRun: id => runs.delete(id),
    omitAttemptOrdinal: () => {
      const entry = [...records.values()].find(({ value }) => value.status === 'latest-attempt');
      delete entry.value.ordinal;
      storageRevision++;
    },
    removePublication: id => {
      const [key] = [...records].find(([, { value }]) => value.runId === id && value.status === 'published');
      records.delete(key);
      storageRevision++;
    },
    requests: () => generationCalls,
    changeAtFinalWorkspaceRead: change => { onLastWorkspaceRead = change; },
    record: id => structuredClone([...records.values()].find(({ value }) => value.runId === id && value.status === 'published').value),
    removeCoverage: id => {
      const entry = [...records.values()].find(({ value }) => value.runId === id && value.status === 'published');
      delete entry.value.coverage;
      storageRevision++;
    },
    // Rewrites a publication exactly as a policy 1 writer stored it, before coverage was recorded.
    retire: id => {
      const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
      const entry = [...records.values()].find(({ value }) => value.runId === id && value.status === 'published');
      const { coverage: _coverage, ...row } = entry.value;
      row.policyVersion = 1;
      row.interval = sha([1, sha([scope.environmentId, scope.projectId, scope.threadId]), row.checkout, row.sources.map(source => source.key)]);
      row.revision = sha([row.interval, modelSelection.instanceId, modelSelection.model, row.statements.map(({ text, sourceKeys }) => [text, sourceKeys])]);
      entry.value = row;
      for (const pointer of [state.publication, ...(state.previousPublications ?? [])])
        if (pointer?.runId === id) pointer.revision = row.revision;
      storageRevision++;
    },
    unbindOptIn: () => {
      const { optInRevision: _optInRevision, ...rest } = state;
      state = rest;
      domainRevision++;
    },
    dropPointers: () => {
      const { configuration, enabledSince } = state;
      state = { configuration, enabledSince };
      domainRevision++;
    },
  };
}

test('searches published summaries and expands only cited sources in conversation order', async () => {
  const app = fixture();
  assert.deepEqual(await app.history({ query: 'storage' }), { state: 'disabled' });
  app.configure(true);
  const prefix = 'a '.repeat(1_999) + 'a';
  const userText = prefix + '🌱 to split the boundary.';
  await app.publish(1, 'Storage uses SQLite.', userText, 'Keep the database.');
  await app.publish(2, 'Storage uses local files.');
  await app.publish(3, 'The transport uses polling.');
  assert.equal((await app.active()).summary.runId, 'run-3');
  const matches = await app.history({ query: 'STORAGE uses' });
  assert.equal(matches.state, 'matches');
  assert.equal(matches.partial, false);
  assert.deepEqual(matches.summaries.map(({ runId }) => runId), ['run-2', 'run-1']);
  const limited = await app.history({ query: 'storage', limit: 1 });
  assert.equal(limited.partial, true);
  assert.deepEqual(limited.summaries.map(({ runId }) => runId), ['run-2']);
  assert.deepEqual(await app.history({ query: 'database' }), { state: 'matches', summaries: [], partial: false });
  const [, older] = matches.summaries;
  const expanded = await app.history({ runId: older.runId, revision: older.revision, maxChars: 4_002 });
  assert.equal(expanded.state, 'ready');
  assert.deepEqual(expanded.excerpts.map(({ key }) => key), [...older.statements[0].sourceKeys].reverse());
  assert.deepEqual(expanded.excerpts.map(({ text }) => text), [prefix, 'Ke']);
  assert.equal(expanded.truncated, true);
  const full = await app.history({ runId: 'run-2' });
  assert.deepEqual(full.excerpts.map(({ text }) => text), ['What did we decide?', 'Record our choice.']);
  assert.equal(full.truncated, false);
  assert.equal(app.requests(), 3);
  assert.equal(hostedSummaryHistoryTool.linkedEnvironments, undefined);
});

test('withholds deleted, redacted, foreign and obsolete summary data', async () => {
  const app = fixture();
  app.configure(true);
  await app.publish(1, 'Shared word in the deleted run.');
  await app.publish(2, 'Shared word in the redacted run.');
  await app.publish(3, 'Shared word in the surviving run.');
  app.removeRun('run-1');
  app.redact('run-2');
  const matches = await app.history({ query: 'Shared word' });
  assert.deepEqual(matches.summaries.map(({ runId }) => runId), ['run-3']);
  assert.deepEqual(await app.history({ runId: 'run-1' }), { state: 'stale' });
  assert.deepEqual(await app.history({ runId: 'run-2' }), { state: 'stale' });
  assert.deepEqual(await app.history({ runId: 'run-3', revision: '0'.repeat(64) }), { state: 'stale' });
  assert.deepEqual(await app.history({ runId: 'run-3' }, { ...scope, threadId: 'foreign' }), { state: 'unavailable' });
  app.changedCheckout();
  assert.deepEqual(await app.history({ runId: 'run-3' }), { state: 'stale' });
  assert.deepEqual(await app.history({ query: 'Shared word' }), { state: 'matches', summaries: [], partial: false });
});

test('same-model re-enable at the same logical time starts a fresh interval', async () => {
  const app = fixture();
  app.configure(true);
  await app.publish(1, 'Old storage settings.');
  app.configure(false);
  assert.deepEqual(await app.history({ runId: 'run-1' }), { state: 'disabled' });
  app.configure(true);
  assert.deepEqual(await app.history({ runId: 'run-1' }), { state: 'unavailable' });
  await app.publish(2, 'New storage settings.');
  const matches = await app.history({ query: 'storage' });
  assert.deepEqual(matches.summaries.map(({ runId }) => runId), ['run-2']);
  app.changeAtFinalWorkspaceRead(() => app.configure(false));
  assert.deepEqual(await app.history({ runId: 'run-2' }), { state: 'stale' });
});

test('bounds the search window and still expands older saved run IDs from this opt-in', async () => {
  const app = fixture();
  app.configure(true);
  await app.publish(1, 'Only the first summary has this match.');
  for (let i = 2; i <= 25; i++) await app.publish(i, 'A newer summary.');
  assert.deepEqual(await app.history({ query: 'first summary' }), { state: 'matches', summaries: [], partial: true });
  assert.equal((await app.history({ runId: 'run-1' })).summary.statements[0].text, 'Only the first summary has this match.');
  for (const ordinal of [1, 25]) {
    const expanded = await app.history({ ordinal });
    assert.equal(expanded.summary.runId, 'run-' + ordinal);
    assert.equal(expanded.completedAt, completedAt);
  }
  assert.deepEqual(await app.history({ ordinal: 26 }), { state: 'unavailable' });
  // The valid publication follows these pages. Invalid pagination must stop before it.
  const more = { completeness: 'more', nextCursor: 'next' };
  for (const pages of [[{ ...more, completeness: 'complete' }], [{ ...more, nextCursor: null }], [more, { ...more, cursor: 'next' }]]) {
    app.runPages.push(...pages);
    assert.deepEqual(await app.history({ ordinal: 1 }), { state: 'unavailable' });
    assert.equal(app.runPages.length, 0);
  }
  app.runPages.push(more, { cursor: 'next', completeness: 'complete', nextCursor: null, items: [{ id: 'run-1' }] });
  assert.equal((await app.history({ ordinal: 1 })).summary.runId, 'run-1');
  assert.equal(app.runPages.length, 0);
  assert.equal(app.requests(), 25);
  assert.throws(() => decodeInput({ ordinal: 1, runId: 'run-25' }));
  assert.throws(() => decodeInput({ ordinal: 1, query: 'x' }));
  assert.throws(() => decodeInput({ query: 'x', limit: 6 }));
  assert.throws(() => decodeInput({ runId: 'run-1', query: 'x' }));
  assert.throws(() => decodeInput({ runId: 'run-1', maxChars: 8_001 }));
});

test('refuses a current publication missing coverage before revalidating its sources', async () => {
  const app = fixture();
  app.configure(true);
  await app.publish(1, 'Current publication.');
  assert.equal((await app.active()).state, 'ready');
  app.removeCoverage('run-1');
  const incomplete = app.record('run-1');
  assert.deepEqual(await app.active(), { state: 'unavailable' });
  assert.deepEqual(await app.history({ runId: 'run-1' }), { state: 'unavailable' });
  assert.deepEqual(app.record('run-1'), incomplete);
  assert.equal(app.requests(), 1);
});

test('refuses a policy 1 publication without rewriting it and keeps serving current ones', async () => {
  const app = fixture();
  app.configure(true);
  await app.publish(1, 'Current publication.');
  await app.publish(2, 'Retired publication.');
  app.retire('run-2');
  const retired = app.record('run-2');
  assert.deepEqual(await app.active(), { state: 'stale', modelSelection });
  assert.deepEqual(await app.history({ runId: 'run-2' }), { state: 'stale' });
  assert.equal((await app.history({ runId: 'run-1' })).state, 'ready');
  assert.deepEqual((await app.history({ query: 'publication' })).summaries.map(({ runId }) => runId), ['run-1']);
  await app.publish(3, 'Newer publication.');
  assert.equal((await app.active()).summary.runId, 'run-3');
  const matches = await app.history({ query: 'publication' });
  assert.deepEqual(matches.summaries.map(({ runId }) => runId), ['run-3', 'run-1']);
  assert.ok(matches.summaries.every(({ coverage }) => coverage.omittedMessages === 0));
  assert.deepEqual(app.record('run-2'), retired);
  assert.equal(app.requests(), 3);
});

test('without an opt-in revision a publication needs a live pointer', async () => {
  const app = fixture();
  app.configure(true);
  app.unbindOptIn();
  for (let i = 1; i <= 25; i++) await app.publish(i, 'Summary ' + i + '.');
  const matches = await app.history({ query: 'summary' });
  assert.equal(matches.partial, true);
  assert.deepEqual(await app.history({ runId: 'run-1' }), { state: 'unavailable' });
  assert.equal((await app.history({ runId: 'run-2' })).state, 'ready');
  app.dropPointers();
  assert.deepEqual(await app.history({ runId: 'run-2' }), { state: 'unavailable' });
  assert.deepEqual(await app.history({ query: 'summary' }), { state: 'matches', summaries: [], partial: true });
});

test('a missing historical publication cannot hold back a new run or change its order', async () => {
  const app = fixture();
  app.configure(true);
  await app.publish(1, 'First publication.');
  app.omitAttemptOrdinal();
  await app.publish(2, 'Second publication.');
  assert.equal((await app.active()).summary.runId, 'run-2');
  app.omitAttemptOrdinal();
  app.removePublication('run-2');
  await app.publish(3, 'Third publication.');
  assert.equal(app.requests(), 3);
  assert.equal((await app.active()).summary.ordinal, 3);
  assert.equal((await app.history({ runId: 'run-2' })).state, 'stale');
  assert.equal((await app.history({ runId: 'run-1' })).state, 'ready');
});

test('withholds a deleted publication even while its pointer is retained', async () => {
  const app = fixture();
  app.configure(true);
  await app.publish(1, 'Deleted publication.');
  await app.publish(2, 'Retained publication.');
  app.removePublication('run-1');
  assert.deepEqual(await app.history({ runId: 'run-1' }), { state: 'stale' });
  assert.deepEqual(await app.history({ ordinal: 1 }), { state: 'stale' });
  const matches = await app.history({ query: 'publication' });
  assert.deepEqual(matches.summaries.map(({ runId }) => runId), ['run-2']);
  assert.equal(app.requests(), 2);
});

test('keeps a full search response within the host wire limit', async () => {
  const app = fixture();
  app.configure(true);
  const text = 'sample ' + '界'.repeat(590);
  for (let i = 1; i <= 5; i++) await app.publish(i, Array(8).fill(text));
  const output = await app.history({ query: 'sample' });
  assert.doesNotThrow(() => Schema.decodeUnknownSync(PluginOperationJson)(output));
  assert.equal(output.partial, true);
  assert.ok(output.summaries.length > 0 && output.summaries.length < 5);
  assert.doesNotThrow(() => Schema.toJsonSchemaDocument(Schema.toEncoded(hostedSummaryHistoryDefinition.input)));
});

for (const operation of ['active', 'expand', 'search']) {
  test(operation + ' withholds a publication deleted during source validation', async () => {
    const app = fixture();
    app.configure(true);
    await app.publish(1, 'Withdrawn text.');
    app.changeAtFinalWorkspaceRead(() => app.removePublication('run-1'));
    const result = operation === 'active' ? await app.active()
      : await app.history(operation === 'expand' ? { runId: 'run-1' } : { query: 'withdrawn' });
    assert.equal(result.state, 'stale');
    assert.equal(JSON.stringify(result).includes('Withdrawn text.'), false);
    assert.equal(app.requests(), 1);
  });
}
