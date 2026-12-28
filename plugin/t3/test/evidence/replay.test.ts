import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from '@rstest/core';
import { pathToFileURL } from 'node:url';
import * as Effect from 'effect/Effect';
import * as SecureRandom from 'effect/crypto/SecureRandom';
import type { Squad } from '../../../../dashboard/src/workspaces/agents/squad/model.ts';
import { squadForProject, threadKey } from '../../src/projection.ts';
import { fixtureHost, serverImports } from '../fixtureHost.mjs';

type DomainEvent = {
  type: string; threadId: string;
  payload: { id: string; status?: string; progress?: string; threadId?: string; role?: string; createdBy?: string;
    creationSource?: string; senderThreadId?: string; initiatorThreadId?: string };
};
type Projection = { thread: { projectId: string }; subagents: { childThreadId: string }[] };
type Replayed = { projections: Map<string, Projection>; domainEvents: DomainEvent[] };
type Fixture = { buildInput: unknown; providers: { driver: string }[] };
type ReplayTestkit = {
  findReplayFixture(name: string): Fixture;
  runReplayFixture(options: object): Effect.Effect<Replayed>;
};
type Workspaces = { materializeReplayTranscriptWorkspace(transcript: unknown, workspace: string): unknown };

async function replay(adapter: string, driver: string, fixtureName: string) {
  const { load, testkit } = serverImports();
  const { findReplayFixture, runReplayFixture }: ReplayTestkit = await testkit('ProviderReplayFixtures');
  const { materializeReplayTranscriptWorkspace }: Workspaces =
    await import(pathToFileURL(resolve(process.env.T3_ROOT ?? '', 'packages/provider-testing/src/replayTranscript.ts')).href);
  const kit = await load('orchestration-v2/Adapters/' + adapter + 'Adapter.testkit');
  const fixture = findReplayFixture(fixtureName);
  return Effect.runPromise(runReplayFixture({
    fixtureName, buildInput: fixture.buildInput, driver: fixture.providers.find(item => item.driver === driver),
    harness: kit[adapter + 'OrchestratorReplayHarness'],
    materializeWorkspace: (transcript: unknown, workspace: string) => Effect.succeed(materializeReplayTranscriptWorkspace(transcript, workspace)),
  }).pipe(Effect.provide(SecureRandom.layerWebCrypto)));
}

const adapters: [adapter: string, driver: string, fixture: string][] = [
  ['Codex', 'codex', 'subagent_v2_nested_approval'],
  ['Claude', 'claudeAgent', 'claude_background_subagent_after_root'],
  ['Cursor', 'cursor', 'subagent'],
];
for (const [adapter, driver, fixture] of adapters) {
  test.skipIf(!process.env.T3_ROOT)('emitted squad follows recorded ' + adapter + ' activity through settlement',
    { timeout: 60000 }, async t => {
      const { projections, domainEvents } = await replay(adapter, driver, fixture);
      // `scanHolds` skips updates to a message that was not a delivery. That needs T3 to keep a message's origin.
      const origins = new Map();
      for (const { payload } of domainEvents.filter(({ type }) => type === 'message.updated')) {
        const origin = JSON.stringify([payload.threadId, payload.role, payload.createdBy, payload.creationSource, payload.senderThreadId]);
        assert.equal(origins.get(payload.id) ?? origin, origin, 'T3 changed where a message came from');
        origins.set(payload.id, origin);
      }
      assert.ok(origins.size > 0);
      const delegates = new Set<string>();
      const split = domainEvents.findIndex(({ type, payload }) => {
        if (adapter === 'Codex') return type === 'runtime-request.updated' && payload.status === 'pending';
        if (type !== 'subagent.updated' || payload.status !== 'running') return false;
        delegates.add(payload.id);
        return adapter === 'Cursor' ? delegates.size === 2 : payload.progress?.includes('SUB_DONE_2') === true;
      });
      assert.ok(split > 0);
      const event = domainEvents[split];
      assert.ok(event);
      const owner = projections.get(event.threadId);
      assert.ok(owner);
      const { projectId } = owner.thread;
      const { run, infrastructure, Sink, createProject, readRoster, environmentId } = await fixtureHost(t, projectId);
      const commit = (events: DomainEvent[]) => Effect.flatMap(
        Sink.EventSinkV2 as Effect.Effect<{ write(input: { events: DomainEvent[] }): Effect.Effect<void> }>, sink => sink.write({ events }));
      await run(Effect.andThen(createProject, commit(domainEvents.slice(0, split + 1))), infrastructure);
      const observe = (after: number) => Effect.gen(function* () {
        let { outcome } = yield* readRoster();
        const deadline = performance.now() + 10000;
        while (performance.now() < deadline && (['busy', 'saved'].includes(outcome.status) ||
          (outcome.status === 'complete' && outcome.revision <= after))) {
          yield* Effect.sleep('35 millis');
          outcome = (yield* readRoster()).outcome;
        }
        assert.equal(outcome.status, 'complete');
        assert.equal(outcome.truncated, false);
        assert.ok(outcome.revision > after);
        return { revision: outcome.revision, squad: squadForProject(projectId, outcome.threads, false) };
      });
      const [active, settled]: [Squad, Squad] = await run(Effect.gen(function* () {
        const pending = yield* observe(0);
        yield* commit(domainEvents.slice(split + 1));
        const resolved = yield* observe(pending.revision);
        return [pending.squad, resolved.squad];
      }));
      if (adapter === 'Codex') {
        assert.equal(active.actors.length, 3);
        assert.equal(active.requests.length, 1);
        const [request] = active.requests;
        assert.ok(request);
        assert.deepEqual(request.owner, {
          environmentId, projectId, threadId: event.threadId, requestId: event.payload.id,
        });
        assert.equal(request.response.type, 'live');
        const child = owner.subagents[0]?.childThreadId ?? '';
        const grandchild = projections.get(child)?.subagents[0]?.childThreadId ?? '';
        const { initiatorThreadId } = event.payload;
        // T3 builds that do not record who asked still name the root's own child.
        if (initiatorThreadId !== undefined) assert.equal(initiatorThreadId, grandchild);
        assert.deepEqual(request.implicated, initiatorThreadId === undefined
          ? { actorId: threadKey(child), precision: 'ancestor' } : { actorId: threadKey(grandchild), precision: 'exact' });
        assert.ok(active.actors.some(actor => actor.id === request.implicated?.actorId));
      } else {
        const children = active.actors.filter(actor => actor.id !== threadKey(event.threadId));
        assert.equal(children.length, adapter === 'Cursor' ? 2 : 1);
        assert.equal(active.operations.filter(row => row.kind === 'subagent').length, children.length);
        assert.ok(children.every(actor => actor.status === 'running'));
        if (adapter === 'Claude')
          assert.notEqual(active.actors.find(actor => actor.id === threadKey(event.threadId))?.status, 'running');
      }
      assert.deepEqual(settled.requests, []);
      assert.deepEqual(settled.operations, []);
      assert.deepEqual(settled.actors.map(row => row.id).sort(), active.actors.map(row => row.id).sort());
      if (adapter !== 'Codex') {
        for (const actor of settled.actors.filter(actor => actor.id !== threadKey(event.threadId))) {
          assert.equal(actor.parentId, threadKey(event.threadId));
          assert.equal(actor.status, 'completed');
        }
      }
    });
}
