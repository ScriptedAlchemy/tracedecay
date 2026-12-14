import * as T from 'three';
import { expect, it } from 'vitest';
import { indexedRaycast, staticRaycastBounds } from './raycast.ts';

it('returns the same instance, surface, UV and distance after placement and parent changes', () => {
  const geometry = new T.BoxGeometry(), material = new T.MeshStandardMaterial();
  const mesh = new T.InstancedMesh(geometry, material, 80), matrix = new T.Matrix4();
  for (let i = 0; i < mesh.count; i++) mesh.setMatrixAt(i, matrix.makeTranslation((i % 10) * 2, 0, Math.floor(i / 10) * 2));
  const native = mesh.raycast;
  indexedRaycast(mesh);
  const indexed = mesh.raycast;
  const hits = (fn: typeof indexed, x: number, z: number) => {
    mesh.raycast = fn;
    return new T.Raycaster(new T.Vector3(x, 8, z), new T.Vector3(0, -1, 0))
      .intersectObject(mesh).map(hit => ({ id: hit.instanceId, distance: hit.distance,
        point: hit.point.toArray(), uv: hit.uv?.toArray(), face: hit.faceIndex }));
  };
  const compare = () => {
    mesh.updateMatrixWorld(true);
    // Native bounds must be refreshed after instance edits as required by Three.
    mesh.computeBoundingSphere();
    for (const [x, z] of [[0, 0], [6, 4], [11, 9], [18, 14], [-3, -2]]) {
      expect(hits(indexed, x!, z!)).toEqual(hits(native, x!, z!));
    }
    mesh.raycast = indexed;
  };
  compare();
  mesh.setMatrixAt(0, matrix.makeTranslation(-3, 1, -2));
  compare();
  matrix.makeTranslation(6, 2, 4).toArray(mesh.instanceMatrix.array, 3 * 16);
  mesh.instanceMatrix.needsUpdate = true;
  compare();
  geometry.scale(1.5, 1, 1.2);
  compare();
  // Replacing an attribute can keep the same version number while changing its
  // extent. Both native and indexed queries must use the new visible surface.
  const previous = geometry.getAttribute('position');
  const replacement = new T.Float32BufferAttribute(previous.array.slice(), 3);
  replacement.version = 'data' in previous ? previous.data.version : previous.version;
  for (let i = 0; i < replacement.count; i++) replacement.setX(i, replacement.getX(i) * 1.7);
  geometry.setAttribute('position', replacement);
  compare();
  mesh.position.set(1, 0.5, -2);
  mesh.rotation.y = 0.3;
  compare();
  mesh.count = 30;
  compare();
  mesh.dispose(); geometry.dispose(); material.dispose();
});

it('prunes a static lot without hiding a true contact after its parent moves', () => {
  const lot = new T.Group(), material = new T.MeshBasicMaterial(), geometry = new T.BoxGeometry();
  const model = new T.Mesh(geometry, material);
  lot.add(model);
  staticRaycastBounds(lot);
  for (const x of [0, 5]) {
    lot.position.x = x;
    lot.updateMatrixWorld(true);
    const hit = new T.Raycaster(new T.Vector3(x, 4, 0), new T.Vector3(0, -1, 0)).intersectObject(lot)[0];
    expect(hit?.object).toBe(model);
    expect(hit?.distance).toBe(3.5);
  }
  geometry.dispose(); material.dispose();
});
