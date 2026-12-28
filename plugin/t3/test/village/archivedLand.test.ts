import assert from 'node:assert/strict';
import { setTimeout as pause } from 'node:timers/promises';
import { test, type TestContext } from '@rstest/core';
import { EnvironmentId, ProjectId } from '@t3tools/contracts';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import { FeatureProjectStorage, FeatureProjectStorageError, FeatureProjectStorageWriter, type FeatureProjectStorageJson } from '@t3tools/plugin-api/feature-project-storage';
import { FeatureProjectWorker } from '@t3tools/plugin-api/feature-project-workers';
import * as Clock from 'effect/Clock';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import type { LandClaim } from '../../../../dashboard/src/workspaces/agents/squad/village/landClaims.ts';
import { sharedRegions } from '../../../../dashboard/src/workspaces/agents/squad/village/worldPlan.ts';

function copy<T>(value: T): T { return JSON.parse(JSON.stringify(value)); }
const empty = () => ({ revision: 0, rows: new Map<string, FeatureProjectStorageJson>() });
/** Twenty seconds of T3's clock pass in one. */
const pace = 20, began = Date.now(), now = () => began + (Date.now() - began) * pace;
const monotonic = () => process.hrtime.bigint() * BigInt(pace);
const quick: Clock.Clock = { monotonicTimeNanosUnsafe: monotonic, monotonicTimeNanos: Effect.sync(monotonic), currentTimeMillisUnsafe: now, currentTimeMillis: Effect.sync(now),
  currentTimeNanosUnsafe: () => BigInt(now()) * 1_000_000n, currentTimeNanos: Effect.sync(() => BigInt(now()) * 1_000_000n),
  sleep: duration => Effect.promise(signal => pause(Duration.toMillis(duration) / pace, undefined, { signal }).catch(() => {})) };
const seconds = (count: number) => pause(count * 1000 / pace);
let servers = 0;

/** One T3 server. Its workers share the land registry. T3 runs only the announcing one for an archived project. */
async function server(t: TestContext) {
  const { announceLand, keepLand, readLand } = await import(new URL('../../src/land.ts?server=' + ++servers, import.meta.url).href) as typeof import('../../src/land.ts');
  const used: [string, string, string][] = [];
  /** `answers` is awaited before the announcing worker's first read, and `settling` before a place is saved. */
  function start(projectId: string, store: ReturnType<typeof empty>, { archived = false, answers, settling }: {
    archived?: boolean;
    answers?: PromiseLike<FeatureProjectStorageError['reason'] | undefined>;
    settling?: () => PromiseLike<void>;
  } = {}) {
    const owner = { environmentId: EnvironmentId.make('e'), projectId: ProjectId.make(projectId) };
    const generation = 'g' + projectId + servers;
    const run = (name: string, work: typeof announceLand | typeof keepLand) => {
      const storage: typeof FeatureProjectStorage.Service = { read: () => Effect.die('Unexpected land read'), scan: () => Effect.die('Unexpected land scan'), list: () => Effect.gen(function* () {
        used.push([projectId, name, 'list']);
        if (name === 'announce' && answers) yield* Effect.promise(() => Promise.resolve(answers)).pipe(Effect.flatMap(refused => refused
          ? Effect.fail(new FeatureProjectStorageError({ reason: refused })) : Effect.void));
        return { revision: store.revision, complete: true, records: [...store.rows].map(([key, value]) => ({ key, schemaVersion: 1, value: copy(value) })) };
      }) };
      const writer: typeof FeatureProjectStorageWriter.Service = { commit: (_, { changes }) => Effect.gen(function* () {
        used.push([projectId, name, 'commit']);
        if (settling && changes.some(change => change.type === 'put' && change.value &&
          typeof change.value === 'object' && 'claim' in change.value && change.value.claim))
          yield* Effect.promise(() => Promise.resolve(settling()));
        for (const change of changes) {
          assert.equal(change.type, 'put');
          store.rows.set(change.key, copy(change.value));
        }
        return { revision: ++store.revision, replayed: false };
      }) };
      return Effect.runFork(Effect.scoped(work).pipe(
        Effect.provideService(FeatureProjectWorker, {
          project: { ...owner, title: projectId, workspaceRoot: '', archived, repositories: [] },
          generation, workerId: name, worktrees: () => Effect.die('Unexpected worktree query'),
          cache: { directory: '', revision: 'fixture', retention: 'derived' },
        }),
        Effect.provideService(FeatureServiceInvocation, { scope: { type: 'project', ...owner },
          principal: { workerId: name, generation }, pluginId: 'tracedecay/workspace', consumerPluginId: 'tracedecay/workspace' }),
        Effect.provideService(FeatureProjectStorage, storage), Effect.provideService(FeatureProjectStorageWriter, writer),
        Effect.provideService(Clock.Clock, quick), Effect.exit));
    };
    const fibers = [run('announce', announceLand), ...(archived ? [] : [run('keep', keepLand)])];
    const stop = async () => { await Promise.all(fibers.map(fiber => Effect.runPromise(Fiber.interrupt(fiber)))); };
    t.onTestFinished(stop);
    return { stop, bringBack: () => { fibers.push(run('keep', keepLand)); } };
  }
  const land = (projectId: string, more = false) => Effect.runPromise(readLand({ environmentId: 'e', projectId }, more, Effect.succeed({ files: 10 })));
  return { start, land, used };
}
/** A project that settled in an earlier session of T3. */
async function settled<const Name extends string>(t: TestContext, ...names: Name[]) {
  const { start, land } = await server(t);
  const stores: Record<string, ReturnType<typeof empty>> = {};
  const before = {} as Record<Name, LandClaim>;
  const workers: ReturnType<typeof start>[] = [];
  for (const name of names) {
    workers.push(start(name, stores[name] = empty()));
    before[name] = await land(name);
  }
  await Promise.all(workers.map(({ stop }) => stop()));
  return { stores: stores as Record<Name, ReturnType<typeof empty>> & Partial<Record<string, ReturnType<typeof empty>>>, before };
}
const apart = (claims: Record<string, LandClaim>) => assert.equal(sharedRegions(Object.entries(claims)).land.size, Object.keys(claims).length);

