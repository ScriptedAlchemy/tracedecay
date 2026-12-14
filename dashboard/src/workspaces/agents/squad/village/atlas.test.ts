import * as T from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { atlas } from './atlas.ts';
import { island } from './atlasTerrain.ts';
import { dispose, v } from './models.ts';
import { brush } from './paint.ts';
import type * as paint from './paint.ts';
import { sharedSurface } from './surfaces.ts';
import { walkSurface } from './walking.ts';
import type { RoadGrade } from './worldmap.ts';

vi.mock('./paint.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof paint>()),
  paper: () => ({
    c: { fillRect() {}, translate() {}, scale() {} }, dab() {}, wash: () => '#378a9c', finish: () => new T.Texture(),
  }),
}));

const charts: ReturnType<typeof atlas>[] = [];
const middle = v(-18, 1.2, 27);
function chart(count: number, files?: readonly number[], width = 26, depth = 38, connected = true, grade: RoadGrade = 'rural') {
  const occupied = Array.from({ length: count }, (_, slot) => slot).filter(slot => !files || files[slot]! > 0);
  // Explicit fixture graph; the renderer must not infer additional connections.
  const routes = connected ? occupied.slice(1).map((to, index) => ({
    from: occupied[index]!, to, grade, id: 'fixture-edge-' + index,
  })) : [];
  const result = atlas(count, 42, middle, width, depth, files, { land: new Map(), routes });
  result.surface.updateMatrixWorld();
  charts.push(result);
  return result;
}
function ground(surface: T.Group, x: number, z: number) {
  const ray = new T.Raycaster(v(x, middle.y + 100, z), v(0, -1, 0));
  return ray.intersectObject(surface)[0]!.point.y;
}
afterEach(() => { for (const { surface } of charts.splice(0)) dispose(surface); });

