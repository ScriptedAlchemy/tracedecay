// @vitest-environment jsdom
import * as T from 'three';
import { afterEach, expect, it, vi } from 'vitest';
import { box, dispose, v } from './models.ts';
import type * as paint from './paint.ts';
import type { Plot } from './Repository.tsx';
import { repositoryScene } from './repositoryScene.ts';
import { walkStep } from './walking.ts';
import { worldMap, worldSlots } from './worldmap.ts';

vi.mock('./paint.ts', async (original) => {
  const actual = await original<typeof paint>();
  return { ...actual, paper: (_w: number, _h: number, seed: number) => ({
    c: { fillRect() {}, translate() {}, scale() {}, stroke() {}, beginPath() {}, moveTo() {}, lineTo() {},
      quadraticCurveTo() {}, closePath() {}, fill() {}, fillText() {}, measureText() { return { width: 0 }; },
      createLinearGradient() { return { addColorStop() {} }; },
      createRadialGradient() { return { addColorStop() {} }; } },
    random: actual.brush(seed), dab() {}, wash: () => '#ffffff', finish: () => new T.Texture(),
  }), leaves: () => new T.Texture(), shingles: () => new T.Texture() };
});

function roadFixture(entries: readonly (readonly [string, string, number])[]) {
  const plots: Plot[] = entries.map(([path, extension, files]) => ({ key: path, label: path, level: 0,
    entry: { path, extension, files, folder: true, changed: 0 } }));
  const snapshot = { checkoutId: 'fixture', head: null };
  const world = worldMap(plots.map(p => p.entry!), snapshot, {
    ...snapshot, generation: 'fixture', state: 'partial', observedAt: 1,
    nodes: plots.map(p => ({ id: p.key, path: p.key, kind: 'file' })),
    edges: plots.slice(1).map((p, i) => ({ id: 'edge-' + i, source: plots[i]!.key,
      target: p.key, kind: 'imports', authority: 'module_resolved' })),
    coverage: { filesListed: 6, filesIndexed: 6, unresolved: 0, truncated: false, limitations: [] },
  });
  return { plots, world, slots: worldSlots(world, 6) };
}

const { plots, world, slots } = roadFixture([
  ['crates', '.rs', 4137], ['dashboard', '.ts', 749], ['mockups', '.png', 366],
  ['benchmark_data', '.rs', 360], ['tests', '.ts', 190], ['plugin', '.js', 331],
]);
const scenes: ReturnType<typeof repositoryScene>[] = [];
afterEach(() => { for (const scene of scenes.splice(0)) dispose(scene.root); });

it('gives listed workspace folders with unknown counts a gate and leaves unassigned slots underwater', () => {
  const folders = ['assets', 'src', 'docs', 'tests'].map(path => ({
    key: path, label: path, level: 0 as const, entry: { path, extension: '', files: 0, folder: true, changed: 0 },
  }));
  const map = worldMap(folders.map(plot => plot.entry), undefined, undefined);
  const scene = repositoryScene(folders, 42, worldSlots(map, 6), map);
  scenes.push(scene);
  expect(scene.caps.size).toBe(folders.length);
  expect(scene.roads).toEqual([]);
  for (const { key } of folders) {
    const { gate } = scene.sites.get(key)!;
    expect(gate.y).toBeGreaterThan(scene.water.height);
    expect(scene.surface.grounded(gate.x, gate.z)).toBeCloseTo(gate.y);
    expect(map.land.get(key)?.files).toBe(0);
  }
});

it.each([
  { name: 'full-size repository buildings', plots, world, slots },
  { name: 'trees on a narrow shoreline', ...roadFixture([
    ['src', '.ts', 1], ['tests', '.rs', 5], ['docs', '.md', 25],
    ['config', '.toml', 100], ['assets', '.png', 400], ['generated', '.rs', 4146],
  ]) },
])('walks the actual graph roads from gate to gate around $name', ({ plots, slots, world }) => {
  const scene = repositoryScene(plots, 42, slots, world);
  scenes.push(scene);
  expect(scene.sites.size).toBe(6);
  expect(scene.roads).toHaveLength(5);
  expect(scene.routes.map(route => route.id).sort()).toEqual(world.routes.map(route => route.id).sort());
  for (const route of scene.routes) {
    expect(route.points[0]!.distanceTo(scene.sites.get(route.from)!.gate)).toBeLessThan(0.001);
    expect(route.points.at(-1)!.distanceTo(scene.sites.get(route.to)!.gate)).toBeLessThan(0.001);
    expect(route.near).toBeGreaterThan(0);
    expect(route.far).toBeGreaterThan(route.near);
    const walker = scene.sites.get(route.from)!.gate.clone();
    for (const point of route.points) {
      const next = scene.surface.move(walker, point.x - walker.x, point.z - walker.z);
      walker.set(next.x, next.y, next.z);
      expect(walker.distanceTo(point)).toBeLessThan(scene.scale * 0.002);
      expect(scene.surface.grounded(point.x, point.z)).toBeCloseTo(point.y, 5);
      // A foot spans the fine gaps between planks. Check its contact patch,
      // including bridge section seams, rather than an infinitesimal centre ray.
      const supported = [[0, 0], [0.025, 0], [-0.025, 0], [0, 0.025], [0, -0.025]].some(([x, z]) =>
        new T.Raycaster(v(point.x + x! * scene.scale, point.y + scene.scale * 0.1,
          point.z + z! * scene.scale), v(0, -1, 0), 0, scene.scale * 0.15)
          .intersectObject(scene.root).length > 0);
      expect(supported, route.from + ' -> ' + route.to + ' at ' + point.toArray().join(',')).toBe(true);
    }
  }
});

