import * as T from 'three';
import { expect, it } from 'vitest';
import { batch, dispose, v } from './models.ts';
import { streetTree } from './streetTrees.ts';

const colors = ['#294b31', '#3f6837', '#648c3d', '#94ad4a', '#c0c66c'];

function inspect(root: T.Object3D) {
  root.updateWorldMatrix(true, true);
  const bounds = new T.Box3(), points: number[] = [];
  const point = v(), world = new T.Matrix4(), instance = new T.Matrix4();
  const materials = new Set<T.Material>();
  let triangles = 0, draws = 0;
  root.traverse(part => {
    if (!(part instanceof T.Mesh)) return;
    draws++;
    materials.add(part.material as T.Material);
    const vertices = part.geometry.getAttribute('position');
    const count = part instanceof T.InstancedMesh ? part.count : 1;
    triangles += count * (part.geometry.index?.count ?? vertices.count) / 3;
    for (let i = 0; i < count; i++) {
      world.copy(part.matrixWorld);
      if (part instanceof T.InstancedMesh) {
        part.getMatrixAt(i, instance);
        world.multiply(instance);
      }
      for (let j = 0; j < vertices.count; j++) {
        point.fromBufferAttribute(vertices, j).applyMatrix4(world);
        bounds.expandByPoint(point);
        points.push(...point.toArray().map(value => Number(value.toFixed(5))));
      }
    }
  });
  return { bounds, points, triangles, draws, materials };
}

// These are the former trunk, crown and cone dimensions, independent of the
// replacement meshes. New leaves must not claim extra street/path clearance.
function streetEnvelope(kind: number) {
  const bounds = new T.Box3(v(-0.14, 0.01, -0.14), v(0.14, 1.43, 0.14));
  for (let j = 0; j < (kind === 1 ? 3 : 8); j++) {
    const center = kind === 1 ? v(0, 1.4 + j * 0.53, 0) :
      v(Math.cos(j * 2.4) * 0.57, 1.31 + j * 0.19, Math.sin(j * 2.4) * 0.57);
    const size = kind === 1 ? v(1 - j * 0.18, 0.84, 1 - j * 0.18) :
      v(0.72, kind === 2 ? 1.08 : 0.81, 0.74);
    bounds.expandByPoint(center.clone().sub(size));
    bounds.expandByPoint(center.add(size));
  }
  return bounds.expandByScalar(1e-6);
}

it.each([0, 1, 2])('keeps detailed street species %i grounded, bounded and inexpensive after batching', kind => {
  for (const seed of [0, 42, 517, 0xffffffff]) {
    const tree = streetTree(new T.Group(), kind, seed, colors), before = inspect(tree);
    expect(streetEnvelope(kind).containsBox(before.bounds)).toBe(true);
    expect(before.bounds.min.y).toBeCloseTo(0.01, 5);
    expect(before.bounds.max.y).toBeGreaterThan(kind === 2 ? 3.1 : 3);
    expect(before.triangles).toBeLessThanOrEqual(kind === 1 ? 3000 : 4240);
    expect([...before.materials].map(material => material.name).sort()).toEqual(['bramblewick-foliage', 'bramblewick-timber']);
    batch(tree);
    const after = inspect(tree);
    expect(after.triangles).toBe(before.triangles);
    expect(after.draws).toBeLessThanOrEqual(4);
    expect(after.bounds.min.distanceTo(before.bounds.min)).toBeLessThan(1e-6);
    expect(after.bounds.max.distanceTo(before.bounds.max)).toBeLessThan(1e-6);
    dispose(tree);
  }
});

it('repeats seeded detail', () => {
  const a = streetTree(new T.Group(), 0, 42, colors), b = streetTree(new T.Group(), 0, 42, colors);
  const c = streetTree(new T.Group(), 0, 517, colors);
  expect(inspect(a).points).toEqual(inspect(b).points);
  expect(inspect(a).points).not.toEqual(inspect(c).points);
  for (const root of [a, b, c]) dispose(root);
});