describe('district archipelago', () => {
  it('keeps shared garden lanes ungraded when a busy edge meets a rural edge', () => {
    const result = atlas(3, 42, middle, 28, 40, [64, 64, 64], { land: new Map(), routes: [
      { id: 'busy', from: 0, to: 1, grade: 'avenue' },
      { id: 'quiet', from: 0, to: 2, grade: 'rural' },
    ] });
    charts.push(result);
    expect(result.roads).toHaveLength(2);
    const busy = result.surface.getObjectByName('graph-route:busy')!;
    const quiet = result.surface.getObjectByName('graph-route:quiet')!;
    expect(busy.getObjectByName('cobbled-lane')).toBeDefined();
    expect(quiet.getObjectByName('rural-path')).toBeDefined();
    expect(quiet.getObjectByName('cobbled-lane')).toBeUndefined();
    expect(result.surface.getObjectByName('garden-path')).toBeDefined();
    result.surface.traverse(node => {
      if (node.name !== 'cobbled-lane') return;
      let parent: T.Object3D | null = node;
      while (parent && !parent.name.startsWith('graph-route:')) parent = parent.parent;
      expect(parent, 'Only a particular graph edge may promote its own road').toBe(busy);
    });
  });

  it('keeps measured shorelines independent of project seed, slot seed and graph row order', () => {
    const a = island(v(), 0.5, brush(42), 0.12, [0, Math.PI / 2]);
    const b = island(v(7, 0, -11), 0.5, brush(9517), 0.12, [Math.PI / 2, 0, 0]);
    expect(b.outline).toEqual(a.outline);
    expect(b.phase).toBe(a.phase);
    const random = vi.fn(() => 0.99);
    island(v(), 0.5, random, 0.12, []);
    expect(random).not.toHaveBeenCalled();
  });

  it('faces a bounded shoreline port toward actual graph neighbours', () => {
    const east = island(v(), 0.5, brush(42), 0.12, [0]);
    const north = island(v(), 0.5, brush(42), 0.12, [Math.PI / 2]);
    const empty = island(v(), 0.5, brush(42), 0.12, []);
    const radius = (site: typeof east, index: number) => Math.hypot(site.outline[index]!.x, site.outline[index]!.z);
    expect(radius(east, 0)).toBeGreaterThan(radius(north, 0));
    expect(radius(north, 5)).toBeGreaterThan(radius(east, 5));
    for (let i = 0; i < 20; i++) {
      expect(radius(empty, i)).toBeCloseTo(radius(empty, 0));
      expect(radius(east, i)).toBeLessThanOrEqual(radius(empty, 0) * 1.081);
      expect(east.outline[i]!.y).toBe(0.12);
    }
  });

  it('wires unconnected code plots to equal data-only caps without creating a bridge', () => {
    const before = atlas(2, 42, middle, 32, 17, [128, 128], { land: new Map(), routes: [] });
    const after = atlas(2, 9517, middle, 32, 17, [128, 128], { land: new Map(), routes: [] });
    charts.push(before, after);
    expect(before.roads).toEqual([]);
    expect(after.roads).toEqual([]);
    expect(after.caps).toEqual(before.caps);
    const a = before.caps.get(0)!, b = before.caps.get(1)!;
    for (let i = 0; i < 20; i++) {
      const aa = a.outline[i]!.clone().sub(a.center), bb = b.outline[i]!.clone().sub(b.center);
      expect(aa.distanceTo(bb)).toBeLessThan(1e-8);
    }
  });

  it('keeps nearby places disconnected when the graph supplies no relation', () => {
    const result = chart(2, [4, 4000], 32, 17, false);
    expect(result.roads).toEqual([]);
    const center = result.positions[0]!.clone().lerp(result.positions[1]!, 0.5);
    expect(walkSurface(result.ground, result.obstacles, result.scale).height(center.x, center.z)).toBeUndefined();
  });
  it('keeps occupied slots in place, sizes their flat tops independently, and leaves empty plots underwater', () => {
    const before = chart(6, [2, 0, 130, 0, 0, 0]);
    const after = chart(6, [4000, 0, 130, 0, 17, 0]);
    const distant = chart(6);
    for (const [i, p] of before.positions.entries()) {
      for (const q of [after.positions[i]!, distant.positions[i]!]) expect([q.x, q.z]).toEqual([p.x, p.z]);
      expect(ground(distant.surface, p.x, p.z)).toBeCloseTo(distant.positions[i]!.y);
      expect(distant.positions[i]!.y).toBeGreaterThan(middle.y);
      if (i === 0 || i === 2) {
        for (const [dx, dz] of [[0, 0], [-1, -1], [1, 1]] as const) {
          expect(ground(before.surface, p.x + dx * before.scale, p.z + dz * before.scale)).toBeCloseTo(p.y);
        }
      } else expect(ground(before.surface, p.x, p.z)).toBeLessThan(middle.y);
    }
    expect(after.positions[2]).toEqual(before.positions[2]);
    expect(after.positions[0]!.y).toBeGreaterThan(before.positions[0]!.y);
    expect(after.scale).toEqual(before.scale);
    const coast = ({ surface, positions, scale }: typeof before) => {
      const p = positions[0]!;
      let x = p.x;
      while (x < p.x + 10 * scale && Math.abs(ground(surface, x, p.z) - p.y) < 0.001) x += scale / 25;
      return x;
    };
    expect(coast(after)).toBeGreaterThan(coast(before));
  });

  it('spans open water with a raised timber deck supported by piles and joined to both plateaus', () => {
    const result = chart(2, [4, 4000], 32, 17);
    const { positions, surface, scale } = result;
    const [a, b] = positions as [T.Vector3, T.Vector3];
    const direction = b.clone().sub(a).setY(0).normalize();
    const side = v(-direction.z, 0, direction.x);
    const step = scale * 14.4;
    // Follow a stringer under the planks so daylight between boards doesn't interrupt the crossing.
    for (let i = 0; i <= 60; i++) {
      const p = a.clone().lerp(b, i / 60).addScaledVector(side, 0.032 * step);
      expect(ground(surface, p.x, p.z)).toBeGreaterThan(middle.y + 0.04 * step);
    }
    const center = a.clone().lerp(b, 0.5);
    const water = center.clone().addScaledVector(side, 0.16 * step);
    expect(ground(surface, water.x, water.z)).toBeLessThan(middle.y);
    expect(walkSurface(result.ground, result.obstacles, scale).height(water.x, water.z)).toBeUndefined();
    const alongPiles = center.clone().addScaledVector(direction, -0.14 * step).addScaledVector(side, 0.032 * step);
    for (const altitude of [0.001, 0.045]) {
      alongPiles.y = middle.y + altitude * step;
      const hit = new T.Raycaster(alongPiles, direction, 0, step * 0.28).intersectObject(surface)[0];
      expect(hit?.object).toBeInstanceOf(T.InstancedMesh);
    }
  });

  it('batches added districts into the same number of draws and releases owned GPU resources', () => {
    const draws = (surface: T.Group) => {
      const meshes: T.Mesh[] = [];
      surface.traverse((part) => { if (part instanceof T.Mesh) meshes.push(part); });
      return meshes;
    };
    const six = chart(6), many = chart(36);
    expect(draws(many.surface)).toHaveLength(draws(six.surface).length);
    const meshes = draws(many.surface);
    const resources = new Set<{ dispose(): void }>();
    const shared = new Set<{ dispose(): void }>();
    for (const mesh of meshes) {
      if (mesh instanceof T.InstancedMesh) resources.add(mesh);
      (mesh.geometry.userData.shared === true ? shared : resources).add(mesh.geometry);
      const material = mesh.material as T.Material;
      const owner = sharedSurface(material) || material.userData.shared === true ? shared : resources;
      // Surface-library maps remain live with the other atlas. Per-atlas water
      // and terrain maps, including normal relief, must still be released.
      for (const value of Object.values(material)) if (value instanceof T.Texture) owner.add(value);
      if (owner === shared || !(mesh instanceof T.InstancedMesh)) owner.add(material);
    }
    const releases = [...resources].map((resource) => vi.spyOn(resource, 'dispose'));
    const retained = [...shared].map((resource) => vi.spyOn(resource, 'dispose'));
    charts.pop();
    try {
      dispose(many.surface);
      for (const released of releases) expect(released).toHaveBeenCalledOnce();
      for (const preserved of retained) expect(preserved).not.toHaveBeenCalled();
    } finally {
      for (const spy of [...releases, ...retained]) spy.mockRestore();
    }
  });

  it.each(['rural', 'track', 'cobbled', 'avenue'] as const)('walks every %s bridge without stepping into water or another road’s rails', (grade) => {
    const result = chart(6, [4, 4000, 130, 9, 870, 27], 26, 38, true, grade);
    expect(result.roads).toEqual([[0, 1], [1, 2], [2, 3], [3, 4], [4, 5]]);
    const surface = walkSurface(result.ground, result.obstacles, result.scale);
    for (const [index, [a, b]] of result.roads.entries()) {
      const from = result.positions[a]!, to = result.positions[b]!;
      let at = { x: from.x, y: from.y, z: from.z };
      for (const point of result.paths[index]!.slice(1)) {
        for (let i = 0; i < 2048; i++) {
          const dx = point.x - at.x, dz = point.z - at.z, distance = Math.hypot(dx, dz);
          if (distance < 1e-7) break;
          const stride = Math.min(1, result.scale * .12 / distance);
          const next = surface.move(at, dx * stride, dz * stride);
          if (Math.hypot(next.x - at.x, next.z - at.z) < 1e-9) break;
          at = next;
        }
        expect(Math.hypot(at.x - point.x, at.z - point.z), `route ${a}->${b} knot ${point.toArray()} at ${JSON.stringify(at)}; bare ${walkSurface(result.ground, [], result.scale).grounded(point.x, point.z)}; occupied ${surface.grounded(point.x, point.z)}`).toBeLessThan(0.001);
      }
      expect(at.x, `bridge ${a} to ${b}; start ${from.toArray()}; end ${to.toArray()}; stopped ${JSON.stringify(at)}`).toBeCloseTo(to.x, 5);
      expect(at.z).toBeCloseTo(to.z, 5);
      expect(at.y).toBeCloseTo(to.y, 5);
    }
    // The first faces are the same pitched bridge sections used by the renderer.
    for (const [a, b, c] of result.ground.slice(0, result.roads.length * 4)) {
      const center = v().add(a).add(b).add(c).divideScalar(3);
      expect(surface.height(center.x, center.z)).toBeCloseTo(ground(result.surface, center.x, center.z), 5);
    }
  });
});

it('connects only occupied plots and carries the lane all the way up to each front gate', () => {
  const { roads, positions, surface, scale } = chart(6, [1, 0, 0, 990, 0, 4146], 44, 25);
  expect(roads).toHaveLength(2);
  expect(new Set(roads.flat())).toEqual(new Set([0, 3, 5]));
  for (const i of [0, 3, 5]) {
    const at = positions[i]!;
    for (const z of [1.6, 1.9, 2.2, 2.5, 2.8])
      expect(ground(surface, at.x, at.z + z * scale)).toBeGreaterThan(at.y + 0.01 * scale);
  }
});
