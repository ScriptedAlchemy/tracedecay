import * as T from 'three';
import { expect, it, vi } from 'vitest';
import { treeAt } from '../../../../../scripts/bramblewick-blender/streetPreview.ts';
import { batch, dispose, v } from './models.ts';
import { region } from './region.ts';
import { appleTree } from './signals.ts';
import { orchardTree, streetTree } from './streetTrees.ts';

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

it('repeats seeded detail without moving tree anchors, scales or named orchard fruit', () => {
  const a = streetTree(new T.Group(), 0, 42, colors), b = streetTree(new T.Group(), 0, 42, colors);
  const c = streetTree(new T.Group(), 0, 517, colors);
  expect(inspect(a).points).toEqual(inspect(b).points);
  expect(inspect(a).points).not.toEqual(inspect(c).points);
  const street = new T.Group();
  treeAt(street, { ...region(42), tree: 2 }, 7, -11, 42, 0.65);
  expect(street.children[0]!.position.toArray()).toEqual([7, 0, -11]);
  expect(street.children[0]!.scale.toArray()).toEqual([0.65, 0.65, 0.65]);
  const orchard = new T.Group();
  appleTree(orchard, -4.2, 1.03);
  expect(orchard.children[0]!.position.toArray()).toEqual([-4.2, 0, 1.03]);
  const fruit = orchard.children[0]!.children.filter(part => part.name === 'apple');
  expect(fruit).toHaveLength(9);
  for (const [i, part] of fruit.entries()) expect(part.position.toArray()).toEqual([
    1.01 * Math.sin(i * 2.4), 1.98 + 0.48 * Math.cos(i * 2.4), 0.85 + 0.13 * Math.sin(i),
  ]);
  for (const root of [a, b, c, street, orchard]) dispose(root);
});

it('keeps the orchard envelope and releases per-tree buffers without invalidating live shared profiles', () => {
  const parent = new T.Group(), first = orchardTree(parent), second = orchardTree(parent);
  const before = inspect(first);
  expect(new T.Box3(v(-1.520001, -1e-6, -1.080001), v(1.520001, 3.440001, 1.130001))
    .containsBox(before.bounds)).toBe(true);
  expect(before.triangles).toBeLessThanOrEqual(5000);
  batch(first); batch(second);
  expect(inspect(first).draws).toBeLessThanOrEqual(5);
  const profiles = new Set<T.BufferGeometry>(), buffers: T.InstancedMesh[] = [];
  first.traverse(part => {
    if (!(part instanceof T.InstancedMesh)) return;
    profiles.add(part.geometry); buffers.push(part);
  });
  const retained = [...profiles].map(profile => vi.spyOn(profile, 'dispose'));
  const released = buffers.map(buffer => vi.spyOn(buffer, 'dispose'));
  try {
    dispose(first);
    for (const spy of retained) expect(spy).not.toHaveBeenCalled();
    for (const spy of released) expect(spy).toHaveBeenCalledOnce();
    expect(inspect(second).bounds.min.distanceTo(before.bounds.min)).toBeLessThan(1e-6);
    expect(inspect(second).bounds.max.distanceTo(before.bounds.max)).toBeLessThan(1e-6);
  } finally {
    for (const spy of [...retained, ...released]) spy.mockRestore();
    dispose(second);
  }
});
