import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test, type TestContext } from '@rstest/core';
import { PluginOperationScope, RunId } from '@t3tools/contracts';
import { FeatureDomainPlan, FeatureTaskContext, validateFeatureDomainImplementation } from '@t3tools/plugin-api/feature-domain';
import { FeatureEvidence, FeatureEvidenceError, type FeatureEvidencePage, type FeatureEvidenceWorkspace } from '@t3tools/plugin-api/feature-evidence';
import { FeatureGeneration, type FeatureGenerationError } from '@t3tools/plugin-api/feature-generation';
import {
  FeatureProjectStorage, FeatureProjectStorageError, FeatureProjectStorageWriter, type FeatureProjectStorageCommit,
} from '@t3tools/plugin-api/feature-project-storage';
import { FeatureInvocation } from '@t3tools/plugin-api/feature-server';
import * as Context from 'effect/Context';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { generationStorage } from '../generationFixture.mjs';
import type { HostedDispatchAdmission } from '../../src/automation/hostedGeneration.ts';
import { hostedSummary, hostedSummaryReader, hostedSummarySource, hostedSummaryStorage } from '../../src/lcm/hosted.ts';
import {
  HostedSummaryRecord, HostedSummaryState, hostedSummaryDomain, hostedSummaryFinalization, hostedSummaryCollection,
  hostedSummarySourceDefinition, maxSummarySources, readHostedSummary, SummaryOutput,
} from '../../src/lcm/hostedDefinition.ts';

type Metadata = NonNullable<FeatureEvidencePage['items'][number]['message']>;
type Message = Omit<Metadata, 'senderThreadId'> & {
  readonly id: string; readonly runId: RunId; readonly nodeId: string; text: string; senderThreadId?: Scope['threadId'];
  readonly attachments: readonly unknown[]; readonly streaming: boolean; readonly updatedAt: string;
};
type Item = Readonly<Record<string, unknown>> & { readonly id: string; readonly runId: RunId; text: string; output?: string };
type Run = Omit<typeof run, 'status'> & { status: string };
type Source = { readonly key: string; readonly role: string; readonly text: string };
type Answer = typeof SummaryOutput.Type;
type Generate = (output: Answer, sources: readonly Source[]) => Effect.Effect<unknown, FeatureGenerationError>;
type Model = { readonly instanceId: string; readonly model: string; readonly source?: string };
type Stored = Record<string, unknown>;

const decodeScope = Schema.decodeUnknownSync(PluginOperationScope);
const scope = decodeScope({ environmentId: 'env', projectId: 'project', threadId: 'thread' });
type Scope = typeof scope;
const enabledAt = '2026-12-12T00:00:00.000Z';
const startedAt = '2026-12-12T00:01:00.000Z';
const completedAt = '2026-12-12T00:02:00.000Z';
const modelSelection = { instanceId: 'fixture', model: 'simulated' };
const userText = 'What was the decision? "' + '🌱 '.repeat(3_000) + '"';
const assistantText = 'Use a persistent store.';
const run = {
  id: RunId.make('run'), threadId: 'thread', ordinal: 1, providerInstanceId: 'fixture', modelSelection,
  providerThreadId: 'provider-thread', userMessageId: 'z-user', rootNodeId: 'root', activeAttemptId: null,
  status: 'completed', requestedAt: startedAt, startedAt, completedAt, checkpointId: null, contextHandoffId: null,
};
const generationFailed = { ordinal: run.ordinal, runId: run.id, status: 'generation-failed' };
const spoken: Pick<Message, 'id' | 'role' | 'createdBy' | 'creationSource' | 'text'>[] = [
  { id: 'a-answer', role: 'assistant', createdBy: 'agent', creationSource: 'provider', text: assistantText },
  { id: 'z-user', role: 'user', createdBy: 'user', creationSource: 'web', text: userText },
];
const messages = spoken.map((message): Message => ({
  ...message, threadId: scope.threadId, runId: run.id, nodeId: 'root',
  attachments: [], streaming: false, createdAt: startedAt, updatedAt: completedAt,
}));
const items = messages.map(({ id, role, text, createdBy, creationSource }, index): Item => ({
  id: id + '-item', threadId: scope.threadId, runId: run.id, nodeId: 'root', providerThreadId: 'provider-thread',
  providerTurnId: null, nativeItemRef: null, parentItemId: null, ordinal: 20 - index * 10, status: 'completed', title: null,
  startedAt, completedAt, updatedAt: completedAt, messageId: id, text,
  ...(role === 'user'
    ? { type: 'user_message', createdBy, creationSource, attachments: [], inputIntent: 'turn_start' }
    : { type: 'assistant_message', streaming: false, phase: 'final_answer' }),
}));
const secretTool = { id: 'b-unsupported-tool', runId: run.id, type: 'reasoning', text: 'private reasoning' };
const payload = {
  phase: hostedSummaryFinalization.phase, status: hostedSummaryFinalization.statuses[0],
  runId: run.id, completedAt, checkpointId: null, resultText: 'Do not use finalization text', resultTruncated: false,
};
const pluginId = 'tracedecay';
const domain = validateFeatureDomainImplementation(hostedSummary, hostedSummaryDomain);
function contributions() {
  const [task] = domain.tasks;
  const [command] = domain.commands;
  assert.ok(task && command && 'decide' in command);
  return { task, command };
}
const { task, command } = contributions();
const decodePlan = Schema.decodeUnknownSync(FeatureDomainPlan);
const decodeState = Schema.decodeUnknownSync(HostedSummaryState);
const decodeReport = Schema.decodeUnknownSync(readHostedSummary.output);
const decodeExcerpt = Schema.decodeUnknownSync(hostedSummarySourceDefinition.output);
const decodeRecord = Schema.decodeUnknownSync(HostedSummaryRecord);
// The fixture provides every service that a summary uses. T3's others are absent here.
const services = Context.makeUnsafe<unknown>(new Map());
const runProvided = Effect.runPromiseWith(services);
const fork = Effect.runForkWith(services);
const unexpected = (name: string) => () => Effect.die('Unexpected ' + name);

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