test('a project added while others are archived keeps its place when they come back', async t => {
  for (const names of [['old'], ['old', 'older', 'oldest']] as const) {
    const { stores, before } = await settled(t, ...names);
    const { start, land } = await server(t);
    const archived = names.map(name => start(name, stores[name], { archived: true }));
    start('added', stores.added = empty());
    const added = await land('added');
    apart({ ...before, added });
    // T3 restarts once more before they come back.
    const next = await server(t);
    const workers = names.map(name => next.start(name, stores[name], { archived: true }));
    next.start('added', stores.added!);
    for (const worker of [...archived, ...workers]) worker.bringBack();
    await seconds(1);
    for (const name of names) assert.deepEqual(await next.land(name), before[name], name);
    assert.deepEqual(await next.land('added'), added);
  }
});

test('nobody takes new land before every project that started has said where it stands', async t => {
  const { stores, before } = await settled(t, 'old', 'grown');
  const { start, land } = await server(t);
  const { promise: answers, resolve: answer } = Promise.withResolvers<FeatureProjectStorageError['reason'] | undefined>();
  start('added', stores.added = empty());
  start('grown', stores.grown);
  start('old', stores.old, { archived: true, answers });
  await seconds(1);
  assert.deepEqual(await land('grown'), before.grown, 'Settled land is answered at once');
  const added = land('added'), grown = land('grown', true);
  const early = await Promise.race([added, grown, seconds(30).then(() => 'waiting')]);
  assert.equal(early, 'waiting');
  answer(undefined);
  const after = { added: await added, grown: await grown };
  assert.deepEqual(after.grown.land.slice(0, before.grown.land.length), before.grown.land);
  apart({ ...after, old: before.old });
});

test('a project that starts while another one waits to settle is heard first', async t => {
  // `gone` leaves a gap before `old` that holds one newcomer. The next one would reach into the land of `old`.
  const { stores, before } = await settled(t, 'gone', 'old');
  const { start, land } = await server(t);
  const { promise: answers, resolve: answer } = Promise.withResolvers<FeatureProjectStorageError['reason'] | undefined>();
  const { promise: begun, resolve: saving } = Promise.withResolvers<void>();
  const { promise: saved, resolve: save } = Promise.withResolvers<void>();
  // Either newcomer can be first. Its save holds up the other one.
  const settling = () => { saving(); return saved; };
  for (const name of ['one', 'two']) start(name, stores[name] = empty(), { settling });
  const claims = { one: land('one'), two: land('two') }, order: string[] = [];
  for (const [name, claim] of Object.entries(claims)) claim.then(() => order.push(name));
  await begun;
  await seconds(1);
  start('old', stores.old, { archived: true, answers });
  await seconds(1);
  save();
  await seconds(20);
  assert.deepEqual(order, [], 'Neither newcomer shows a place before `old` is heard');
  answer(undefined);
  const after = { one: await claims.one, two: await claims.two };
  apart({ ...after, old: before.old });
  for (const [name, claim] of Object.entries(after)) assert.deepEqual(await land(name), claim, 'A settled place does not move');
});

