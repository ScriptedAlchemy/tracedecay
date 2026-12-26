// A project event interrupts a thread's message scan but names no thread, so only a retry can finish it.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from '@rstest/core';
import { FeatureProjectEvidence } from '@t3tools/plugin-api/feature-evidence';
import { FeatureProjectWorker } from '@t3tools/plugin-api/feature-project-workers';
import * as DateTime from 'effect/DateTime';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { traceDecayRelease } from '../../src/release.ts';
import type { ThreadSummary } from '../../src/schema.ts';
import { featurePlugin } from '../../src/server.ts';
import { currentFixtureHost } from '../fixtureHost.mjs';

test.skipIf(!process.env.T3_ROOT)('a project event during the message scan leaves a quiet thread readable', { timeout: 60000 }, async t => {
  const projectId = 'delivery-scan-retry';
  const release = traceDecayRelease('https://fixture.invalid/mf-manifest.json', '/fixture/mf-manifest.json');
  const host = await currentFixtureHost(t, projectId);
  const lead = host.threadCreated({ projectId, threadId: 'lead' });
  const sender = host.threadCreated({ projectId, threadId: 'sender' });
  const now = DateTime.makeUnsafe('2026-12-01T00:00:00Z');
  const message = (index: number) => {
    const id = createHash('sha256').update('m' + index).digest('hex').slice(0, 32);
    const at = DateTime.makeUnsafe(Date.UTC(2026, 11, 1) + index * 1000);
    return { id: 'event-' + id, threadId: 'lead', type: 'message.updated', occurredAt: at,
      payload: { id, threadId: 'lead', role: 'user', createdBy: 'agent', creationSource: 'mcp', senderThreadId: 'sender',
        text: 'm' + index, attachments: [], runId: null, nodeId: null, streaming: false, createdAt: at, updatedAt: at } };
  };
  await host.run(Effect.gen(function* () {
    yield* host.createProject;
    yield* (yield* host.Sink.EventSinkV2).write({ events: [lead, sender, ...Array.from({ length: 150 }, (_, i) => message(i))] });
  }), host.infrastructure);
  const rename = () => host.run(Effect.gen(function* () {
    const iso = DateTime.formatIso(now);
    yield* (yield* host.Sink.EventSinkV2).commitProjectCommand({
      commandId: 'rename', projectId, commandType: 'project.meta.update', acceptedAt: now,
      event: { eventId: 'renamed', aggregateKind: 'project', aggregateId: projectId, commandId: 'rename',
        causationEventId: null, correlationId: null, metadata: {}, occurredAt: iso, type: 'project.meta-updated',
        payload: { projectId, title: 'Renamed', updatedAt: iso } },
    });
  }), host.infrastructure);
  let injected = false, waits = 0;
  const ready = Deferred.makeUnsafe();
  const worker = featurePlugin.projectWorkers.find(entry => entry.declaration.localId === 'project');
  assert.ok(worker);
  const run = Effect.gen(function* () {
    if ((yield* FeatureProjectWorker).project.projectId !== projectId) return yield* worker.run;
    return yield* worker.run.pipe(Effect.updateService(FeatureProjectEvidence, evidence => ({
      ...evidence,
      thread: id => evidence.thread(id).pipe(Effect.map(source => ({
        ...source,
        query: query => {
          if (id !== 'lead' || query.kind !== 'message' || !query.cursor || injected) return source.query(query);
          injected = true;
          return Effect.promise(rename).pipe(Effect.andThen(source.query(query)));
        },
      }))),
      awaitChange: cursor => Effect.sync(() => { if (++waits === 2) Deferred.doneUnsafe(ready, Effect.void); })
        .pipe(Effect.andThen(evidence.awaitChange(cursor))),
    })));
  });
  const projectWorkers = featurePlugin.projectWorkers.map(entry => entry === worker ? { ...worker, run } : entry);
  const selected = host.Runtime.layerFromSelection({ format: 1, plugins: [{ enabled: true, release }] },
    async () => ({ featurePlugin: { ...featurePlugin, projectWorkers } }))
    .pipe(Layer.provideMerge(host.infrastructure));
  const { outcome } = await host.run(Effect.gen(function* () {
    yield* host.keepReading(projectId);
    // The second wait follows the window that holds the project event.
    yield* Deferred.await(ready).pipe(Effect.timeout('20 seconds'));
    let roster;
    const end = performance.now() + 15_000;
    do {
      yield* Effect.sleep('100 millis');
      roster = yield* host.readRoster();
    } while (performance.now() < end && (roster.outcome.status !== 'complete' || /changed while/.test(JSON.stringify(roster.outcome.threads))));
    return roster;
  }), selected);
  assert.ok(injected, 'the project event landed during the scan');
  assert.equal(outcome.status, 'complete');
  const thread = outcome.threads.find((row: ThreadSummary) => row.threadId === 'lead');
  assert.ok(thread);
  assert.doesNotMatch(thread.gaps.join(' '), /changed while/, 'a quiet thread ends up complete');
  assert.equal(thread.deliveries?.at(-1)?.messageId, message(149).payload.id);
});
