import assert from 'node:assert/strict';
import * as Context from 'effect/Context';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { currentFixtureHost } from './fixtureHost.mjs';

const projectId = 'ingestion';
const providers = ['codex', 'claude'];
const senderThreadId = 'sender';

function delivery({ id, text, index, provider: threadId }) {
  const at = DateTime.makeUnsafe(Date.UTC(2026, 11, 1, 0, 0, index));
  return {
    id, type: 'message.updated', threadId, occurredAt: at,
    payload: { id, threadId, text, runId: null, nodeId: null, role: 'user', attachments: [],
      senderThreadId, createdBy: 'agent', creationSource: 'mcp', streaming: false, createdAt: at, updatedAt: at },
  };
}

function watch(work, parked) {
  return (infrastructure, { FeatureProjectWorkers }) => Layer.effectContext(Effect.gen(function* () {
    const services = yield* Layer.build(infrastructure);
    const workers = Context.get(services, FeatureProjectWorkers);
    return Context.add(services, FeatureProjectWorkers, {
      ...workers,
      register: input => workers.register({
        ...input,
        evidence: { ...input.evidence, bindProject: binding => {
          const source = input.evidence.bindProject(binding);
          return {
            ...source,
            readChanges: request => source.readChanges(request).pipe(Effect.tap(page => Effect.sync(() => {
              work.pages++;
              work.changes += page.items.length;
            }))),
            awaitChange: cursor => Effect.sync(() => { work.waits++; parked(); }).pipe(Effect.andThen(source.awaitChange(cursor))),
          };
        } },
        projectStorage: { ...input.projectStorage, writer: {
          commit: (collection, request) => input.projectStorage.writer.commit(collection, request).pipe(
            Effect.tap(() => Effect.sync(() => { if (collection === 'execution') work.commits++; })),
          ),
        } },
      }),
    });
  }));
}

export async function hosted(t, { root, phase, time }, backlog, run) {
  const work = { pages: 0, changes: 0, commits: 0, waits: 0 };
  const receipts = { checks: 0, behind: 0 };
  let parked = Promise.withResolvers();
  const host = await currentFixtureHost(t, projectId, root, watch(work, () => parked.resolve(performance.now())));
  const scope = threadId => ({ projectId, environmentId: host.environmentId, threadId });
  const write = events => Effect.flatMap(host.Sink.EventSinkV2, sink => sink.write({ events }));
  await time('hosted-offline-write', () => host.run(Effect.gen(function* () {
    if (!phase) {
      yield* host.createProject;
      yield* write([
        host.threadCreated(scope(senderThreadId)),
        ...providers.map(instanceId => host.threadCreated(scope(instanceId), {
          providerInstanceId: instanceId, modelSelection: { instanceId, model: 'default' },
        })),
      ]);
    }
    yield* write(backlog.map(delivery));
  }), host.infrastructure));
  const start = performance.now();
  await host.run(Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    assert.equal(runtime.catalog[0].available, true);
    const readyMs = performance.now() - start;
    // The worker waits for a roster reader before draining the backlog.
    yield* host.keepReading(projectId);
    const evidence = yield* host.Evidence.FeatureEvidenceHost;
    const workers = yield* host.Workers.FeatureProjectWorkers;
    const execute = Effect.runPromiseWith(yield* Effect.context());
    yield* Effect.promise(() => run({
      host, execute, scope, write, work, receipts, readyMs,
      // The release declares several workers. Each may run once.
      workers: () => Math.max(0, ...Object.values(Object.groupBy(workers.statuses().filter(row =>
        row.projectId === projectId && row.status === 'running'), row => row.workerId)).map(rows => rows.length)),
      firstWait: parked.promise.then(at => at - start),
      // The roster keeps the newest receipts that fit its metadata limit.
      async validate(items, recent = items) {
        // Until the worker has caught up, T3 serves the saved threads and says so.
        let { outcome } = await execute(host.readRoster());
        for (const until = performance.now() + 10_000; ['busy', 'saved'].includes(outcome.status) && performance.now() < until;) {
          receipts.behind++;
          await new Promise(done => setTimeout(done, 25));
          ({ outcome } = await execute(host.readRoster()));
        }
        assert.equal(outcome.status, 'complete');
        assert.doesNotMatch(JSON.stringify(outcome), /IngestionMarker/);
        for (const threadId of providers) {
          const thread = outcome.threads.find(row => row.threadId === threadId);
          const expected = items.filter(item => item.provider === threadId);
          assert.equal(thread.actors[0].provider, threadId);
          const listed = thread.deliveries.map(row => row.messageId).sort();
          assert.ok(recent === items ? listed.length === expected.length : listed.length >= Math.min(expected.length, 8));
          const newest = expected.slice(-listed.length).map(item => item.id).sort();
          receipts.checks++;
          assert.deepEqual(listed, newest);
          assert.ok(thread.deliveries.every(row => row.senderThreadId === senderThreadId && row.recipientThreadId === threadId));
          const source = evidence.bind({ scope: scope(threadId), version: '3', isCurrent: Effect.succeed(true) });
          const { revision } = await execute(source.query({ kind: 'message', limit: 1 }));
          for (const { id, text } of expected.slice(-recent.length)) {
            const record = await execute(source.readRecord({ kind: 'message', id, revision, offset: 0, limit: 4000 }));
            assert.equal(JSON.parse(record.json).text, text);
          }
        }
      },
      async ingest(items) {
        parked = Promise.withResolvers();
        await execute(write(items.map(delivery)));
        await parked.promise;
      },
      query: ({ symbol, digest }) => time('hosted-query', async () => {
        const { analysis } = await execute(host.inspectImpact(scope('codex'), { path: symbol.filePath, symbol: symbol.name }));
        assert.equal(analysis.state, 'ready');
        assert.equal(analysis.digest, digest);
        assert.ok(analysis.callers.some(row => row.name === 'caller'));
      }),
    }));
  }));
}
