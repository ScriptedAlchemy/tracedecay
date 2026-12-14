import * as T from 'three';
import { expect, it, vi } from 'vitest';
import { batch, dispose, v } from './models.ts';
import { cobbledStrip, gardenPath, pavingTop } from './stonework.ts';
import { surface } from './surfaces.ts';
import { walkingObstacles } from './walking.ts';

function meshes(root: T.Object3D) {
  const result: T.Mesh<T.BufferGeometry, T.Material>[] = [];
  root.traverse(part => { if (part instanceof T.Mesh) result.push(part); });
  return result;
}

it.each([gardenPath, cobbledStrip])('keeps paving inside the lane with a shallow, finite walking face (%s)', build => {
  for (const [length, width] of [[0.008, 0.012], [0.237, 0.075], [0.71, 0.145]]) {
    const root = build(new T.Group(), length!, width!, 42);
    root.updateMatrixWorld(true);
    const bounds = new T.Box3().setFromObject(root);
    expect(bounds.min.x).toBeCloseTo(-length! / 2, 7);
    expect(bounds.max.x).toBeCloseTo(length! / 2, 7);
    expect(bounds.min.z).toBeCloseTo(-width! / 2, 7);
    expect(bounds.max.z).toBeCloseTo(width! / 2, 7);
    expect(bounds.min.y).toBe(0);
    expect(bounds.max.y).toBeCloseTo(pavingTop, 7);
    // These visible stones follow the authoritative ground; they must not each
    // allocate a body obstacle that every guided movement sample has to scan.
    expect(walkingObstacles(root)).toEqual([]);
    for (const stone of meshes(root).filter(part => part.name === 'path-sett')) {
      const ray = new T.Raycaster(stone.getWorldPosition(v()).setY(0.02), v(0, -1, 0));
      const hit = ray.intersectObject(stone)[0];
      expect(hit).toBeDefined();
      expect(hit!.point.y).toBeCloseTo(pavingTop, 7);
      expect(stone.geometry.getAttribute('position').array.every(Number.isFinite)).toBe(true);
      expect(stone.geometry.getAttribute('normal').array.every(Number.isFinite)).toBe(true);
    }
    dispose(root);
  }
});

it('feathers garden bedding into the ground and keeps grit below the stone faces', () => {
  const root = gardenPath(new T.Group(), 0.32, 0.075, 42);
  root.updateMatrixWorld(true);
  const bed = root.getObjectByName('path-bedding') as T.Mesh;
  const vertices = bed.geometry.getAttribute('position');
  const point = v();
  let buriedEdges = 0;
  for (let i = 0; i < vertices.count; i++) {
    point.fromBufferAttribute(vertices, i).applyMatrix4(bed.matrixWorld);
    if (Math.abs(point.x) > 0.159 || Math.abs(point.z) > 0.035) {
      expect(point.y).toBe(0);
      buriedEdges++;
    }
  }
  expect(buriedEdges).toBeGreaterThan(8);
  const detail = meshes(root).filter(part => part.name === 'path-moss' || part.name === 'path-grit');
  expect(detail.length).toBeGreaterThan(0);
  for (const fleck of detail) {
    const bounds = new T.Box3().setFromObject(fleck);
    expect(bounds.max.y).toBeLessThan(pavingTop);
    const ray = new T.Raycaster(fleck.getWorldPosition(v()).setY(0.02), v(0, -1, 0));
    const support = ray.intersectObject(bed)[0];
    expect(support).toBeDefined();
    expect(bounds.min.y).toBeCloseTo(support!.point.y, 7);
  }
  expect(bed.material).toBe(surface('earth'));
  expect(root.userData.roadGrade).toBeUndefined();
  dispose(root);
});

