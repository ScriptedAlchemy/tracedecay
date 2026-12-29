import { expect, it, vi } from 'vitest';
import type { WebGLRenderer } from 'three';
import type { FileObservation, RepositorySurvey } from '../model.ts';
import { streetKit } from './streetKit.ts';
import { homeGates } from './coast.ts';
import { departingLane, districtPlaces, districtRoute, streetFork, surveySize } from './coastalDistrict.ts';
import { avenuePitch } from './avenue.ts';
import { coastalRoute } from './coastalRoutes.ts';
import type { Resident } from './residents.ts';
import { landTable } from './landTable.testHelper.ts';
import { beginVisit, crossing, crossingFor, passage, locateStreet, observedDestination, roadPosition, streetDoors, walkCourse, walkPeak } from './threadTravel.ts';

const file = { id: 'changed', path: 'pkg/index.ts', checkoutId: 'work', kind: 'file_change', status: 'completed',
  at: '2026-12-14T00:00:01Z' } as const;
function person(id: string, files: FileObservation[] = [file]): Resident {
  return { place: 0, requests: 0, active: [], actor: {
    id, name: id, threadId: id, provider: 'test', status: 'idle', parentId: null, link: 'root',
    startedAt: null, endedAt: null, checkout: { name: 'test', id: 'work', branch: 'main' }, files,
  } };
}

it('uses completed scoped reads and changes, excluding ambiguous, failed or deleted paths', () => {
  const a = person('first');
  expect(observedDestination(a)).toMatchObject({ path: file.path, reason: 'Last edit' });
  for (const bad of [{ checkoutId: 'other' }, { status: 'failed' }, { kind: 'checkpoint' as const }])
    expect(observedDestination(person('a', [{ ...file, ...bad }]))).toBeUndefined();
  expect(observedDestination(person('a', [{ ...file, action: 'delete' }]))?.path).toBeNull();
  expect(observedDestination(person('a', [file, { ...file, path: 'pkg/test.ts' }]))?.path).toBeNull();
  const tool = { id: 'read', kind: 'command', status: 'completed', at: '2026-12-14T00:00:02Z', checkoutId: 'work',
    fileAccess: { kind: 'read', paths: ['lib/a.ts'] } } as const;
  expect(observedDestination({ ...a, actor: { ...a.actor, tools: [tool] } })).toMatchObject({ path: 'lib/a.ts', reason: 'Last read' });
  expect(observedDestination({ ...a, actor: { ...a.actor, tools: [{ ...tool, exitCode: 1 }] } })?.path).toBe(file.path);
  expect(observedDestination({ ...a, actor: { ...a.actor, historyIncomplete: true } })).toBeUndefined();
});

it('reserves separate doors when several real residents share a house style', () => {
  const a = person('one'), b = person('two'), c = person('three');
  const { doors, homes } = homeGates([c, a, b], [a, b, c], new Map());
  expect(new Set(doors.values()).size).toBe(3);
  const sites = districtPlaces([{ id: 'project', label: 'Project', group: 'test' }], undefined, 0, homes);
  expect(new Set(sites.map(s => [s.x, s.z].join(','))).size).toBe(3);
  const other = homeGates([a, b, c], [b], new Map());
  expect(other.doors.get('two')).toBe(doors.get('two'));
  expect(other.homes.some(home => home.label.includes('three'))).toBe(false);
});

it('gives homes the lots that the landings do not hold, in order', () => {
  const [a, b, c] = [person('one'), person('two'), person('three')];
  expect(homeGates([a, b, c], [a, b, c], new Map(), new Set([0, 1, 3])).homes.map(home => home.slot)).toEqual([2, 4]);
  expect(homeGates([a, b, c], [a, b, c], new Map()).homes.map(home => home.slot)).toEqual([0, 1]);
});

const root: RepositorySurvey = {
  checkoutId: 'work', head: 'tip', branch: 'main', total: 25, observedAt: 1, count: 25, shallow: false, baseline: null,
  partial: false, changes: [], tips: [], largest: [],
  entries: [{ path: file.path, folder: false, ordinal: 24, extension: '.ts', changed: 1, files: 1 }],
};

