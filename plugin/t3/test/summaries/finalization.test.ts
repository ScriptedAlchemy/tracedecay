import assert from 'node:assert/strict';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Schema from 'effect/Schema';
import { readProjectSummary } from '../../src/lcm/projectDefinition.ts';
import { currentFixtureHost } from '../fixtureHost.mjs';
import { drainGeneration, providerLayer } from '../generationFixture.mjs';
import { installedTest } from '../installedRestart.mjs';
import { model, offeredModel, scripted, setSummaries, type ScriptRequest } from '../projectSummaryFixture.mjs';
import { reviewFixture } from '../reviewFixture.mjs';
import { answer, exchange, question } from '../summaryExchange.mjs';

const test = installedTest(import.meta.filename);

// The other summary tests load the plugin's source. This one runs the emitted remote, or the installed release.
test('the emitted remote summarizes a finished turn once and serves it after a host restart',
  { skip: !process.env.T3_ROOT, timeout: 60_000, phases: 2 }, async (t, { root, phase, previous }) => {
    const projectId = 'summary-emitted';
    const host = await currentFixtureHost(t, projectId, root);
    const scope = { environmentId: host.environmentId, projectId, threadId: 'author' };
    const { client } = reviewFixture(host, scope);
    let requests = 0;
    const providers = await providerLayer(host.infrastructure, model, (request: ScriptRequest) => { requests++; return scripted('We keep decisions in a store.')(request); });
    const drain = await drainGeneration(Layer.empty);
    return host.run(Effect.gen(function* () {
      const { read } = yield* client;
      const expand = (id: string) => Effect.map(read('project-summary', { id, source: 1 }),
        Schema.decodeUnknownSync(readProjectSummary.output));
      const { write } = yield* host.Sink.EventSinkV2;
      if (phase === 1) {
        const prior = Schema.decodeUnknownSync(Schema.Struct({
          at: Schema.String, saved: Schema.Struct({ id: Schema.String }), expanded: readProjectSummary.output,
        }))(previous);
        const { duplicate, edited } = exchange(scope.threadId, 1, DateTime.makeUnsafe(prior.at));
        assert.deepEqual(yield* expand(prior.saved.id), prior.expanded);
        yield* write({ events: [duplicate] });
        yield* drain;
        assert.equal(requests, 0, 'a repeated completion is not paid for again');
        yield* write({ events: [edited] });
        assert.deepEqual(yield* expand(prior.saved.id), { state: 'source-changed' });
        return;
      }
      yield* host.createProject;
      yield* write({ events: [host.threadCreated(scope)] });
      yield* setSummaries(host, projectId, { enabled: true, modelSelection: yield* offeredModel(host, projectId) });
      const at = yield* DateTime.now;
      const turn = exchange(scope.threadId, 1, at);
      yield* write({ events: [turn.started] });
      yield* write({ events: turn.terminal });
      assert.equal(yield* drain, 2, 'one task chooses the messages and one sends the request');
      assert.equal(requests, 1);
      const { summaries: [saved] } = yield* read('project-summaries', { query: 'decisions' });
      const expanded = yield* expand(saved.id);
      assert.ok(expanded.state === 'ready');
      assert.deepEqual(expanded.originals.map(({ text }) => text), [question, answer]);
      return { at: DateTime.formatIso(at), saved, expanded };
    }), host.Domain.layer.pipe(Layer.provideMerge(host.selected), Layer.provideMerge(providers)));
  });
