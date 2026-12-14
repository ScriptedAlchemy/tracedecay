import * as T from 'three';
import { expect, it, vi } from 'vitest';
import { batch, bevelBox, box, dispose, group, panel, shape, v } from './models.ts';
import { finishSurface, recessedSurface, surface } from './surfaces.ts';

it('keeps crafted edges inside the original footprint with outward contact faces', () => {
  const root = new T.Group();
  const block = bevelBox(root, '#8b6844', 0, 1.5, 0, 2, 3, 4);
  root.updateMatrixWorld(true);
  const bounds = new T.Box3().setFromObject(root);
  expect(bounds.min.toArray()).toEqual([-1, 0, -2]);
  expect(bounds.max.toArray()).toEqual([1, 3, 2]);
  for (let axis = 0; axis < 3; axis++) for (const sign of [-1, 1]) {
    const direction = v().setComponent(axis, -sign), center = bounds.getCenter(v());
    const ray = new T.Raycaster(center.clone().addScaledVector(direction, -8), direction);
    const hit = ray.intersectObject(block)[0];
    expect(hit).toBeDefined();
    expect(hit!.face!.normal.dot(direction)).toBeLessThan(-0.99);
  }
  const triangles = (block.geometry.index?.count ?? block.geometry.getAttribute('position').count) / 3;
  expect(triangles).toBe(44);
  dispose(root);
});

it('retains painted instance colours, image labels and luminous panes when adding grain', () => {
  const root = new T.Group(), joinery = group(root);
  box(joinery, '#68432d', -1, 0, 0, 1, 1, 1);
  box(joinery, '#a87148', 1, 0, 0, 1, 1, 1);
  const lamp = box(joinery, '!#ffe4a3', 0, 2, 0, 1, 1, 1);
  const image = new T.Texture(), labelMaterial = new T.MeshLambertMaterial({ map: image });
  const label = panel(joinery, labelMaterial, 0, 1, 1, 1, 0.4);
  finishSurface(joinery, 'timber');
  expect(label.material).toBe(labelMaterial);
  expect(lamp.material).toBeInstanceOf(T.MeshBasicMaterial);
  batch(joinery);
  const timber = joinery.children.find(part => part instanceof T.InstancedMesh && part.material === surface('timber')) as T.InstancedMesh;
  expect(timber.count).toBe(2);
  expect(timber.castShadow && timber.receiveShadow).toBe(true);
  const color = new T.Color();
  timber.getColorAt(0, color);
  expect(color.getHexString()).toBe('68432d');
  timber.getColorAt(1, color);
  expect(color.getHexString()).toBe('a87148');
  dispose(root);
});

it('releases owned surface maps without invalidating the shared material library', () => {
  const root = new T.Group();
  const map = new T.Texture(), bumpMap = new T.Texture(), roughnessMap = new T.Texture();
  const released = [map, bumpMap, roughnessMap].map(texture => {
    const listener = vi.fn(); texture.addEventListener('dispose', listener); return listener;
  });
  const material = new T.MeshStandardMaterial({ map, bumpMap, roughnessMap });
  box(root, material, 0, 0, 0, 1, 1, 1);
  box(root, surface('stone'), 1, 0, 0, 1, 1, 1);
  const shared = vi.fn();
  surface('stone').addEventListener('dispose', shared);
  dispose(root);
  expect(released.every(listener => listener.mock.calls.length === 1)).toBe(true);
  expect(shared).not.toHaveBeenCalled();
  surface('stone').removeEventListener('dispose', shared);
});

it('retains an authored shared material and its maps when another model still uses it', () => {
  const departing = new T.Group(), remaining = new T.Group(), map = new T.Texture();
  const material = new T.MeshStandardMaterial({ map, vertexColors: true });
  material.userData.shared = true;
  const materialReleased = vi.fn(), mapReleased = vi.fn();
  material.addEventListener('dispose', materialReleased);
  map.addEventListener('dispose', mapReleased);
  box(departing, material, 0, 0, 0, 1, 1, 1);
  const survivor = box(remaining, material, 0, 0, 0, 1, 1, 1);
  dispose(departing);
  expect(materialReleased).not.toHaveBeenCalled();
  expect(mapReleased).not.toHaveBeenCalled();
  expect(survivor.material).toBe(material);
  dispose(remaining);
  material.dispose();
  map.dispose();
});