it('refuses changed checkout evidence and keeps the actual page coordinate', async () => {
  const signal = new AbortController().signal;
  const go = (patch: Partial<Omit<RepositorySurvey, 'source'>>) =>
    locateStreet(file.path, root, async () => ({ ...root, ...patch }), signal);
  expect((await go({}))?.query).toEqual({ directory: 'pkg', offset: 24, branches: false });
  for (const bad of [{ head: 'changed' }, { branch: 'changed' }, { checkoutId: 'changed' }, { entries: [] },
    ...[9, -12, 0, 2 ** 54].map(ordinal => ({ entries: [{ ...root.entries[0]!, ordinal }] }))]) {
    expect(await go(bad)).toBeUndefined();
  }
  const read = vi.fn();
  await locateStreet('../foreign', root, read, signal);
  expect(read).not.toHaveBeenCalled();
});

it('follows a continuous graded route via the project gate and settles at the target', () => {
  const [door, via] = districtPlaces([{ id: 'other', label: 'Other', group: 'demo' }], root, 24).map(districtRoute);
  const from = coastalRoute('library');
  const roads = [from, door!, via!];
  const origin = { path: from.path, side: 0, facing: 1 as const, distance: from.length };
  const sample = walkCourse(origin, roads, { via: via!.path, to: door!.path })!;
  const paths = new Set<string>();
  let previous = from.position(origin).at;
  let maxLift = 0;
  // The gate stands on the shore of the other project's band, so this is an
  // express journey. Its lifted middle may cover at most the compressed span
  // per frame. On foot near either doorstep the walk keeps its ordinary pace.
  const total = sample(Infinity).at;
  for (let ms = 0; ms <= 11000; ms += 10) {
    const { pose, lift, done, express } = sample(ms);
    const at = roads.find(r => r.path === pose.path)!.position(pose).at;
    expect(at.distanceTo(previous)).toBeLessThan(express && lift > 0 ? .32 + total * 16 * 4.5 / 1050 : .32);
    paths.add(pose.path);
    maxLift = Math.max(maxLift, lift);
    previous = at;
    if (done) break;
  }
  expect([...paths]).toEqual([from.path, via!.path, door!.path]);
  expect(sample(0).express).toBe(true);
  expect(maxLift).toBe(2);
  expect(sample(Infinity)).toMatchObject({ done: true, lift: 0, pose: { distance: door!.length, path: door!.path } });
  expect(walkCourse(origin, roads, { to: 'unavailable' })).toBeUndefined();
});

it('walks both sides of a surveyed lane in physical order, then on to the next terrace', () => {
  const entries = Array.from({ length: surveySize + 1 }, (_, i) => ({ ...root.entries[0]!, path: i + '.ts' }));
  const sites = districtPlaces([], { ...root, entries, total: entries.length });
  const roads = sites.map(districtRoute);
  const doors = streetDoors([coastalRoute('hall'), districtRoute(departingLane(sites[0]!)), ...roads].reverse());
  expect([...doors.keys()]).toEqual(roads.map(r => r.path));
  expect(doors.get(roads[0]!.path)?.previous).toBeUndefined();
  expect(roads[surveySize]!.site.lane).toBeGreaterThan(roads[surveySize - 1]!.site.lane);
  expect(doors.get(roads[surveySize]!.path)).toEqual({ previous: roads[surveySize - 1]!.path });
  for (let i = 1; i <= surveySize; i++) {
    const a = roads[i - 1]!, b = roads[i]!;
    expect(doors.get(a.path)?.next).toBe(b.path);
    expect(doors.get(b.path)?.previous).toBe(a.path);
    const origin = { path: a.path, distance: a.length, side: 0, facing: 1 as const };
    const sample = walkCourse(origin, roads, { to: b.path })!;
    let previous = a.position(origin).at;
    for (let ms = 0; ms <= 11000; ms += 20) {
      const { pose, done } = sample(ms);
      const at = (pose.path === a.path ? a : b).position(pose).at;
      // Crossing the avenue to the next terrace may use the full walking pace.
      expect(at.distanceTo(previous)).toBeLessThan(i < surveySize ? .18 : walkPeak * 20);
      expect(pose.distance).toBeGreaterThanOrEqual(streetFork(a.site, b.site));
      previous = at;
      if (done) break;
    }
    expect(previous.distanceTo(b.position({ ...origin, path: b.path, distance: b.length }).at)).toBeLessThan(.001);
  }
  const duplicate = districtRoute({ ...sites[1]!, key: 'overlapping' });
  const rejected = streetDoors([...roads, duplicate, roads[2]!]);
  expect(rejected.has('overlapping')).toBe(false);
  expect(rejected.has(roads[1]!.path)).toBe(false);
  expect(rejected.has(roads[2]!.path)).toBe(false);
  expect(rejected.get(roads[0]!.path)?.next).toBe(roads[3]!.path);
});

