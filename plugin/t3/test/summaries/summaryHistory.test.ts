import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from '@rstest/core';
import { PluginOperationJson, PluginOperationScope } from '@t3tools/contracts';
import { FeatureDomainPlan, FeatureTaskContext, validateFeatureDomainImplementation } from '@t3tools/plugin-api/feature-domain';
import { FeatureEvidence, FeatureEvidenceError, type FeatureEvidencePage, type FeatureEvidenceWorkspace } from '@t3tools/plugin-api/feature-evidence';
import { FeatureGeneration, type FeatureGenerationError } from '@t3tools/plugin-api/feature-generation';
import {
  FeatureProjectStorage, FeatureProjectStorageWriter, type FeatureProjectStorageCommit,
} from '@t3tools/plugin-api/feature-project-storage';
import { FeatureInvocation } from '@t3tools/plugin-api/feature-server';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import type { HostedDispatchAdmission } from '../../src/automation/hostedGeneration.ts';
import { hostedSummaryHistory } from '../../src/lcm/history.ts';
import { hostedSummary, hostedSummaryReader } from '../../src/lcm/hosted.ts';
import {
  HostedSummaryRecord, HostedSummaryState, hostedSummaryCollection, hostedSummaryDomain, hostedSummaryHistoryDefinition,
  hostedSummaryHistoryTool, readHostedSummary,
} from '../../src/lcm/hostedDefinition.ts';

const decodeScope = Schema.decodeUnknownSync(PluginOperationScope);
const scope = decodeScope({ environmentId: 'env', projectId: 'project', threadId: 'thread' });
const enabledAt = '2026-12-12T00:00:00.000Z';
const completedAt = '2026-12-12T00:02:00.000Z';
const modelSelection = { instanceId: 'fixture', model: 'simulated' };
const domain = validateFeatureDomainImplementation(hostedSummary, hostedSummaryDomain);
const decodePlan = Schema.decodeUnknownSync(FeatureDomainPlan);
const decodeInput = Schema.decodeUnknownSync(hostedSummaryHistoryDefinition.input);
const decodeOutput = Schema.decodeUnknownSync(hostedSummaryHistoryDefinition.output);
const decodeActive = Schema.decodeUnknownSync(readHostedSummary.output);
const decodeState = Schema.decodeUnknownSync(HostedSummaryState);
const decodeRow = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json));
const decodeRecord = Schema.decodeUnknownSync(HostedSummaryRecord);
// The fixture provides every service that a summary uses. T3's others are absent here.
const runProvided = Effect.runPromiseWith(Context.makeUnsafe<unknown>(new Map()));
const unexpected = (name: string) => () => Effect.die('Unexpected ' + name);

type Metadata = NonNullable<FeatureEvidencePage['items'][number]['message']>;
type Message = Metadata & { readonly id: string; text: string };
type Item = Readonly<Record<string, unknown>> & { readonly id: string; text: string };
type Run = Readonly<Record<string, unknown>> & { readonly id: string };
type Records = { readonly run: Run; readonly message: Message[]; readonly 'turn-item': Item[] };
type Stored = { readonly key: string; readonly schemaVersion: number; value: ReturnType<typeof decodeRow> };
type RunPage = Partial<Pick<FeatureEvidencePage, 'completeness' | 'nextCursor'>> & {
  readonly cursor?: string; readonly items?: readonly { readonly id: string }[];
};
type Handler = Pick<typeof hostedSummaryHistory, 'handle'>;
type Scope = typeof scope;

type InState<Report, State extends string> = Report extends { readonly state: infer Known }
  ? State extends Known ? Report & { readonly state: State } : never : never;
const hasState = <Report extends { readonly state: string }, const State extends string>(
  report: Report, state: State,
): report is Report & InState<Report, State> => report.state === state;
function inState<Report extends { readonly state: string }, const State extends string>(
  report: Report, state: State,
): InState<Report, State> {
  assert.ok(hasState(report, state), report.state);
  return report;
}
function contributions() {
  const [task] = domain.tasks;
  const [command] = domain.commands;
  assert.ok(task && command && 'decide' in command);
  return { task, command };
}
const { task, command: configureCommand } = contributions();

