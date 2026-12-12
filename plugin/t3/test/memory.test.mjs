import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { planMemory } from '../src/memoryPlan.ts';
import { fixtureHost, serverImports } from './fixtureHost.mjs';

test('recall keeps stable ties and suppresses restatements and weak overlap', () => {
  const base = { queryCoverage: 0.31, factCoverage: 0.1, matches: 3, longCjkMatch: false, restated: false };
  const order = planMemory({ operation: 'recall', candidates: [
    base, { ...base, matches: 2 }, { ...base, factCoverage: 1, restated: true },
    { ...base, matches: 1, longCjkMatch: true }, { ...base, queryCoverage: 0.01, factCoverage: 1 },
  ] });
  assert.deepEqual(order.filter(row => row.eligible).map(row => row.index), [0, 3]);
});

test('curation holds neighbors, missing evidence and helpful facts out of destructive model decisions', () => {
  const base = { protected: false, citedSources: 1, verifiedSources: 1, helpful: 0, unhelpful: 0, irrelevant: 0 };
  const order = planMemory({ operation: 'curation', candidates: [
    base, { ...base, protected: true }, { ...base, verifiedSources: 0 }, { ...base, helpful: 1 },
    { ...base, unhelpful: 2 },
  ] });
  assert.deepEqual(order.filter(row => row.eligible).map(row => row.index), [4, 0]);
  assert.equal(order.length, 5);
});

const options = { skip: !process.env.T3_ROOT, timeout: 60000 };

async function memoryFixture(t, projectId) {
  const fixture = await fixtureHost(t, projectId);
  const { load } = serverImports();
  const [Knowledge, Memory, Policy, Threads, Curation, Settings, Generation] = await Promise.all([
    'project/knowledge/ProjectKnowledge', 'project/knowledge/HolographicMemory',
    'project/knowledge/MemoryPolicy', 'orchestration-v2/ThreadSearch', 'project/knowledge/MemoryCuration',
    'serverSettings', 'textGeneration/TextGeneration',
  ].map(load));
  const reviewed = [];
  const layer = Curation.layerRunner.pipe(
    Layer.provideMerge(Knowledge.layer.pipe(Layer.provideMerge(Layer.merge(Memory.layer, Threads.layer)))),
    Layer.provide(Settings.layerTest({
      projectSettingsOverrides: { [projectId]: { enableMemoryCuration: true } },
    })),
    Layer.provide(Layer.mock(Generation.TextGeneration)({
      supportsOperation: () => Effect.succeed(true),
      curateProjectMemory: input => Effect.sync(() => {
        reviewed.push(input.facts);
        return { decisions: [] };
      }),
    })),
  );
  const runWithMemory = (program, host) => fixture.run(program.pipe(Effect.provide(layer)), host);
  const save = (id, content, user = true) => Effect.gen(function* () {
    const knowledge = yield* Knowledge.ProjectKnowledge;
    return yield* knowledge.mutate({ action: 'create', commandId: 'create-' + id, projectId, factId: id,
      content, entities: ['cache', 'tenant'], tags: ['isolation'], kind: 'decision',
      sources: user ? [{ kind: 'user' }] : [] },
    user ? { kind: 'user' } : { kind: 'agent-client', sessionId: 'session', label: 'Test agent' });
  });
  return { ...fixture, ...Knowledge, ...Memory, ...Policy, ...Curation, runWithMemory, reviewed, save };
}

