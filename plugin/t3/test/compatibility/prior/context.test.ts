import assert from 'node:assert/strict';
import { test, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { identity } from '../../../src/schema.ts';
import { prompt, setupContext as setupFixture } from '../../contextFixture.mjs';
import { serverImports } from '../../fixtureHost.mjs';
import type { HostLayer, LoadPrior, Program, ContextHost, Knowledge } from './hostTypes.ts';

const setupContext: (t: TestContext) => Promise<ContextHost> = setupFixture;

test('explicit and automatic recall use only TraceDecay and resume after re-enabling it', { timeout: 60000 }, async t => {
  const { run, save, request, ContextCoordinator, ContextDeliveryStore, scope, disabled } = await setupContext(t);
  const load: LoadPrior = serverImports().load;
  const [Knowledge, Memory, Threads] = await Promise.all([
      load('project/knowledge/ProjectKnowledge'),
      load('project/knowledge/HolographicMemory'),
      load('orchestration-v2/ThreadSearch'),
    ]);
  const layer = Knowledge.layer.pipe(Layer.provide(Layer.merge(Memory.layer, Threads.layer)));
  const withKnowledge = <A>(program: Program<A>, host?: HostLayer) => run(program.pipe(Effect.provide(layer)), host);
  const { projectId, threadId } = scope;
  const factId = 'fact';
  const query = 'Where does TraceDecay recall look for src/lib.rs?';
  const automatic = (knowledge: Knowledge, text: string, requestId: string) => knowledge.recall({
    projectId, threadId, requestId, query: text, composer: { text, records: [] }, knowledgeAllowance: 48000,
  });
  const saved = await withKnowledge(Effect.gen(function* () {
    const knowledge = yield* Knowledge.ProjectKnowledge;
    yield* knowledge.mutate({
      action: 'create', projectId, commandId: 'create-fact', factId, kind: 'decision',
      content: 'TraceDecay recall reads src/lib.rs.', entities: [], tags: [], sources: [{ kind: 'user' }],
    }, { kind: 'user' });
    yield* save(0, 'File-specific decision');
    return yield* knowledge.readFact({ projectId, factId });
  }));
  await withKnowledge(Effect.gen(function* () {
    const knowledge = yield* Knowledge.ProjectKnowledge;
    const coordinator = yield* ContextCoordinator;
    assert.deepEqual(yield* automatic(knowledge, prompt, 'disabled-explicit'), {
      _tag: 'Skipped', reason: 'explicit_retrieval',
    });
    assert.deepEqual(yield* automatic(knowledge, query, 'disabled-ordinary'), {
      _tag: 'Skipped', reason: 'planner_unavailable',
    });
    const explicit = yield* request('disabled-explicit');
    assert.equal(yield* coordinator.deliver(explicit, Effect.succeed, () => 'uncertain'), '');
    const store = yield* ContextDeliveryStore;
    assert.deepEqual((yield* store.query(scope, identity.pluginId, {})).items, []);
    assert.deepEqual(yield* knowledge.readFact({ projectId, factId }), saved);
  }), disabled);
  await withKnowledge(Effect.gen(function* () {
    const knowledge = yield* Knowledge.ProjectKnowledge;
    const coordinator = yield* ContextCoordinator;
    const explicit = yield* request('explicit');
    assert.deepEqual(yield* automatic(knowledge, prompt, 'explicit'), { _tag: 'Skipped', reason: 'explicit_retrieval' });
    const text = yield* coordinator.deliver(explicit, Effect.succeed, () => 'uncertain');
    const evidence: { note: string } = JSON.parse(text.split('\n').at(-1)!);
    assert.equal(evidence.note, 'File-specific decision');
    const ordinary = yield* request('ordinary', query);
    const result = yield* automatic(knowledge, query, 'ordinary');
    assert.equal(result._tag, 'Attached');
    assert.deepEqual(result.composer.records[0]!.knowledge.selections, [{ kind: 'fact', factId, revision: 1 }]);
    assert.equal(yield* coordinator.deliver(ordinary, Effect.succeed, () => 'uncertain'), '');
    const store = yield* ContextDeliveryStore;
    assert.deepEqual((yield* store.query(scope, identity.pluginId, {})).items.map(({ receipt }) =>
      [receipt.messageId, receipt.status]), [[explicit.turn.messageId, 'accepted']]);
  }));
});
