import * as T from 'three';
import { expect, it } from 'vitest';
import { batch } from './models.ts';
import { canopyTree, ivyCascade, meadowClump } from './vegetation.ts';

function inspect(root: T.Object3D) {
  root.updateWorldMatrix(true, true);
  const point = new T.Vector3(), matrix = new T.Matrix4();
  const points: number[] = [];
  let radius = 0, top = 0, bottom = Infinity, triangles = 0, draws = 0, instances = 0;
  root.traverse((part) => {
    if (!(part instanceof T.Mesh)) return;
    draws++;
    const vertices = part.geometry.getAttribute('position');
    const copies = part instanceof T.InstancedMesh ? part.count : 1;
    instances += copies;
    triangles += copies * (part.geometry.index?.count ?? vertices.count) / 3;
    for (let i = 0; i < copies; i++) {
      matrix.copy(part.matrixWorld);
      if (part instanceof T.InstancedMesh) {
        const local = new T.Matrix4();
        part.getMatrixAt(i, local);
        matrix.multiply(local);
      }
      for (let j = 0; j < vertices.count; j++) {
        point.fromBufferAttribute(vertices, j).applyMatrix4(matrix);
        radius = Math.max(radius, Math.hypot(point.x, point.z));
        top = Math.max(top, point.y);
        bottom = Math.min(bottom, point.y);
        points.push(...point.toArray().map((n) => Number(n.toFixed(5))));
      }
    }
  });
  return { radius, top, bottom, triangles, draws, instances, points };
}

it('keeps every seeded tree inside the route-clearance envelope before and after batching', () => {
  for (const tone of ['green', 'blossom', 'amber'] as const) {
    for (const seed of [0, 1, 42, 517, 8080, 0xffffffff]) {
      const tree = canopyTree(new T.Group(), seed, tone);
      const before = inspect(tree);
      expect(before.radius).toBeLessThanOrEqual(0.44);
      expect(before.top).toBeLessThanOrEqual(1);
      expect(before.bottom).toBeGreaterThanOrEqual(-0.005);
      expect(before.triangles).toBeLessThanOrEqual(tone === 'blossom' ? 5200 : 2600);
      expect(tree.getObjectByName('branches')!.children).toHaveLength(5);
      batch(tree);
      const after = inspect(tree);
      expect(after.draws).toBe(tone === 'blossom' ? 5 : 3);
      expect(after.instances).toBeLessThanOrEqual(tone === 'blossom' ? 215 : 115);
      expect(after.radius).toBeCloseTo(before.radius, 5);
      expect(after.top).toBeCloseTo(before.top, 5);
      expect(after.triangles).toBe(before.triangles);
    }
  }
});

it('repeats a seed, varies the canopy orientation and preserves tree structure between leaf and blossom tones', () => {
  const tree = (seed: number, tone: 'green' | 'blossom' = 'green') => inspect(canopyTree(new T.Group(), seed, tone));
  expect(tree(42).points).toEqual(tree(42).points);
  const green = canopyTree(new T.Group(), 42), pink = canopyTree(new T.Group(), 42, 'blossom');
  expect(inspect(green.getObjectByName('trunk')!).points).toEqual(inspect(pink.getObjectByName('trunk')!).points);
  expect(inspect(green.getObjectByName('branches')!).points).toEqual(inspect(pink.getObjectByName('branches')!).points);
  expect(tree(42).points).not.toEqual(tree(900).points);
});

it('keeps dense ground cover in its placement envelope and ivy below the turf edge', () => {
  for (const seed of [0, 42, 517]) {
    const flowers = meadowClump(new T.Group(), seed), before = inspect(flowers);
    expect(before.radius).toBeLessThan(0.28);
    expect(before.top).toBeLessThan(0.44);
    expect(before.bottom).toBeGreaterThanOrEqual(-0.025);
    expect(before.triangles).toBeLessThan(900);
    batch(flowers);
    expect(inspect(flowers).draws).toBe(4);
    const ivy = inspect(ivyCascade(new T.Group(), seed));
    expect(ivy.top).toBeLessThan(0.025);
    expect(ivy.bottom).toBeGreaterThan(-1.04);
    expect(ivy.radius).toBeLessThan(0.25);
  }
});
