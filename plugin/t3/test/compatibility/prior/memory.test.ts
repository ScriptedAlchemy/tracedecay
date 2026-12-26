import assert from 'node:assert/strict';
import { test, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { fixtureHost as openFixture, serverImports } from '../../fixtureHost.mjs';
import type { HostLayer, LoadPrior, Program, CurationFact, OpenHost } from './hostTypes.ts';

const fixtureHost: OpenHost = openFixture;

const options = { timeout: 60000 };

async function memoryFixture(t: TestContext, projectId: string) {
  const fixture = await fixtureHost(t, projectId);
  const load: LoadPrior = serverImports().load;
  const [Knowledge, Memory, Policy, Threads, Curation, Settings, Generation] = await Promise.all([
      load('project/knowledge/ProjectKnowledge'),
      load('project/knowledge/HolographicMemory'),
      load('project/knowledge/MemoryPolicy'),
      load('orchestration-v2/ThreadSearch'),
      load('project/knowledge/MemoryCuration'),
      load('serverSettings'),
      load('textGeneration/TextGeneration'),
    ]);
  const reviewed: CurationFact[][] = [];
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
  const runWithMemory = <A>(program: Program<A>, host?: HostLayer) => fixture.run(program.pipe(Effect.provide(layer)), host);
  const save = (id: string, content: string, user = true) => Effect.gen(function* () {
    const knowledge = yield* Knowledge.ProjectKnowledge;
    return yield* knowledge.mutate({ action: 'create', commandId: 'create-' + id, projectId, factId: id,
      content, entities: ['cache', 'tenant'], tags: ['isolation'], kind: 'decision',
      sources: user ? [{ kind: 'user' }] : [] },
    user ? { kind: 'user' } : { kind: 'agent-client', sessionId: 'session', label: 'Test agent' });
  });
  return { ...fixture, ...Knowledge, ...Memory, ...Policy, ...Curation, runWithMemory, reviewed, save };
}

test('TraceDecay ranks project memory and preserves saved facts and receipts through deactivation',
  options, async t => {
    const projectId = 'memory-proof';
    const { runWithMemory, disabled, createProject, save, HolographicMemory, MemoryPolicy, ProjectKnowledge,
      resources, infrastructure, run } = await memoryFixture(t, projectId);
    assert.ok(resources.length, 'The prior host rehearsal requires a release built with --engine.');
    await run(createProject, infrastructure);
    const input = { projectId, query: 'cache tenant', now: 365 * 86_400_000 + 1000,
      candidates: Array.from({ length: 35 }, (_, i) => ({
        id: 'candidate-' + i, content: 'cache tenant ' + 'x'.repeat(3800), entities: ['tenant'], tags: [],
        updatedAt: 1000, retrievalCount: i, ftsRank: -2, trust: 0.9,
      })) };
    const score = Effect.flatMap(HolographicMemory, memory => memory.scoreCandidates(input));
    const request = { projectId, requestId: 'search', query: 'cache tenant' };
    const retry = { ...request, requestId: 'search-during-deactivation' };
    const stored = await runWithMemory(Effect.gen(function* () {
      assert.equal(yield* MemoryPolicy, null);
      yield* save('existing', 'Cache keys include tenant IDs.');
      const knowledge = yield* ProjectKnowledge;
      return yield* knowledge.readFact({ projectId, factId: 'existing' });
    }), disabled);
    assert.equal(stored.fact.content, 'Cache keys include tenant IDs.');
    assert.deepEqual(stored.history.map(entry => entry.event), ['created']);
    // Captured with TraceDecay's createReader and its native addon using this input.
    const scoreMillionths = [
      387592, 392965, 396108, 398338, 400068, 401482, 402676, 403712, 404625, 405441,
      406180, 406855, 407475, 408050, 408584, 409085, 409555, 409998, 410417, 410815,
      411193, 411553, 411898, 412228, 412544, 412848, 413141, 413423, 413695, 413958,
      414212, 414458, 414696, 414928, 415153,
    ];
    const ranked = scoreMillionths.map((value, index) => ['candidate-' + index, value]).reverse();
    const result = await runWithMemory(Effect.gen(function* () {
      assert.ok(yield* MemoryPolicy);
      const scores = yield* score;
      assert.deepEqual(scores.map(row => [row.id, row.scoreMillionths]), ranked);
      const evidence = scores[0]!;
      assert.deepEqual([evidence.rawCosine, evidence.holographic, evidence.decay, evidence.reinforcement,
        evidence.score].map(value => Math.round(value * 1_000_000)), [742105, 871053, 500000, 1071107, 415153]);
      assert.deepEqual([evidence.fts, evidence.tokenOverlap, evidence.coverage], [1, 2 / 3, 1]);
      const knowledge = yield* ProjectKnowledge;
      const result = yield* knowledge.search(request);
      assert.equal(result.facts.state, 'available');
      assert.deepEqual(result.facts.matches.map(({ fact }) => fact.id), ['existing']);
      assert.deepEqual(yield* knowledge.search(request), result);
      assert.equal((yield* knowledge.list({ projectId })).facts[0]!.retrievalCount, 1);
      return result;
    }));
    await runWithMemory(Effect.gen(function* () {
      const error = yield* score.pipe(Effect.flip);
      assert.equal(error._tag, 'HolographicMemoryError');
      assert.equal(error.reason, 'unavailable');
      const knowledge = yield* ProjectKnowledge;
      assert.deepEqual(yield* knowledge.search(request), result);
      assert.deepEqual((yield* knowledge.search(retry)).facts, { state: 'unavailable', reason: 'kernel_unavailable' });
      assert.equal((yield* knowledge.list({ projectId })).facts[0]!.retrievalCount, 1);
      const detail = yield* knowledge.readFact({ projectId, factId: 'existing' });
      assert.deepEqual(detail.fact, { ...stored.fact, retrievalCount: 1 });
      assert.deepEqual(detail.history, stored.history);
    }), disabled);
    await runWithMemory(Effect.gen(function* () {
      assert.deepEqual((yield* score).map(row => [row.id, row.scoreMillionths]), ranked);
      const knowledge = yield* ProjectKnowledge;
      const restored = yield* knowledge.search(retry);
      assert.equal(restored.facts.state, 'available');
      assert.deepEqual(restored.facts.matches.map(({ fact }) => fact.id), ['existing']);
      assert.deepEqual(yield* knowledge.search(retry), restored);
      assert.equal((yield* knowledge.list({ projectId })).facts[0]!.retrievalCount, 2);
    }));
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
      assert.deepEqual(recall.composer.records[0]!.knowledge.selections, [{ kind: 'fact', factId: 'owner', revision: 1 }]);
      const fact = yield* save('helpful', 'Cache keys include tenant namespaces.', false);
      yield* save('pending', 'Cache keys use related names.', false);
      yield* knowledge.mutate({ action: 'feedback', factId: fact.id, projectId, helpful: true,
        commandId: 'feedback', expectedRevision: fact.revision }, { kind: 'user' });
      yield* (yield* MemoryCuration).drainDue;
      assert.equal(reviewed.length, 1);
      assert.equal(reviewed[0]!.find(row => row.id === 'helpful')!.protected, true);
      assert.equal(reviewed[0]![0]!.id, 'pending');
      assert.equal(reviewed[0]![0]!.protected, false);
      assert.ok(reviewed[0]!.every(row => row.id !== 'owner' || row.protected));
      return yield* MemoryPolicy;
    }));
    let started = false;
    const closed = await Effect.runPromise(Effect.flip(policy!.duringActivation(Effect.sync(() => { started = true; }))));
    assert.equal(closed.reason, 'unavailable');
    assert.equal(started, false);
  });

