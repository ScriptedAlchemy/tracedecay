import assert from 'node:assert/strict';
import { test, type TestContext } from '@rstest/core';
import { pathToFileURL } from 'node:url';
import { TextGenerationError } from '@t3tools/contracts';
import * as DateTime from 'effect/DateTime';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import { traceDecayRelease } from '../../../src/release.ts';
import { featurePlugin } from '../../../src/server.ts';
import { fixtureHost as openFixture, serverImports } from '../../fixtureHost.mjs';
import type { Fault, HostLayer, LoadPrior, Program, OpenHost, Sink, SummarySource, Thread } from './hostTypes.ts';

const fixtureHost: OpenHost = openFixture;
type StoredPass = {
  result: string;
  generated: number;
  waitingMessages: number;
  chunkFailures?: unknown[];
  retries?: unknown;
};

async function sourceHost(t: TestContext, projectId: string) {
  const release = traceDecayRelease('https://fixture.invalid/mf-manifest.json', '/fixture/mf-manifest.json');
  const worker = release.projectWorkers?.[0];
  assert.ok(worker);
  const host = await fixtureHost(t, projectId, {
    ...release, projectWorkers: [{ ...worker, resources: [] }],
  });
  const selected = (enabled: boolean) => host.Runtime.layerFromSelectionWithDomains(
    { format: 1, plugins: [{ enabled, release }] }, async () => ({ featurePlugin }),
  ).pipe(Layer.provideMerge(host.infrastructure));
  const active = host.Domain.layer.pipe(Layer.provideMerge(selected(true)));
  return { ...host, disabled: selected(false), run: <A>(effect: Program<A>, services = active) => host.run(effect, services) };
}