it('carries geography only between threads and binds room addresses to a single view and panel', () => {
  const token = {};
  const a = beginVisit(token, 'env', 'app', 'first');
  a.activate();
  const site = districtPlaces([], root, 24)[0]!;
  const pose = { path: site.key, side: 0, facing: 1 as const, distance: 2 };
  a.journey.remember(roadPosition(pose, site));
  const room = { checkoutId: 'work', head: 'tip', path: file.path, digest: 'version', definition: 'unique' };
  a.journey.place(room);
  const b = beginVisit(token, 'env', 'other', 'second');
  b.activate();
  expect(b.journey.projectChanged).toBe(true);
  expect(b.journey.room).toBeUndefined();
  expect(JSON.stringify(b.journey.origin)).not.toContain(file.path);
  expect(b.journey.origin?.pose.distance).toBe(2);
  a.journey.place(undefined);
  expect(beginVisit(token, 'env', 'app', 'first').journey.room).toEqual(room);
  expect(beginVisit(token, 'foreign', 'app', 'first').journey.room).toBeUndefined();
  expect(beginVisit({}, 'env', 'app', 'first').journey.switched).toBe(false);
});

it('takes the cleared canvas once, expiring abandoned GPU resources', () => {
  vi.useFakeTimers();
  try {
    const renderer = { domElement: {}, renderLists: { dispose: vi.fn() }, dispose: vi.fn(), forceContextLoss: vi.fn(),
      getContext: () => ({ isContextLost: () => false }) } as unknown as WebGLRenderer;
    const bridge = crossing();
    const kit = streetKit();
    const close = vi.spyOn(kit, 'close');
    bridge.park(renderer, kit);
    expect(bridge.take(renderer.domElement)).toEqual({ renderer, kit });
    expect(bridge.take(renderer.domElement)).toBeUndefined();
    vi.advanceTimersByTime(21000);
    expect(renderer.dispose).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    bridge.park(renderer, kit);
    vi.advanceTimersByTime(21000);
    expect(renderer.dispose).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(renderer.forceContextLoss).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});

it('hands one renderer between surfaces that share an identity, even when it arrives after the first render', () => {
  const renderer = { domElement: {}, renderLists: { dispose() {} }, dispose: vi.fn(), forceContextLoss() {},
    getContext: () => ({ isContextLost: () => false }) } as unknown as WebGLRenderer;
  const identity = {}, token = {};
  const stance = { pose: { path: 'hall', distance: 1, side: 0, facing: 1 as const } };
  const coast = { origin: stance, dispose() {} } as never;
  const panel = passage();
  const visit = beginVisit(token, 'env', 'app', 'first', panel);
  visit.activate();
  expect(visit.journey.bridge).toBe(panel);
  panel.share(crossingFor(identity));
  panel.park(renderer, streetKit(), coast);
  // Without the identity a surface sees neither the canvas nor where the walker stood.
  expect(passage(crossingFor({})).canvas).toBeUndefined();
  expect(beginVisit(token, 'env', 'app', 'first').journey.bridge?.canvas).toBeUndefined();
  const page = passage();
  expect(page.stance).toBeUndefined();
  page.share(crossingFor(identity));
  expect(page.canvas).toBe(renderer.domElement);
  expect(page.stance).toBe(stance);
  expect(page.take(renderer.domElement)?.renderer).toBe(renderer);
  expect(crossingFor(identity).canvas).toBeUndefined();
  // An older host names no identity. Its page keeps the canvas but starts from its own gate.
  const own = passage(crossingFor(identity));
  own.park(renderer, streetKit(), coast);
  expect(own.canvas).toBe(renderer.domElement);
  expect(own.stance).toBeUndefined();
  own.release();
  expect(renderer.dispose).toHaveBeenCalledOnce();
});

it('keeps every step of a gate’s road and of a hill where it was once the project’s names are gone', () => {
  const door = districtPlaces([], root)[0]!;
  const gateway = { kind: 'gate' as const, begins: ['src'], civic: false, ways: [], further: 0, beside: [] };
  const inland = { ...door, x: door.x + avenuePitch, rise: 9 };
  for (const site of [door, { ...door, gateway }, inland, { ...inland, gateway }]) {
    const road = districtRoute(site), pose = { path: site.key, distance: road.length, side: 0, facing: 1 as const };
    const { lane } = roadPosition(pose, site), kept = districtRoute(lane!);
    expect(kept.length).toBe(road.length);
    for (let step = 0; step <= 20; step++) {
      const distance = road.length * step / 20;
      expect(kept.position({ ...pose, path: 'departure', distance })).toEqual(road.position({ ...pose, distance }));
    }
    expect(JSON.stringify(lane)).not.toContain('src');
  }
});

it('walks from the cleared project street to the newly verified gate or back to the square', () => {
  const [door, gate] = districtPlaces([{ id: 'other', label: 'Other', group: 'demo' }], root, 24, [],
    landTable(['app', 'other']), 'app').map(districtRoute);
  const departure = roadPosition({ path: gate!.path, distance: gate!.length, side: 0, facing: 1 }, gate!.site);
  const from = districtRoute(departure.lane!);
  const hall = coastalRoute('hall');
  const roads = [from, door!, hall];
  const pose = { path: door!.path, distance: door!.length - .006, side: -.012, facing: -1 as const };
  const arrival = { pose, route: door! };
  const course = walkCourse(departure.pose, roads, { to: door!.path, arrival })!;
  const total = course(Infinity).at;
  let last = from.position(departure.pose).at;
  for (let t = 0; t <= 11000; t += 10) {
    const step = course(t);
    const at = roads.find(road => road.path === step.pose.path)!.position(step.pose).at;
    // Only the lifted middle of a long trip is compressed.
    expect(at.distanceTo(last)).toBeLessThan(step.express && step.lift > 0 ? .32 + total * 16 * 4.5 / 1050 : .32);
    last = at;
    if (step.done) break;
  }
  expect(course(Infinity).pose).toEqual(pose);
  expect(walkCourse(departure.pose, roads, { to: hall.path, arrival })).toBeUndefined();
  const square = walkCourse(departure.pose, roads, { to: hall.path, arrival: 'square' })!;
  expect(square(0).pose.path).toBe(from.path);
  expect(square(Infinity).pose).toMatchObject({ path: 'hall', distance: 0 });
});

it('compresses only the elevated middle of long journeys, regardless of repository size', () => {
  const long = (row: number) => {
    const entry = { ...root.entries[0]!, parcel: row * surveySize };
    const route = districtRoute(districtPlaces([], { ...root, entries: [entry] })[0]!);
    const origin = { path: route.path, distance: 0, side: 0, facing: 1 as const };
    return { route, trip: walkCourse(origin, [route], { to: route.path })! };
  };
  const near = long(0);
  expect(near.trip(800).express).toBe(false);
  expect(near.trip(800).lift).toBeLessThan(1);
  const first = long(10), far = long(20000);
  for (const { route, trip } of [first, far]) {
    expect(trip(0)).toMatchObject({ lift: 0, at: 0, express: true });
    expect(trip(500).at * 16).toBeLessThan(.5);
    expect(trip(500).lift).toBe(0);
    expect(trip(5250).lift).toBe(2);
    expect(trip(5250).at).toBeCloseTo(route.length / 2, 6);
    expect(trip(10000).lift).toBe(0);
    expect((route.length - trip(10000).at) * 16).toBeLessThan(.5);
    expect(trip(Infinity)).toMatchObject({ lift: 0, done: true, express: false,
      pose: { path: route.path, distance: route.length, side: 0, facing: 1 } });
    expect(trip(10500)).toEqual(trip(Infinity));
  }
  for (let ms = 0; ms < 2625; ms += 50) {
    expect(first.trip(ms).at).toBeCloseTo(far.trip(ms).at, 6);
    expect(first.route.length - first.trip(10500 - ms).at)
      .toBeCloseTo(far.route.length - far.trip(10500 - ms).at, 6);
  }
});
