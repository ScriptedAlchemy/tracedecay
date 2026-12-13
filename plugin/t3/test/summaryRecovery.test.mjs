import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { TextGenerationError } from '@t3tools/contracts';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { fixtureHost, serverImports } from './fixtureHost.mjs';

test('committed summaries survive interruption, planner loss and restore with citation order intact',
  { skip: !process.env.T3_ROOT, timeout: 120000 }, async t => {
    const projectId = 'recovery-project';
    const thread = name => ({ projectId, threadId: name + '-thread' });
    const { run, createProject, threadCreated, Sink, Runtime, disabled } =
      await fixtureHost(t, projectId);
    const { load, require } = serverImports();
    const [Summaries, Schedule, Knowledge, HolographicMemory, ThreadSearch, Settings, TextGeneration, { SqlClient }] =
      await Promise.all([
        'project/conversationSummaries/ConversationSummaries',
        'project/conversationSummaries/conversationSummarySchedule',
        'project/knowledge/ProjectKnowledge',
        'project/knowledge/HolographicMemory',
        'orchestration-v2/ThreadSearch',
        'serverSettings',
        'textGeneration/TextGeneration',
      ].map(load).concat(import(pathToFileURL(require.resolve('effect/sql/SqlClient')))));

    const script = [];
    const modelCalls = [];
    const summaryLayer = Summaries.layerRuntime.pipe(
      Layer.provideMerge(Summaries.layer),
      Layer.provide(Knowledge.layer.pipe(Layer.provide(Layer.merge(HolographicMemory.layer, ThreadSearch.layer)))),
      Layer.provide(Settings.layerTest({
        textGenerationModelSelection: { instanceId: 'codex', model: 'gpt-5' },
        projectSettingsOverrides: { [projectId]: { enableConversationSummaries: true } },
      })),
      Layer.provide(Layer.mock(TextGeneration.TextGeneration)({
        generateConversationSummary: input => {
          modelCalls.push(input.messages.map(source => source.text));
          const behavior = script.shift() ?? 'ok';
          if (behavior === 'hang') return Effect.never;
          if (behavior === 'fail')
            return Effect.fail(new TextGenerationError({ operation: 'generateConversationSummary', detail: 'model outage' }));
          return Effect.succeed({ statements: [{
            text: `Orchard ${input.messages[0].text.split(' ')[0]}`,
            citations: [...input.messages.map(source => source.ref).reverse(), 'M999'],
          }] });
        },
      })),
    );
    const withSummaries = (program, hostLayer) => run(program.pipe(Effect.provide(summaryLayer)), hostLayer);

    const startedAt = DateTime.makeUnsafe('2026-12-01T00:00:00Z');
    // The fallback budgets UTF-16 code units. TraceDecay budgets UTF-8 bytes.
    const longSourceBody = '界'.repeat(4_998);
    const sourceText = Array.from({ length: 16 }, (_, index) =>
      index < 4 ? `${index} ${longSourceBody}` : `${index} Reply detail`);
    const seed = (target, sink) => sink.write({ events: [
      threadCreated(target),
      ...sourceText.map((text, index) => {
        const user = index % 2 === 0;
        const at = DateTime.add(startedAt, { minutes: index });
        return {
          id: `${target.threadId}-created-${index}`, type: 'message.updated', threadId: target.threadId,
          providerInstanceId: 'codex', occurredAt: at,
          payload: {
            id: `${target.threadId}-message-${index}`, threadId: target.threadId, runId: null, nodeId: null,
            createdBy: user ? 'user' : 'agent', creationSource: user ? 'web' : 'provider',
            role: user ? 'user' : 'assistant', text, streaming: false, attachments: [], createdAt: at, updatedAt: at,
          },
        };
      }),
    ] });
    const seedThreads = (...targets) => withSummaries(Effect.gen(function* () {
      yield* createProject;
      for (const target of targets) yield* seed(target, yield* Sink.EventSinkV2);
    }));
    const summarize = (target, runId) => Effect.flatMap(Schedule.ConversationSummaryRuntime,
      runtime => runtime.summarizeThread({ threadId: target.threadId, runId }));
    const indexes = ids => ids.map(id => Number(id.slice(id.lastIndexOf('-') + 1)));

    const stored = target => Effect.gen(function* () {
      const sql = yield* SqlClient;
      const summaries = yield* sql`SELECT summary_id, project_id, thread_id, position, created_at, payload_json
        FROM conversation_summaries WHERE thread_id = ${target.threadId} ORDER BY position`;
      const passes = yield* sql`SELECT thread_id, project_id, payload_json
        FROM conversation_summary_passes WHERE thread_id = ${target.threadId}`;
      return {
        summaries: summaries.map(row => {
          const payload = JSON.parse(row.payload_json);
          assert.equal(row.project_id, projectId);
          assert.equal(payload.id, row.summary_id);
          assert.match(payload._revision, /^[0-9a-f]{32}$/);
          return { id: row.summary_id, position: row.position, createdAt: row.created_at,
            sources: indexes(payload.sources.map(source => source.messageId)),
            statements: payload.statements.map(({ text, citations }) => ({ text, citations: indexes(citations) })) };
        }),
        pass: passes[0] && JSON.parse(passes[0].payload_json),
      };
    });
    const pluginRecords = () => Effect.gen(function* () {
      const sql = yield* SqlClient;
      return yield* sql`SELECT collection_id, record_key, value_json FROM plugin_project_records`;
    });

    const observe = target => Effect.gen(function* () {
      const service = yield* Summaries.ConversationSummaries;
      const list = yield* service.list(target);
      const hits = (yield* service.search({ ...target, query: 'Orchard' })).summaries;
      const handles = list.summaries.map(read => ({ ...target, summaryId: read.summary.id }));
      const describes = [];
      const expands = [];
      for (const handle of handles) {
        describes.push(yield* service.describe(handle));
        expands.push(yield* service.expand(handle));
      }
      return { list, hits, describes, expands };
    });
    const shape = ({ list, hits, describes, expands }) => ({
      enabled: list.enabled,
      reads: list.summaries.map(read => ({ state: read.state, id: read.summary.id,
        sources: indexes(read.summary.sources.map(source => source.messageId)),
        statements: read.summary.statements.map(({ text, citations }) => ({ text, citations: indexes(citations) })) })),
      hits: hits.map(hit => ({ id: hit.id, kind: hit.kind, excerpt: hit.excerpt, sourceCount: hit.sourceCount })),
      described: describes.map(read => read.state),
      expanded: expands.map(page => page.sources.map(source => source.result.text)),
    });
    const expectedFirst = { sources: [0, 1], statements: [{ text: 'Orchard 0', citations: [1, 0] }] };
    const expectedSecond = { sources: [2, 3, 4, 5, 6, 7, 8, 9],
      statements: [{ text: 'Orchard 2', citations: [9, 8, 7, 6, 5, 4, 3, 2] }] };
    const calls = () => modelCalls.splice(0);

    const base = thread('base');
    const interrupted = thread('interrupted');
    const fallback = thread('fallback');
    const failed = thread('failed');
    await seedThreads(base, interrupted, fallback, failed);

    const baseline = await withSummaries(Effect.gen(function* () {
      assert.equal((yield* Runtime.FeatureRuntime).catalog[0].available, true);
      assert.equal((yield* summarize(base, 'base-pass')).hasMore, false);
      assert.deepEqual(calls(), [sourceText.slice(0, 2), sourceText.slice(2, 10)]);
      const rows = yield* stored(base);
      assert.deepEqual(rows.summaries.map(({ sources, statements }) => ({ sources, statements })),
        [expectedFirst, expectedSecond]);
      assert.deepEqual(rows.pass && { result: rows.pass.result, generated: rows.pass.generated,
        waitingMessages: rows.pass.waitingMessages, retries: rows.pass.retries, chunkFailures: rows.pass.chunkFailures },
      { result: 'ran', generated: 2, waitingMessages: 0, retries: undefined, chunkFailures: undefined });
      for (const record of yield* pluginRecords()) {
        assert.doesNotMatch(record.value_json, /statements|summary:/);
      }
      return rows;
    }));

    script.push('ok', 'hang', 'ok');
    const interruptedRows = await withSummaries(Effect.gen(function* () {
      const outcome = yield* summarize(interrupted, 'interrupted-pass').pipe(Effect.timeoutOption('1500 millis'));
      assert.equal(outcome._tag, 'None', 'the pass was interrupted, not completed');
      assert.deepEqual(calls(), [sourceText.slice(0, 2), sourceText.slice(2, 10)]);
      return yield* stored(interrupted);
    }));
    script.length = 0;
    assert.equal(interruptedRows.pass, undefined, 'an interrupted pass records no pass row');
    assert.deepEqual(interruptedRows.summaries.map(({ sources, statements }) => ({ sources, statements })), [expectedFirst]);

    const reopened = await withSummaries(Effect.gen(function* () {
      assert.equal((yield* Runtime.FeatureRuntime).catalog[0].available, true);
      const seen = yield* observe(interrupted);
      assert.equal(seen.list.lastPass, null);
      assert.deepEqual(yield* stored(interrupted), interruptedRows);
      return seen;
    }));
    const committed = shape(reopened);
    assert.deepEqual(committed.reads.map(({ state, sources, statements }) => ({ state, sources, statements })),
      [{ state: 'available', ...expectedFirst }]);
    assert.deepEqual(committed.hits.map(hit => [hit.id, hit.kind, hit.excerpt]),
      [[interruptedRows.summaries[0].id, 'leaf', 'Orchard 0']]);
    assert.deepEqual(committed.described, ['available']);
    assert.deepEqual(committed.expanded, [sourceText.slice(0, 2)]);

    const withoutPlanner = await withSummaries(Effect.gen(function* () {
      assert.equal((yield* Runtime.FeatureRuntime).catalog[0].available, false);
      const seen = yield* observe(interrupted);
      assert.deepEqual(shape(seen), committed);
      assert.deepEqual(seen.list.lastPass, reopened.list.lastPass);
      yield* summarize(fallback, 'fallback-pass');
      assert.deepEqual(calls(), [sourceText.slice(0, 10)]);
      const rows = yield* stored(fallback);
      assert.deepEqual(rows.summaries.map(({ sources }) => sources), [[0, 1, 2, 3, 4, 5, 6, 7, 8, 9]]);
      assert.deepEqual(rows.summaries[0].statements, [{ text: 'Orchard 0', citations: [9, 8, 7, 6, 5, 4, 3, 2] }]);
      assert.equal(rows.pass.generated, 1);
      return seen;
    }), disabled);
    assert.deepEqual(shape(withoutPlanner), committed);

    // Restore the planner and resume the interrupted thread.
    await withSummaries(Effect.gen(function* () {
      assert.equal((yield* Runtime.FeatureRuntime).catalog[0].available, true);
      assert.deepEqual(shape(yield* observe(interrupted)), committed);
      assert.equal((yield* summarize(interrupted, 'resumed-pass')).hasMore, false);
      assert.deepEqual(calls(), [sourceText.slice(2, 10)]);
      const rows = yield* stored(interrupted);
      assert.deepEqual(rows.summaries[0], interruptedRows.summaries[0], 'the committed row is not rewritten');
      assert.deepEqual(rows.summaries.map(({ sources, statements }) => ({ sources, statements })),
        baseline.summaries.map(({ sources, statements }) => ({ sources, statements })));
      assert.ok(rows.summaries[0].position < rows.summaries[1].position);
      assert.equal(rows.pass.result, 'ran');
      assert.equal(rows.pass.generated, 1);
      const seen = shape(yield* observe(interrupted));
      assert.deepEqual(seen.reads.map(({ sources, statements }) => ({ sources, statements })),
        [expectedFirst, expectedSecond]);
      assert.equal(seen.reads[0].id, committed.reads[0].id);
      assert.deepEqual(seen.hits.map(hit => hit.excerpt).toSorted(), ['Orchard 0', 'Orchard 2']);
      yield* summarize(interrupted, 'settled-pass');
      assert.deepEqual(calls(), []);
    }));

    script.push('ok', 'fail');
    const afterOutage = await withSummaries(Effect.gen(function* () {
      yield* summarize(failed, 'outage-pass');
      calls();
      return yield* stored(failed);
    }));
    assert.deepEqual(afterOutage.summaries.map(({ sources }) => sources), [[0, 1]]);
    assert.equal(afterOutage.pass.generated, 1);
    assert.equal(afterOutage.pass.waitingMessages, 8);
    assert.equal(afterOutage.pass.chunkFailures.length, 1);
    await withSummaries(Effect.gen(function* () {
      assert.equal((yield* summarize(failed, 'retry-pass')).hasMore, false);
      assert.deepEqual(calls(), [sourceText.slice(2, 10)]);
      const rows = yield* stored(failed);
      assert.deepEqual(rows.summaries[0], afterOutage.summaries[0]);
      assert.deepEqual(rows.summaries.map(({ sources, statements }) => ({ sources, statements })),
        [expectedFirst, expectedSecond]);
      assert.equal(rows.pass.waitingMessages, 0);
    }));
    t.diagnostic(JSON.stringify({ baseline, interruptedRows, afterOutage }));
  });
