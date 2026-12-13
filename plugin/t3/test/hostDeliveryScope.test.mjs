import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FeatureProjectEvidence } from '@t3tools/plugin-api/feature-evidence';
import { FeatureProjectWorker } from '@t3tools/plugin-api/feature-project-workers';
import * as DateTime from 'effect/DateTime';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { squadForProject } from '../src/projection.ts';
import { traceDecayRelease } from '../src/release.ts';
import { featurePlugin } from '../src/server.ts';
import { fixtureHost, serverImports } from './fixtureHost.mjs';

test('the host removes off-page senders after an offline project move and restarts stale squad pages',
  { skip: !process.env.T3_ROOT, timeout: 30000 }, async t => {
    const projectId = 'receipt-project';
    const release = traceDecayRelease('https://fixture.invalid/mf-manifest.json', '/fixture/mf-manifest.json');
    const host = await fixtureHost(t, projectId, { ...release, projectWorkers: [{ ...release.projectWorkers[0], resources: [] }] });
    const { ArtifactStore } = await serverImports().load('plugins/ArtifactStore');
    const artifacts = Layer.mock(ArtifactStore)({ nodeEntry: () => Effect.succeed(release.artifacts.node.entry) });
    const sender = host.threadCreated({ projectId, threadId: 'z-sender' });
    const recipient = host.threadCreated({ projectId, threadId: 'a-recipient' });
    const second = host.threadCreated({ projectId, threadId: 'b-recipient' });
    const now = DateTime.makeUnsafe('2026-12-01T00:00:00Z');
    const message = (id, fields, threadId = recipient.threadId) => ({
      id: 'event-' + id, threadId, type: 'message.updated', occurredAt: now,
      payload: { id, threadId, role: 'user', createdBy: 'agent', creationSource: 'mcp',
        text: 'private body from z-sender', attachments: [], runId: null, nodeId: null,
        streaming: false, createdAt: now, updatedAt: now, ...fields },
    });
    await host.run(Effect.gen(function* () {
      yield* host.createProject;
      yield* (yield* host.Sink.EventSinkV2).write({ events: [
        recipient, second, sender,
        ...[recipient, second].flatMap(({ threadId }) => Array.from({ length: 17 }, (_, i) =>
          message(threadId + i, { senderThreadId: 'private-' + threadId + i }, threadId))),
        message('local', { senderThreadId: sender.threadId }),
        message('unscoped', { senderThreadId: 'private-unknown' }),
        message('human', { createdBy: 'user', creationSource: 'web' }),
        message('remote', { linkedSender: { environmentId: 'another', threadId: sender.threadId, title: 'private title' } }),
      ] });
    }), host.infrastructure);

    async function restart(firstPage) {
      const ready = Deferred.makeUnsafe();
      const [worker] = featurePlugin.projectWorkers;
      const run = Effect.gen(function* () {
        if ((yield* FeatureProjectWorker).project.projectId !== projectId) return yield* worker.run;
        return yield* worker.run.pipe(Effect.updateService(FeatureProjectEvidence, evidence => ({
          ...evidence,
          awaitChange: cursor => Deferred.succeed(ready, undefined).pipe(Effect.andThen(evidence.awaitChange(cursor))),
        })));
      });
      const selected = host.Runtime.layerFromSelectionWithDomains({ format: 1, plugins: [{ enabled: true, release }] },
        async () => ({ featurePlugin: { ...featurePlugin, projectWorkers: [{ ...worker, run }] } }))
        .pipe(Layer.provideMerge(host.infrastructure), Layer.provide(artifacts));
      return host.run(Effect.gen(function* () {
        const runtime = yield* host.Runtime.FeatureRuntime;
        assert.equal(runtime.catalog[0].available, true);
        yield* Deferred.await(ready).pipe(Effect.timeout('10 seconds'));
        return yield* host.readRoster(firstPage);
      }), host.Domain.layer.pipe(Layer.provideMerge(selected)));
    }

    const before = await restart();
    assert.equal(before.outcome.status, 'complete');
    assert.equal(before.outcome.pages, 2);
    assert.deepEqual(before.outcome.threads.map(row => row.threadId), [recipient.threadId, second.threadId, sender.threadId]);
    assert.equal(before.first.value.next.afterKey, 'thread/' + recipient.threadId);
    assert.equal(before.first.value.threads.some(row => row.threadId === sender.threadId), false);
    const expected = [{ messageId: 'local', senderThreadId: sender.threadId,
      recipientThreadId: recipient.threadId, at: DateTime.formatIso(now) }];
    assert.deepEqual(before.first.value.threads[0].deliveries, expected);
    assert.deepEqual(squadForProject(projectId, before.outcome.threads, false).deliveries, expected);
    assert.doesNotMatch(JSON.stringify(before), /private|unscoped|remote|human/);
    assert.match(before.first.value.threads[0].gaps.join(' '), /Message receipts outside the project/);

    await host.run(Effect.gen(function* () {
      yield* host.createProjectAt('second', host.workspaceRoot + '/elsewhere');
      yield* (yield* host.Sink.EventSinkV2).write({ events: [{
        ...sender, id: 'move', type: 'thread.metadata-updated', payload: { ...sender.payload, projectId: 'second' },
      }] });
    }), host.infrastructure);
    const { outcome } = await restart(before.first);
    assert.equal(outcome.status, 'complete');
    assert.equal(outcome.attempts, 2);
    assert.deepEqual(outcome.threads.map(row => row.threadId), [recipient.threadId, second.threadId]);
    assert.ok(outcome.revision > before.outcome.revision);
    assert.doesNotMatch(JSON.stringify(outcome.threads), /z-sender|private/);
  });
