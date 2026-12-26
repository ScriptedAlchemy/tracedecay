import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from '@rstest/core';
import { ThreadId } from '@t3tools/contracts';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import { readThread } from '../../src/evidence.ts';
import { squadForProject, threadKey } from '../../src/projection.ts';
import { identity } from '../../src/schema.ts';
import { fixtureHost } from '../fixtureHost.mjs';

const marker = 'private-native-compaction-summary-fixture-only';
const runningAt = '2026-12-12T09:00:01.000Z';
const completedAt = '2026-12-12T09:00:05.000Z';
const itemId = 'compaction-lifecycle-item';

function compactionEvent(threadId: string, status: string, time: string, id = itemId) {
  const updatedAt = DateTime.makeUnsafe(time);
  return {
    id: id + '-' + status, type: 'turn-item.updated', threadId, occurredAt: updatedAt,
    payload: {
      id, threadId, runId: 'compaction-lifecycle-run', nodeId: null, providerThreadId: null,
      providerTurnId: null, nativeItemRef: null, parentItemId: null, ordinal: 0, status, title: null,
      startedAt: DateTime.makeUnsafe(runningAt), completedAt: status === 'running' ? null : updatedAt,
      updatedAt, type: 'compaction', driver: null, summary: marker,
      ...(status === 'completed' ? { afterTokenCount: 4242 } : {}),
    },
  };
}

test.skipIf(!process.env.T3_ROOT)('the hosted roster tracks canonical compaction lifecycle without copying native summaries',
  { timeout: 60000 }, async t => {
    const projectId = 'compaction-lifecycle';
    const threadId = 'compaction-thread';
    const store = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;
    let packaged;
    if (store) {
      const { environment } = JSON.parse(await readFile(join(store, 'selection.json'), 'utf8'));
      packaged = JSON.parse(environment.T3CODE_FEATURE_PLUGINS).plugins
        .find(({ release }: { release: { pluginId: string } }) => release.pluginId === identity.pluginId)?.release;
      assert.ok(packaged);
    }
    const host = await fixtureHost(t, projectId, packaged);
    const scope = { environmentId: host.environmentId, projectId, threadId };

    const observe = Effect.fn('observeCompaction')(function* (status: string, updatedAt: string) {
      const deadline = performance.now() + 20_000;
      while (true) {
        const roster = yield* host.readRoster();
        const { outcome } = roster;
        const thread = 'threads' in outcome ? outcome.threads.find(row => row.threadId === threadId) : undefined;
        if (outcome.status === 'complete' && thread?.compaction?.status === status) {
          assert.deepEqual(thread.compaction, { status, updatedAt });
          assert.doesNotMatch(JSON.stringify(roster), new RegExp(marker));
          assert.equal(outcome.truncated, false);
          const squad = squadForProject(projectId, outcome.threads, outcome.truncated);
          assert.equal(squad.coverage.actors, 'complete');
          assert.equal(squad.coverage.requests, 'complete');
          assert.equal(squad.actors.find(actor => actor.id === threadKey(threadId))?.name, 'Fixture');
          return outcome.revision;
        }
        if (performance.now() > deadline) {
          assert.fail('Expected ' + status + ', observed ' + JSON.stringify(thread?.compaction));
        }
        yield* Effect.sleep('50 millis');
      }
    });

    await host.run(Effect.gen(function* () {
      const [active] = (yield* host.Runtime.FeatureRuntime).catalog;
      assert.ok(active?.available);
      assert.equal(active.pluginId, 'tracedecay/workspace');
      assert.equal(active.releaseId, identity.releaseId);
      yield* host.createProject;
      const sink = yield* host.Sink.EventSinkV2;
      yield* sink.write({ events: [host.threadCreated(scope)] });
      const evidenceHost = yield* host.Evidence.FeatureEvidenceHost;
      const evidence = evidenceHost.bind({ scope, version: '3', isCurrent: Effect.succeed(true) });
      assert.equal((yield* readThread(evidence, ThreadId.make(threadId))).compaction, undefined);

      yield* sink.write({ events: [compactionEvent(threadId, 'running', runningAt)] });
      const first = yield* observe('running', runningAt);
      // Update the same item and wait for the worker to publish a new roster revision.
      yield* sink.write({ events: [compactionEvent(threadId, 'completed', completedAt)] });
      const second = yield* observe('completed', completedAt);
      assert.ok(first > 0 && second > first);
      console.log('Compaction running at revision ' + first + ', completed at revision ' + second);

      yield* sink.write({ events: [{ ...compactionEvent(threadId, 'running', runningAt), id: 'late-start' }] });
      const { revision } = yield* evidence.readWorkspace;
      const page = yield* evidence.query({ kind: 'turn-item', turnItemFilter: 'compactions', revision, limit: 100 });
      assert.equal(page.completeness, 'complete');
      assert.equal(page.nextCursor, null);
      assert.deepEqual(page.items.map((row: { id: string; turnItemStatus?: string; turnItemUpdatedAt?: string }) => [row.id, row.turnItemStatus, row.turnItemUpdatedAt]),
        [[itemId, 'completed', completedAt]]);
      assert.doesNotMatch(JSON.stringify(page), new RegExp(marker));

      // The native summary exists in T3 even though neither plugin result contains it.
      const projections = yield* host.Projection.ProjectionStoreV2;
      const stored = yield* projections.getTurnItem({ threadId, itemId });
      assert.equal(stored.type, 'compaction');
      assert.equal(stored.status, 'completed');
      assert.equal(DateTime.formatIso(stored.updatedAt), completedAt);
      assert.equal(stored.afterTokenCount, 4242);
      assert.equal(stored.summary, marker);

      for (const [id, terminal, start, end] of [
        ['failed-compaction', 'failed', '2026-12-12T09:00:06.000Z', '2026-12-12T09:00:07.000Z'],
        ['interrupted-compaction', 'interrupted', '2026-12-12T09:00:08.000Z', '2026-12-12T09:00:09.000Z'],
      ] as const) {
        for (const [status, updatedAt] of [['running', start], [terminal, end]] as const) {
          yield* sink.write({ events: [compactionEvent(threadId, status, updatedAt, id)] });
          yield* observe(status, updatedAt);
        }
      }
    }));
  });
