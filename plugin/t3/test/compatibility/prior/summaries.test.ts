import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { fixtureHost as openFixture, serverImports } from '../../fixtureHost.mjs';
import type { Fault, HostLayer, LoadPrior, Program, ModelInput, OpenHost, Sink, SummaryService, Thread } from './hostTypes.ts';

const fixtureHost: OpenHost = openFixture;

test('the emitted TraceDecay planner bounds T3 summary generation by UTF-8 bytes',
  { timeout: 60000 }, async t => {
    const projectId = 'summary-project';
    const scope = { projectId, threadId: 'planned-thread' };
    const waitingScope = { projectId, threadId: 'waiting-thread' };
    const { run, createProject, threadCreated, workspaceRoot, Sink, Runtime, disabled } =
      await fixtureHost(t, projectId);
    const load: LoadPrior = serverImports().load;
    const [Summaries, Schedule, Knowledge, HolographicMemory, ThreadSearch, Settings, TextGeneration] =
      await Promise.all([
      load('project/conversationSummaries/ConversationSummaries'),
      load('project/conversationSummaries/conversationSummarySchedule'),
      load('project/knowledge/ProjectKnowledge'),
      load('project/knowledge/HolographicMemory'),
      load('orchestration-v2/ThreadSearch'),
      load('serverSettings'),
      load('textGeneration/TextGeneration'),
    ]);

    const modelSelection = {
      instanceId: 'codex', model: 'gpt-5', options: [{ id: 'reasoningEffort', value: 'medium' }],
    };
    const modelCalls: ModelInput[] = [];
    const summaryLayer = Summaries.layerRuntime.pipe(
      Layer.provideMerge(Summaries.layer),
      Layer.provide(Knowledge.layer.pipe(Layer.provide(Layer.merge(
        HolographicMemory.layer, ThreadSearch.layer,
      )))),
      Layer.provide(Settings.layerTest({
        textGenerationModelSelection: modelSelection,
        projectSettingsOverrides: { [projectId]: { enableConversationSummaries: true } },
      })),
      Layer.provide(Layer.mock(TextGeneration.TextGeneration)({
        generateConversationSummary: input => Effect.sync(() => {
          modelCalls.push(input);
          return { statements: [
            { text: `Orchard ${input.messages[0]!.text.split(' ')[0]}`,
              citations: [input.messages[0]!.ref, input.messages.at(-1)!.ref, 'M999'] },
            { text: 'Unsupported claim', citations: ['M999'] },
          ] };
        }),
      })),
    );
    const withSummaries = <A>(program: Program<A>, hostLayer?: HostLayer) => run(program.pipe(Effect.provide(summaryLayer)), hostLayer);

    const startedAt = DateTime.makeUnsafe('2026-12-01T00:00:00Z');
    const messageId = ({ threadId }: Thread, index: number) => `${threadId}-message-${index}`;
    const sourceText = Array.from({ length: 16 }, (_, index) =>
      index < 4 ? `${index} ${'界'.repeat(4998)}` : `${index} Reply detail`);
    const message = (target: Thread, index: number, editedText?: string) => {
      const { threadId } = target;
      const id = messageId(target, index);
      const user = index % 2 === 0;
      const createdAt = DateTime.add(startedAt, { minutes: index });
      const updatedAt = editedText === undefined ? createdAt : DateTime.add(startedAt, { hours: 1 });
      return {
        id: `${id}-${editedText === undefined ? 'created' : 'edited'}`,
        type: 'message.updated', threadId, providerInstanceId: 'codex', occurredAt: updatedAt,
        payload: {
          id, threadId, runId: null, nodeId: null,
          createdBy: user ? 'user' : 'agent', creationSource: user ? 'web' : 'provider',
          role: user ? 'user' : 'assistant', text: editedText ?? sourceText[index]!,
          streaming: false, attachments: [], createdAt, updatedAt,
        },
      };
    };
    const seedThread = (target: Thread, sink: Sink) => sink.write({ events: [
      threadCreated(target), ...sourceText.map((_, index) => message(target, index)),
    ] });
    const summarize = (target: Thread, runId: string) => Effect.flatMap(Schedule.ConversationSummaryRuntime,
      runtime => runtime.summarizeThread({ threadId: target.threadId, runId }));
    const search = (service: SummaryService, target: Thread) => service.search({ ...target, query: 'Orchard' });
    const generatedText = () => modelCalls.map(call => call.messages.map(source => source.text));
    const expectCalls = (expected: string[][]) => {
      assert.deepEqual(generatedText(), expected);
      for (const call of modelCalls) {
        assert.equal(call.cwd, workspaceRoot);
        assert.deepEqual(call.modelSelection, modelSelection);
      }
      modelCalls.length = 0;
    };

    const original = await withSummaries(Effect.gen(function* () {
      yield* createProject;
      yield* seedThread(scope, yield* Sink.EventSinkV2);
      assert.equal((yield* Runtime.FeatureRuntime).catalog[0]!.available, true);
      assert.equal((yield* summarize(scope, 'planned-pass')).hasMore, false);
      // The first three sources alone exceed 32,000 bytes, even before prompt framing.
      expectCalls([sourceText.slice(0, 2), sourceText.slice(2, 10)]);
      const service = yield* Summaries.ConversationSummaries;
      const list = yield* service.list(scope);
      assert.equal(list.enabled, true);
      assert.equal(list.lastPass!.result, 'ran');
      assert.equal(list.lastPass!.generated, 2);
      assert.equal(list.summaries.length, 2);
      const summaries = list.summaries.map(read => {
        assert.equal(read.state, 'available');
        return read.summary;
      });
      assert.deepEqual(summaries.map(summary => summary.sources.map(source => source.messageId)), [
        [0, 1].map(index => messageId(scope, index)),
        [2, 3, 4, 5, 6, 7, 8, 9].map(index => messageId(scope, index)),
      ]);
      assert.deepEqual(summaries[0]!.statements, [{ text: 'Orchard 0',
        citations: [messageId(scope, 0), messageId(scope, 1)] }]);
      assert.deepEqual(summaries[1]!.statements, [{ text: 'Orchard 2',
        citations: [messageId(scope, 2), messageId(scope, 9)] }]);
      return summaries[0]!;
    }));

    const handle = { ...scope, summaryId: original.id };
    const editedText = `0 ${'山'.repeat(4998)}`;
    const replacement = await withSummaries(Effect.gen(function* () {
      const service = yield* Summaries.ConversationSummaries;
      assert.deepEqual(yield* service.describe(handle), { state: 'available', summary: original });
      const hits = (yield* search(service, scope)).summaries;
      assert.equal(hits.length, 2);
      assert.ok(hits.some(hit => hit.id === original.id && hit.kind === 'leaf' && hit.sourceCount === 2));
      const page = yield* service.search({ ...scope, query: 'Orchard', limit: 1 });
      const second = yield* service.search({ ...scope, query: 'Orchard', limit: 1, cursor: page.nextCursor });
      assert.deepEqual([...page.summaries, ...second.summaries], hits);
      const partial = yield* service.expand({ ...handle, maxChars: 12 });
      assert.deepEqual([partial.nextOffset, partial.nextTextOffset], [0, 12]);
      const rest = yield* service.expand({ ...handle, offset: partial.nextOffset, textOffset: partial.nextTextOffset });
      assert.equal(partial.sources[0]!.result.text! + rest.sources[0]!.result.text!, sourceText[0]);
      const expanded = yield* service.expand(handle);
      assert.deepEqual(expanded.sources.map(source => source.ref), original.sources);
      assert.deepEqual(expanded.sources.map(source => source.result.text), sourceText.slice(0, 2));
      assert.deepEqual([expanded.nextOffset, expanded.nextTextOffset], [null, null]);
      yield* summarize(scope, 'unchanged-pass');
      expectCalls([]);

      yield* (yield* Sink.EventSinkV2).write({ events: [message(scope, 0, editedText)] });
      const stale = yield* service.describe(handle);
      assert.equal(stale.state, 'stale');
      assert.equal(stale.reason, 'changed');
      const stalePage = yield* service.expand(handle);
      assert.deepEqual(stalePage.sources[0]!.result, { state: 'unavailable', reason: 'changed' });
      assert.equal(stalePage.sources[1]!.result.text, sourceText[1]);
      assert.deepEqual((yield* search(service, scope)).summaries.map(hit => hit.id),
        hits.filter(hit => hit.id !== original.id).map(hit => hit.id));

      yield* summarize(scope, 'replacement-pass');
      expectCalls([[editedText, sourceText[1]!]]);
      const updated = (yield* search(service, scope)).summaries.find(hit => hit.excerpt === 'Orchard 0');
      assert.ok(updated);
      assert.notEqual(updated.id, original.id);
      return { ...scope, summaryId: updated.id };
    }));

    await withSummaries(Effect.gen(function* () {
      assert.equal((yield* Runtime.FeatureRuntime).catalog[0]!.available, false);
      const service = yield* Summaries.ConversationSummaries;
      const retained = yield* service.describe(replacement);
      assert.equal(retained.state, 'available');
      assert.equal(retained.summary.id, replacement.summaryId);
      const reads: Program<unknown, Fault>[] = [search(service, scope), service.expand(replacement)];
      for (const read of reads) {
        const error = yield* Effect.flip(read);
        assert.equal(error._tag, 'ConversationSummaryError');
        assert.equal(error.reason, 'unavailable');
      }

      yield* seedThread(waitingScope, yield* Sink.EventSinkV2);
      assert.equal((yield* summarize(waitingScope, 'disabled-pass')).hasMore, false);
      expectCalls([]);
      assert.deepEqual(yield* service.list(waitingScope), {
        enabled: true, lastPass: null, summaries: [], nextCursor: null,
      });
    }), disabled);

    await withSummaries(Effect.gen(function* () {
      const service = yield* Summaries.ConversationSummaries;
      const expanded = yield* service.expand(replacement);
      assert.equal(expanded.summary.state, 'available');
      assert.equal(expanded.sources[0]!.result.text, editedText);
      assert.ok((yield* search(service, scope)).summaries.some(hit => hit.id === replacement.summaryId));
      assert.equal((yield* summarize(waitingScope, 'restored-pass')).hasMore, false);
      expectCalls([sourceText.slice(0, 2), sourceText.slice(2, 10)]);
      const list = yield* service.list(waitingScope);
      assert.equal(list.lastPass!.generated, 2);
      assert.deepEqual(list.summaries.map(read => read.summary.sources.length), [2, 8]);
    }));
  });