test('selected curation stays reversible after disabling the remote, and explicit forgetting still scrubs',
  options, async t => {
    const projectId = 'retained-curation';
    const { runWithMemory, createProject, save, ProjectKnowledge, MemoryCuration, disabled, run, infrastructure,
      reviewed } =
      await memoryFixture(t, projectId);
    await run(createProject,infrastructure);
    await runWithMemory(Effect.gen(function* () {
      const knowledge = yield* ProjectKnowledge;
      const facts = [];
      for (const [id,content] of [['prior','Tenant isolation is by key.'],['current','Tenant isolation uses the region and key.'],
        ['task','Wait for the unit tests in this task.']] as const) {
        const { revision } = yield* save(id,content,false);
        facts.push({id,revision});
      }
      assert.deepEqual(yield* knowledge.applyCuration({projectId,facts,reviewedSources:[],decisions:[
        {action:'set_aside',factId:'task',expectedRevision:1,verdict:'task',confidence:0.95,reason:'Limited to this task.'},
        {action:'supersede',factId:'prior',expectedRevision:1,replacementFactId:'current',replacementRevision:1,
          confidence:0.97,reason:'A more recent decision applies.'},
      ]}),{changed:2,skipped:0});
      const task = yield* knowledge.readFact({projectId,factId:'task'});
      assert.equal(task.fact.status,'saved');
      assert.equal(task.history.at(-1)!.memoryAction,'curated');
      assert.equal(task.history.at(-1)!.actor.retention,'restorable');
      assert.equal(task.fact.verdict!.value,'task');
      yield* knowledge.mutate({action:'feedback',commandId:'helpful',projectId,factId:'task',expectedRevision:2,
        helpful:true},{kind:'user'});
    }));
    await runWithMemory(Effect.gen(function* () {
      const knowledge = yield* ProjectKnowledge;
      yield* (yield* MemoryCuration).drainDue;
      assert.deepEqual(reviewed, []);
      assert.equal((yield* knowledge.status({ projectId })).curation, null);
      const task = yield* knowledge.readFact({projectId,factId:'task'});
      assert.equal(task.fact.content,'Wait for the unit tests in this task.');
      assert.equal(task.history.at(-1)!.event,'feedback');
      assert.equal((yield* knowledge.readFact({projectId,factId:'prior'})).fact.supersededBy,'current');
      assert.deepEqual((yield* knowledge.list({projectId})).facts.map(f=>f.id),['current']);
      for(const [id,expectedRevision] of ([['prior',2],['task',3]] as const)) {
        const restored = yield* knowledge.mutate({action:'restore',projectId,factId:id,
          commandId:'restore-'+id,expectedRevision},{kind:'user'});
        assert.equal(restored.supersededBy,null);
        assert.equal(restored.verdict!.value,'standing');
        assert.ok(restored.content);
      }
      yield* knowledge.mutate({action:'forget',commandId:'forget-task',projectId,factId:'task',
        expectedRevision:4},{kind:'user'});
    }),disabled);
    await runWithMemory(Effect.gen(function* () {
      const knowledge = yield* ProjectKnowledge;
      yield* (yield* MemoryCuration).drainDue;
      assert.equal(reviewed.length, 1);
      assert.ok(reviewed[0]!.some(fact => fact.id === 'current' && !fact.protected));
      const task = yield* knowledge.readFact({projectId,factId:'task'});
      assert.equal(task.fact.status,'forgotten');
      assert.ok(task.history.every(row=>row.content===null && !row.reason));
      assert.equal((yield* knowledge.readFact({projectId,factId:'prior'})).fact.content,'Tenant isolation is by key.');
    }));
  });
