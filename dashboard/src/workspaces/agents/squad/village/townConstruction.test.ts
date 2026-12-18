import * as T from 'three';
import { expect, it } from 'vitest';
import { house } from '../../../../../scripts/bramblewick-blender/roundHouse.ts';
import { districtHouses } from './signals.ts';
import { landmark } from './landscape.ts';
import { batch, dispose, v } from './models.ts';

function bounds(root: T.Object3D) {
  root.updateWorldMatrix(true, true);
  const result = new T.Box3(), point = v(), matrix = new T.Matrix4(), instance = new T.Matrix4();
  root.traverse(part => {
    if (!(part instanceof T.Mesh)) return;
    const draw = part instanceof T.InstancedMesh ? part : undefined;
    const positions = part.geometry.getAttribute('position');
    for (let i = 0; i < (draw?.count ?? 1); i++) {
      matrix.copy(part.matrixWorld);
      if (draw) {
        draw.getMatrixAt(i, instance);
        matrix.multiply(instance);
      }
      for (let j = 0; j < positions.count; j++)
        result.expandByPoint(point.fromBufferAttribute(positions, j).applyMatrix4(matrix));
    }
  });
  return result;
}

it('keeps the round house envelope and authored roof while giving its entrance a real reveal', () => {
  const roof = new T.MeshStandardMaterial({ color: '#a54f38' });
  const home = house(new T.Group(), roof, 0, 0, 1, 0, '#ffe1a6');
  const before = bounds(home);
  expect(before.min.x).toBeCloseTo(-1.74, 5);
  expect(before.max.x).toBeCloseTo(1.74, 5);
  expect(before.min.z).toBeCloseTo(-1.74, 5);
  expect(before.max.z).toBeCloseTo(1.965, 5);
  expect(before.min.y).toBeCloseTo(-0.03, 5);
  expect(before.max.y).toBeCloseTo(5.47, 5);
  const covering = home.getObjectByName('curved-roof-courses')!;
  expect(covering.children.length).toBeGreaterThan(100);
  expect(covering.children.length).toBeLessThan(180);
  for (const part of covering.children) expect((part as T.Mesh).material).toBe(roof);
  const ray = new T.Raycaster(v(0.35, 0.65, 3), v(0, 0, -1));
  const frame = ray.intersectObject(home)[0]!.point.z;
  ray.ray.origin.x = 0.07;
  expect(frame - ray.intersectObject(home)[0]!.point.z).toBeGreaterThan(0.025);
  batch(home);
  const after = bounds(home);
  expect(after.min.distanceTo(before.min)).toBeLessThan(0.00001);
  expect(after.max.distanceTo(before.max)).toBeLessThan(0.00001);
  dispose(home);
});

it.each([
  [0, 42, []], [4, 42, []], [5, 42, [2]], [9, 42, [3, 4]],
  [18, 42, [4, 5, 5, 5]], [24, 42, [4, 5, 5, 5, 4]],
  [63, 42, [7, 7, 7, 7, 7]], [1_000_000, 42, [7, 7, 7, 7, 7]], [9, 43, [4, 4]],
] as const)('preserves the district layout and floor counts for population %i, seed %i',
  (population, seed, expected) => {
    const district = new T.Group();
    districtHouses(district, population, seed);
    expect(district.children).toHaveLength(expected.length);
    const sites = [[-1.8, -1.45], [1.76, -1.42], [0, -2.36], [-2.46, 0.25], [2.46, 0.25]];
    // The original chamfered roof deck sets the lot width; its depth is 1.52.
    const reach = 0.36 + 0.525 * Math.cos(0.73) + 0.095 * 0.93 * Math.sin(0.73);
    for (const [i, home] of district.children.entries()) {
      expect(home.position.toArray()).toEqual([sites[i]![0], 0, sites[i]![1]]);
      expect(home.getObjectsByProperty('name', 'storey')).toHaveLength(expected[i]!);
      expect(home.getObjectsByProperty('name', 'district-entry')).toHaveLength(1);
      const box = bounds(home).translate(home.position.clone().negate());
      expect(box.min.x).toBeCloseTo(-reach, 5);
      expect(box.max.x).toBeCloseTo(reach, 5);
      expect(box.min.z).toBeCloseTo(-0.76, 5);
      expect(box.max.z).toBeCloseTo(0.76, 5);
      expect(box.min.y).toBeCloseTo(0, 5);
      expect(box.max.y).toBeCloseTo(expected[i]! * 0.81 + 1, 5);
    }
    dispose(district);
  });

it('repeats a seeded district exactly and batches its detailed homes into shared draws', () => {
  const first = new T.Group(), repeated = new T.Group();
  districtHouses(first, 63, 42);
  districtHouses(repeated, 63, 42);
  const fingerprint = (root: T.Group) => {
    root.updateWorldMatrix(true, true);
    const parts: unknown[] = [];
    root.traverse(part => {
      if (part instanceof T.Mesh)
        parts.push([part.geometry.uuid, part.userData.tint, ...part.matrixWorld.elements]);
    });
    return parts;
  };
  expect(fingerprint(first)).toEqual(fingerprint(repeated));
  const before = bounds(first);
  batch(first);
  const draws: T.InstancedMesh[] = [];
  first.traverse(part => { if (part instanceof T.InstancedMesh) draws.push(part); });
  expect(draws.length).toBeLessThanOrEqual(12);
  expect(new Set(draws.map(draw => draw.material)).size).toBeLessThanOrEqual(4);
  const after = bounds(first);
  expect(after.min.distanceTo(before.min)).toBeLessThan(0.00001);
  expect(after.max.distanceTo(before.max)).toBeLessThan(0.00001);
  dispose(first);
  dispose(repeated);
});

it('gives the distant library the same recessed arched doorway as the other landmark families', () => {
  const library = new T.Group();
  landmark(library, 'library', 42);
  library.updateWorldMatrix(true, true);
  const ray = new T.Raycaster(v(0.43, 0.5, 3), v(0, 0, -1));
  const frame = ray.intersectObject(library)[0]!.point.z;
  ray.ray.origin.x = 0.1;
  expect(frame - ray.intersectObject(library)[0]!.point.z).toBeGreaterThan(0.04);
  dispose(library);
});