for (const [composition, openHost] of ([['source', sourceHost], ['release', fixtureHost]] as const)) {
  test(`${composition} summaries survive interruption, planner loss and restore with citation order intact`,
  { timeout: 120000 }, async t => {
    const projectId = 'recovery-project';
    const thread = (name: string) => ({ projectId, threadId: name + '-thread' });
    const { run, createProject, threadCreated, Sink, Runtime, disabled } =
      await openHost(t, projectId);
    const { require } = serverImports();
    const load: LoadPrior = serverImports().load;
    const [Summaries, Schedule, Knowledge, HolographicMemory, ThreadSearch, Settings, TextGeneration, { SqlClient }] =
      await Promise.all([
      load('project/conversationSummaries/ConversationSummaries'),
      load('project/conversationSummaries/conversationSummarySchedule'),
      load('project/knowledge/ProjectKnowledge'),
      load('project/knowledge/HolographicMemory'),
      load('orchestration-v2/ThreadSearch'),
      load('serverSettings'),
      load('textGeneration/TextGeneration'),
      import(/* webpackIgnore: true */ pathToFileURL(require.resolve('effect/sql/SqlClient')).href) as Promise<typeof import('effect/sql/SqlClient')>,
    ]);

    const hanging = Deferred.makeUnsafe<void>();
    const script: ('ok' | 'hang' | 'fail')[] = [];
    const modelCalls: string[][] = [];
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
          if (behavior === 'hang') return Deferred.succeed(hanging, undefined).pipe(Effect.andThen(Effect.never));
          if (behavior === 'fail')
            return Effect.fail(new TextGenerationError({ operation: 'generateConversationSummary', detail: 'model outage' }));
          return Effect.succeed({ statements: [{
            text: `Orchard ${input.messages[0]!.text.split(' ')[0]}`,
            citations: [...input.messages.map(source => source.ref).reverse(), 'M999'],
          }] });
        },
      })),
    );
    const withSummaries = <A>(program: Program<A>, hostLayer?: HostLayer) => run(program.pipe(Effect.provide(summaryLayer)), hostLayer);

    const startedAt = DateTime.makeUnsafe('2026-12-01T00:00:00Z');
    const longSourceBody = '界'.repeat(4_998);
    const sourceText = Array.from({ length: 16 }, (_, index) =>
      index < 4 ? `${index} ${longSourceBody}` : `${index} Reply detail`);
    const seed = (target: Thread, sink: Sink, texts = sourceText) => sink.write({ events: [
      threadCreated(target),
      ...texts.map((text, index) => {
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
      ...texts.map((text, index) => {
        const user = index % 2 === 0;
        const at = DateTime.add(startedAt, { minutes: index });
        return {
          id: `${target.threadId}-item-event-${index}`, type: 'turn-item.updated', threadId: target.threadId,
          providerInstanceId: 'codex', occurredAt: at,
          payload: {
            id: `${target.threadId}-item-${index}`, threadId: target.threadId, runId: null, nodeId: null,
            messageId: `${target.threadId}-message-${index}`, ordinal: index, status: 'completed', text,
            providerThreadId: null, providerTurnId: null, nativeItemRef: null, parentItemId: null,
            title: null, startedAt: at, completedAt: at, updatedAt: at,
            ...(user ? { type: 'user_message', createdBy: 'user', creationSource: 'web',
              inputIntent: 'turn_start', attachments: [] } : { type: 'assistant_message', streaming: false }),
          },
        };
      }),
    ] });
    const seedThreads = (...targets: Thread[]) => withSummaries(Effect.gen(function* () {
      yield* createProject;
      for (const target of targets) yield* seed(target, yield* Sink.EventSinkV2);
    }));
    const summarize = (target: Thread, runId: string) => Effect.flatMap(Schedule.ConversationSummaryRuntime,
      runtime => runtime.summarizeThread({ threadId: target.threadId, runId }));
    const indexes = (ids: (string | undefined)[]) => ids.map(id => Number(id!.slice(id!.lastIndexOf('-') + 1)));

    const stored = (target: Thread) => Effect.gen(function* () {
      const sql = yield* SqlClient;
      const summaries = yield* sql<{ summary_id: string; project_id: string; position: string; created_at: string; payload_json: string }>`SELECT summary_id, project_id, thread_id, position, created_at, payload_json
        FROM conversation_summaries WHERE thread_id = ${target.threadId} ORDER BY position`;
      const passes = yield* sql<{ payload_json: string }>`SELECT thread_id, project_id, payload_json
        FROM conversation_summary_passes WHERE thread_id = ${target.threadId}`;
      return {
        summaries: summaries.map(row => {
          const payload: {
            id: string;
            _revision: string;
            sources: SummarySource[];
            statements: { text: string; citations: string[] }[];
          } = JSON.parse(row.payload_json);
          assert.equal(row.project_id, projectId);
          assert.equal(payload.id, row.summary_id);
          assert.match(payload._revision, /^[0-9a-f]{32}$/);
          const isRollup = payload.sources[0]!.kind === 'summary';
          return { id: row.summary_id, position: row.position, createdAt: row.created_at,
            revision: payload._revision,
            sources: isRollup ? payload.sources.map(source => source.summaryId)
              : indexes(payload.sources.map(source => source.messageId)),
            statements: payload.statements.map(({ text, citations }) => ({
              text, citations: isRollup ? citations : indexes(citations),
            })) };
        }),
        pass: passes[0] && (JSON.parse(passes[0].payload_json) as StoredPass),
      };
    });
    const pluginRecords = () => Effect.gen(function* () {
      const sql = yield* SqlClient;
      return yield* sql<{ collection_id: string; record_key: string; value_json: string }>`SELECT collection_id, record_key, value_json FROM plugin_project_records`;
    });

    const handoff = (target: Thread, count: number) => Effect.gen(function* () {
      const runtime = yield* Schedule.ConversationSummaryRuntime;
      const offered = yield* runtime.forHandoff({
        projectId, handoffs: [target],
        itemIds: new Set(Array.from({ length: count }, (_, index) => `${target.threadId}-item-${index}`)),
      });
      return offered.map(offer => ({ id: offer.id, sources: indexes(offer.coveredItemIds) }));
    });

    const observe = (target: Thread) => Effect.gen(function* () {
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
    const shape = ({ list, hits, describes, expands }: Effect.Success<ReturnType<typeof observe>>) => ({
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

    const rollup = thread('rollup');
    const base = thread('base');
    const interrupted = thread('interrupted');
    const waiting = thread('waiting');
    const failed = thread('failed');
    await seedThreads(base, interrupted, waiting, failed);

    const baseline = await withSummaries(Effect.gen(function* () {
      assert.equal((yield* Runtime.FeatureRuntime).catalog[0]!.available, true);
      assert.equal((yield* summarize(base, 'base-pass')).hasMore, false);
      assert.deepEqual(calls(), [sourceText.slice(0, 2), sourceText.slice(2, 10)]);
      const rows = yield* stored(base);
      assert.deepEqual(rows.summaries.map(({ sources, statements }) => ({ sources, statements })),
        [expectedFirst, expectedSecond]);
      assert.deepEqual(yield* handoff(base, 10), [
        { id: rows.summaries[1]!.id, sources: expectedSecond.sources },
        { id: rows.summaries[0]!.id, sources: expectedFirst.sources },
      ]);
      assert.deepEqual(yield* handoff(base, 9), [{ id: rows.summaries[0]!.id, sources: expectedFirst.sources }]);
      assert.deepEqual(rows.pass && { result: rows.pass.result, generated: rows.pass.generated,
        waitingMessages: rows.pass.waitingMessages, retries: rows.pass.retries, chunkFailures: rows.pass.chunkFailures },
      { result: 'ran', generated: 2, waitingMessages: 0, retries: undefined, chunkFailures: undefined });
      for (const record of yield* pluginRecords()) {
        assert.doesNotMatch(record.value_json, /statements|summary:/);
      }
      return rows;
    }));

    const backlog = Array.from({ length: 23 }, (_, i) => `${i} ${'界'.repeat(2400)}`);
    const lineage = await withSummaries(Effect.gen(function* () {
      yield* seed(rollup, yield* Sink.EventSinkV2, backlog);
      assert.equal((yield* summarize(rollup, 'rollup-pass')).hasMore, true);
      assert.equal((yield* summarize(rollup, 'rollup-pass')).hasMore, false);
      const generated = calls();
      assert.deepEqual(generated.slice(0, 4), [0, 4, 8, 12].map(start => backlog.slice(start, start + 4)));
      assert.deepEqual(generated.slice(4), [['- Orchard 0', '- Orchard 4', '- Orchard 8', '- Orchard 12']]);
      const service = yield* Summaries.ConversationSummaries;
      const [root, ...leaves] = (yield* service.list(rollup)).summaries.map(read => read.summary);
      assert.ok(root);
      assert.deepEqual(root.sources.map(source => source.summaryId), leaves.map(leaf => leaf.id));
      assert.deepEqual(yield* handoff(rollup, 16), [
        { id: root.id, sources: Array.from({ length: 16 }, (_, i) => i) },
      ]);
      return { root, leaves, rows: yield* stored(rollup) };
    }));
    script.push('ok', 'hang', 'ok');
    const interruptedRows = await withSummaries(Effect.gen(function* () {
      const pass = yield* Effect.forkChild(summarize(interrupted, 'interrupted-pass'));
      yield* Deferred.await(hanging).pipe(Effect.timeout('10 seconds'));
      yield* Fiber.interrupt(pass);
      assert.deepEqual(calls(), [sourceText.slice(0, 2), sourceText.slice(2, 10)]);
      return yield* stored(interrupted);
    }));
    script.length = 0;
    assert.equal(interruptedRows.pass, undefined, 'an interrupted pass records no pass row');
    assert.deepEqual(interruptedRows.summaries.map(({ sources, statements }) => ({ sources, statements })), [expectedFirst]);

    const reopened = await withSummaries(Effect.gen(function* () {
      assert.equal((yield* Runtime.FeatureRuntime).catalog[0]!.available, true);
      const seen = yield* observe(interrupted);
      assert.equal(seen.list.lastPass, null);
      assert.deepEqual(yield* stored(interrupted), interruptedRows);
      return seen;
    }));
    const committed = shape(reopened);
    assert.deepEqual(committed.reads.map(({ state, sources, statements }) => ({ state, sources, statements })),
      [{ state: 'available', ...expectedFirst }]);
    assert.deepEqual(committed.hits.map(hit => [hit.id, hit.kind, hit.excerpt]),
      [[interruptedRows.summaries[0]!.id, 'leaf', 'Orchard 0']]);
    assert.deepEqual(committed.described, ['available']);
    assert.deepEqual(committed.expanded, [sourceText.slice(0, 2)]);

    await withSummaries(Effect.gen(function* () {
      assert.equal((yield* Runtime.FeatureRuntime).catalog[0]!.available, false);
      const service = yield* Summaries.ConversationSummaries;
      const leaf = { ...interrupted, summaryId: committed.reads[0]!.id };
      const root = { ...rollup, summaryId: lineage.root.id };
      assert.deepEqual(yield* service.list(interrupted), reopened.list);
      assert.deepEqual(yield* service.describe(leaf), reopened.describes[0]);
      assert.deepEqual(yield* service.describe(root), { state: 'available', summary: lineage.root });
      const reads: Program<unknown, Fault>[] = [service.search({ ...interrupted, query: 'Orchard' }),
        service.expand(leaf), service.expand(root)];
      for (const read of reads) {
        const error = yield* Effect.flip(read);
        assert.equal(error._tag, 'ConversationSummaryError');
        assert.equal(error.reason, 'unavailable');
      }
      assert.deepEqual(yield* handoff(base, 10), []);
      assert.deepEqual(yield* handoff(rollup, 16), []);
      for (const target of [waiting, interrupted, rollup]) {
        assert.equal((yield* summarize(target, 'disabled-pass')).hasMore, false);
      }
      assert.deepEqual(calls(), []);
      assert.deepEqual(yield* stored(waiting), { summaries: [], pass: undefined });
      assert.deepEqual(yield* stored(interrupted), interruptedRows);
      assert.deepEqual(yield* stored(rollup), lineage.rows);
    }), disabled);

    await withSummaries(Effect.gen(function* () {
      assert.equal((yield* Runtime.FeatureRuntime).catalog[0]!.available, true);
      assert.deepEqual(shape(yield* observe(interrupted)), committed);
      assert.deepEqual(yield* handoff(base, 10), [
        { id: baseline.summaries[1]!.id, sources: expectedSecond.sources },
        { id: baseline.summaries[0]!.id, sources: expectedFirst.sources },
      ]);
      assert.deepEqual(yield* handoff(rollup, 16), [
        { id: lineage.root.id, sources: Array.from({ length: 16 }, (_, i) => i) },
      ]);
      const service = yield* Summaries.ConversationSummaries;
      const page = yield* service.expand({ ...rollup, summaryId: lineage.root.id });
      assert.deepEqual(page.sources.map(source => source.ref.summaryId), lineage.leaves.map(leaf => leaf.id));
      const original = [];
      for (const leaf of lineage.leaves) {
        const expanded = yield* service.expand({ ...rollup, summaryId: leaf.id });
        original.push(...expanded.sources.map(source => source.result.text));
      }
      assert.deepEqual(original, backlog.slice(0, 16));
      assert.equal((yield* summarize(rollup, 'rollup-replay')).hasMore, false);
      assert.deepEqual(calls(), []);
      assert.equal((yield* summarize(interrupted, 'resumed-pass')).hasMore, false);
      assert.deepEqual(calls(), [sourceText.slice(2, 10)]);
      const rows = yield* stored(interrupted);
      assert.deepEqual(rows.summaries[0], interruptedRows.summaries[0], 'the committed row is not rewritten');
      assert.deepEqual(rows.summaries.map(({ sources, statements }) => ({ sources, statements })),
        baseline.summaries.map(({ sources, statements }) => ({ sources, statements })));
      assert.ok(rows.summaries[0]!.position < rows.summaries[1]!.position);
      assert.equal(rows.pass!.result, 'ran');
      assert.equal(rows.pass!.generated, 1);
      const seen = shape(yield* observe(interrupted));
      assert.deepEqual(seen.reads.map(({ sources, statements }) => ({ sources, statements })),
        [expectedFirst, expectedSecond]);
      assert.equal(seen.reads[0]!.id, committed.reads[0]!.id);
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
    assert.equal(afterOutage.pass!.generated, 1);
    assert.equal(afterOutage.pass!.waitingMessages, 8);
    assert.equal(afterOutage.pass!.chunkFailures!.length, 1);
    await withSummaries(Effect.gen(function* () {
      assert.equal((yield* summarize(failed, 'retry-pass')).hasMore, false);
      assert.deepEqual(calls(), [sourceText.slice(2, 10)]);
      const rows = yield* stored(failed);
      assert.deepEqual(rows.summaries[0], afterOutage.summaries[0]);
      assert.deepEqual(rows.summaries.map(({ sources, statements }) => ({ sources, statements })),
        [expectedFirst, expectedSecond]);
      assert.equal(rows.pass!.waitingMessages, 0);
    }));
    console.info(JSON.stringify({ baseline, interruptedRows, afterOutage }));
  });
}
