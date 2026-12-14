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

it('rebuilds conservative bounds after shared vertices and instance transforms change', () => {
  const parent = new T.Group(), lot = new T.Group();
  parent.position.set(3, 1, -2);
  parent.rotation.y = 0.45;
  parent.scale.set(1.4, 0.8, 0.7);
  lot.position.set(-0.6, 0.4, 0.9);
  lot.rotation.y = -0.35;
  parent.add(lot);
  const geometry = new T.BoxGeometry(1, 0.8, 0.6), material = new T.MeshBasicMaterial();
  const model = new T.Mesh(geometry, material), instances = new T.InstancedMesh(geometry, material, 2);
  model.position.set(-1, 0.4, 0.3);
  model.rotation.y = 0.3;
  const matrix = new T.Matrix4();
  instances.setMatrixAt(0, matrix.makeTranslation(0.8, 0.4, -0.4));
  instances.setMatrixAt(1, matrix.makeTranslation(1.8, 0.4, 0.5));
  lot.add(model, instances);
  const native = lot.raycast;
  const compare = (bounded: typeof native) => {
    parent.updateMatrixWorld(true);
    const center = geometry.boundingBox!.getCenter(new T.Vector3());
    const targets = [center.clone().applyMatrix4(model.matrixWorld)];
    for (let i = 0; i < instances.count; i++) {
      instances.getMatrixAt(i, matrix);
      targets.push(center.clone().applyMatrix4(matrix).applyMatrix4(instances.matrixWorld));
    }
    for (const target of [...targets, new T.Vector3(100, 0, 100)]) {
      const ray = new T.Raycaster(target.clone().add(new T.Vector3(0, 4, 0)), new T.Vector3(0, -1, 0));
      const hits = (fn: typeof native) => {
        lot.raycast = fn;
        return ray.intersectObject(lot).map(hit => ({ object: hit.object.uuid, instance: hit.instanceId,
          distance: hit.distance, point: hit.point.toArray(), uv: hit.uv?.toArray(), face: hit.faceIndex }));
      };
      const expected = hits(native);
      if (targets.includes(target)) expect(expected.length).toBeGreaterThan(0);
      else expect(expected).toEqual([]);
      expect(hits(bounded)).toEqual(expected);
    }
    lot.raycast = bounded;
  };

  staticRaycastBounds(lot);
  compare(lot.raycast);
  parent.position.x += 5;
  parent.rotation.y += 0.4;
  compare(lot.raycast);
  // The first queries populated native boxes and spheres. Raw attribute and
  // instance edits leave both stale until the finished model is registered again.
  const position = geometry.getAttribute('position');
  for (let i = 0; i < position.count; i++) position.setX(i, position.getX(i) + 3);
  position.needsUpdate = true;
  instances.setMatrixAt(0, matrix.makeTranslation(8, 0.4, -4));
  instances.instanceMatrix.needsUpdate = true;
  staticRaycastBounds(lot);
  compare(lot.raycast);
  instances.dispose(); geometry.dispose(); material.dispose();
});

it('finds a sheared edge at world distance and drops stale render bounds after a move', () => {
  const geometry = new T.SphereGeometry(1, 32, 16), material = new T.MeshBasicMaterial();
  const mesh = new T.InstancedMesh(geometry, material, 1);
  indexedRaycast(mesh);
  mesh.computeBoundingBox();
  mesh.computeBoundingSphere();
  const transform = new T.Matrix4().makeRotationZ(Math.PI / 4);
  transform.premultiply(new T.Matrix4().makeScale(3, 1, 2)).setPosition(10, 0, 0);
  mesh.setMatrixAt(0, transform);
  expect(mesh.boundingBox).toBeNull();
  expect(mesh.boundingSphere).toBeNull();
  const ray = new T.Raycaster(new T.Vector3(12.7, 0, 5), new T.Vector3(0, 0, -1));
  const hit = ray.intersectObject(mesh)[0]!;
  expect(hit.instanceId).toBe(0);
  expect(hit.point.x).toBeCloseTo(12.7);
  expect(hit.distance).toBeCloseTo(5 - hit.point.z);
  ray.far = hit.distance - 0.01;
  expect(ray.intersectObject(mesh)).toEqual([]);
  ray.far = 10;
  ray.near = hit.distance + 0.01;
  expect(ray.intersectObject(mesh)).toEqual([]);
  mesh.dispose(); geometry.dispose(); material.dispose();
});
