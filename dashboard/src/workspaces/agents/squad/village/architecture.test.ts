import * as T from 'three';
import { describe, expect, it, vi } from 'vitest';
import { buildHome, type HomeStyle } from './architecture.ts';
import { batch, dispose, v } from './models.ts';
import * as paint from './paint.ts';

vi.mock('./paint.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof paint>()),
  leaves: vi.fn(() => new T.Texture()),
}));

const styles: HomeStyle[] = ['glasshouse', 'mill', 'observatory', 'library', 'forge', 'cottage'];
const stages = [0, 1, 2, 3] as const;

type Part = T.Mesh<T.BufferGeometry, T.Material>;

function parts(root: T.Group) {
  const meshes: Part[] = [];
  root.updateWorldMatrix(true, true);
  root.traverse((part) => {
    if (part instanceof T.Mesh) meshes.push(part);
  });
  return meshes;
}

function measure(meshes: Part[]) {
  const bounds = new T.Box3();
  const vertex = v();
  const matrix = new T.Matrix4();
  const instance = new T.Matrix4();
  let count = 0;
  for (const mesh of meshes) {
    const draw = mesh instanceof T.InstancedMesh ? mesh : undefined;
    const positions = mesh.geometry.getAttribute('position');
    for (let i = 0; i < (draw?.count ?? 1); i++) {
      matrix.copy(mesh.matrixWorld);
      if (draw) {
        draw.getMatrixAt(i, instance);
        matrix.multiply(instance);
      }
      for (let j = 0; j < positions.count; j++) {
        vertex.fromBufferAttribute(positions, j).applyMatrix4(matrix);
        bounds.expandByPoint(vertex);
      }
      count++;
    }
  }
  expect(count).toBeGreaterThan(0);
  expect([...bounds.min.toArray(), ...bounds.max.toArray()].every(Number.isFinite)).toBe(true);
  return { bounds, count };
}

function placement(mesh: Part) {
  return [mesh.geometry.id, ...mesh.matrixWorld.elements];
}

function finish(mesh: Part) {
  return [mesh.material.uuid, mesh.userData.tint];
}

function frontProfile(meshes: Part[]) {
  const ray = new T.Raycaster(v(0, 0, 4), v(0, 0, -1));
  const profile: number[] = [];
  const hits: T.Intersection[] = [];
  for (let y = 0.16; y < 5.5; y += 0.24) {
    for (let x = -2.64; x < 2.7; x += 0.24) {
      ray.ray.origin.set(x, y, 4);
      ray.intersectObjects(meshes, false, hits);
      profile.push(hits.length ? Math.round(hits[0]!.distance * 20) : 0);
      hits.length = 0;
    }
  }
  return profile;
}

