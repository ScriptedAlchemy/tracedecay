import * as T from 'three';
import { describe, expect, it } from 'vitest';
import { gardenSpirit, riverboat } from './crafts.ts';
import { batch, dispose, v } from './models.ts';

function measure(root: T.Group, instanced: boolean) {
  const bounds = new T.Box3();
  const instance = new T.Matrix4();
  const matrix = new T.Matrix4();
  const vertex = v();
  let count = 0;
  let radius = 0;
  root.updateWorldMatrix(true, true);
  root.traverse((part) => {
    if (!(part instanceof T.Mesh)) return;
    const draw = part instanceof T.InstancedMesh ? part : undefined;
    expect(Boolean(draw)).toBe(instanced);
    const position = part.geometry.getAttribute('position');
    for (let i = 0; i < (draw?.count ?? 1); i++) {
      matrix.copy(part.matrixWorld);
      if (draw) {
        draw.getMatrixAt(i, instance);
        matrix.multiply(instance);
      }
      for (let j = 0; j < position.count; j++) {
        vertex.fromBufferAttribute(position, j).applyMatrix4(matrix);
        bounds.expandByPoint(vertex);
        radius = Math.max(radius, Math.hypot(vertex.x, vertex.z));
      }
      count++;
    }
  });
  expect(count).toBeGreaterThan(0);
  expect([...bounds.min.toArray(), ...bounds.max.toArray()].every(Number.isFinite)).toBe(true);
  return { bounds, count, radius };
}

function batchedBounds(root: T.Group) {
  const before = measure(root, false);
  batch(root);
  const after = measure(root, true);
  expect(after.count).toBe(before.count);
  expect(after.bounds.min.distanceTo(before.bounds.min)).toBeLessThan(0.00001);
  expect(after.bounds.max.distanceTo(before.bounds.max)).toBeLessThan(0.00001);
  dispose(root);
  expect(root.parent).toBeNull();
  return after;
}

describe('village crafts', () => {
  it.each(['unknown', 'draft', 'repair', 'open', 'approved', 'merged', 'closed'] as const)(
    'batches the %s riverboat at the waterline',
    (state) => {
      const parent = new T.Group();
      const boat = riverboat(parent, state, 42);
      expect(boat.parent).toBe(parent);
      const { bounds } = batchedBounds(boat);
      const size = bounds.getSize(v());
      expect(size.x).toBeLessThanOrEqual(1.75);
      expect(size.z).toBeCloseTo(3.2, 1);
      expect(size.y).toBeGreaterThan(3);
      expect(size.y).toBeLessThanOrEqual(3.6);
      expect(bounds.min.y).toBeLessThan(0);
      expect(bounds.max.z).toBeGreaterThan(-bounds.min.z);
    },
  );

  it.each([42, 900, 1700])(
    'batches the garden spirit and its raised flower bed at ground level for seed %i',
    (seed) => {
      const parent = new T.Group();
      const spirit = gardenSpirit(parent, seed);
      expect(spirit.parent).toBe(parent);
      const { bounds, radius } = batchedBounds(spirit);
      expect(bounds.min.y).toBeCloseTo(0, 5);
      expect(bounds.max.y).toBeGreaterThan(2.4);
      expect(bounds.max.y).toBeLessThan(2.6);
      expect(radius).toBeCloseTo(1.22, 1);
    },
  );
});
