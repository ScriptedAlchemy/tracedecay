import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { test } from 'node:test';
import { FeatureProjectStorage, FeatureProjectStorageWriter } from '@t3tools/plugin-api/feature-project-storage';
import { FeatureProjectWorker } from '@t3tools/plugin-api/feature-project-workers';
import * as Clock from 'effect/Clock';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import { sharedRegions } from '../../../dashboard/src/workspaces/agents/squad/village/worldPlan.ts';

const sha = text => createHash('sha256').update(text).digest('hex');
const copy = value => JSON.parse(JSON.stringify(value));
const empty = () => ({ revision: 0, rows: new Map() });
let processes = 0;
/** T3's start is slow to wait for. This clock runs twenty times as fast. */
const pace = 20, began = Date.now(), fast = () => began + (Date.now() - began) * pace;
const quick = { currentTimeMillisUnsafe: fast, currentTimeMillis: Effect.sync(fast),
  currentTimeNanosUnsafe: () => BigInt(fast()) * 1_000_000n, currentTimeNanos: Effect.sync(() => BigInt(fast()) * 1_000_000n),
  sleep: duration => Effect.promise(signal => pause(Duration.toMillis(duration) / pace, undefined, { signal }).catch(() => {})) };

/** One T3 process over saved records. The land registry is loaded afresh, as a restart does. */
async function start(t, store) {
  const { keepLand, readLand } = await import('../src/land.ts?process=' + ++processes);
  const storage = { list: (_, { prefix } = {}) => Effect.sync(() => ({ revision: store.revision, complete: true,
    records: [...store.rows].filter(([key]) => key.startsWith(prefix ?? '')).sort().map(([key, value]) => ({ key, value: copy(value) })) })) };
  const writer = { commit: (_, { changes }) => Effect.sync(() => {
    for (const { key, value } of changes) store.rows.set(key, copy(value));
    return { revision: ++store.revision, replayed: false };
  }) };
  const worker = { ended: false };
  const fiber = Effect.runFork(Effect.scoped(keepLand).pipe(
    Effect.provideService(FeatureProjectWorker, { project: { environmentId: 'e', projectId: 'p' }, generation: 'g' + processes }),
    Effect.provideService(FeatureProjectStorage, storage), Effect.provideService(FeatureProjectStorageWriter, writer),
    Effect.provideService(Clock.Clock, quick), Effect.exit, Effect.tap(() => Effect.sync(() => { worker.ended = true; }))));
  const stop = () => Effect.runPromise(Fiber.interrupt(fiber));
  t.after(stop);
  await pause(20);
  const read = (member, { files = 10, more = false } = {}) => Effect.runPromise(readLand({ environmentId: 'e', projectId: 'p' }, more,
    files === null ? Effect.fail(new Error('uncounted')) : Effect.succeed({ files, ...member?.census }), member));
  return { read, stop, worker };
}
/**
 * A repository in the project, by its Git folder. `map` is the saved map that
 * names the folder, and `census` what a page of its streets says once it is read.
 */
const at = (folder, { map, linked, ...census } = {}) => ({ checkout: sha(folder), linked, saved: Effect.succeed(map), census: { map, ...census } });
const recordOf = map => 'place/' + map;

test('land stays with a map, whichever Git folder stands on it', async t => {
  const store = empty();
  let host = await start(t, store);
  await host.read();
  const land = await host.read(at('original', { map: 'M' }));
  assert.deepEqual([store.rows.get(recordOf('M')).map, store.rows.get(recordOf('M')).checkout.id], ['M', sha('original')]);
  // A new clone took the map over: after a squash, or by its files once history was restarted. No folder names it before the page is read.
  assert.deepEqual(await host.read({ ...at('clone', { map: 'M' }), saved: Effect.succeed(undefined) }), land);
  assert.equal(store.rows.get(recordOf('M')).checkout.id, sha('clone'));
  // The original comes back. The map is not its own any more, so neither is the land.
  const back = await host.read(at('original', { map: 'M2' }));
  assert.equal(sharedRegions([['clone', land], ['original', back]]).land.size, 2);
  await host.stop();
  host = await start(t, store);
  assert.deepEqual(await host.read(at('clone', { map: 'M' })), land);
  assert.deepEqual(await host.read(at('original', { map: 'M2' })), back);
});

test('a crash between saving the map and the land leaves the two together', async t => {
  const store = empty();
  let host = await start(t, store);
  await host.read();
  const land = await host.read(at('original', { map: 'M' }));
  await host.stop();
  // The clone's map was saved, but its land was not. The record still names the original's folder.
  host = await start(t, store);
  const back = await host.read(at('original', { map: 'M2' }));
  assert.deepEqual(await host.read(at('clone', { map: 'M' })), land);
  assert.equal(sharedRegions([['clone', land], ['original', back]]).land.size, 2);
});

