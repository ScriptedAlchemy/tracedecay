import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { ThreadId } from '@t3tools/contracts';
import { FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import { readThread } from '../../src/evidence.ts';
import { squadForProject, threadKey } from '../../src/projection.ts';
import { identity } from '../../src/schema.ts';
import { currentFixtureHost } from '../fixtureHost.mjs';

const marker = 'private-native-compaction-summary-fixture-only';
const runningAt = '2026-12-12T09:00:01.000Z';
const completedAt = '2026-12-12T09:00:05.000Z';
const itemId = 'compaction-z-latest';
const runId = 'compaction-lifecycle-run';
const withheld = 'The latest compaction status could not be established.';

function compactionEvent(threadId: string, status: string, time: string, id = itemId) {
  const updatedAt = DateTime.makeUnsafe(time);
  return {
    id: id + '-' + status, type: 'turn-item.updated', threadId, occurredAt: updatedAt,
    payload: {
      id, threadId, runId, nodeId: null, providerThreadId: null,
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
    const host = await currentFixtureHost(t, projectId);
    const scope = { environmentId: host.environmentId, projectId, threadId };
    const siblingId = 'without-compaction';

    const observe = Effect.fn('observeCompaction')(function* (
      expected: { status: string; updatedAt: string } | 'conflict' | 'deleted',
      provider = 'codex',
    ) {
      const deadline = performance.now() + 20_000;
      while (true) {
        const roster = yield* host.readRoster();
        const { outcome } = roster;
        if (outcome.status === 'complete') {
          const thread = outcome.threads.find(row => row.threadId === threadId);
          const squad = squadForProject(projectId, outcome.threads, outcome.truncated);
          const actor = squad.actors.find(row => row.id === threadKey(threadId));
          const matches = expected === 'deleted' ? thread === undefined
            : expected === 'conflict' ? thread?.gaps.includes(withheld)
            : thread?.compaction?.status === expected.status && thread.compaction.updatedAt === expected.updatedAt &&
              actor?.provider === provider;
          if (matches) {
            const sibling = squad.actors.find(row => row.id === threadKey(siblingId));
            assert.ok(sibling);
            assert.equal(sibling.compaction, undefined);
            assert.doesNotMatch(JSON.stringify([roster, squad]), new RegExp(marker));
            assert.equal(outcome.truncated, false);
            if (typeof expected === 'object') {
              assert.deepEqual(thread?.compaction, expected);
              assert.deepEqual(actor?.compaction, expected);
              assert.equal(squad.coverage.actors, 'complete');
            } else {
              assert.equal(thread?.compaction, undefined);
              assert.equal(actor?.compaction, undefined);
              if (expected === 'conflict') assert.equal(squad.coverage.actors, 'partial');
            }
            return outcome.revision;
          }
        }
        if (performance.now() > deadline) {
          assert.fail('Expected ' + JSON.stringify(expected) + ', observed ' + JSON.stringify(outcome));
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
      const created = host.threadCreated(scope);
      const startedAt = DateTime.makeUnsafe(runningAt);
      const run = {
        id: runId, threadId, ordinal: 1, providerInstanceId: created.payload.providerInstanceId,
        modelSelection: created.payload.modelSelection, providerThreadId: null, userMessageId: 'compaction-run-message',
        rootNodeId: null, activeAttemptId: null, status: 'running', requestedAt: startedAt, startedAt,
        completedAt: null, checkpointId: null, contextHandoffId: null,
      };
      const runUpdated = (payload: typeof run, id: string) => ({
        id, type: 'run.updated', threadId, occurredAt: startedAt, payload,
      });
      yield* sink.write({ events: [created, host.threadCreated({ projectId, threadId: siblingId }), runUpdated(run, 'initial-run')] });
      const evidenceHost = yield* host.Evidence.FeatureEvidenceHost;
      const binding = { scope, version: '3', isCurrent: Effect.succeed(true) } as const;
      const evidence = evidenceHost.bind({ ...binding, latestCompaction: true });
      assert.equal((yield* readThread(evidence, ThreadId.make(threadId))).compaction, undefined);

      // The latest item sorts beyond the first 100 IDs. The earlier IDs run backward in time.
      const history = Array.from({ length: 100 }, (_, index) =>
        compactionEvent(threadId, 'completed', new Date(Date.parse(runningAt) - index - 1).toISOString(),
          'compaction-a-' + String(index).padStart(3, '0')));
      yield* sink.write({ events: [...history, compactionEvent(threadId, 'running', runningAt)] });
      const first = yield* observe({ status: 'running', updatedAt: runningAt });
      const { revision: oldRevision } = yield* evidence.readWorkspace;
      yield* sink.write({ events: [compactionEvent(threadId, 'completed', completedAt)] });
      const second = yield* observe({ status: 'completed', updatedAt: completedAt });
      assert.ok(first > 0 && second > first);

      const stale = yield* readThread({
        ...evidence,
        readLatestCompaction: () => evidence.readLatestCompaction({ revision: oldRevision }),
      }, ThreadId.make(threadId)).pipe(Effect.flip);
      assert.ok(stale instanceof FeatureEvidenceError);
      assert.equal(stale.reason, 'stale');

      // The binding without the capability represents the older host contract. It still
      // has historical headers, which must not be used even though they contain statuses.
      const older = evidenceHost.bind(binding);
      assert.equal(older.readLatestCompaction, undefined);
      const withoutCapability = yield* readThread(older, ThreadId.make(threadId));
      assert.equal(withoutCapability.compaction, undefined);
      assert.ok(withoutCapability.gaps.includes('Compaction status is unavailable from this host.'));

      yield* sink.write({ events: [{ ...compactionEvent(threadId, 'running', runningAt), id: 'late-start' }] });

      // The native summary exists in T3 even though neither plugin result contains it.
      const projections = yield* host.Projection.ProjectionStoreV2;
      const stored = yield* projections.getTurnItem({ threadId, itemId });
      assert.equal(stored.type, 'compaction');
      assert.equal(stored.status, 'completed');
      assert.equal(DateTime.formatIso(stored.updatedAt), completedAt);
      assert.equal(stored.afterTokenCount, 4242);
      assert.equal(stored.summary, marker);

      const switchedAt = DateTime.makeUnsafe('2026-12-12T09:00:06.000Z');
      const providerInstanceId = 'new-provider';
      const modelSelection = { instanceId: providerInstanceId, model: 'default' };
      const switched = { ...created.payload, updatedAt: switchedAt, providerInstanceId, modelSelection };
      yield* sink.write({ events: [
        { id: 'provider-switch', type: 'thread.provider-switched', threadId, occurredAt: switchedAt, payload: switched },
        runUpdated({ ...run, providerInstanceId, modelSelection }, 'same-run-after-switch'),
      ] });
      const switchedRun = yield* projections.getRun(threadId, runId);
      assert.equal(switchedRun?.id, runId);
      assert.equal(switchedRun?.providerInstanceId, providerInstanceId);
      yield* observe({ status: 'completed', updatedAt: completedAt }, providerInstanceId);

      yield* sink.write({ events: [compactionEvent(threadId, 'failed', completedAt, 'conflicting-latest')] });
      yield* observe('conflict');

      for (const [id, status, updatedAt] of [
        ['failed-compaction', 'failed', '2026-12-12T09:00:07.000Z'],
        ['interrupted-compaction', 'interrupted', '2026-12-12T09:00:09.000Z'],
      ] as const) {
        yield* sink.write({ events: [compactionEvent(threadId, status, updatedAt, id)] });
        yield* observe({ status, updatedAt }, providerInstanceId);
      }

      const deletedAt = DateTime.makeUnsafe('2026-12-12T09:00:10.000Z');
      yield* sink.write({ events: [{
        id: 'thread-deleted', type: 'thread.deleted', threadId, occurredAt: deletedAt,
        payload: { ...switched, updatedAt: deletedAt, deletedAt },
      }] });
      yield* observe('deleted');
      const deleted = yield* readThread(evidence, ThreadId.make(threadId)).pipe(Effect.flip);
      assert.ok(deleted instanceof FeatureEvidenceError);
      assert.equal(deleted.reason, 'invalid-scope');
    }));
  });