function fixture(t: TestContext, generate?: Generate, expected = [userText, assistantText]) {
  const dir = mkdtempSync(join(tmpdir(), 'hosted-summary-'));
  const databasePath = join(dir, 'project.db');
  let db = new DatabaseSync(databasePath);
  db.exec('CREATE TABLE records (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE meta (revision INTEGER); INSERT INTO meta VALUES (0)');
  t.onTestFinished(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  let domainRevision = 0;
  let evidenceRevision = 'snapshot-1';
  let state = domain.initialState;
  const currentMessages = structuredClone(messages);
  const [reply, question] = structuredClone(items);
  assert.ok(reply && question);
  const currentItems: Item[] = [reply, structuredClone(secretTool), question];
  const currentRun: Run = structuredClone(run);
  let archived = false;
  let capabilities = 0;
  let calls = 0;
  const snapshot = () => ({
    pluginId, domainId: hostedSummaryDomain.localId, scope, stateVersion: hostedSummaryDomain.stateVersion,
    revision: domainRevision, state, relations: [],
  });
  const workspace = (): FeatureEvidenceWorkspace => ({
    scope, projectTitle: 'Project', threadTitle: 'Thread', revision: evidenceRevision, watermark: 1,
    workspaceRoot: '/fixture', cwd: '/fixture', worktreePath: null, branch: null,
    projectDeleted: false, threadDeleted: false, projectArchived: false, threadArchived: archived,
  });
  const evidenceError = () => new FeatureEvidenceError({ reason: 'stale' });
  const storageRevision = () => {
    const revision = db.prepare('SELECT revision FROM meta').get()?.revision;
    assert.ok(typeof revision === 'number');
    return revision;
  };
  const storedText = (value: unknown) => {
    assert.ok(typeof value === 'string');
    return value;
  };
  function commit(input: FeatureProjectStorageCommit) {
    if (input.expectedRevision !== storageRevision()) return Effect.fail(new FeatureProjectStorageError({ reason: 'conflict' }));
    db.exec('BEGIN');
    try {
      for (const change of input.changes) {
        assert.ok(change.type === 'put', change.type);
        db.prepare('INSERT OR REPLACE INTO records (key, value) VALUES (?, ?)').run(change.key, JSON.stringify(change.value));
      }
      db.exec('UPDATE meta SET revision = revision + 1; COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return Effect.succeed({ revision: storageRevision(), replayed: false });
  }
  const evidence: FeatureEvidence['Service'] = {
    readChanges: unexpected('readChanges'), readLinkedPullRequest: unexpected('readLinkedPullRequest'),
    readWorkspace: Effect.sync(workspace),
    query: query => Effect.suspend((): Effect.Effect<FeatureEvidencePage, FeatureEvidenceError> => {
      if (query.revision !== evidenceRevision) return Effect.fail(evidenceError());
      const complete = { revision: evidenceRevision, watermark: 1, completeness: 'complete', nextCursor: null } as const;
      if (query.activeOnly) return Effect.succeed({ ...complete, items: [] });
      if (query.kind === 'run') return Effect.succeed({ ...complete, items: [{ id: run.id, runId: run.id, characters: 2 }] });
      assert.equal(query.runId, run.id);
      const list = query.kind === 'message' ? currentMessages : currentItems;
      const index = query.cursor === undefined ? 0 : Number(query.cursor);
      const row = list[index];
      const message = query.kind === 'message' ? currentMessages[index] : undefined;
      const more = index < list.length;
      // Start with an empty continuation and then return at most one row per page.
      const nextCursor = query.cursor === undefined ? '0' : more ? String(index + 1) : null;
      return Effect.succeed({ revision: evidenceRevision, watermark: 1,
        completeness: nextCursor === null ? 'complete' : 'more', nextCursor,
        items: query.cursor === undefined || !row ? [] : [{
          id: row.id, runId: row.runId, characters: [...JSON.stringify(row)].length,
          ...(message && { message: {
            threadId: message.threadId, createdAt: message.createdAt, role: message.role,
            createdBy: message.createdBy, creationSource: message.creationSource,
            ...(message.senderThreadId !== undefined && { senderThreadId: message.senderThreadId }),
          } }),
        }],
      });
    }),
    readRecord: ({ kind, id, offset, limit, revision }) => Effect.suspend(() => {
      if (revision !== evidenceRevision) return Effect.fail(evidenceError());
      const list: readonly { readonly id: string }[] =
        kind === 'message' ? currentMessages : kind === 'turn-item' ? currentItems : [currentRun];
      const row = list.find(row => row.id === id);
      if (!row) return Effect.fail(new FeatureEvidenceError({ reason: 'not-found' }));
      const points = [...JSON.stringify(row)];
      const end = Math.min(points.length, offset + limit);
      const nextOffset = end < points.length ? end : null;
      return Effect.succeed({ revision, encoding: 'orchestration-v2-json', json: points.slice(offset, end).join(''),
        characters: points.length, nextOffset, completeness: nextOffset === null ? 'complete' : 'more' });
    }),
  };
  // Each task holds its own admission check and runs it where T3 would send the request.
  const generator = (admit: Effect.Effect<void, FeatureGenerationError> = Effect.void):
    FeatureGeneration['Service'] & HostedDispatchAdmission => ({
    withDispatchAdmission: (check, work) => Effect.suspend(() => { admit = check; return work; }),
    capabilities: selection => Effect.sync(() => {
      capabilities++;
      assert.deepEqual(selection, modelSelection);
      return { tools: ['none'], history: ['isolated'], workspace: ['none'], userInstructions: ['none'],
        maxPromptBytes: 65_536, maxOutputTokens: 4096, maxTimeoutMs: 30_000 };
    }),
    generate: request => Effect.andThen(Effect.suspend(() => admit), () => {
      calls++;
      const sources: Source[] = JSON.parse(request.prompt.slice(request.prompt.indexOf('[')));
      const messages = sources.filter(row => row.role !== 'tool');
      assert.deepEqual(messages.map(row => row.role), ['user', 'assistant']);
      assert.deepEqual(messages.map(row => row.text), expected);
      const { configuration } = decodeState(state);
      if (!configuration.enabled || !configuration.includeTools) assert.equal(sources.length, messages.length);
      assert.ok(!request.prompt.includes(payload.resultText) && !request.prompt.includes(secretTool.text));
      assert.deepEqual(request.policy, { tools: 'none', history: 'isolated', workspace: 'none', userInstructions: 'none' });
      assert.equal(request.workspaceFiles, undefined);
      assert.ok(request.timeoutMs !== undefined && request.timeoutMs < task.timeoutMs);
      assert.ok(sources[0]);
      const output = { statements: [{ text: 'The decision was to use a persistent store.', sourceKeys: [sources[0].key] }] };
      const answer = generate ? generate(output, sources) : Effect.succeed(output);
      return Effect.flatMap(answer, value => Effect.orDie(Schema.decodeUnknownEffect(request.output)(value)));
    }),
  });
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(
    Effect.provideService(FeatureEvidence, evidence),
    Effect.provideService(FeatureProjectStorage, {
      list: () => Effect.die('Summary reads must not scan the project collection'),
      read: (collectionId, key) => Effect.sync(() => {
        assert.equal(collectionId, hostedSummaryCollection.localId);
        const row = db.prepare('SELECT value FROM records WHERE key = ?').get(key);
        return { revision: storageRevision(), record: row ? { key, schemaVersion: hostedSummaryCollection.schemaVersion, value: JSON.parse(storedText(row.value)) } : null };
      }),
    }),
  );
  const invoke = (definition: Pick<typeof hostedSummaryReader, 'handle'>, input: unknown, invocationScope: Scope = scope) =>
    runProvided(provide(definition.handle(input)).pipe(
      Effect.provideService(FeatureInvocation, {
        scope: invocationScope, principal: { sessionId: 'fixture' }, readThreadContext: unexpected('readThreadContext')(),
        readDomainSnapshot: () => Effect.sync(snapshot),
      }),
    ));
  const configure = (enabled: boolean, logicalTime = enabledAt, model: Model = modelSelection, includeTools = false) => {
    const input = enabled ? { enabled, modelSelection: model, ...(includeTools && { includeTools }) } : { enabled };
    const plan = Result.getOrThrow(command.decide({ command: input, snapshot: snapshot(), logicalTime, allocatedIds: [] }));
    assert.deepEqual(plan.result, input);
    state = decodePlan(plan).state;
    domainRevision++;
  };
  const execute = (taskId = 'task-one', attempt = 1, input: Readonly<Record<string, unknown>> = payload) => {
    const original = snapshot();
    const originalEvidence = evidenceRevision;
    const claim = { taskId, attempt, commandId: taskId, workerId: 'worker', pluginId,
      domainId: hostedSummaryDomain.localId, generation: 'activation', scope };
    return provide(task.run(input)).pipe(
      Effect.provideService(FeatureTaskContext, { claim, snapshot: original, logicalTime: completedAt, allocatedIds: [] }),
      Effect.provideService(FeatureProjectStorageWriter, { commit: (_collectionId, input) => Effect.suspend(() => commit(input)) }),
      Effect.provideService(FeatureGeneration, generator()),
      Effect.flatMap(plan => Effect.gen(function* () {
        const { projectWrites, state: next } = decodePlan(plan);
        if (original.revision !== domainRevision || originalEvidence !== evidenceRevision) return false;
        for (const write of projectWrites ?? []) yield* commit(write);
        state = next;
        domainRevision++;
        return true;
      })),
    );
  };
  return {
    configure, execute, configuration: () => decodeState(state).configuration,
    read: () => invoke(hostedSummaryReader, {}).then(decodeReport),
    expand: (revision: string, key: string, requestedScope?: Scope) =>
      invoke(hostedSummarySource, { revision, key }, requestedScope).then(decodeExcerpt),
    changeEvidence: (change: (messages: Message[], items: Item[], run: Run) => void, bump = true) => {
      change(currentMessages, currentItems, currentRun);
      if (bump) evidenceRevision += 'x';
    },
    archive: () => { archived = true; },
    journal: () => db.exec('PRAGMA journal_mode=WAL'),
    files: () => readdirSync(dir),
    restart: () => { db.close(); db = new DatabaseSync(databasePath); },
    restoreUntrackedOptIn: () => {
      db.prepare("DELETE FROM records WHERE key LIKE 'latest-attempt/%'").run();
      const { configuration, enabledSince, optInRevision } = decodeState(state);
      assert.ok(enabledSince !== undefined && optInRevision !== undefined);
      state = { configuration, enabledSince, optInRevision };
    },
    setAttempt: (value: unknown) => db.prepare("UPDATE records SET value = ? WHERE key LIKE 'latest-attempt/%'").run(JSON.stringify(value)),
    stored: () => Buffer.concat(readdirSync(dir).map(name => readFileSync(join(dir, name)))),
    records: (): Stored[] => db.prepare("SELECT value FROM records WHERE key LIKE 'run/%'").all().map(row => JSON.parse(storedText(row.value))),
    alterRecords: (change: (record: Stored) => Stored) => {
      for (const { key, value } of db.prepare("SELECT key, value FROM records WHERE key LIKE 'run/%'").all()) {
        const record = change(JSON.parse(storedText(value)));
        db.prepare('UPDATE records SET value = ? WHERE key = ?').run(JSON.stringify(record), storedText(key));
      }
    },
    requests: () => ({ calls, capabilities }),
  };
}

test('publishes a cited summary in visible message order and expands only current cited keys', async t => {
  const app = fixture(t);
  app.configure(true);
  assert.deepEqual(await app.read(), { state: 'empty', modelSelection });
  assert.equal(await runProvided(app.execute()), true);
  const { summary } = inState(await app.read(), 'ready');
  assert.equal(summary.statements[0]?.text, 'The decision was to use a persistent store.');
  assert.deepEqual(summary.sources.map(source => source.messageId), ['z-user', 'a-answer']);
  assert.deepEqual(summary.sources.map(source => [source.start, source.end]), [[0, userText.length], [0, assistantText.length]]);
  assert.ok(!JSON.stringify(app.records()).includes(assistantText));
  const [cited, other] = summary.sources;
  assert.ok(cited && other);
  const excerpt = inState(await app.expand(summary.revision, cited.key), 'ready');
  assert.equal(excerpt.text.length, 3_999);
  assert.ok(userText.startsWith(excerpt.text));
  assert.ok(excerpt.text.isWellFormed());
  assert.deepEqual(await app.expand(summary.revision, other.key), { state: 'unavailable' });
  assert.deepEqual(await app.expand('a'.repeat(64), cited.key), { state: 'stale' });
  assert.deepEqual(await app.expand(summary.revision, cited.key, decodeScope({ ...scope, threadId: 'other' })), { state: 'unavailable' });
  await runProvided(app.execute('task-two'));
  await runProvided(app.execute('task-three', 1, { ...payload, phase: 'checkpoint-ready', checkpointId: 'checkpoint' }));
  assert.deepEqual(app.requests(), { calls: 1, capabilities: 1 });
  assert.equal(inState(await app.read(), 'ready').summary.revision, summary.revision);
});

test('the model, the stored summary and its excerpts carry the conversation as written', async t => {
  const asked = '🌱 Use password=482913 with postgres://app:hunter-2@db.example.test/main and keep the decision.';
  const replied = 'Done with ' + ['sk-', 'proj4Zt9QmX2vLb7RwKc8NdYpHs3JfGa6Te1'].join('') + '.';
  const text = 'Uses postgres://app:hunter-2@db.example.test/main.';
  const app = fixture(t, (_output, sources) => Effect.succeed({ statements: [{ text, sourceKeys: sources.map(({ key }) => key) }] }),
    [asked, replied]);
  app.configure(true);
  app.changeEvidence((messages, items) => {
    const [answer, question] = messages;
    assert.ok(answer && question && items[0] && items[2]);
    answer.text = items[0].text = replied;
    question.text = items[2].text = asked;
  });
  assert.equal(await runProvided(app.execute()), true);
  const { summary } = inState(await app.read(), 'ready');
  assert.equal(summary.statements[0]?.text, text);
  assert.equal('redactedMessages' in summary.coverage, false);
  const excerpts: string[] = [];
  for (const { key } of summary.sources) excerpts.push(inState(await app.expand(summary.revision, key), 'ready').text);
  assert.deepEqual(excerpts, [asked, replied]);
});

test('requires explicit opt-in, ignores pre-opt-in completions and withholds on disable', async t => {
  const app = fixture(t);
  await runProvided(app.execute());
  assert.deepEqual(await app.read(), { state: 'disabled' });
  app.configure(true, '2026-12-12T00:03:00.000Z');
  await runProvided(app.execute('earlier-completion'));
  assert.deepEqual(app.requests(), { calls: 0, capabilities: 0 });
  app.configure(false);
  app.configure(true, '2026-12-12T00:01:30.000Z');
  await runProvided(app.execute('already-running-at-opt-in'));
  assert.deepEqual(app.requests(), { calls: 0, capabilities: 0 });
  app.configure(false);
  app.configure(true);
  await runProvided(app.execute('enabled'));
  const { summary } = inState(await app.read(), 'ready');
  app.configure(false);
  assert.deepEqual(await app.read(), { state: 'disabled' });
  assert.deepEqual(await app.expand(summary.revision, summary.sources[0].key), { state: 'unavailable' });
  await runProvided(app.execute('disabled'));
  assert.deepEqual(app.requests(), { calls: 1, capabilities: 1 });
});

describe('withholds a published summary after edits, provenance changes, rollback, redaction or archive', () => {
  for (const scenario of ['edit', 'sender', 'rollback', 'redaction', 'archive']) {
    test(scenario, async t => {
      const app = fixture(t);
      app.configure(true);
      await runProvided(app.execute());
      const { summary } = inState(await app.read(), 'ready');
      if (scenario === 'archive') app.archive();
      else app.changeEvidence((messages, items, run) => {
        const [answer, question] = messages;
        assert.ok(answer && question && items[0]);
        if (scenario === 'rollback') run.status = 'rolled_back';
        else if (scenario === 'sender') question.senderThreadId = decodeScope({ ...scope, threadId: 'another-thread' }).threadId;
        else answer.text = items[0].text = scenario === 'redaction' ? '[redacted]' : 'Changed hard requirement.';
      });
      assert.equal((await app.read()).state, scenario === 'archive' ? 'unavailable' : 'stale');
      assert.notEqual((await app.expand(summary.revision, summary.sources[0].key)).state, 'ready');
      assert.equal(app.records().length, 1);
    });
  }
});

async function stoppedReport(app: ReturnType<typeof fixture>, reason: string, saved = 0) {
  const { continuation, choices, stopped, dismissible, ...report } = inState(await app.read(), 'empty');
  assert.deepEqual(dismissible?.map(item => [item.runId, item.saved, item.confirm]), [[run.id, saved, true]]);
  assert.deepEqual(stopped, [{ runId: run.id, saved, reason, calls: 2 }]);
  assert.equal(choices?.[0]?.runId, run.id);
  assert.ok(choices[0].revision && continuation?.key);
  return report;
}

test('rejects citation keys outside the dispatched source set', async t => {
  const app = fixture(t, () => Effect.succeed({ statements: [{ text: 'Fabricated source', sourceKeys: ['a'.repeat(64)] }] }));
  app.configure(true);
  assert.equal(await runProvided(app.execute()), true);
  assert.deepEqual(await stoppedReport(app, 'answer-unusable'), { state: 'empty', modelSelection, generationIssue: 'no-publication', latestRun: generationFailed });
  assert.equal(app.records()[0]?.status, 'reserved');
  await runProvided(app.execute('other-task'));
  assert.equal(app.requests().calls, 1);
});

test('rejects changed evidence during generation and consumes the uncertain reservation', async t => {
  const started = await Effect.runPromise(Deferred.make<Answer>());
  const output = await Effect.runPromise(Deferred.make<Answer>());
  const app = fixture(t, generated => Deferred.succeed(started, generated).pipe(Effect.andThen(Deferred.await(output))));
  app.configure(true);
  const running = fork(app.execute());
  const generated = await Effect.runPromise(Deferred.await(started));
  app.changeEvidence((messages, items) => {
    assert.ok(messages[0] && items[0]);
    messages[0].text = items[0].text = 'Changed while running.';
  }, false);
  await Effect.runPromise(Deferred.succeed(output, generated));
  await Effect.runPromise(Fiber.join(running));
  assert.deepEqual(await stoppedReport(app, 'sources-changed', 1), { state: 'empty', modelSelection, generationIssue: 'no-publication',
    latestRun: { ordinal: run.ordinal, runId: run.id, status: 'skipped', reason: 'sources-changed' } });
  await runProvided(app.execute('other-task'));
  assert.equal(app.requests().calls, 1);
});

test('a disable racing generation fences settlement and the old completion stays spent', async t => {
  const started = await Effect.runPromise(Deferred.make<Answer>());
  const output = await Effect.runPromise(Deferred.make<Answer>());
  const app = fixture(t, generated => Deferred.succeed(started, generated).pipe(Effect.andThen(Deferred.await(output))));
  app.configure(true);
  const running = fork(app.execute());
  const generated = await Effect.runPromise(Deferred.await(started));
  app.configure(false);
  await Effect.runPromise(Deferred.succeed(output, generated));
  assert.equal(await Effect.runPromise(Fiber.join(running)), false);
  assert.deepEqual(await app.read(), { state: 'disabled' });
  app.configure(true);
  await runProvided(app.execute('duplicate'));
  assert.deepEqual(await app.read(), { state: 'empty', modelSelection });
  assert.equal(app.requests().calls, 1);
});

test('keeps a dispatched interrupted reservation through a database restart and skips other claims', async t => {
  const started = await Effect.runPromise(Deferred.make<void>());
  const app = fixture(t, () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)));
  app.configure(true);
  const running = fork(app.execute());
  await Effect.runPromise(Deferred.await(started));
  await runProvided(app.execute('concurrent-claim'));
  await Effect.runPromise(Fiber.interrupt(running));
  const interrupted = { state: 'empty', modelSelection, generationIssue: 'interrupted', latestRun: generationFailed };
  assert.deepEqual(await stoppedReport(app, 'answer-lost'), interrupted);
  assert.equal(app.records()[0]?.status, 'reserved');
  app.restart();
  await runProvided(app.execute('task-one', 2));
  await runProvided(app.execute('fresh-claim'));
  assert.deepEqual(app.requests(), { calls: 1, capabilities: 1 });
  assert.deepEqual(await stoppedReport(app, 'answer-lost'), interrupted);
  app.setAttempt({ status: 'latest-attempt', runId: run.id });
  app.restart();
  assert.deepEqual(await stoppedReport(app, 'answer-lost'), interrupted);
  const reserved = app.records();
  app.restoreUntrackedOptIn();
  app.restart();
  assert.deepEqual(await stoppedReport(app, 'answer-lost'), interrupted);
  await runProvided(app.execute('orphan-claim'));
  assert.deepEqual(app.records(), reserved);
  assert.deepEqual(app.requests(), { calls: 1, capabilities: 1 });
});

test('a superseded latest-attempt pointer cannot change a verified publication', async t => {
  const app = fixture(t);
  app.configure(true);
  await runProvided(app.execute());
  const saved = app.records();
  app.setAttempt({ status: 'latest-attempt', runId: run.id, ordinal: run.ordinal + 1 });
  assert.equal(inState(await app.read(), 'ready').summary.ordinal, run.ordinal);
  assert.deepEqual(app.records(), saved);
  assert.deepEqual(app.requests(), { calls: 1, capabilities: 1 });
});


test('a replay over a policy 1 reservation with saved output neither publishes nor generates', async t => {
  const app = fixture(t);
  app.configure(true);
  await runProvided(app.execute());
  app.alterRecords(record => {
    const { coverage: _coverage, revision: _revision, statements, ...lineage } = record;
    return { ...lineage, policyVersion: 1, status: 'reserved', outcome: 'completed', output: { statements } };
  });
  app.restoreUntrackedOptIn();
  const retired = app.records();
  assert.deepEqual(await app.read(), { state: 'empty', modelSelection });
  assert.equal(await runProvided(app.execute('task-one', 2)), true);
  assert.equal(await runProvided(app.execute('fresh-claim')), true);
  assert.deepEqual(await app.read(), { state: 'empty', modelSelection });
  assert.deepEqual(app.records(), retired);
  assert.deepEqual(app.requests(), { calls: 1, capabilities: 1 });
});

const bounds = { minItems: Schema.Number, maxItems: Schema.Number };
const decodeBounds = Schema.decodeUnknownSync(Schema.Struct({ properties: Schema.Struct({ statements: Schema.Struct({
  ...bounds, items: Schema.Struct({ properties: Schema.Struct({ sourceKeys: Schema.Struct({
    ...bounds, items: Schema.Struct({ pattern: Schema.String }),
  }) }) }),
}) }) }));

test('the model receives the same citation format and array bounds that publication requires', () => {
  const { schema } = Schema.toJsonSchemaDocument(Schema.toEncoded(SummaryOutput), { onExcessProperty: 'error' });
  const { statements } = decodeBounds(schema).properties;
  const keys = statements.items.properties.sourceKeys;
  assert.deepEqual([statements.minItems, statements.maxItems, keys.minItems, keys.maxItems], [1, 8, 1, maxSummarySources]);
  assert.equal(keys.items.pattern, '^[a-f0-9]{64}$');
  const statement = (sourceKeys: readonly string[]) => ({ statements: [{ text: 'Check the source.', sourceKeys }] });
  assert.equal(Schema.is(SummaryOutput)(statement(['a'.repeat(64)])), true);
  for (const bad of [statement(['a']), statement([]), { statements: [] }])
    assert.equal(Schema.is(SummaryOutput)(bad), false);
});

test('an older host cannot mistake a provider opt-in for a same-ID text generator', async t => {
  const app = fixture(t);
  const selected = { ...modelSelection, source: 'provider' };
  app.configure(true);
  app.configure(true, enabledAt, selected);
  assert.deepEqual(app.configuration(), { enabled: true, providerSelection: selected });
  await runProvided(app.execute());
  assert.deepEqual(await app.read(), {
    state: 'empty', modelSelection: selected, generationIssue: 'generator-unavailable', latestCompletedAt: completedAt, latestRun: generationFailed,
  });
  assert.equal(app.requests().calls, 0);
  assert.deepEqual(app.records(), []);
  app.configure(true);
  assert.deepEqual(app.configuration(), { enabled: true, modelSelection });
});

test('explicit tool opt-in cites current public output without sending private reasoning', async t => {
  const app = fixture(t, (_output, sources) => {
    assert.deepEqual(sources.map(({ role }) => role), ['user', 'tool', 'assistant']);
    assert.match(sources[1]?.text ?? '', /13 tests passed/);
    return Effect.succeed({ statements: [{ text: 'The command passed 13 tests.', sourceKeys: sources.map(({ key }) => key) }] });
  });
  app.configure(true, enabledAt, modelSelection, true);
  const [item] = items;
  assert.ok(item);
  app.changeEvidence((_messages, currentItems) => {
    currentItems[1] = { ...item, id: 'private-reasoning', ordinal: 16, type: 'reasoning', text: secretTool.text };
    currentItems.push({ ...item, id: 'command', ordinal: 15, type: 'command_execution',
      input: 'pnpm test', output: '13 tests passed', exitCode: 0 });
  });
  await runProvided(app.execute());
  const { summary } = inState(await app.read(), 'ready');
  const source = summary.sources.find(source => source.role === 'tool');
  assert.ok(source);
  assert.equal(source.messageId, undefined);
  assert.equal(source.itemType, 'command_execution');
  assert.match(inState(await app.expand(summary.revision, source.key), 'ready').text, /13 tests passed/);
  const setItemType = (itemType: string) => app.alterRecords(record => {
    const { sources } = decodeRecord(record);
    assert.ok(sources.some(source => source.role === 'tool'));
    return { ...record, sources: sources.map(source => source.role === 'tool' ? { ...source, itemType } : source) };
  });
  setItemType('file_search');
  assert.equal((await app.read()).state, 'stale');
  setItemType('command_execution');
  app.changeEvidence((_messages, items) => {
    const command = items.find(item => item.id === 'command');
    assert.ok(command);
    command.output = 'Test failed';
  });
  assert.equal((await app.read()).state, 'stale');
});

test.skipIf(!process.env.T3_ROOT)('the real host keeps policy 1 rows as stored and refuses old readers after a v2 workflow write',
  { timeout: 60_000 }, async t => {
    const app = fixture(t);
    app.configure(true);
    await runProvided(app.execute());
    const [saved] = app.records();
    const [item] = items;
    assert.ok(saved && item);
    const { coverage: _coverage, workflow: _workflow, ...current } = saved;
    // The old storage shape predates coverage and workflow fields. The migration
    // must preserve its opaque payload without rewriting old policy records.
    const published: Stored = { ...current, policyVersion: 1 };
    const { revision: _revision, statements: _statements, ...lineage } = published;
    const publication = { key: 'retained-publication', value: published };
    const retained = [
      publication,
      { key: 'spent-reservation', value: { ...lineage, status: 'reserved' } },
      { key: 'latest-attempt', value: { status: 'latest-attempt', runId: published.runId } },
    ];
    const legacy = {
      declaration: { localId: hostedSummaryCollection.localId, schemaVersion: 1, minimumReaderVersion: 1, migrations: [] },
      schema: hostedSummaryStorage.schema.check(Schema.makeFilter(value =>
        value.status === 'summary-step' || (value.status !== 'latest-attempt' && (!('policyVersion' in value) || value.policyVersion !== 1))
          ? 'The v1 reader only accepts policy 1 summaries.' : undefined)),
      migrations: [],
    };
    const { file, bind, runHost, Storage } = await generationStorage(t, pluginId, scope, enabledAt);
    const readRetained = (binding: ReturnType<typeof bind>) => Effect.gen(function* () {
      for (const { key, value } of retained) {
        const row = yield* binding.reader.read(hostedSummaryCollection.localId, key);
        assert.deepEqual(row.record, { key, schemaVersion: hostedSummaryCollection.schemaVersion, value });
      }
    });
    const rawRetained = () => {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        return db.prepare('SELECT record_key, schema_version, value_json FROM plugin_project_records ORDER BY record_key')
          .all().filter(row => retained.some(record => record.key === row.record_key));
      } finally { db.close(); }
    };
    await runHost(Effect.gen(function* () {
      const old = bind(yield* Storage.FeatureProjectStorageStore, legacy);
      yield* old.writer.commit(hostedSummaryCollection.localId, {
        mutationId: 'seed-v1', expectedRevision: 0,
        changes: retained.map(record => ({ type: 'put', ...record })),
      });
    }));
    const original = rawRetained();
    assert.equal(original.length, retained.length);
    assert.ok(original.every(row => row.schema_version === 1));
    const tools = fixture(t);
    tools.configure(true, enabledAt, modelSelection, true);
    tools.changeEvidence((_messages, currentItems) => {
      currentItems.push({ ...item, id: 'public-command', ordinal: 15, type: 'command_execution',
        input: 'pnpm test', output: '13 tests passed', exitCode: 0 });
    });
    await runProvided(tools.execute());
    const toolPublication = decodeRecord(tools.records()[0]);
    assert.ok(toolPublication.status === 'published');
    assert.ok(toolPublication.sources.some(source => source.role === 'tool'));
    const step = { status: 'summary-step', interval: toolPublication.interval, index: 0,
      outcome: 'completed', output: { statements: toolPublication.statements } };
    await runHost(Effect.gen(function* () {
      const store = yield* Storage.FeatureProjectStorageStore;
      const upgraded = bind(store, hostedSummaryStorage);
      yield* readRetained(upgraded);
      // The identity migration is lazy. A read does not mutate the old record
      // bytes or advance the persisted floor until the current writer commits.
      assert.equal((yield* bind(store, legacy).reader.read(hostedSummaryCollection.localId, publication.key)).record.schemaVersion, 1);
      yield* upgraded.writer.commit(hostedSummaryCollection.localId, {
        mutationId: 'public-evidence-workflow', expectedRevision: 1,
        changes: [{ type: 'put', key: 'public-tool-summary', value: toolPublication },
          { type: 'put', key: 'step/' + step.interval + '/0', value: step }],
      });
    }));
    assert.deepEqual(rawRetained(), original);
    await runHost(Effect.gen(function* () {
      const store = yield* Storage.FeatureProjectStorageStore;
      const current = bind(store, hostedSummaryStorage);
      yield* readRetained(current);
      assert.deepEqual((yield* current.reader.read(hostedSummaryCollection.localId, 'public-tool-summary')).record.value, toolPublication);
      assert.deepEqual((yield* current.reader.read(hostedSummaryCollection.localId, 'step/' + step.interval + '/0')).record.value, step);
      const old = bind(store, legacy);
      for (const effect of [
        old.reader.read(hostedSummaryCollection.localId, publication.key),
        old.reader.list(hostedSummaryCollection.localId, {}),
        old.writer.commit(hostedSummaryCollection.localId, {
          mutationId: 'old-writer', expectedRevision: 2,
          changes: [{ type: 'delete', key: 'public-tool-summary' }],
        }),
      ]) {
        const result = yield* effect.pipe(Effect.result);
        assert.equal(Result.isFailure(result), true);
        assert.ok(result.failure instanceof FeatureProjectStorageError);
        assert.equal(result.failure.reason, 'incompatible');
      }
      assert.equal((yield* current.reader.list(hostedSummaryCollection.localId, {})).revision, 2);
    }));
    assert.deepEqual(rawRetained(), original);
  });
