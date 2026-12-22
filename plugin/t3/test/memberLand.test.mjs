import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { test } from 'node:test';
import { FeatureProjectStorage, FeatureProjectStorageWriter } from '@t3tools/plugin-api/feature-project-storage';
import { FeatureProjectWorker } from '@t3tools/plugin-api/feature-project-workers';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import { sharedRegions } from '../../../dashboard/src/workspaces/agents/squad/village/worldPlan.ts';

const sha = text => createHash('sha256').update(text).digest('hex');
const commit = name => sha(name).slice(0, 40);
const copy = value => JSON.parse(JSON.stringify(value));
const empty = () => ({ revision: 0, rows: new Map() });
let processes = 0;

/** One T3 process over saved records. The land registry is loaded afresh, as a restart does. */
async function start(t, store) {
  const { keepLand, readLand } = await import('../src/land.ts?process=' + ++processes);
  const storage = { list: (_, { prefix }) => Effect.sync(() => ({ revision: store.revision, complete: true,
    records: [...store.rows].filter(([key]) => key.startsWith(prefix)).sort().map(([key, value]) => ({ key, value: copy(value) })) })) };
  const writer = { commit: (_, { changes }) => Effect.sync(() => {
    for (const { key, value } of changes) store.rows.set(key, copy(value));
    return { revision: ++store.revision, replayed: false };
  }) };
  const worker = { ended: false };
  const fiber = Effect.runFork(Effect.scoped(keepLand).pipe(
    Effect.provideService(FeatureProjectWorker, { project: { environmentId: 'e', projectId: 'p' }, generation: 'g' + processes }),
    Effect.provideService(FeatureProjectStorage, storage), Effect.provideService(FeatureProjectStorageWriter, writer),
    Effect.exit, Effect.tap(() => Effect.sync(() => { worker.ended = true; }))));
  const stop = () => Effect.runPromise(Fiber.interrupt(fiber));
  t.after(stop);
  await pause(20);
  const read = (member, { files = 10, more = false } = {}) => Effect.runPromise(readLand({ environmentId: 'e', projectId: 'p' }, more,
    files === null ? Effect.fail(new Error('uncounted')) : Effect.succeed(files), member));
  return { read, stop, worker };
}
/** A repository at a path. `history` holds the commits it can show. `present` names the others in the project, or is null when nobody can tell. */
const at = (path, folder, head = folder, history = [head], present = []) => ({ key: sha(path), checkout: { id: sha(folder), commit: commit(head) },
  replaces: original => !history.map(commit).includes(original.commit) ? Effect.succeed(false)
    : present ? Effect.succeed(!present.map(sha).includes(original.id)) : Effect.fail(Object.assign(new Error('slow'), { reason: 'unavailable' })) });
const recordOf = path => 'place/' + sha(path);

test('land follows a repository out of its place and back, and to another place, across restarts', async t => {
  const store = empty();
  let host = await start(t, store);
  await host.read();
  const first = await host.read(at('api', 'first'));
  const restart = async () => { await host.stop(); host = await start(t, store); };

  const stranger = await host.read(at('api', 'stranger'));
  assert.equal(sharedRegions([['first', first], ['stranger', stranger]]).land.size, 2);
  await restart();
  assert.deepEqual(await host.read(at('api', 'first')), first, 'The first repository returns to its land');
  assert.deepEqual(await host.read(at('api', 'stranger')), stranger, 'So does the other one');
  // A new clone of the first repository finds its record past the stranger's.
  assert.deepEqual(await host.read(at('api', 'clone', 'later', ['first', 'later'])), first);

  assert.deepEqual(await host.read(at('moved/api', 'clone', 'later')), first, 'A move inside the project keeps the land');
  await restart();
  assert.deepEqual(await host.read(at('moved/api', 'clone', 'later')), first);
  // A copy left at the old place is a second repository. Two of them never share land.
  const left = await host.read(at('api', 'left', 'later', ['first', 'later']));
  assert.equal(sharedRegions([['moved', first], ['stranger', stranger], ['left', left]]).land.size, 3);
  assert.deepEqual(await host.read(at('moved/api', 'clone', 'later')), first);
});

