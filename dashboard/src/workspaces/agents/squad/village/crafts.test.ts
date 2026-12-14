import * as T from 'three';
import { describe, expect, it } from 'vitest';
import { boatDesign, boatDesigns, gardenSpirit, riverboat } from './crafts.ts';
import { batch, dispose, v } from './models.ts';
import { surface } from './surfaces.ts';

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
    if (part.material instanceof T.MeshStandardMaterial && part.material.bumpMap) {
      const uv = part.geometry.getAttribute('uv');
      expect(uv?.count).toBe(position.count);
      expect(Array.from(uv.array).every(Number.isFinite)).toBe(true);
    }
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
  it('uses all ten designs for stable PR seeds', () => {
    expect(new Set(boatDesigns).size).toBe(10);
    expect(Array.from({ length: 10 }, (_, i) => boatDesign(i + 100))).toEqual(boatDesigns);
  });

  it('preserves lantern and barrel metal while finishing the raw boat fittings', () => {
    const boat = riverboat(new T.Group(), 'open', 42);
    const lantern = boat.getObjectByName('caged-lantern')!;
    const barrel = boat.getObjectByName('staved-barrel')!;
    const frame: T.Mesh[] = [];
    lantern.traverse(part => {
      if (part instanceof T.Mesh && !(part.material instanceof T.MeshBasicMaterial)) frame.push(part);
    });
    expect(frame.length).toBeGreaterThan(0);
    for (const part of frame) expect(part.material).toBe(surface('metal'));
    const hoopMaterials: T.Material[] = [];
    barrel.traverse(part => {
      if (part instanceof T.Mesh && !Array.isArray(part.material) && part.userData.tint === '#4d4542')
        hoopMaterials.push(part.material);
    });
    expect(hoopMaterials).toEqual(Array(4).fill(surface('metal')));
    const mast = boat.getObjectByName('mast') as T.Mesh;
    expect(mast.material).toBe(surface('timber'));
    dispose(boat);
  });

  it.each(boatDesigns)('keeps the %s within its berth with a legible flag in both configurations', design => {
    for (const state of ['open', 'draft'] as const) {
      const boat = riverboat(new T.Group(), state, 17, 'PR #52', design);
      const flag = boat.getObjectByName('pennant')!;
      expect(flag.children.filter(child => child.userData.label === 'PR #52')).toHaveLength(2);
      const { bounds } = batchedBounds(boat);
      expect(bounds.min.y).toBeLessThan(0);
      expect(bounds.max.y).toBeLessThan(3.4);
      expect(Math.max(-bounds.min.x, bounds.max.x)).toBeLessThan(1.1);
      expect(Math.max(-bounds.min.z, bounds.max.z)).toBeLessThan(1.7);
    }
  });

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

  it('prints only the supplied label, facing out on both sides of the pennant', () => {
    const parent = new T.Group();
    const bare = riverboat(parent, 'unknown', 42);
    expect(bare.getObjectByName('lettering')).toBeUndefined();
    dispose(bare);

    const label = 'PR #7241';
    const boat = riverboat(parent, 'draft', 42, label);
    const flag = boat.getObjectByName('pennant')!;
    const faces = flag.children.filter((p): p is T.Mesh => p instanceof T.Mesh && p.name === 'lettering');
    expect(faces.map(m => m.userData.label)).toEqual([label, label]);
    boat.updateMatrixWorld();
    // Shoot through the actual cloth. The ink must be the nearest visible mesh
    // from each side and its glyphs must read in reverse local x on the back.
    const ray = new T.Raycaster();
    const [port, starboard] = faces.map((face, i) => {
      const side = i === 0 ? -1 : 1;
      const direction = v(0, 0, -side).transformDirection(flag.matrixWorld);
      const positions = face.geometry.getAttribute('position');
      const index = face.geometry.getIndex()!;
      const triangle = new T.Triangle();
      let visible = 0;
      for (let j = 0; j < index.count; j += 3) {
        triangle.a.fromBufferAttribute(positions, index.getX(j));
        triangle.b.fromBufferAttribute(positions, index.getX(j + 1));
        triangle.c.fromBufferAttribute(positions, index.getX(j + 2));
        const origin = flag.localToWorld(triangle.getMidpoint(v())).sub(direction);
        ray.set(origin, direction);
        if (ray.intersectObject(flag)[0]?.object === face) visible += triangle.getArea();
      }
      expect(visible).toBeGreaterThan(0.05);
      return positions.getX(positions.count - 1) - positions.getX(0);
    });
    expect(port).toBeLessThan(0);
    expect(starboard).toBeCloseTo(-port!, 5);
    batchedBounds(boat);
  });

  it.each([
    ['open', new T.Box3(v(-0.02, 0.43, 0.51), v(0.46, 1.46, 0.97))],
    ['draft', new T.Box3(v(-0.38, 0.39, 0.21), v(0.02, 1.41, 0.61))],
  ] as const)('leaves room above the %s deck for the operator', (state, station) => {
    const boat = riverboat(new T.Group(), state, 42);
    boat.updateMatrixWorld();
    boat.traverse(part => {
      if (!(part instanceof T.Mesh)) return;
      const positions = part.geometry.getAttribute('position');
      const index = part.geometry.getIndex();
      const triangle = new T.Triangle();
      const vertex = (i: number, out: T.Vector3) =>
        out.fromBufferAttribute(positions, index?.getX(i) ?? i).applyMatrix4(part.matrixWorld);
      for (let i = 0; i < (index?.count ?? positions.count); i += 3) {
        vertex(i, triangle.a);
        vertex(i + 1, triangle.b);
        vertex(i + 2, triangle.c);
        if (station.intersectsTriangle(triangle)) {
          throw new Error(`${part.name || part.parent?.name} obstructs the forward deck`);
        }
      }
    });
    dispose(boat);
  });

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
