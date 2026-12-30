import assert from 'node:assert/strict';
import { realpath, rename, symlink, unlink } from 'node:fs/promises';
import { test } from '@rstest/core';
import { FeatureProjectStorage } from '@t3tools/plugin-api/feature-project-storage';
import * as Effect from 'effect/Effect';
import { decisionContext } from '../../src/context.ts';
import { featurePlugin } from '../../src/server.ts';
import { prompt, setupContext, sha256 } from '../contextFixture.mjs';

const options = { timeout: 60000 };
type Setup = Awaited<ReturnType<typeof setupContext>>;
type Delivery = Effect.Success<ReturnType<Setup['request']>>;

const setup = { source: featurePlugin, aliased: true };

test.skipIf(!process.env.T3_ROOT)('recall through a project alias cites only the physical checkout and owning project', options, async t => {
  const { run, save, request, scope, checkout, linked, linkedAuthor, ContextCoordinator,
    ContextDeliveryStore, Sink, createProjectAt, threadCreated } = await setupContext(t, undefined, setup);
  await run(Effect.gen(function* () {
    const foreign = { ...scope, projectId: 'foreign-project', threadId: 'foreign-thread' };
    yield* createProjectAt(foreign.projectId, checkout);
    yield* (yield* Sink.EventSinkV2).write({ events: [threadCreated(foreign)] });
    const saved = yield* save(0, 'Physical checkout decision');
    for (let revision = 1; revision <= 5; revision++)
      yield* save(revision, 'Linked checkout decision ' + revision, linked);
    const coordinator = yield* ContextCoordinator;
    const deliver = (input: Delivery) => coordinator.deliver(input, Effect.succeed, () => 'uncertain');
    const rendered = yield* deliver(yield* request('aliased'));
    assert.ok(rendered, 'the project alias should recall the physical checkout decision');
    assert.deepEqual(JSON.parse(rendered.split('\n').at(-1)), { ...saved, source: 'unavailable' });
    assert.doesNotMatch(rendered, /Linked checkout decision/);

    const linkedText = yield* deliver(yield* request('linked', prompt, {}, 'start', linkedAuthor));
    assert.match(linkedText, /Linked checkout decision/);
    assert.doesNotMatch(linkedText, /Physical checkout decision/);
    assert.equal(yield* deliver(yield* request('foreign', prompt, {}, 'start', foreign)), '');

    const receiptPage = yield* (yield* ContextDeliveryStore).query(scope, featurePlugin.pluginId, {});
    assert.equal(receiptPage.items[0].receipt.status, 'accepted');
    assert.equal(receiptPage.items[0].receipt.sources[0].sourceId, 'decisions/1');
    assert.ok(receiptPage.items[0].receipt.sources[0].sourceRevision.endsWith(':' + sha256(checkout)));
    assert.ok(!JSON.stringify(receiptPage).includes('Physical checkout decision'));
  }));
});

test.skipIf(!process.env.T3_ROOT)('recall withdraws a project alias retargeted during collection and handles a missing checkout', options, async t => {
  let retarget: (() => Promise<void>) | undefined;
  const source = {
    ...featurePlugin,
    contexts: featurePlugin.contexts.map(contributor => contributor === decisionContext ? {
      ...contributor,
      collect: (request: Parameters<typeof decisionContext.collect>[0]) => Effect.gen(function* () {
        const storage = yield* FeatureProjectStorage;
        return yield* contributor.collect(request).pipe(Effect.provideService(FeatureProjectStorage, {
          ...storage,
          list: (...args) => storage.list(...args).pipe(Effect.tap(() => Effect.promise(async () => {
            const change = retarget;
            retarget = undefined;
            await change?.();
          }))),
        }));
      }),
    } : contributor),
  };
  const retargeted = { source, aliased: true };
  const { run, save, request, scope, checkout, alias, linked, ContextCoordinator,
    ContextDeliveryStore, Evidence } = await setupContext(t, undefined, retargeted);
  await run(Effect.gen(function* () {
    yield* save(0, 'Main checkout decision');
    yield* save(1, 'Linked checkout decision', linked);
    const coordinator = yield* ContextCoordinator;
    const deliver = (input: Delivery) => coordinator.deliver(input, Effect.succeed, () => 'uncertain');
    const first = yield* request('retargeted');
    const evidence = (yield* Evidence.FeatureEvidenceHost).bind({ scope, version: '3', isCurrent: Effect.succeed(true) });
    const before = yield* evidence.readWorkspace;
    retarget = async () => {
      await symlink(linked, alias + '-next', 'junction');
      await rename(alias + '-next', alias);
    };
    assert.equal(yield* deliver(first), '');
    assert.equal(retarget, undefined, 'recall must reach the decision list during collection');
    assert.equal(yield* Effect.promise(() => realpath(alias)), linked, 'the alias must have switched checkouts');
    assert.deepEqual(yield* evidence.readWorkspace, before);

    yield* Effect.promise(() => unlink(alias));
    assert.equal(yield* deliver(yield* request('missing')), '');
    const store = yield* ContextDeliveryStore;
    assert.deepEqual((yield* store.query(scope, featurePlugin.pluginId, {})).items, []);

    yield* Effect.promise(() => symlink(checkout, alias, 'junction'));
    assert.match(yield* deliver(yield* request('restored')), /Main checkout decision/);
  }));
});