test('a copy never takes the land of an original that is still in the project, whichever is read first', async t => {
  const store = empty();
  let host = await start(t, store);
  await host.read();
  const land = await host.read(at('p', 'original', 'one'));
  // The original moves to q. Before anyone looks at q, a copy of it is read at p.
  const copyOf = present => at('p', 'copy', 'one', ['one'], present);
  await assert.rejects(host.read(copyOf(null)), { reason: 'unavailable' });
  assert.equal(store.rows.size, 2, 'Nothing is settled while nobody can tell');
  const second = await host.read(copyOf(['original']));
  assert.equal(sharedRegions([['original', land], ['copy', second]]).land.size, 2);
  await host.stop();
  host = await start(t, store);
  assert.deepEqual(await host.read(at('q', 'original', 'one')), land);
  assert.deepEqual(await host.read(copyOf([])), second, 'It keeps the land it has');
  // Once the original is certainly gone, a new copy at its place stands in for it.
  assert.deepEqual(await host.read(at('q', 'clone', 'one', ['one'], ['copy'])), land);
});

test('saved land that this release cannot read is never replaced, and unknown fields are kept', async t => {
  const store = empty();
  let host = await start(t, store);
  const own = await host.read(), api = await host.read(at('api', 'api')), web = await host.read(at('web', 'web'));
  await host.stop();
  for (const key of ['place', recordOf('api')]) {
    const saved = store.rows.get(key);
    store.rows.set(key, { ...saved, later: 1, claim: { ...saved.claim, later: 2, land: saved.claim.land.map(run => ({ ...run, later: 3 })) } });
  }
  const newer = { ...store.rows.get(recordOf('web')), claim: { format: 2 } };
  store.rows.set(recordOf('web'), newer);
  host = await start(t, store);
  for (const [member, before] of [[undefined, own], [at('api', 'api'), api]]) {
    const grown = await host.read(member, { more: true });
    assert.deepEqual([grown.gate, grown.land.length], [before.gate, before.land.length + 1]);
    const saved = store.rows.get(member ? recordOf('api') : 'place');
    assert.deepEqual([saved.later, saved.claim.later, saved.claim.land[0].later], [1, 2, 3]);
  }
  for (const member of [at('web', 'web'), at('elsewhere', 'web'), at('web', 'copy', 'web')])
    await assert.rejects(host.read(member, { more: true }), { reason: 'incompatible' });
  assert.deepEqual(store.rows.get(recordOf('web')), newer);
  // A record that cannot say whose it is belongs to a newer release too.
  const unnamed = { ...store.rows.get(recordOf('api')), checkout: { format: 2 } };
  store.rows.set(recordOf('api'), unnamed);
  await host.stop();
  host = await start(t, store);
  await assert.rejects(host.read(at('api', 'api')), { reason: 'incompatible' });
  assert.deepEqual(store.rows.get(recordOf('api')), unnamed);
  // Another repository there is not the owner of that record.
  assert.ok((await host.read(at('web', 'other'))).land.length);
  assert.deepEqual(store.rows.get(recordOf('web')), newer);
  await host.stop();

  const place = { format: 2 };
  store.rows.set('place', place);
  const before = copy([...store.rows]);
  host = await start(t, store);
  await assert.rejects(host.read(), { reason: 'incompatible' });
  await assert.rejects(host.read(at('new', 'new')), { reason: 'incompatible' });
  assert.deepEqual([...store.rows], before);
  assert.ok(web.land.length);
});

test('a repository that cannot be counted holds up no other', async t => {
  const host = await start(t, empty());
  await host.read();
  await assert.rejects(host.read(at('slow', 'slow'), { files: null }), { reason: 'unavailable' });
  assert.ok((await host.read(at('next', 'next'))).land.length);
  assert.equal(host.worker.ended, false);
});