function fixture() {
  const runs = new Map<string, Records>();
  const runPages: RunPage[] = [];
  const records = new Map<string, Stored>();
  const recordsOf = (id: string) => {
    const found = runs.get(id);
    assert.ok(found);
    return found;
  };
  const publicationOf = (id: string) => {
    const entry = [...records.values()].find(({ value }) => value.runId === id && value.status === 'published');
    assert.ok(entry);
    return entry;
  };
  let state = domain.initialState;
  let domainRevision = 0;
  let storageRevision = 0;
  let generationCalls = 0;
  let checkout = '/fixture';
  let onLastWorkspaceRead: (() => void) | undefined;
  const snapshot = () => ({
    pluginId: 'tracedecay', domainId: 'summary', scope, stateVersion: hostedSummaryDomain.stateVersion,
    revision: domainRevision, state, relations: [],
  });
  const workspace = (): FeatureEvidenceWorkspace => ({
    scope, revision: checkout, watermark: 1, projectTitle: 'Project', threadTitle: 'Thread',
    workspaceRoot: '/fixture', cwd: checkout, worktreePath: checkout === '/fixture' ? null : checkout,
    branch: null, projectDeleted: false, threadDeleted: false, projectArchived: false, threadArchived: false,
  });
  const evidence: FeatureEvidence['Service'] = {
    readChanges: unexpected('readChanges'), readLinkedPullRequest: unexpected('readLinkedPullRequest'),
    readWorkspace: Effect.sync(workspace),
    query: ({ kind, runId = null, revision, activeOnly, cursor }) => Effect.sync((): FeatureEvidencePage => {
      assert.ok(revision !== undefined);
      assert.equal(revision, workspace().revision);
      const complete = { revision, watermark: 1, completeness: 'complete', nextCursor: null } as const;
      const sized = (row: { readonly id: string }) => ({ id: row.id, runId, characters: [...JSON.stringify(row)].length });
      if (activeOnly) return { ...complete, items: [] };
      const override = kind === 'run' ? runPages.shift() : undefined;
      if (override) {
        const { cursor: expected, items = [], ...page } = override;
        assert.equal(cursor, expected);
        return { ...complete, ...page, items: items.map(sized) };
      }
      if (kind === 'run') return { ...complete, items: [...runs.values()].map(item => sized(item.run)) };
      assert.ok(runId !== null && (kind === 'message' || kind === 'turn-item'));
      const owned = recordsOf(runId);
      if (kind === 'turn-item') return { ...complete, items: owned[kind].map(sized) };
      return { ...complete, items: owned.message.map(row => ({ ...sized(row), message: {
        threadId: row.threadId, createdAt: row.createdAt, role: row.role,
        createdBy: row.createdBy, creationSource: row.creationSource,
      } })) };
    }),
    readRecord: ({ kind, id, revision, offset, limit }) => Effect.suspend(() => {
      assert.equal(revision, workspace().revision);
      assert.ok(kind === 'run' || kind === 'message' || kind === 'turn-item');
      const row = kind === 'run' ? runs.get(id)?.run :
        [...runs.values()].flatMap<Message | Item>(records => records[kind]).find(row => row.id === id);
      if (!row) return Effect.fail(new FeatureEvidenceError({ reason: 'not-found' }));
      const chars = [...JSON.stringify(row)];
      const nextOffset = offset + limit < chars.length ? offset + limit : null;
      return Effect.succeed({
        revision, encoding: 'orchestration-v2-json', characters: chars.length,
        completeness: nextOffset === null ? 'complete' : 'more', nextOffset, json: chars.slice(offset, offset + limit).join(''),
      });
    }),
  };
  const commit = ({ expectedRevision, changes }: FeatureProjectStorageCommit) => Effect.sync(() => {
    assert.equal(expectedRevision, storageRevision);
    for (const change of changes) {
      assert.ok(change.type === 'put', change.type);
      const { key, value } = change;
      records.set(key, { key, schemaVersion: hostedSummaryCollection.schemaVersion, value: decodeRow(value) });
    }
    return { revision: ++storageRevision, replayed: false };
  });
  const withStorage = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provideService(FeatureProjectStorage, {
    list: unexpected('list'),
    read: (collectionId, key) => Effect.sync(() => {
      assert.equal(collectionId, hostedSummaryCollection.localId);
      return { revision: storageRevision, record: records.get(key) ?? null };
    }),
  }));
  function configure(enabled: boolean) {
    const command = enabled ? { enabled, modelSelection } : { enabled };
    const plan = Result.getOrThrow(configureCommand.decide({
      command, snapshot: snapshot(), logicalTime: enabledAt, allocatedIds: [],
    }));
    state = decodePlan(plan).state;
    domainRevision++;
  }
  function publish(ordinal: number, label: string | readonly string[], userText = 'What did we decide?', answer = 'Record our choice.') {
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
    const spoken: Pick<Message, 'id' | 'role' | 'text' | 'createdBy' | 'creationSource'>[] = [
      { id: id + '/aaa-answer', role: 'assistant', text: answer, createdBy: 'agent', creationSource: 'provider' },
      { id: userMessageId, role: 'user', text: userText, createdBy: 'user', creationSource: 'web' },
      { id: id + '/zzz-second-answer', role: 'assistant', text: 'This answer is uncited.', createdBy: 'agent', creationSource: 'provider' },
    ];
    const messages = spoken.map(message => ({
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
    let admit: Effect.Effect<void, FeatureGenerationError> = Effect.void;
    const generation: FeatureGeneration['Service'] & HostedDispatchAdmission = {
      withDispatchAdmission: (check, work) => Effect.suspend(() => { admit = check; return work; }),
      capabilities: () => Effect.succeed({
        tools: ['none'], history: ['isolated'], workspace: ['none'], userInstructions: ['none'],
        maxPromptBytes: 65_536, maxOutputTokens: 4096, maxTimeoutMs: 30_000,
      }),
      generate: ({ prompt, output }) => Effect.andThen(Effect.suspend(() => admit), () => {
        generationCalls++;
        const [user, assistant] = JSON.parse(prompt.slice(prompt.indexOf('[')));
        return Schema.decodeUnknownEffect(output)({
          statements: [label].flat().map(text => ({ text, sourceKeys: [assistant.key, user.key] })),
        }).pipe(Effect.orDie);
      }),
    };
    return runProvided(withStorage(task.run({
      phase: 'terminal', status: 'completed', runId: id, completedAt, checkpointId: null, resultText: null, resultTruncated: false,
    })).pipe(
      Effect.provideService(FeatureTaskContext, { claim, snapshot: snapshot(), logicalTime: completedAt, allocatedIds: [] }),
      Effect.provideService(FeatureEvidence, evidence),
      Effect.provideService(FeatureProjectStorageWriter, { commit: (_collection, input) => commit(input) }),
      Effect.provideService(FeatureGeneration, generation),
      Effect.flatMap(plan => Effect.gen(function* () {
        const { projectWrites, state: next } = decodePlan(plan);
        for (const write of projectWrites ?? []) yield* commit(write);
        state = next;
        domainRevision++;
      })),
    ));
  }
  function invoke(handler: Handler, input: unknown, requestedScope: Scope = scope) {
    let workspaces = 0;
    return runProvided(withStorage(handler.handle(input)).pipe(
      Effect.provideService(FeatureInvocation, {
        scope: requestedScope, principal: { sessionId: 'fixture' }, readThreadContext: unexpected('readThreadContext')(),
        readDomainSnapshot: () => Effect.sync(snapshot),
      }),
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
    history: (input: unknown, requestedScope?: Scope) => invoke(hostedSummaryHistory, decodeInput(input), requestedScope).then(decodeOutput),
    active: () => invoke(hostedSummaryReader, {}).then(decodeActive),
    changedCheckout: () => { checkout = '/fixture-worktree'; },
    redact: (id: string) => {
      const { message: [message], 'turn-item': [item] } = recordsOf(id);
      assert.ok(message && item);
      message.text = '[redacted]';
      item.text = '[redacted]';
    },
    removeRun: (id: string) => runs.delete(id),
    omitAttemptOrdinal: () => {
      const entry = [...records.values()].find(({ value }) => value.status === 'latest-attempt');
      assert.ok(entry);
      const { ordinal: _ordinal, ...value } = entry.value;
      entry.value = value;
      storageRevision++;
    },
    removePublication: (id: string) => {
      records.delete(publicationOf(id).key);
      storageRevision++;
    },
    requests: () => generationCalls,
    changeAtFinalWorkspaceRead: (change: () => void) => { onLastWorkspaceRead = change; },
    record: (id: string) => structuredClone(publicationOf(id).value),
    removeCoverage: (id: string) => {
      const entry = publicationOf(id);
      const { coverage: _coverage, ...value } = entry.value;
      entry.value = value;
      storageRevision++;
    },
    // Rewrites a publication exactly as a policy 1 writer stored it, before coverage was recorded.
    retire: (id: string) => {
      const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
      const entry = publicationOf(id);
      const saved = decodeRecord(entry.value);
      assert.ok(saved.status === 'published');
      const { coverage: _coverage, ...row } = entry.value;
      const interval = sha([1, sha([scope.environmentId, scope.projectId, scope.threadId]), saved.checkout, saved.sources.map(source => source.key)]);
      const revision = sha([interval, modelSelection.instanceId, modelSelection.model, saved.statements.map(({ text, sourceKeys }) => [text, sourceKeys])]);
      entry.value = { ...row, policyVersion: 1, interval, revision };
      const { publication, previousPublications, ...rest } = decodeState(state);
      const repoint = <Pointer extends { readonly runId: string }>(pointer: Pointer) =>
        pointer.runId === id ? { ...pointer, revision } : pointer;
      state = decodeRow({ ...rest, ...(publication && { publication: repoint(publication) }),
        ...(previousPublications && { previousPublications: previousPublications.map(repoint) }) });
      storageRevision++;
    },
    unbindOptIn: () => {
      const { optInRevision: _optInRevision, ...rest } = decodeRow(state);
      state = rest;
      domainRevision++;
    },
    dropPointers: () => {
      const { configuration, enabledSince } = decodeRow(state);
      assert.ok(configuration !== undefined && enabledSince !== undefined);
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
  assert.equal(inState(await app.active(), 'ready').summary.runId, 'run-3');
  const matches = inState(await app.history({ query: 'STORAGE uses' }), 'matches');
  assert.equal(matches.partial, false);
  assert.deepEqual(matches.summaries.map(({ runId }) => runId), ['run-2', 'run-1']);
  const limited = inState(await app.history({ query: 'storage', limit: 1 }), 'matches');
  assert.equal(limited.partial, true);
  assert.deepEqual(limited.summaries.map(({ runId }) => runId), ['run-2']);
  assert.deepEqual(await app.history({ query: 'database' }), { state: 'matches', summaries: [], partial: false });
  const [, older] = matches.summaries;
  assert.ok(older);
  const expanded = inState(await app.history({ runId: older.runId, revision: older.revision, maxChars: 4_002 }), 'ready');
  assert.ok(older.statements[0]);
  assert.deepEqual(expanded.excerpts.map(({ key }) => key), [...older.statements[0].sourceKeys].reverse());
  assert.deepEqual(expanded.excerpts.map(({ text }) => text), [prefix, 'Ke']);
  assert.equal(expanded.truncated, true);
  const full = inState(await app.history({ runId: 'run-2' }), 'ready');
  assert.deepEqual(full.excerpts.map(({ text }) => text), ['What did we decide?', 'Record our choice.']);
  assert.equal(full.truncated, false);
  assert.equal(app.requests(), 3);
  assert.equal('linkedEnvironments' in hostedSummaryHistoryTool, false);
});

test('withholds deleted, redacted, foreign and obsolete summary data', async () => {
  const app = fixture();
  app.configure(true);
  await app.publish(1, 'Shared word in the deleted run.');
  await app.publish(2, 'Shared word in the redacted run.');
  await app.publish(3, 'Shared word in the surviving run.');
  app.removeRun('run-1');
  app.redact('run-2');
  const matches = inState(await app.history({ query: 'Shared word' }), 'matches');
  assert.deepEqual(matches.summaries.map(({ runId }) => runId), ['run-3']);
  assert.deepEqual(await app.history({ runId: 'run-1' }), { state: 'stale' });
  assert.deepEqual(await app.history({ runId: 'run-2' }), { state: 'stale' });
  assert.deepEqual(await app.history({ runId: 'run-3', revision: '0'.repeat(64) }), { state: 'stale' });
  assert.deepEqual(await app.history({ runId: 'run-3' }, decodeScope({ ...scope, threadId: 'foreign' })), { state: 'unavailable' });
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
  const matches = inState(await app.history({ query: 'storage' }), 'matches');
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
  assert.equal(inState(await app.history({ runId: 'run-1' }), 'ready').summary.statements[0]?.text, 'Only the first summary has this match.');
  for (const ordinal of [1, 25]) {
    const expanded = inState(await app.history({ ordinal }), 'ready');
    assert.equal(expanded.summary.runId, 'run-' + ordinal);
    assert.equal(expanded.completedAt, completedAt);
  }
  assert.deepEqual(await app.history({ ordinal: 26 }), { state: 'unavailable' });
  // The valid publication follows these pages. Invalid pagination must stop before it.
  const more: RunPage = { completeness: 'more', nextCursor: 'next' };
  const invalid: RunPage[][] = [[{ ...more, completeness: 'complete' }], [{ ...more, nextCursor: null }], [more, { ...more, cursor: 'next' }]];
  for (const pages of invalid) {
    app.runPages.push(...pages);
    assert.deepEqual(await app.history({ ordinal: 1 }), { state: 'unavailable' });
    assert.equal(app.runPages.length, 0);
  }
  app.runPages.push(more, { cursor: 'next', completeness: 'complete', nextCursor: null, items: [{ id: 'run-1' }] });
  assert.equal(inState(await app.history({ ordinal: 1 }), 'ready').summary.runId, 'run-1');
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
  assert.deepEqual(inState(await app.history({ query: 'publication' }), 'matches').summaries.map(({ runId }) => runId), ['run-1']);
  await app.publish(3, 'Newer publication.');
  assert.equal(inState(await app.active(), 'ready').summary.runId, 'run-3');
  const matches = inState(await app.history({ query: 'publication' }), 'matches');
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
  const matches = inState(await app.history({ query: 'summary' }), 'matches');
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
  assert.equal(inState(await app.active(), 'ready').summary.runId, 'run-2');
  app.omitAttemptOrdinal();
  app.removePublication('run-2');
  await app.publish(3, 'Third publication.');
  assert.equal(app.requests(), 3);
  assert.equal(inState(await app.active(), 'ready').summary.ordinal, 3);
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
  const matches = inState(await app.history({ query: 'publication' }), 'matches');
  assert.deepEqual(matches.summaries.map(({ runId }) => runId), ['run-2']);
  assert.equal(app.requests(), 2);
});

test('keeps a full search response within the host wire limit', async () => {
  const app = fixture();
  app.configure(true);
  const text = 'sample ' + '界'.repeat(590);
  for (let i = 1; i <= 5; i++) await app.publish(i, Array(8).fill(text));
  const output = inState(await app.history({ query: 'sample' }), 'matches');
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
