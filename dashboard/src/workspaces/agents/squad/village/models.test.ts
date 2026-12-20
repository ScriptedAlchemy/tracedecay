import * as T from 'three';
import { expect, it, vi } from 'vitest';
import { batch, box, dispose, group } from './models.ts';

it('leaves reusable materials intact when the scene that used them closes', () => {
  const scene = new T.Scene();
  const street = group(scene);
  const lit = box(street, '#cba', 0, 0, 0, 1, 1, 1).material;
  const flat = box(street, '!#abc', 0, 1, 0, 1, 1, 1).material;
  batch(street);
  const release = vi.fn();
  for (const material of [lit, flat]) material.addEventListener('dispose', release);
  try {
    dispose(street);
    expect(release).not.toHaveBeenCalled();
    dispose(scene);
    expect(release).not.toHaveBeenCalled();
  } finally {
    for (const material of [lit, flat]) material.removeEventListener('dispose', release);
  }
});

it('disposes a texture used by two owned materials once', () => {
  const root = new T.Group();
  const map = new T.Texture();
  const released = vi.fn();
  map.addEventListener('dispose', released);
  box(root, new T.MeshBasicMaterial({ map }), 0, 0, 0, 1, 1, 1);
  box(root, new T.MeshStandardMaterial({ map }), 0, 1, 0, 1, 1, 1);
  dispose(root);
  expect(released).toHaveBeenCalledOnce();
});

it('culls the far side of a district without dropping or moving any instances', () => {
  const district = new T.Group();
  district.position.set(40, 1, -30);
  const points: string[] = [];
  const key = (at: T.Vector3, tint: T.Color) => [at.x, at.y, at.z, tint.getHex()].join('/');
  const at = new T.Vector3(), tint = new T.Color();
  for (const side of [-1, 1]) {
    const row = group(district, 0, 0, side * 30);
    for (let i = 0; i < 300; i++) {
      const color = i % 2 ? '#f80' : '#036';
      const part = box(row, color, (i % 20) / 2, 0, Math.floor(i / 20) / 2, .4, .4, .4);
      points.push(key(part.getWorldPosition(at), tint.set(color)));
    }
  }
  batch(district, 12);
  district.updateMatrixWorld(true);
  const camera = new T.PerspectiveCamera(55, 1.6, .055, 145);
  camera.position.copy(district.position);
  camera.updateMatrixWorld();
  const frustum = new T.Frustum().setFromProjectionMatrix(
    new T.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
  const draws: string[] = [], matrix = new T.Matrix4();
  let visible = 0;
  district.traverse(part => {
    if (!(part instanceof T.InstancedMesh)) return;
    if (frustum.intersectsObject(part)) visible += part.count;
    for (let i = 0; i < part.count; i++) {
      part.getMatrixAt(i, matrix);
      part.getColorAt(i, tint);
      draws.push(key(at.setFromMatrixPosition(matrix.premultiply(part.matrixWorld)), tint));
    }
  });
  expect(draws.sort()).toEqual(points.sort());
  expect(visible).toBe(points.length / 2);
  dispose(district);
});

it('replaces batched parts after their unbatched siblings without reordering them', () => {
  const root = new T.Group();
  const row = group(root);
  const glass = box(row, new T.MeshStandardMaterial({ transparent: true }), 0, 0, 0, 1, 1, 1);
  const first = box(row, '#f80', 0, 0, 0, 1, 1, 1);
  const marker = group(row);
  const second = box(row, '#036', 1, 0, 0, 1, 1, 1);
  const nested = box(first, 'peru', 0, 1, 0, 1, 1, 1);
  const lamp = box(root, '#fff', 0, 2, 0, 1, 1, 1);
  const tail = group(root);
  const removed = vi.fn(), departed: T.Object3D[] = [];
  const childRemoved = (event: { child: T.Object3D | null }) => departed.push(event.child!);
  for (const part of [first, second, nested, lamp]) part.addEventListener('removed', removed);
  for (const parent of [row, first, root]) parent.addEventListener('childremoved', childRemoved);
  batch(root);
  expect(row.children).toEqual([glass, marker]);
  expect(first.children).toEqual([]);
  expect(root.children.slice(0, 2)).toEqual([row, tail]);
  for (const part of [first, second, nested, lamp]) expect(part.parent).toBeNull();
  expect(removed).toHaveBeenCalledTimes(4);
  expect(new Set(departed)).toEqual(new Set([first, second, nested, lamp]));
  expect(departed).toHaveLength(4);
  const tints = root.children.slice(2).flatMap(draw => {
    const instanced = draw as T.InstancedMesh, color = new T.Color();
    return Array.from({ length: instanced.count }, (_, i) => {
      instanced.getColorAt(i, color);
      return color.getHexString();
    });
  });
  expect(tints.sort()).toEqual(['003366', 'cd853f', 'ff8800', 'ffffff'].sort());
});