it('walks up the rendered steps to the podium and stops a body radius clear of its overhang', () => {
  const scene = repositoryScene(plots, 42, slots, world);
  scenes.push(scene);
  for (const path of ['crates', 'dashboard']) {
    const { lot, gate, size } = scene.sites.get(path)!;
    const podium = lot.children.filter(part => part.name === 'podium').at(-1)!;
    const front = new T.Box3().setFromObject(podium).max.z;
    let pose = { x: gate.x, y: gate.y, z: gate.z, bearing: 0, tilt: 0 };
    const forward = new Set(['forward'] as const);
    for (let i = 0; i < 150; i++) pose = walkStep(pose, forward, 1 / 120, scene.surface);
    const clearance = (pose.z - front) / scene.scale;
    expect(clearance).toBeGreaterThanOrEqual(0.16);
    expect(clearance).toBeLessThan(0.181);
    const foot = v(pose.x, pose.y, pose.z);
    const tread = new T.Raycaster(foot.clone().add(v(0, size * 0.05, 0)), v(0, -1, 0)).intersectObject(lot)[0]!;
    expect(foot.y).toBeCloseTo(tread.point.y, 5);
    expect((foot.y - gate.y) / size).toBeCloseTo(0.21);
    const back = scene.surface.move(foot, 0, gate.z - foot.z);
    expect(v(back.x, back.y, back.z).distanceTo(gate)).toBeLessThan(1e-6);
  }
});

it('keeps the graph and map positions when a model makes an approach impassable, and withholds the guided route', () => {
  const ordinary = repositoryScene(plots, 42, slots, world);
  const blocked = repositoryScene(plots, 42, slots, world,
    lot => { box(lot, '#888888', 0, 1, 0, 12, 2, 12); });
  scenes.push(ordinary, blocked);
  expect(blocked.roads).toEqual(ordinary.roads);
  expect(blocked.routes).toEqual([]);
  for (const [path, { lot }] of ordinary.sites)
    expect(blocked.sites.get(path)!.lot.getWorldPosition(v())).toEqual(lot.getWorldPosition(v()));
});

function neighbourhood(files: Readonly<Record<string, number>>,
  address: (map: ReturnType<typeof worldMap>) => ReadonlyMap<string, number> = map => worldSlots(map, 6)) {
  const names = Object.keys(files), head = { checkoutId: 'fixture', head: 'fixture-commit' };
  const places: Plot[] = names.map(path => ({ key: path, label: path, level: 0,
    entry: { path, extension: '.ts', files: files[path]!, folder: true, changed: 0 } }));
  const map = worldMap(places.map(p => p.entry!), head, {
    ...head, generation: 'fixture-' + names.length, state: 'partial', observedAt: 1,
    nodes: names.map(id => ({ id, path: id + '/index.ts', kind: 'file' })),
    edges: names.filter(id => id !== 'bravo').map(id => ({ id: 'imports-' + id, source: 'bravo',
      target: id, kind: 'imports', authority: 'module_resolved' })),
    coverage: { filesListed: names.length, filesIndexed: names.length, unresolved: 0, truncated: false, limitations: [] },
  });
  const slots = address(map), scene = repositoryScene(places, 42, slots, map);
  scenes.push(scene);
  expect(scene.roads.map(road => [...road].sort().join()).sort())
    .toEqual(map.routes.map(route => [route.from, route.to].sort().join()).sort());
  for (const [path, { gate }] of scene.sites)
    expect(scene.surface.grounded(gate.x, gate.z), path + ' gate is open ground').toBeCloseTo(gate.y, 9);
  for (const route of scene.routes) {
    expect(route.points[0]).toEqual(scene.sites.get(route.from)!.gate);
    expect(route.points.at(-1)).toEqual(scene.sites.get(route.to)!.gate);
  }
  return { scene, slots, map };
}

it('keeps every retained gate in place as neighbours, roads and files arrive', () => {
  const before = neighbourhood({ bravo: 9, charlie: 9, delta: 9 });
  const grown = neighbourhood({ alpha: 9, bravo: 9, charlie: 9, delta: 9 }, map => worldSlots(map, 6, before.slots));
  const heavier = neighbourhood({ alpha: 9, bravo: 40_000, charlie: 2, delta: 900 },
    map => worldSlots(map, 6, grown.slots));
  for (const { scene, map } of [before, grown, heavier]) expect(scene.routes).toHaveLength(map.routes.length);
  for (const path of ['bravo', 'charlie', 'delta']) {
    expect(grown.slots.get(path)).toBe(before.slots.get(path));
    expect(grown.scene.sites.get(path)!.gate, path).toEqual(before.scene.sites.get(path)!.gate);
    expect(heavier.scene.sites.get(path)!.gate, path).toEqual(before.scene.sites.get(path)!.gate);
  }
});

it('fills all six addresses without moving the first gates, and never drops a shared address past the plots shown', () => {
  const few = neighbourhood({ bravo: 9, charlie: 9 });
  const full = neighbourhood({ bravo: 9, charlie: 9, delta: 9, echo: 9, foxtrot: 9, golf: 9 },
    map => worldSlots(map, 6, few.slots));
  expect(full.scene.sites.size).toBe(6);
  for (const path of ['bravo', 'charlie'])
    expect(full.scene.sites.get(path)!.gate, path).toEqual(few.scene.sites.get(path)!.gate);
  const paged = neighbourhood({ bravo: 9, foxtrot: 9 }, () => new Map([['bravo', 0], ['foxtrot', 7]]));
  expect([...paged.scene.sites.keys()].sort()).toEqual(['bravo', 'foxtrot']);
  expect(paged.scene.routes).toHaveLength(1);
});