test('a new place that is still being saved gives way to land that a starting project holds', async t => {
  for (const archived of [true, false]) {
    const { stores, before } = await settled(t, 'old');
    const { start, land } = await server(t);
    const { promise: begun, resolve: saving } = Promise.withResolvers<void>();
    const { promise: saved, resolve: save } = Promise.withResolvers<void>();
    start('added', stores.added = empty(), { settling: () => { saving(); return saved; } });
    const added = land('added');
    await begun;
    start('old', stores.old, { archived });
    await seconds(1);
    save();
    apart({ added: await added, old: before.old });
    assert.deepEqual(await land('added'), await added, 'The first place anyone saw is the one that stays');
    // The saved record names that place too.
    const next = await server(t);
    next.start('added', stores.added!);
    next.start('old', stores.old, { archived });
    assert.deepEqual(await next.land('added'), await added);
  }
});

test('a project whose saved land cannot be read just now is waited for', async t => {
  const { stores, before } = await settled(t, 'old');
  const { start, land } = await server(t);
  let refused: FeatureProjectStorageError['reason'] | undefined = 'unavailable';
  start('old', stores.old, { archived: true, answers: { then: (resolve, reject) => Promise.resolve(refused).then(resolve, reject) } });
  start('added', stores.added = empty());
  const added = land('added');
  assert.equal(await Promise.race([added, seconds(30).then(() => 'waiting')]), 'waiting');
  refused = undefined;
  apart({ added: await added, old: before.old });
});

test('T3 can start an archived project after the new one', async t => {
  const { stores, before } = await settled(t, 'old');
  const { start, land } = await server(t);
  start('added', stores.added = empty());
  const added = land('added');
  await seconds(3);
  start('old', stores.old, { archived: true });
  apart({ added: await added, old: before.old });
});

test('a project without land remembers how far the coast was in use, however late the others start', async t => {
  const stores = { old: empty(), quiet: empty() };
  const first = await server(t);
  const quiet = first.start('quiet', stores.quiet), old = first.start('old', stores.old);
  const before = await first.land('old');
  await seconds(1);
  await Promise.all([quiet.stop(), old.stop()]);
  assert.deepEqual([...stores.quiet.rows.keys()], ['coast'], 'It has no place yet');
  const { start, land } = await server(t);
  start('quiet', stores.quiet);
  const late = await land('quiet');
  start('old', stores.old, { archived: true });
  apart({ quiet: late, old: before });
});

test('the land of a deleted project can be used again, and the living ones stay apart', async t => {
  const { stores, before } = await settled(t, 'deleted');
  // T3 starts no worker at all for it.
  const { start, land } = await server(t);
  start('added', stores.added = empty());
  start('second', stores.second = empty());
  const added = await land('added'), second = await land('second');
  assert.deepEqual(added.land, before.deleted.land);
  apart({ added, second });
});

test('an archived project only has its land read', async t => {
  const { stores } = await settled(t, 'old'), saved = copy([...stores.old.rows]);
  const { start, land, used } = await server(t);
  start('old', stores.old, { archived: true });
  start('added', empty());
  await land('added');
  await seconds(1);
  assert.deepEqual(used.filter(([project]) => project === 'old'), [['old', 'announce', 'list']]);
  assert.deepEqual([...stores.old.rows], saved);
  await assert.rejects(land('old', true), { reason: 'unavailable' });
});

test('of two projects that already share land, the one that settled first keeps it, in any order', async t => {
  const record = (gate: number, band: number, bands: number, at: number) => ({ revision: 1, rows: new Map([['place', { claim: { gate, land: [{ band, bands, width: 1 }], settled: at }, coast: { gate: gate + 1, band: band + bands } }]]) });
  // `third` shares land with `second` only. Once `second` has to give way, nothing is in its way.
  const make = () => ({ first: record(0, 1, 2, 100), second: record(1, 2, 2, 200), third: record(2, 3, 2, 300) });
  const orders = [['first', 'second', 'third'], ['first', 'third', 'second'], ['second', 'first', 'third'], ['second', 'third', 'first'], ['third', 'first', 'second'], ['third', 'second', 'first']] as const;
  for (const order of orders) {
    const stores = make(), { start, land } = await server(t);
    for (const name of order) {
      start(name, stores[name], { archived: name === 'first' }).bringBack();
      await seconds(.4);
    }
    const claims = {} as Record<keyof ReturnType<typeof make>, LandClaim>;
    for (const name of order) claims[name] = await land(name);
    assert.deepEqual([claims.first.land, claims.third.land], [make().first.rows.get('place')!.claim.land, make().third.rows.get('place')!.claim.land], order.join());
    apart(claims);
  }
});
