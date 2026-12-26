import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FeatureProjectEvidence } from '@t3tools/plugin-api/feature-evidence';
import { FeatureProjectWorker } from '@t3tools/plugin-api/feature-project-workers';
import * as DateTime from 'effect/DateTime';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import { decisionContext } from '../src/context.ts';
import { squadForProject } from '../src/projection.ts';
import { traceDecayRelease } from '../src/release.ts';
import { featurePlugin } from '../src/server.ts';
import { note, recoveryHost, turnInput } from './deliveryRecoveryFixture.mjs';
import { currentFixtureHost } from './fixtureHost.mjs';

test('the host removes off-page senders after an offline project move and restarts stale squad pages',
  { skip: !process.env.T3_ROOT, timeout: 30000 }, async t => {
    const projectId = 'receipt-project';
    const release = traceDecayRelease('https://fixture.invalid/mf-manifest.json', '/fixture/mf-manifest.json');
    const host = await currentFixtureHost(t, projectId);
    const sender = host.threadCreated({ projectId, threadId: 'z-sender' });
    const recipient = host.threadCreated({ projectId, threadId: 'a-recipient' });
    const second = host.threadCreated({ projectId, threadId: 'b-recipient' });
    // Four groups of 17 distinct senders exceed the 64 membership reads allowed per page.
    const recipients = [recipient, second, ...['c-recipient', 'd-recipient'].map(threadId =>
      host.threadCreated({ projectId, threadId }))];
    const recipientIds = recipients.map(row => row.threadId);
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
        ...recipients, sender,
        ...recipients.flatMap(({ threadId }) => Array.from({ length: 17 }, (_, i) =>
          message(threadId + i, { senderThreadId: 'private-' + threadId + i }, threadId))),
        message('local', { senderThreadId: sender.threadId }),
        message('unscoped', { senderThreadId: 'private-unknown' }),
        message('human', { createdBy: 'user', creationSource: 'web' }),
        message('remote', { linkedSender: { environmentId: 'another', threadId: sender.threadId, title: 'private title' } }),
      ] });
    }), host.infrastructure);

    async function restart(firstPage) {
      const ready = Deferred.makeUnsafe();
      const [worker, ...others] = featurePlugin.projectWorkers;
      const run = Effect.gen(function* () {
        if ((yield* FeatureProjectWorker).project.projectId !== projectId) return yield* worker.run;
        return yield* worker.run.pipe(Effect.updateService(FeatureProjectEvidence, evidence => ({
          ...evidence,
          awaitChange: cursor => Deferred.succeed(ready, undefined).pipe(Effect.andThen(evidence.awaitChange(cursor))),
        })));
      });
      const selected = host.Runtime.layerFromSelection({ format: 1, plugins: [{ enabled: true, release }] },
        async () => ({ featurePlugin: { ...featurePlugin, projectWorkers: [{ ...worker, run }, ...others] } }))
        .pipe(Layer.provideMerge(host.infrastructure));
      return host.run(Effect.gen(function* () {
        const runtime = yield* host.Runtime.FeatureRuntime;
        assert.equal(runtime.catalog[0].available, true);
        yield* host.keepReading(projectId);
        yield* Deferred.await(ready).pipe(Effect.timeout('10 seconds'));
        return yield* host.readRoster(firstPage);
      }), selected);
    }

    const before = await restart();
    assert.equal(before.outcome.status, 'complete');
    assert.equal(before.outcome.pages, 2);
    assert.deepEqual(before.outcome.threads.map(row => row.threadId), [...recipientIds, sender.threadId]);
    assert.equal(before.first.value.next.afterKey, 'thread/' + recipientIds[2]);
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
    assert.deepEqual(outcome.threads.map(row => row.threadId), recipientIds);
    assert.ok(outcome.revision > before.outcome.revision);
    assert.doesNotMatch(JSON.stringify(outcome.threads), /z-sender|private/);
  });

const contextOptions = { skip: !process.env.T3_ROOT, timeout: 30000 };