test('a shallow clone reads along on the land of its map and changes nothing about its owner', async t => {
  const store = empty(), host = await start(t, store);
  await host.read();
  const land = await host.read(at('original', { map: 'M' })), saved = copy(store.rows.get(recordOf('M')));
  const shallow = { ...at('shallow', { map: 'M', unsure: true }), saved: Effect.succeed(undefined) };
  assert.deepEqual(await host.read(shallow), land);
  assert.deepEqual(store.rows.get(recordOf('M')), saved);
  // Land that its files need is added for whoever the map belongs to.
  assert.equal((await host.read(shallow, { more: true })).land.length, land.land.length + 1);
  assert.deepEqual(store.rows.get(recordOf('M')).checkout, saved.checkout);
  // On a map that never had land, it leaves the owner open.
  await host.read({ ...at('other', { map: 'N', unsure: true }), saved: Effect.succeed(undefined) });
  assert.deepEqual([store.rows.get(recordOf('N')).map, store.rows.get(recordOf('N')).checkout], ['N', undefined]);
});

test('a linked worktree has land beside its repository, and one without a saved map keeps its land by its folder', async t => {
  const store = empty(), host = await start(t, store);
  await host.read();
  const main = await host.read(at('main', { map: 'M' })), linked = await host.read(at('linked', { linked: true, map: 'M' }));
  // A map can be too large to save. A page that storage did not take just now says nothing about the map yet.
  await assert.rejects(host.read(at('unmapped', { later: true })), { reason: 'unavailable' });
  const unmapped = await host.read(at('unmapped'));
  assert.equal(sharedRegions([['main', main], ['linked', linked], ['unmapped', unmapped]]).land.size, 3);
  assert.deepEqual(await host.read(at('linked', { linked: true })), linked);
  assert.deepEqual(await host.read(at('unmapped', { map: 'U' })), unmapped, 'It keeps that land once its map is saved');
});

test('a record from before land followed maps still loads and joins its map', async t => {
  const store = empty();
  let host = await start(t, store);
  await host.read();
  const land = await host.read(at('api', { map: 'M' }));
  await host.stop();
  // As 47c1ac35b9 saved it: by the place in the project, with one commit.
  const { claim, coast } = store.rows.get(recordOf('M')), key = 'place/' + sha('the place');
  store.rows.delete(recordOf('M'));
  store.rows.set(key, { claim, coast, checkout: { id: sha('api'), commit: 'c'.repeat(40) }, place: sha('the place') });
  host = await start(t, store);
  assert.deepEqual(await host.read(at('api', { map: 'M' })), land);
  assert.deepEqual(store.rows.get(key), { claim, coast, checkout: { id: sha('api'), commit: 'c'.repeat(40) }, place: sha('the place'), map: 'M' });
  const stranger = await host.read(at('stranger', { map: 'S' }));
  assert.equal(sharedRegions([['api', land], ['stranger', stranger]]).land.size, 2);
});

test('saved land that this release cannot read is never replaced, and unknown fields are kept', async t => {
  const store = empty();
  let host = await start(t, store);
  const own = await host.read(), api = await host.read(at('api', { map: 'A' }));
  await host.read(at('web', { map: 'W' }));
  await host.stop();
  for (const key of ['place', recordOf('A')]) {
    const saved = store.rows.get(key);
    store.rows.set(key, { ...saved, later: 1, claim: { ...saved.claim, later: 2, land: saved.claim.land.map(run => ({ ...run, later: 3 })) } });
  }
  const newer = { ...store.rows.get(recordOf('W')), claim: { format: 2 } };
  store.rows.set(recordOf('W'), newer);
  host = await start(t, store);
  for (const [member, before] of [[undefined, own], [at('api', { map: 'A' }), api]]) {
    const grown = await host.read(member, { more: true });
    assert.deepEqual([grown.gate, grown.land.length], [before.gate, before.land.length + 1]);
    const saved = store.rows.get(member ? recordOf('A') : 'place');
    assert.deepEqual([saved.later, saved.claim.later, saved.claim.land[0].later], [1, 2, 3]);
  }
  for (const member of [at('web', { map: 'W' }), at('clone', { map: 'W' })])
    await assert.rejects(host.read(member, { more: true }), { reason: 'incompatible' });
  assert.ok((await host.read(at('other', { map: 'O' }))).land.length, 'Another repository is not held up');
  await host.stop();
  // A record that does not say whose it is may be anyone's.
  store.rows.set(recordOf('W'), { format: 2 });
  host = await start(t, store);
  await assert.rejects(host.read(at('new', { map: 'X' })), { reason: 'incompatible' });
  assert.deepEqual(await host.read(at('other', { map: 'O' })), await host.read(at('other', { map: 'O' })));
  assert.deepEqual(store.rows.get(recordOf('W')), { format: 2 });
  await host.stop();

  store.rows.set('place', { format: 2 });
  const before = copy([...store.rows]);
  host = await start(t, store);
  await assert.rejects(host.read(), { reason: 'incompatible' });
  await assert.rejects(host.read(at('new', { map: 'X' })), { reason: 'incompatible' });
  assert.deepEqual([...store.rows], before);
});

test('a repository that cannot be counted holds up no other', async t => {
  const host = await start(t, empty());
  await host.read();
  await assert.rejects(host.read(at('slow', { map: 'S' }), { files: null }), { reason: 'unavailable' });
  assert.ok((await host.read(at('next', { map: 'N' }))).land.length);
  assert.equal(host.worker.ended, false);
});