describe('village home artwork', () => {
  it('keeps foliage resources alive when a neighboring glasshouse is removed', () => {
    const departing = buildHome(new T.Group(), 'glasshouse', 42, 0, false);
    const remaining = buildHome(new T.Group(), 'glasshouse', 43, 0, false);
    const leaf = (home: T.Group) => parts(home).find(part =>
      part.material instanceof T.MeshBasicMaterial && part.material.map)!;
    const first = leaf(departing), second = leaf(remaining);
    const material = first.material as T.MeshBasicMaterial, map = material.map!;
    expect(second.material).toBe(material);
    expect(second.geometry).toBe(first.geometry);
    const releasedMaterial = vi.fn(), releasedMap = vi.fn(), releasedGeometry = vi.fn();
    material.addEventListener('dispose', releasedMaterial);
    map.addEventListener('dispose', releasedMap);
    first.geometry.addEventListener('dispose', releasedGeometry);
    batch(departing);
    dispose(departing);
    expect(releasedMaterial).not.toHaveBeenCalled();
    expect(releasedMap).not.toHaveBeenCalled();
    expect(releasedGeometry).not.toHaveBeenCalled();
    expect(second.parent).not.toBeNull();
    material.removeEventListener('dispose', releasedMaterial);
    map.removeEventListener('dispose', releasedMap);
    first.geometry.removeEventListener('dispose', releasedGeometry);
    dispose(remaining);
  });

  it.each(styles)('keeps the %s bounds identical when district detail removes tiny joinery', (style) => {
    const street = buildHome(new T.Group(), style, 42, 3, false);
    const district = buildHome(new T.Group(), style, 42, 3, false, 0, 'district');
    const near = measure(parts(street)), far = measure(parts(district));
    expect(far.bounds.min.distanceTo(near.bounds.min)).toBeLessThan(0.00001);
    expect(far.bounds.max.distanceTo(near.bounds.max)).toBeLessThan(0.00001);
    expect(far.count).toBeLessThan(near.count);
  });

  it('opens the cottage façade onto recessed furnishings and exposes its dressed foundation', () => {
    const home = buildHome(new T.Group(), 'cottage', 42, 0, false);
    home.updateWorldMatrix(true, true);
    const facade = home.getObjectByName('recessed-facade')!;
    const ray = new T.Raycaster(v(-1.07, 1.26, 3), v(0, 0, -1));
    expect(ray.intersectObject(facade)).toEqual([]);
    const furnishing = ray.intersectObject(home)[0]!;
    expect(furnishing).toBeDefined();
    expect(furnishing.object.parent?.name).toBe('window-interior');
    expect(furnishing.point.z).toBeGreaterThan(0.9);
    expect(furnishing.point.z).toBeLessThan(1.18);
    ray.ray.origin.set(0.5, 1.26, 3);
    expect(ray.intersectObject(facade)[0]!.point.z).toBeCloseTo(1.18);
    ray.ray.origin.set(0.7, 0.15, 3);
    const foundation = ray.intersectObject(home)[0]!.object;
    expect(foundation.parent?.parent?.name).toBe('dressed-stone');
  });

  it.each(styles)('keeps every %s upgrade within the lot and preserves the earlier structure', (style) => {
    const parent = new T.Group();
    let earlier: number[][] = [];
    let profile: number[] = [];
    for (const stage of stages) {
      const home = buildHome(parent, style, 42, stage, false);
      expect(home.parent).toBe(parent);
      expect(home.position.toArray()).toEqual([0, 0, 0]);
      expect(home.rotation.toArray().slice(0, 3)).toEqual([0, 0, 0]);
      const meshes = parts(home);
      expect(meshes.every((mesh) => !(mesh instanceof T.InstancedMesh))).toBe(true);
      const { bounds } = measure(meshes);
      expect(bounds.min.x).toBeGreaterThanOrEqual(-2.7);
      expect(bounds.max.x).toBeLessThanOrEqual(2.7);
      expect(bounds.min.z).toBeGreaterThanOrEqual(-2.55);
      expect(bounds.max.z).toBeLessThanOrEqual(2.55);
      expect(bounds.min.y).toBeCloseTo(0, 5);
      expect(bounds.max.y).toBeLessThanOrEqual(5.5);

      const structure = meshes.filter((mesh) => mesh.parent?.name !== 'proof-lamp').map(placement);
      expect(structure.length).toBeGreaterThan(earlier.length);
      expect(structure.slice(0, earlier.length)).toEqual(earlier);
      earlier = structure;

      const front = frontProfile(meshes);
      expect(front).not.toEqual(profile);
      profile = front;
    }
  });

  it('gives each stage-zero home a distinct silhouette', () => {
    const silhouettes = styles.map((style) => {
      const meshes = parts(buildHome(new T.Group(), style, 42, 0, false));
      return frontProfile(meshes)
        .map((distance) => (distance ? '1' : '0'))
        .join('');
    });
    expect(new Set(silhouettes).size).toBe(styles.length);
  });

  it.each(styles)('seeds %s accents without changing placement and lights proof independently', (style) => {
    const sameSeed = parts(buildHome(new T.Group(), style, 42, 0, false));
    const repeated = parts(buildHome(new T.Group(), style, 42, 0, false));
    const otherSeed = parts(buildHome(new T.Group(), style, 900, 0, false));
    const verified = parts(buildHome(new T.Group(), style, 42, 0, true));

    expect(otherSeed.map(placement)).toEqual(sameSeed.map(placement));
    expect(otherSeed.map(finish)).not.toEqual(sameSeed.map(finish));
    expect(repeated.map(placement)).toEqual(sameSeed.map(placement));
    expect(repeated.map(finish)).toEqual(sameSeed.map(finish));
    expect(verified.map(placement)).toEqual(sameSeed.map(placement));
    const changed = verified.filter(
      (mesh, i) => mesh.material !== sameSeed[i]?.material || mesh.userData.tint !== sameSeed[i]?.userData.tint,
    );
    expect(changed.map((mesh) => mesh.name)).toEqual(['proof-light']);
    expect(verified.find((mesh) => mesh.name === 'proof-light')?.material).toBeInstanceOf(T.MeshBasicMaterial);
  });

  it('batches a placed street while retaining bounds, instance counts, and proof tint', () => {
    const parent = new T.Group();
    const street = new T.Group();
    parent.position.set(12, -1, -5);
    parent.rotation.y = 0.37;
    parent.add(street);
    for (const [index, style] of styles.entries()) {
      const home = buildHome(street, style, 42, 3, index % 2 === 0);
      home.position.x = index * 6;
      home.rotation.y = 0.13 * index;
    }

    const before = measure(parts(street));
    batch(street);
    const draws = parts(street);
    const after = measure(draws);
    expect(draws.length).toBeLessThan(before.count);
    expect(after.count).toBe(before.count);
    expect(after.bounds.min.distanceTo(before.bounds.min)).toBeLessThan(0.00001);
    expect(after.bounds.max.distanceTo(before.bounds.max)).toBeLessThan(0.00001);

    const proof = new T.Color('#c1fff0').toArray();
    const tint = new T.Color();
    let lamps = 0;
    for (const draw of draws) {
      expect(draw).toBeInstanceOf(T.InstancedMesh);
      if (draw instanceof T.InstancedMesh && draw.material instanceof T.MeshBasicMaterial) {
        for (let i = 0; i < draw.count; i++) {
          draw.getColorAt(i, tint);
          if (tint.toArray().every((channel, j) => Math.abs(channel - proof[j]!) < 0.000001)) lamps++;
        }
      }
    }
    expect(lamps).toBe(3);
  });
});