test('a restored fork needs its own human recall request even when the parent text is identical',
  contextOptions, async t => {
    const host = await recoveryHost(t);
    const original = turnInput('parent');
    const forkId = 'restored-fork';
    const fork = host.threadCreated({ ...host.scope, threadId: forkId }, {
      archivedAt: host.reader.occurredAt,
      lineage: { parentThreadId: host.scope.threadId, relationshipToParent: 'fork', rootThreadId: host.scope.threadId },
      forkedFrom: { type: 'run', threadId: host.scope.threadId, runId: original.turn.runId },
    });
    const inherited = { ...original, turn: { ...original.turn, threadId: forkId } };
    const local = turnInput('local', forkId);
    const sent = [];
    const send = context => Effect.sync(() => sent.push(context));
    await host.run(Effect.gen(function* () {
      yield* host.seed;
      yield* host.start(original.turn);
      yield* host.write([fork]);
      yield* (yield* host.ContextCoordinator).deliver(original, send, () => 'uncertain');
    }));
    await host.run(Effect.gen(function* () {
      yield* host.write([{ ...fork, id: 'restore-fork', type: 'thread.unarchived',
        payload: { ...fork.payload, archivedAt: null } }]);
      const coordinator = yield* host.ContextCoordinator;
      const denied = yield* coordinator.deliver(inherited, send, () => 'uncertain').pipe(Effect.flip);
      assert.equal(denied.reason, 'invalid-query');
      yield* host.start(local.turn);
      yield* coordinator.deliver(local, send, () => 'uncertain');
    }));
    assert.deepEqual(sent.map(context => context && JSON.parse(context.split('\n').at(-1)).note),
      [note, note]);
  });

test('a canonical scope change during collection keeps withdrawn recall off the provider prompt',
  contextOptions, async t => {
    const host = await recoveryHost(t);
    const changed = turnInput('scope-change');
    const fresh = turnInput('scope-restored');
    const archived = { ...host.reader, id: 'archive-reader', type: 'thread.archived',
      payload: { ...host.reader.payload, archivedAt: host.reader.occurredAt } };
    const collected = Deferred.makeUnsafe();
    const resume = Deferred.makeUnsafe();
    const contributor = { ...decisionContext, collect: request => decisionContext.collect(request).pipe(
      Effect.tap(items => request.messageId === changed.turn.messageId ? Effect.gen(function* () {
        assert.equal(JSON.parse(items[0].text.split('\n').at(-1)).note, note);
        yield* Deferred.succeed(collected, undefined);
        yield* Deferred.await(resume);
      }) : Effect.void),
    ) };
    const sent = [];
    const send = context => Effect.sync(() => sent.push(context));
    await host.run(Effect.gen(function* () {
      yield* host.seed;
      yield* host.start(changed.turn);
      const coordinator = yield* host.ContextCoordinator;
      const delivery = yield* coordinator.deliver(changed, send, () => 'uncertain').pipe(Effect.forkChild);
      yield* Deferred.await(collected).pipe(Effect.timeout('5 seconds'));
      yield* host.write([archived]);
      assert.equal((yield* coordinator.checkReplay(changed.turn).pipe(Effect.flip)).reason, 'stale');
      yield* Deferred.succeed(resume, undefined);
      const denied = yield* Fiber.join(delivery).pipe(Effect.flip);
      assert.equal(denied.reason, 'stale');
      yield* host.write([{ ...host.reader, id: 'restore-reader', type: 'thread.unarchived' }]);
      yield* host.start(fresh.turn);
      yield* coordinator.deliver(fresh, send, () => 'uncertain');
    }), host.select(contributor));
    assert.deepEqual(sent.map(context => context && JSON.parse(context.split('\n').at(-1)).note), [note]);
  });

test('a shrinking prompt budget withdraws a whole selected decision and records only the withheld citation',
  contextOptions, async t => {
    const host = await recoveryHost(t);
    const shrunk = turnInput('budget-shrunk');
    const fresh = turnInput('budget-restored');
    const sent = [];
    const send = context => Effect.sync(() => sent.push(context));
    await host.run(Effect.gen(function* () {
      yield* host.seed;
      const coordinator = yield* host.ContextCoordinator;
      const store = yield* host.ContextDeliveryStore;
      const history = input => store.query(host.scope, featurePlugin.pluginId, { messageId: input.turn.messageId });
      yield* host.start(shrunk.turn);
      let reads = 0;
      const budgetBytes = Effect.sync(() => ++reads === 1 ? shrunk.budgetBytes : 32);
      yield* coordinator.deliver({ ...shrunk, budgetBytes }, send, () => 'uncertain');
      assert.equal(reads, 2);
      assert.deepEqual(sent, ['']);
      const withheld = yield* history(shrunk);
      assert.ok(withheld.items.every(({ receipt }) => receipt.status === 'unsent'));
      assert.deepEqual(withheld.items.flatMap(({ receipt }) => receipt.sources.map(source => source.sourceId)),
        ['decisions/1']);
      assert.ok(!JSON.stringify(withheld).includes(note));

      yield* host.start(fresh.turn);
      yield* coordinator.deliver({ ...fresh, budgetBytes: Effect.succeed(fresh.budgetBytes) }, send, () => 'uncertain');
      assert.equal(sent.length, 2);
      assert.equal(JSON.parse(sent[1].split('\n').at(-1)).note, note);
      assert.deepEqual((yield* history(fresh)).items.map(({ receipt }) => receipt.status), ['accepted']);
    }));
  });
