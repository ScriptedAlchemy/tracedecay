// @vitest-environment jsdom
import * as T from 'three';
import { afterEach, expect, it, vi } from 'vitest';
import { box, dispose, v } from './models.ts';
import type * as paint from './paint.ts';
import type { Plot } from './Repository.tsx';
import { repositoryScene } from './repositoryScene.ts';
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

const entries = [
  ['crates', '.rs', 4137], ['dashboard', '.ts', 749], ['mockups', '.png', 366],
  ['benchmark_data', '.rs', 360], ['tests', '.ts', 190], ['plugin', '.js', 331],
] as const;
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
const slots = worldSlots(world, 6);
const scenes: ReturnType<typeof repositoryScene>[] = [];
afterEach(() => { for (const scene of scenes.splice(0)) dispose(scene.root); });

it('walks the actual graph roads from gate to gate around full-size repository buildings', () => {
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
    for (const point of route.points) {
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
