import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { AuthOrchestrationReadScope, EnvironmentId, ProjectId } from '@t3tools/contracts';
import { test } from '@rstest/core';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Schedule from 'effect/Schedule';
import * as Schema from 'effect/Schema';
import { recallPersonMessages } from '../../src/lcm/personRecallDefinition.ts';
import { readProjectSummary, searchProjectSummaries } from '../../src/lcm/projectDefinition.ts';
import { identity } from '../../src/schema.ts';
import { currentFixtureHost, serverImports } from '../fixtureHost.mjs';
import { drainGeneration, providerLayer } from '../generationFixture.mjs';
import { messagesOf, model, offeredModel, readSettings, setSummaries, shown, type ScriptRequest } from '../projectSummaryFixture.mjs';
import { exchange } from '../summaryExchange.mjs';

const original = 'Allow breakin changes. Nobody uses any plugin stuff yet. We can just update t3code plugins ourselves as needed';
const wording = 'breaking changes plugins nobody uses';
const projectId = ProjectId.make('person-recall');
const parent = 'parent';
const child = 'thread:delegated-task:fixture';
type NativeHit = { readonly threadId: string; readonly itemId: string; readonly relatedBy?: string };

test.skipIf(!process.env.T3_ROOT)('the emitted plugin recalls a phone steer and preserves native summary citation behavior',
  { timeout: 60_000 }, async t => {
    const host = await currentFixtureHost(t, projectId);
    const { load } = serverImports();
    const native = await load('orchestration-v2/ThreadSearch');
    const { bindThreadSearch } = await load('plugins/ThreadSearchEvidence');
    let requests = 0;
    const providers = await providerLayer(host.infrastructure, model, (request: ScriptRequest) => {
      requests++;
      const source = messagesOf(request).find(message => shown(message) === original);
      assert.ok(source, 'the summary prompt must include the actual phone steer');
      return request.beforeDispatch.pipe(Effect.as({ statements: [{
        text: 'Allow breaking changes: nobody uses these plugins.', sources: [source.number],
      }] }));
    });
    const drain = await drainGeneration(Layer.empty);
    await host.run(Effect.gen(function* () {
      yield* host.createProject;
      const { write } = yield* host.Sink.EventSinkV2;
      const scope = { environmentId: EnvironmentId.make(host.environmentId), projectId };
      yield* write({ events: [host.threadCreated({ ...scope, threadId: parent }), host.threadCreated({ ...scope, threadId: child }, {
        createdBy: 'agent', creationSource: 'mcp', lineage: { parentThreadId: parent, relationshipToParent: 'subagent', rootThreadId: parent },
      })] });
      const runtime = yield* host.Runtime.FeatureRuntime;
      const viewer = { sessionId: 'viewer', scopes: [AuthOrchestrationReadScope] };
      const tool = runtime.tools.find((row: { declaration: { localId: string } }) => row.declaration.localId === recallPersonMessages.localId);
      assert.ok(tool);
      let id = 0;
      const recall = (input: typeof recallPersonMessages.input.Type) => Effect.map(runtime.invokeTool({
        name: tool.name, ...scope, requestId: 'recall-' + ++id, input,
      }, viewer), ({ value }: { value: unknown }) => Schema.decodeUnknownSync(recallPersonMessages.output)(value));
      const invoke = <A>(localId: string, version: string, input: object, decode: (value: unknown) => A) => Effect.map(runtime.invoke({
        ...identity, generation: runtime.catalog[0].generation, ...scope, scope: { ...scope, threadId: parent },
        operationId: localId, operationVersion: version, requestId: 'summary-read-' + ++id, input,
      }, viewer), ({ value }: { value: unknown }) => decode(value));
      const summaries = () => invoke(searchProjectSummaries.localId, searchProjectSummaries.version, {}, Schema.decodeUnknownSync(searchProjectSummaries.output));
      const nativeSearch = () => native.ThreadSearch.pipe(Effect.flatMap((search: { search: (input: object, evidence: unknown) => Effect.Effect<{
        matches: readonly NativeHit[],
      }> }) => search.search({ projectId, query: wording, limit: 10 }, bindThreadSearch(runtime, scope.environmentId, viewer.sessionId))),
      Effect.provide(native.layer));
      const findAll = Effect.fnUntraced(function* (query: string, limit?: number) {
        const hits = [];
        let cursor: typeof recallPersonMessages.input.Type.cursor;
        for (let page = 0; page < 12; page++) {
          const result: typeof recallPersonMessages.output.Type = yield* recall({ query, ...(limit && { limit }), ...(cursor && { cursor }) });
          assert.ok(result.state === 'ready', JSON.stringify(result));
          assert.equal(result.skipped, 0);
          hits.push(...result.matches);
          if (!result.next) return hits;
          cursor = result.next;
        }
        return assert.fail('the cursor failed to finish');
      });
      const addMessage = (turn: ReturnType<typeof exchange>, suffix: string, text: string, createdBy: string, creationSource: string, ordinal: number) => {
        const messageId = `${turn.started.runId}-${suffix}`;
        const itemId = `timeline-${messageId}`;
        const { threadId, runId } = turn.started;
        const occurredAt = DateTime.makeUnsafe(DateTime.toEpochMillis(turn.started.occurredAt) + ordinal * 100);
        const provenance = { createdBy, creationSource, ...(createdBy === 'agent' && { senderThreadId: parent }) };
        const base = { threadId, runId, nodeId: null, text, updatedAt: occurredAt };
        const events = [
          { id: messageId, type: 'message.updated', threadId, runId, occurredAt, payload: {
            ...base, ...provenance, id: messageId, role: 'user', attachments: [], streaming: false, createdAt: occurredAt,
          } },
          { id: itemId, type: 'turn-item.updated', threadId, runId, occurredAt, payload: {
            ...base, ...provenance, id: itemId, messageId, type: 'user_message', attachments: [], inputIntent: 'steer', status: 'completed',
            parentItemId: null, providerThreadId: null, providerTurnId: null, nativeItemRef: null, ordinal, title: null,
            startedAt: occurredAt, completedAt: occurredAt,
          } },
        ];
        return { itemId, events };
      };
      const turn = (ordinal: number) => Effect.map(DateTime.now, now => exchange(child, ordinal, now,
        { runId: 'child-run-' + ordinal, input: { text: 'Review the interface.', createdBy: 'agent', creationSource: 'mcp', senderThreadId: parent },
          replies: [{ text: 'I will update the interface.' }] }));
      const first = yield* turn(1);
      yield* write({ events: [first.started, ...first.terminal.slice(0, 2)] });
      const phone = addMessage(first, 'phone', original, 'user', 'mobile', 2);
      const agent = addMessage(first, 'agent', 'Nobody uses plugins. Allow breaking changes.', 'agent', 'mcp', 3);
      const web = addMessage(first, 'web', 'Breaking changes should be noted.', 'user', 'web', 4);
      const absent = yield* summaries();
      assert.ok(absent.state === 'ready');
      assert.deepEqual(absent.generation, { state: 'off' });
      const settings = yield* readSettings(host, projectId);
      assert.ok(settings.state === 'ready');
      assert.equal(settings.settings, null);
      yield* write({ events: [...phone.events, ...agent.events, ...web.events] });
      // The project worker registers asynchronously when the new project is committed.
      yield* recall({ query: 'breaking' }).pipe(Effect.repeat({ while: result => result.state === 'unavailable',
        times: 40, schedule: Schedule.spaced('50 millis') }));
      for (const query of [wording, 'breaking', 'tolerate break change']) {
        const hits = yield* findAll(query, 1);
        const byId = hits.find(hit => hit.itemId === phone.itemId);
        assert.ok(byId, query);
        assert.equal(byId.text, original);
        assert.equal(byId.threadId, child);
        assert.match(byId.link, /t3-thread:\/\/v2\/fixture-environment\/thread:delegated-task:fixture/u);
        assert.ok(!hits.some(hit => hit.itemId === agent.itemId));
        // One pass in message order: the other word form is not held back behind every exact match in the project.
        assert.deepEqual(hits.map(hit => [hit.itemId, hit.match]), query === 'breaking'
          ? [[phone.itemId, 'related'], [web.itemId, 'literal']]
          : [[phone.itemId, 'related']]);
      }
      assert.equal(requests, 0);

      yield* setSummaries(host, projectId, { enabled: true, modelSelection: yield* offeredModel(host, projectId) });
      // No native literal hit in this sibling: test the plugin contribution apart from one-hit-per-thread suppression.
      const later = 'thread:delegated-task:later';
      yield* write({ events: [host.threadCreated({ ...scope, threadId: later }, {
        createdBy: 'agent', creationSource: 'mcp', lineage: { parentThreadId: parent, relationshipToParent: 'subagent', rootThreadId: parent },
      })] });
      const second = exchange(later, 1, yield* DateTime.now, { runId: 'later-run',
        input: { text: 'Review the interface.', createdBy: 'agent', creationSource: 'mcp', senderThreadId: parent },
        replies: [{ text: 'I will update the interface.' }] });
      const steered = addMessage(second, 'phone', original, 'user', 'mobile', 2);
      const terminal = second.terminal.map(event => event.payload.type === 'assistant_message'
        ? { ...event, payload: { ...event.payload, ordinal: 3 } } : event);
      yield* write({ events: [second.started, ...terminal.slice(0, 2), ...steered.events] });
      yield* drain;
      assert.ok(!(yield* nativeSearch()).matches.some((hit: NativeHit) => hit.itemId === steered.itemId));
      assert.equal(requests, 0, 'an unfinished turn never dispatches a summary');
      const ended = performance.now();
      yield* write({ events: terminal.slice(2) });
      assert.equal(yield* drain, 2, 'prepare and generate after finalization');
      assert.equal(requests, 1);
      const saved = yield* summaries();
      assert.ok(saved.state === 'ready');
      assert.equal(saved.summaries.length, 1);
      const expansion = yield* invoke(readProjectSummary.localId, readProjectSummary.version, { id: saved.summaries[0]!.id, source: 2 },
        Schema.decodeUnknownSync(readProjectSummary.output));
      assert.ok(expansion.state === 'ready');
      assert.ok(expansion.statements[0]?.sources.includes(2));
      assert.ok(expansion.originals.some(({ text }) => text === original));
      const contribution = yield* bindThreadSearch(runtime, scope.environmentId, viewer.sessionId)(projectId, wording, 5);
      assert.ok(contribution.hits.some((hit: { messageId: string }) => hit.messageId === `${second.started.runId}-phone`), JSON.stringify(contribution.hits));
      console.log(`Scripted provider: completion to verified child citation: ${Math.round(performance.now() - ended)} ms`);
      const rejected = yield* nativeSearch();
      assert.ok(!rejected.matches.some((hit: NativeHit) => hit.itemId === steered.itemId), 'native related search excludes subagent lineage');
      const top = exchange(parent, 1, yield* DateTime.now, { runId: 'top-run', input: { text: original } });
      yield* write({ events: [top.started, ...top.terminal] });
      assert.equal(yield* drain, 2);
      assert.equal(requests, 2);
      const { matches } = yield* nativeSearch();
      assert.ok(matches.some((hit: NativeHit) => hit.itemId === 'top-run-user-item' && hit.relatedBy === identity.pluginId), JSON.stringify(matches));
      assert.ok(!matches.some((hit: NativeHit) => hit.itemId === steered.itemId));
    }), host.selected.pipe(Layer.provideMerge(providers)));
  });