test('selected project memory ranks stored fork facts, preserves receipts and matches the original kernel',
  options, async t => {
    const projectId = 'memory-proof';
    const { runWithMemory, disabled, createProject, save, HolographicMemory, MemoryPolicy, ProjectKnowledge,
      resources, infrastructure, run } = await memoryFixture(t, projectId);
    if (!resources.length) return t.skip('Requires the native worker.');
    await run(createProject, infrastructure);
    const input = { projectId, query: 'cache tenant', now: 365 * 86_400_000 + 1000,
      candidates: Array.from({ length: 35 }, (_, i) => ({
        id: 'candidate-' + i, content: 'cache tenant ' + 'x'.repeat(3800), entities: ['tenant'], tags: [],
        updatedAt: 1000, retrievalCount: i, ftsRank: -2, trust: 0.9,
      })) };
    const score = Effect.flatMap(HolographicMemory, memory => memory.scoreCandidates(input));
    const baseline = await runWithMemory(Effect.gen(function* () {
      assert.equal(yield* MemoryPolicy, null);
      yield* save('existing', 'Cache keys include tenant IDs.');
      return yield* score;
    }), disabled);
    const request = { projectId, requestId: 'search', query: 'cache tenant' };
    await runWithMemory(Effect.gen(function* () {
      assert.ok(yield* MemoryPolicy);
      const native = yield* score;
      assert.deepEqual(native, baseline);
      const knowledge = yield* ProjectKnowledge;
      const result = yield* knowledge.search(request);
      assert.equal(result.facts.state, 'available');
      assert.deepEqual(result.facts.matches.map(({ fact }) => fact.id), ['existing']);
      assert.deepEqual(yield* knowledge.search(request), result);
      assert.equal((yield* knowledge.list({ projectId })).facts[0].retrievalCount, 1);
    }));
    await runWithMemory(Effect.gen(function* () {
      const knowledge = yield* ProjectKnowledge;
      assert.equal((yield* knowledge.search(request)).facts.matches[0].fact.id, 'existing');
      assert.equal((yield* knowledge.list({ projectId })).facts[0].retrievalCount, 1);
    }), disabled);
  });

test('emitted planner selects canonical facts for recall and protects helpful feedback during T3 curation',
  options, async t => {
    const projectId = 'recall-proof';
    const { runWithMemory, createProject, save, ProjectKnowledge, MemoryPolicy, MemoryCuration, reviewed,
      Sink, threadCreated, run, infrastructure } = await memoryFixture(t, projectId);
    const threadId = 'destination';
    await run(Effect.gen(function* () {
      yield* createProject;
      yield* (yield* Sink.EventSinkV2).write({ events: [threadCreated({ projectId, threadId })] });
    }), infrastructure);
    const policy = await runWithMemory(Effect.gen(function* () {
      const knowledge = yield* ProjectKnowledge;
      yield* save('owner', 'Cache keys include tenant IDs.');
      const query = 'Which cache keys include tenant IDs?';
      const recall = yield* knowledge.recall({ projectId, threadId, requestId: 'recall', query,
        composer: { text: query, records: [] }, knowledgeAllowance: 48000 });
      assert.equal(recall._tag, 'Attached');
      assert.deepEqual(recall.composer.records[0].knowledge.selections, [{ kind: 'fact', factId: 'owner', revision: 1 }]);
      const fact = yield* save('helpful', 'Cache keys include tenant namespaces.', false);
      yield* save('pending', 'Cache keys use related names.', false);
      yield* knowledge.mutate({ action: 'feedback', factId: fact.id, projectId, helpful: true,
        commandId: 'feedback', expectedRevision: fact.revision }, { kind: 'user' });
      yield* (yield* MemoryCuration).drainDue;
      assert.equal(reviewed.length, 1);
      assert.equal(reviewed[0].find(row => row.id === 'helpful').protected, true);
      assert.equal(reviewed[0][0].id, 'pending');
      assert.equal(reviewed[0][0].protected, false);
      assert.ok(reviewed[0].every(row => row.id !== 'owner' || row.protected));
      return yield* MemoryPolicy;
    }));
    let started = false;
    const closed = await Effect.runPromise(Effect.flip(policy.duringActivation(Effect.sync(() => { started = true; }))));
    assert.equal(closed.reason, 'unavailable');
    assert.equal(started, false);
  });