it('supports exposed stones at tapered lane ends and outside courses down to soil', () => {
  for (const build of [gardenPath, cobbledStrip]) {
    const root = build(new T.Group(), 0.237, 0.075, 42);
    root.updateMatrixWorld(true);
    let exposed = 0;
    for (const stone of meshes(root).filter(part => part.name === 'path-sett')) {
      const bounds = new T.Box3().setFromObject(stone);
      if (Math.abs(stone.position.x) < 0.237 * 0.4 && Math.abs(stone.position.z) < 0.075 * 0.35) continue;
      exposed++;
      expect(bounds.min.y).toBeCloseTo(0, 7);
      const center = bounds.getCenter(v());
      // A low horizontal ray must hit masonry, not pass through an air gap
      // beneath the retained shoulder when the surrounding bedding tapers out.
      const ray = new T.Raycaster(v(bounds.min.x - 0.01, 0.0001, center.z), v(1, 0, 0));
      const hit = ray.intersectObject(stone)[0];
      expect(hit).toBeDefined();
      expect(hit!.point.y).toBeCloseTo(0.0001, 7);
    }
    expect(exposed).toBeGreaterThan(8);
    dispose(root);
  }
});

it('lays the same fitted courses for a seed without allocating per-stone resources', () => {
  const a = gardenPath(new T.Group(), 0.29, 0.075, 42);
  const b = gardenPath(new T.Group(), 0.29, 0.075, 42);
  const c = gardenPath(new T.Group(), 0.29, 0.075, 43);
  const placement = (root: T.Group) => meshes(root).map(part => [part.position.toArray(),
    part.rotation.toArray(), part.scale.toArray(), part.userData.tint]);
  expect(placement(a)).toEqual(placement(b));
  expect(placement(a)).not.toEqual(placement(c));
  const parts = [...meshes(a), ...meshes(b), ...meshes(c)];
  expect(new Set(parts.map(part => part.geometry)).size).toBe(2);
  expect(new Set(parts.map(part => part.material)).size).toBe(2);
  expect(parts.every(part => part.geometry.hasAttribute('uv'))).toBe(true);
  expect(parts.every(part => part.material instanceof T.MeshStandardMaterial && part.material.bumpMap)).toBe(true);
  [a, b, c].forEach(dispose);
});

it('batches many strips into two draws, preserving bounds and releasing owned GPU resources once', () => {
  const parent = new T.Group(), root = new T.Group();
  parent.add(root);
  for (let i = 0; i < 24; i++) {
    const path = (i % 2 ? cobbledStrip : gardenPath)(root, 0.29, 0.075, i);
    path.position.set(i % 6, 0.2, Math.floor(i / 6));
    path.rotation.y = i * 0.21;
  }
  root.updateMatrixWorld(true);
  const before = new T.Box3().setFromObject(root);
  const count = meshes(root).length;
  batch(root);
  root.updateMatrixWorld(true);
  const after = new T.Box3().setFromObject(root), draws = meshes(root) as T.InstancedMesh[];
  expect(draws).toHaveLength(2);
  expect(draws.every(draw => draw instanceof T.InstancedMesh)).toBe(true);
  expect(draws.reduce((sum, draw) => sum + draw.count, 0)).toBe(count);
  expect(before.min.distanceTo(after.min)).toBeLessThan(0.000001);
  expect(before.max.distanceTo(after.max)).toBeLessThan(0.000001);
  const instanceListeners = draws.map(resource => {
    const listener = vi.fn();
    resource.addEventListener('dispose', listener);
    return listener;
  });
  const sharedGeometry = [...new Set(draws.map(draw => draw.geometry))];
  const geometryReleased = vi.fn();
  for (const geometry of sharedGeometry) geometry.addEventListener('dispose', geometryReleased);
  const remaining = cobbledStrip(new T.Group(), 0.29, 0.075, 42);
  expect(meshes(remaining).every(part => sharedGeometry.includes(part.geometry))).toBe(true);
  const materialDisposal = vi.fn();
  surface('stone').addEventListener('dispose', materialDisposal);
  surface('earth').addEventListener('dispose', materialDisposal);
  dispose(root);
  expect(parent.children).toEqual([]);
  expect(instanceListeners.every(listener => listener.mock.calls.length === 1)).toBe(true);
  expect(geometryReleased).not.toHaveBeenCalled();
  expect(materialDisposal).not.toHaveBeenCalled();
  remaining.updateMatrixWorld(true);
  expect(new T.Raycaster(new T.Vector3(0, 1, 0), new T.Vector3(0, -1, 0))
    .intersectObject(remaining, true)).not.toHaveLength(0);
  for (const geometry of sharedGeometry) geometry.removeEventListener('dispose', geometryReleased);
  dispose(remaining);
  surface('stone').removeEventListener('dispose', materialDisposal);
  surface('earth').removeEventListener('dispose', materialDisposal);
});
