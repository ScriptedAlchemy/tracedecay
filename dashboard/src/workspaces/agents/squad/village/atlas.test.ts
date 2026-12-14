import * as T from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { atlas } from './atlas.ts';
import { dispose, v } from './models.ts';
import type * as paint from './paint.ts';
import { walkSurface } from './walking.ts';

vi.mock('./paint.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof paint>()),
  paper: () => ({
    c: { fillRect() {}, translate() {}, scale() {} }, dab() {}, wash: () => '#378a9c', finish: () => new T.Texture(),
  }),
}));

const charts: ReturnType<typeof atlas>[] = [];
const middle = v(-18, 1.2, 27);
function chart(count: number, files?: readonly number[], width = 26, depth = 38) {
  const result = atlas(count, 42, middle, width, depth, files);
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
    const { positions, surface, scale } = chart(2, [4, 4000], 32, 17);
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
    const alongPiles = center.clone().addScaledVector(direction, -0.14 * step).addScaledVector(side, 0.032 * step);
    for (const altitude of [0.001, 0.045]) {
      alongPiles.y = middle.y + altitude * step;
      const hit = new T.Raycaster(alongPiles, direction, 0, step * 0.28).intersectObject(surface)[0];
      expect(hit?.object).toBeInstanceOf(T.InstancedMesh);
    }
  });

  it('batches added districts into the same number of draws and releases their GPU resources', () => {
    const draws = (surface: T.Group) => {
      const meshes: T.Mesh[] = [];
      surface.traverse((part) => { if (part instanceof T.Mesh) meshes.push(part); });
      return meshes;
    };
    const six = chart(6), many = chart(36);
    expect(draws(many.surface)).toHaveLength(draws(six.surface).length);
    const meshes = draws(many.surface);
    const resources = new Set<{ dispose(): void }>();
    for (const mesh of meshes) {
      if (mesh instanceof T.InstancedMesh) resources.add(mesh);
      resources.add(mesh.geometry);
      if (mesh.material instanceof T.MeshBasicMaterial && mesh.material.map) resources.add(mesh.material.map);
      if (!(mesh instanceof T.InstancedMesh)) resources.add(mesh.material as T.Material);
    }
    const releases = [...resources].map((resource) => vi.spyOn(resource, 'dispose'));
    charts.pop();
    dispose(many.surface);
    for (const released of releases) {
      expect(released).toHaveBeenCalledOnce();
      released.mockRestore();
    }
  });

  it('walks every diagonal bridge at its rendered deck height without stepping into water', () => {
    const result = chart(6, [4, 4000, 130, 9, 870, 27]);
    const surface = walkSurface(result.ground, result.obstacles, result.scale);
    for (const [a, b] of result.roads) {
      const from = result.positions[a]!, to = result.positions[b]!;
      let at = { x: from.x, y: from.y, z: from.z };
      const dx = (to.x - from.x) / 160, dz = (to.z - from.z) / 160;
      for (let i = 0; i < 160; i++) at = surface.move(at, dx, dz);
      expect(at.x).toBeCloseTo(to.x, 5);
      expect(at.z).toBeCloseTo(to.z, 5);
      expect(at.y).toBeCloseTo(to.y, 5);
      const center = from.clone().lerp(to, 0.5);
      const across = v(-(to.z - from.z), 0, to.x - from.x).normalize();
      center.addScaledVector(across, result.scale * 2.3);
      expect(surface.height(center.x, center.z)).toBeUndefined();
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
