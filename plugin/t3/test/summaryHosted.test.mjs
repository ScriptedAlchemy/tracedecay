import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { FeatureDomainPlan, FeatureTaskContext, validateFeatureDomainImplementation } from '@t3tools/plugin-api/feature-domain';
import { FeatureEvidence, FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import { FeatureGeneration } from '@t3tools/plugin-api/feature-generation';
import { FeatureProjectStorage, FeatureProjectStorageError, FeatureProjectStorageWriter } from '@t3tools/plugin-api/feature-project-storage';
import { FeatureInvocation } from '@t3tools/plugin-api/feature-server';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { hostedSummary, hostedSummaryReader, hostedSummarySource } from '../src/lcm/hosted.ts';
import { hostedSummaryDomain, hostedSummaryFinalization, hostedSummaryCollection, maxSummarySources, SummaryOutput } from '../src/lcm/hostedDefinition.ts';

const scope = { environmentId: 'env', projectId: 'project', threadId: 'thread' };
const enabledAt = '2026-12-12T00:00:00.000Z';
const startedAt = '2026-12-12T00:01:00.000Z';
const completedAt = '2026-12-12T00:02:00.000Z';
const modelSelection = { instanceId: 'fixture', model: 'simulated' };
const userText = 'What was the decision? "' + '🌱 '.repeat(3_000) + '"';
const assistantText = 'Use a persistent store.';
const run = {
  id: 'run', threadId: 'thread', ordinal: 1, providerInstanceId: 'fixture', modelSelection,
  providerThreadId: 'provider-thread', userMessageId: 'z-user', rootNodeId: 'root', activeAttemptId: null,
  status: 'completed', requestedAt: startedAt, startedAt, completedAt, checkpointId: null, contextHandoffId: null,
};
const generationFailed = { ordinal: run.ordinal, runId: run.id, status: 'generation-failed' };
const messages = [
  { id: 'a-answer', role: 'assistant', createdBy: 'agent', creationSource: 'provider', text: assistantText },
  { id: 'z-user', role: 'user', createdBy: 'user', creationSource: 'web', text: userText },
].map(message => ({
  ...message, threadId: scope.threadId, runId: run.id, nodeId: 'root',
  attachments: [], streaming: false, createdAt: startedAt, updatedAt: completedAt,
}));
const items = messages.map(({ id, role, text, createdBy, creationSource }, index) => ({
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
const task = domain.tasks[0];
const command = domain.commands[0];
const decodePlan = Schema.decodeUnknownSync(FeatureDomainPlan);

function fixture(t, generate) {
  const dir = mkdtempSync(join(tmpdir(), 'hosted-summary-'));
  const databasePath = join(dir, 'project.db');
  let db = new DatabaseSync(databasePath);
  db.exec('CREATE TABLE records (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE meta (revision INTEGER); INSERT INTO meta VALUES (0)');
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  let domainRevision = 0;
  let evidenceRevision = 'snapshot-1';
  let state = domain.initialState;
  let currentMessages = structuredClone(messages);
  let currentItems = structuredClone([items[0], secretTool, items[1]]);
  let currentRun = structuredClone(run);
  let archived = false;
  let capabilities = 0;
  let calls = 0;
  const snapshot = () => ({
    pluginId, domainId: hostedSummaryDomain.localId, scope, stateVersion: hostedSummaryDomain.stateVersion,
    revision: domainRevision, state, relations: [],
  });
  const workspace = () => ({
    scope, projectTitle: 'Project', threadTitle: 'Thread', revision: evidenceRevision, watermark: 1,
    workspaceRoot: '/fixture', cwd: '/fixture', worktreePath: null, branch: null,
    projectDeleted: false, threadDeleted: false, projectArchived: false, threadArchived: archived,
  });
  const evidenceError = () => new FeatureEvidenceError({ reason: 'stale' });
  const storageRevision = () => db.prepare('SELECT revision FROM meta').get().revision;
  function commit(input) {
    if (input.expectedRevision !== storageRevision()) return Effect.fail(new FeatureProjectStorageError({ reason: 'conflict' }));
    db.exec('BEGIN');
    try {
      for (const change of input.changes) {
        assert.equal(change.type, 'put');
        db.prepare('INSERT OR REPLACE INTO records (key, value) VALUES (?, ?)').run(change.key, JSON.stringify(change.value));
      }
      db.exec('UPDATE meta SET revision = revision + 1; COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return Effect.succeed({ revision: storageRevision(), replayed: false });
  }
  const evidence = {
    readWorkspace: Effect.sync(workspace),
    query: query => Effect.suspend(() => {
      if (query.revision !== evidenceRevision) return Effect.fail(evidenceError());
      assert.equal(query.runId, run.id);
      const list = query.kind === 'message' ? currentMessages : currentItems;
      const index = query.cursor === undefined ? 0 : Number(query.cursor);
      const row = list[index];
      const more = index < list.length;
      // Start with an empty continuation and then return at most one row per page.
      const nextCursor = query.cursor === undefined ? '0' : more ? String(index + 1) : null;
      return Effect.succeed({ revision: evidenceRevision, watermark: 1,
        completeness: nextCursor === null ? 'complete' : 'more', nextCursor,
        items: query.cursor === undefined || !row ? [] : [{
          id: row.id, runId: row.runId, characters: [...JSON.stringify(row)].length,
          ...(query.kind === 'message' && { message: {
            threadId: row.threadId, createdAt: row.createdAt, role: row.role,
            createdBy: row.createdBy, creationSource: row.creationSource, senderThreadId: row.senderThreadId,
          } }),
        }],
      });
    }),
    readRecord: ({ kind, id, offset, limit, revision }) => Effect.suspend(() => {
      if (revision !== evidenceRevision) return Effect.fail(evidenceError());
      const list = kind === 'message' ? currentMessages : kind === 'turn-item' ? currentItems : [currentRun];
      const row = list.find(row => row.id === id);
      if (!row) return Effect.fail(new FeatureEvidenceError({ reason: 'not-found' }));
      const points = [...JSON.stringify(row)];
      const end = Math.min(points.length, offset + limit);
      const nextOffset = end < points.length ? end : null;
      return Effect.succeed({ revision, encoding: 'orchestration-v2-json', json: points.slice(offset, end).join(''),
        characters: points.length, nextOffset, completeness: nextOffset === null ? 'complete' : 'more' });
    }),
  };
  const generator = {
    capabilities: selection => Effect.sync(() => {
      capabilities++;
      assert.deepEqual(selection, modelSelection);
      return { tools: ['none'], history: ['isolated'], workspace: ['none'], userInstructions: ['none'],
        maxPromptBytes: 65_536, maxOutputTokens: 4096, maxTimeoutMs: 30_000 };
    }),
    generate: request => Effect.suspend(() => {
      calls++;
      const sources = JSON.parse(request.prompt.slice(request.prompt.indexOf('[')));
      assert.deepEqual(sources.map(row => row.role), ['user', 'assistant']);
      assert.equal(sources[0].text, userText);
      assert.equal(sources[1].text, assistantText);
      assert.ok(!request.prompt.includes(payload.resultText) && !request.prompt.includes(secretTool.text));
      assert.deepEqual(request.policy, { tools: 'none', history: 'isolated', workspace: 'none', userInstructions: 'none' });
      assert.equal(request.workspaceFiles, undefined);
      assert.ok(request.timeoutMs < task.timeoutMs);
      const output = { statements: [{ text: 'The decision was to use a persistent store.', sourceKeys: [sources[0].key] }] };
      return generate ? generate(output) : Effect.succeed(output);
    }),
  };
  const provide = effect => effect.pipe(
    Effect.provideService(FeatureEvidence, evidence),
    Effect.provideService(FeatureProjectStorage, {
      list: (collectionId, { prefix }) => Effect.sync(() => {
        assert.equal(collectionId, hostedSummaryCollection.localId);
        const records = db.prepare('SELECT * FROM records WHERE key LIKE ?').all(prefix + '%')
          .map(({ key, value }) => ({ key, schemaVersion: hostedSummaryCollection.schemaVersion, value: JSON.parse(value) }));
        return { revision: storageRevision(), records, complete: true };
      }),
      read: (collectionId, key) => Effect.sync(() => {
        assert.equal(collectionId, hostedSummaryCollection.localId);
        const row = db.prepare('SELECT value FROM records WHERE key = ?').get(key);
        return { revision: storageRevision(), record: row ? { key, schemaVersion: hostedSummaryCollection.schemaVersion, value: JSON.parse(row.value) } : null };
      }),
    }),
  );
  const invoke = (definition, input, invocationScope = scope) => Effect.runPromise(provide(definition.handle(input)).pipe(
    Effect.provideService(FeatureInvocation, { scope: invocationScope, readDomainSnapshot: () => Effect.sync(snapshot) }),
  )).then(Schema.decodeUnknownSync(definition.definition.output));
  const configure = (enabled, logicalTime = enabledAt, model = modelSelection) => {
    const input = enabled ? { enabled, modelSelection: model } : { enabled };
    const plan = Result.getOrThrow(command.decide({ command: input, snapshot: snapshot(), logicalTime, allocatedIds: [] }));
    assert.deepEqual(plan.result, input);
    state = decodePlan(plan).state;
    domainRevision++;
  };
  const execute = (taskId = 'task-one', attempt = 1, input = payload) => {
    const original = snapshot();
    const originalEvidence = evidenceRevision;
    const claim = { taskId, attempt, commandId: taskId, workerId: 'worker', pluginId,
      domainId: hostedSummaryDomain.localId, generation: 'activation', scope };
    return provide(task.run(input)).pipe(
      Effect.provideService(FeatureTaskContext, { claim, snapshot: original, logicalTime: completedAt, allocatedIds: [] }),
      Effect.provideService(FeatureProjectStorageWriter, { commit: (_collectionId, input) => Effect.suspend(() => commit(input)) }),
      Effect.provideService(FeatureGeneration, generator),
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
    configure, execute, configuration: () => state.configuration,
    read: () => invoke(hostedSummaryReader, {}),
    expand: (revision, key, requestedScope) => invoke(hostedSummarySource, { revision, key }, requestedScope),
    changeEvidence: (change, bump = true) => {
      change(currentMessages, currentItems, currentRun);
      if (bump) evidenceRevision += 'x';
    },
    archive: () => { archived = true; },
    restart: () => { db.close(); db = new DatabaseSync(databasePath); },
    restoreLegacyReservations: () => {
      db.prepare("DELETE FROM records WHERE key LIKE 'latest-attempt/%'").run();
      const { tracksLatestAttempt, ...legacy } = state;
      state = legacy;
    },
    records: () => db.prepare("SELECT value FROM records WHERE key LIKE 'run/%'").all().map(row => JSON.parse(row.value)),
    requests: () => ({ calls, capabilities }),
  };
}

test('publishes a cited summary in visible message order and expands only current cited keys', async t => {
  const app = fixture(t);
  app.configure(true);
  assert.deepEqual(await app.read(), { state: 'empty', modelSelection });
  assert.equal(await Effect.runPromise(app.execute()), true);
  const { state, summary } = await app.read();
  assert.equal(state, 'ready');
  assert.equal(summary.statements[0].text, 'The decision was to use a persistent store.');
  assert.deepEqual(summary.sources.map(source => source.messageId), ['z-user', 'a-answer']);
  assert.deepEqual(summary.sources.map(source => [source.start, source.end]), [[0, userText.length], [0, assistantText.length]]);
  assert.ok(!JSON.stringify(app.records()).includes(assistantText));
  const [cited, other] = summary.sources;
  const excerpt = await app.expand(summary.revision, cited.key);
  assert.equal(excerpt.state, 'ready');
  assert.equal(excerpt.text.length, 3_999);
  assert.ok(userText.startsWith(excerpt.text));
  assert.ok(excerpt.text.isWellFormed());
  assert.deepEqual(await app.expand(summary.revision, other.key), { state: 'unavailable' });
  assert.deepEqual(await app.expand('a'.repeat(64), cited.key), { state: 'stale' });
  assert.deepEqual(await app.expand(summary.revision, cited.key, { ...scope, threadId: 'other' }), { state: 'unavailable' });
  await Effect.runPromise(app.execute('task-two'));
  await Effect.runPromise(app.execute('task-three', 1, { ...payload, phase: 'checkpoint-ready', checkpointId: 'checkpoint' }));
  assert.deepEqual(app.requests(), { calls: 1, capabilities: 1 });
  assert.equal((await app.read()).summary.revision, summary.revision);
});

test('requires explicit opt-in, ignores pre-opt-in completions and withholds on disable', async t => {
  const app = fixture(t);
  await Effect.runPromise(app.execute());
  assert.deepEqual(await app.read(), { state: 'disabled' });
  app.configure(true, '2026-12-12T00:03:00.000Z');
  await Effect.runPromise(app.execute('earlier-completion'));
  assert.deepEqual(app.requests(), { calls: 0, capabilities: 0 });
  app.configure(false);
  app.configure(true, '2026-12-12T00:01:30.000Z');
  await Effect.runPromise(app.execute('already-running-at-opt-in'));
  assert.deepEqual(app.requests(), { calls: 0, capabilities: 0 });
  app.configure(false);
  app.configure(true);
  await Effect.runPromise(app.execute('enabled'));
  const { summary } = await app.read();
  assert.ok(summary);
  app.configure(false);
  assert.deepEqual(await app.read(), { state: 'disabled' });
  assert.deepEqual(await app.expand(summary.revision, summary.sources[0].key), { state: 'unavailable' });
  await Effect.runPromise(app.execute('disabled'));
  assert.deepEqual(app.requests(), { calls: 1, capabilities: 1 });
});

test('withholds a published summary after edits, provenance changes, rollback, redaction or archive', async t => {
  for (const scenario of ['edit', 'sender', 'rollback', 'redaction', 'archive']) {
    await t.test(scenario, async t => {
      const app = fixture(t);
      app.configure(true);
      await Effect.runPromise(app.execute());
      const { summary } = await app.read();
      assert.ok(summary);
      if (scenario === 'archive') app.archive();
      else app.changeEvidence((messages, items, run) => {
        if (scenario === 'rollback') run.status = 'rolled_back';
        else if (scenario === 'sender') messages[1].senderThreadId = 'another-thread';
        else messages[0].text = items[0].text = scenario === 'redaction' ? '[redacted]' : 'Changed hard requirement.';
      });
      assert.equal((await app.read()).state, scenario === 'archive' ? 'unavailable' : 'stale');
      assert.notEqual((await app.expand(summary.revision, summary.sources[0].key)).state, 'ready');
      assert.equal(app.records().length, 1);
    });
  }
});

test('rejects citation keys outside the dispatched source set', async t => {
  const app = fixture(t, () => Effect.succeed({ statements: [{ text: 'Fabricated source', sourceKeys: ['a'.repeat(64)] }] }));
  app.configure(true);
  assert.equal(await Effect.runPromise(app.execute()), true);
  assert.deepEqual(await app.read(), { state: 'empty', modelSelection, generationIssue: 'no-publication', latestRun: generationFailed });
  assert.equal(app.records()[0].status, 'reserved');
  await Effect.runPromise(app.execute('other-task'));
  assert.equal(app.requests().calls, 1);
});

test('rejects changed evidence during generation and consumes the uncertain reservation', async t => {
  const started = await Effect.runPromise(Deferred.make());
  const output = await Effect.runPromise(Deferred.make());
  const app = fixture(t, generated => Deferred.succeed(started, generated).pipe(Effect.andThen(Deferred.await(output))));
  app.configure(true);
  const running = Effect.runFork(app.execute());
  const generated = await Effect.runPromise(Deferred.await(started));
  app.changeEvidence((messages, items) => { messages[0].text = items[0].text = 'Changed while running.'; }, false);
  await Effect.runPromise(Deferred.succeed(output, generated));
  await Effect.runPromise(Fiber.join(running));
  assert.deepEqual(await app.read(), { state: 'empty', modelSelection, generationIssue: 'no-publication',
    latestRun: { ordinal: run.ordinal, runId: run.id, status: 'skipped', reason: 'sources-changed' } });
  await Effect.runPromise(app.execute('other-task'));
  assert.equal(app.requests().calls, 1);
});

test('a disable racing generation fences settlement and the old completion stays spent', async t => {
  const started = await Effect.runPromise(Deferred.make());
  const output = await Effect.runPromise(Deferred.make());
  const app = fixture(t, generated => Deferred.succeed(started, generated).pipe(Effect.andThen(Deferred.await(output))));
  app.configure(true);
  const running = Effect.runFork(app.execute());
  const generated = await Effect.runPromise(Deferred.await(started));
  app.configure(false);
  await Effect.runPromise(Deferred.succeed(output, generated));
  assert.equal(await Effect.runPromise(Fiber.join(running)), false);
  assert.deepEqual(await app.read(), { state: 'disabled' });
  app.configure(true);
  await Effect.runPromise(app.execute('duplicate'));
  assert.deepEqual(await app.read(), { state: 'empty', modelSelection });
  assert.equal(app.requests().calls, 1);
});

test('keeps a dispatched interrupted reservation through a database restart and skips other claims', async t => {
  const started = await Effect.runPromise(Deferred.make());
  const app = fixture(t, () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)));
  app.configure(true);
  const running = Effect.runFork(app.execute());
  await Effect.runPromise(Deferred.await(started));
  await Effect.runPromise(app.execute('concurrent-claim'));
  await Effect.runPromise(Fiber.interrupt(running));
  const interrupted = { state: 'empty', modelSelection, generationIssue: 'interrupted', latestRun: generationFailed };
  assert.deepEqual(await app.read(), interrupted);
  assert.equal(app.records()[0].status, 'reserved');
  app.restart();
  await Effect.runPromise(app.execute('task-one', 2));
  await Effect.runPromise(app.execute('fresh-claim'));
  assert.deepEqual(app.requests(), { calls: 1, capabilities: 1 });
  assert.deepEqual(await app.read(), interrupted);
  app.restoreLegacyReservations();
  app.restart();
  assert.deepEqual(await app.read(), interrupted);
  await Effect.runPromise(app.execute('legacy-claim'));
  assert.deepEqual(app.requests(), { calls: 1, capabilities: 1 });
});


test('the model receives the same citation format and array bounds that publication requires', () => {
  const { schema } = Schema.toJsonSchemaDocument(Schema.toEncoded(SummaryOutput), { onExcessProperty: 'error' });
  const statements = schema.properties.statements;
  const keys = statements.items.properties.sourceKeys;
  assert.deepEqual([statements.minItems, statements.maxItems, keys.minItems, keys.maxItems], [1, 8, 1, maxSummarySources]);
  assert.equal(keys.items.pattern, '^[a-f0-9]{64}$');
  const statement = sourceKeys => ({ statements: [{ text: 'Check the source.', sourceKeys }] });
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
  await Effect.runPromise(app.execute());
  assert.deepEqual(await app.read(), {
    state: 'empty', modelSelection: selected, generationIssue: 'generator-unavailable', latestRun: generationFailed,
  });
  assert.equal(app.requests().calls, 0);
  assert.deepEqual(app.records(), []);
  app.configure(true);
  assert.deepEqual(app.configuration(), { enabled: true, modelSelection });
});