it('preserves painted geometry and avoids sampling grain without texture coordinates', () => {
  const root = new T.Group(), geometry = new T.BufferGeometry();
  geometry.setAttribute('position', new T.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
  const flag = shape(root, geometry, '#315b7a', 0, 0, 0);
  const plain = flag.material;
  finishSurface(flag, 'fabric');
  expect(flag.material).toBe(plain);
  expect((plain as T.MeshStandardMaterial).bumpMap).toBeNull();
  const paintedGeometry = geometry.clone();
  paintedGeometry.setAttribute('uv', new T.Float32BufferAttribute([0, 0, 1, 0, 0, 1], 2));
  const colors = new T.Float32BufferAttribute([1, 0, 0, 0, 1, 0, 0, 0, 1], 3);
  paintedGeometry.setAttribute('color', colors);
  const hull = shape(root, paintedGeometry, '#ffffff', 0, 0, 0);
  finishSurface(hull, 'timber');
  const paint = hull.material as T.MeshStandardMaterial;
  expect(paint).toBe(surface('timber', true));
  expect((paint as T.MeshStandardMaterial).vertexColors).toBe(true);
  expect(hull.geometry.getAttribute('color')).toBe(colors);
  expect(paint.map).toBe(surface('timber').map);
  expect(paint.bumpMap).toBe(surface('timber').bumpMap);
  expect(paint.roughnessMap).toBe(surface('timber').roughnessMap);
  dispose(root);
});

it('keeps shared profiles alive when one model leaves the world and releases its owned geometry', () => {
  const departing = new T.Group(), remaining = new T.Group();
  const first = box(departing, '#846349', 0, 0, 0, 1, 1, 1);
  const second = box(remaining, '#846349', 0, 0, 0, 1, 1, 1);
  expect(first.geometry).toBe(second.geometry);
  const sharedReleased = vi.fn(), instanceReleased = vi.fn(), ownedReleased = vi.fn();
  first.geometry.addEventListener('dispose', sharedReleased);
  const owned = new T.TorusGeometry(0.2, 0.03, 4, 12);
  owned.addEventListener('dispose', ownedReleased);
  shape(departing, owned, '#d5ad61', 0, 0, 0);
  batch(departing);
  const instanced = departing.children.find(part => part instanceof T.InstancedMesh)!;
  instanced.addEventListener('dispose', instanceReleased);
  dispose(departing);
  expect(instanceReleased).toHaveBeenCalledOnce();
  expect(ownedReleased).toHaveBeenCalledOnce();
  expect(sharedReleased).not.toHaveBeenCalled();
  remaining.updateMatrixWorld(true);
  expect(new T.Raycaster(v(0, 0, 2), v(0, 0, -1)).intersectObject(second)).not.toHaveLength(0);
  first.geometry.removeEventListener('dispose', sharedReleased);
  dispose(remaining);
});

it('shares a recessed grout finish without changing contact height or releasing its grain', () => {
  const root = new T.Group(), stone = surface('stone'), grout = recessedSurface('stone');
  expect(recessedSurface('stone')).toBe(grout);
  expect(grout.bumpMap).toBe(stone.bumpMap);
  expect(grout.onBeforeCompile).toBe(stone.onBeforeCompile);
  expect(grout.customProgramCacheKey()).toBe(stone.customProgramCacheKey());
  expect(grout.polygonOffset && grout.polygonOffsetFactor > 0 && grout.polygonOffsetUnits > 0).toBe(true);
  expect(stone.polygonOffset).toBe(false);
  box(root, grout, 0, 0, 0, 1, 0.1, 1);
  root.updateMatrixWorld(true);
  const hit = new T.Raycaster(v(0, 1, 0), v(0, -1, 0)).intersectObject(root, true)[0]!;
  expect(hit.point.y).toBeCloseTo(0.05, 6);
  const released = vi.fn(), textureReleased = vi.fn();
  grout.addEventListener('dispose', released);
  grout.bumpMap!.addEventListener('dispose', textureReleased);
  dispose(root);
  expect(released).not.toHaveBeenCalled();
  expect(textureReleased).not.toHaveBeenCalled();
  grout.removeEventListener('dispose', released);
  grout.bumpMap!.removeEventListener('dispose', textureReleased);
});

it('shares grain across vertex-painted earth while retaining instance tint and resource ownership', () => {
  const root = new T.Group(), earth = surface('earth'), painted = surface('earth', true);
  expect(surface('earth', true)).toBe(painted);
  expect(painted.vertexColors).toBe(true);
  expect(painted.bumpMap).toBe(earth.bumpMap);
  expect(painted.onBeforeCompile).toBe(earth.onBeforeCompile);
  expect(painted.customProgramCacheKey()).toBe(earth.customProgramCacheKey());
  expect(earth.vertexColors).toBe(false);
  const geometry = new T.PlaneGeometry();
  const colors = new T.Float32BufferAttribute([1, 0.9, 0.7, 0.7, 1, 0.6, 0.8, 0.9, 0.7, 1, 1, 1], 3);
  geometry.setAttribute('color', colors);
  const uv = geometry.getAttribute('uv');
  const part = shape(root, geometry, '#aa9270', 0, 0, 0);
  part.material = painted;
  finishSurface(root, 'timber');
  expect(part.material).toBe(painted);
  expect(part.geometry.getAttribute('color')).toBe(colors);
  expect(part.geometry.getAttribute('uv')).toBe(uv);
  batch(root);
  const draw = root.children[0] as T.InstancedMesh;
  const tint = new T.Color();
  draw.getColorAt(0, tint);
  expect(tint.getHexString()).toBe('aa9270');
  expect(draw.material).toBe(painted);
  const released = vi.fn(), textureReleased = vi.fn();
  painted.addEventListener('dispose', released);
  painted.bumpMap!.addEventListener('dispose', textureReleased);
  dispose(root);
  expect(released).not.toHaveBeenCalled();
  expect(textureReleased).not.toHaveBeenCalled();
  painted.removeEventListener('dispose', released);
  painted.bumpMap!.removeEventListener('dispose', textureReleased);
});
