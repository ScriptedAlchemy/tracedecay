import * as T from 'three';
export const v = (x = 0, y = 0, z = 0) => new T.Vector3(x, y, z);
export const tau = Math.PI * 2;
export function group(parent: T.Object3D, x = 0, y = 0, z = 0) {
  const g = new T.Group();
  g.position.set(x, y, z);
  parent.add(g);
  return g;
}

const cube = new T.BoxGeometry();
const globe = new T.SphereGeometry(1, 16, 12);
const stone = new T.SphereGeometry(1, 7, 5);
const cylinder = new T.CylinderGeometry(1, 1, 1, 12);
const cone = new T.ConeGeometry(1, 1, 16);
const plane = new T.PlaneGeometry();
const white = new T.MeshLambertMaterial();
const flat = new T.MeshBasicMaterial();
const beamAxis = v(0, 1, 0);

export type Paint = string | T.Material;
export function shape(
  p: T.Object3D,
  geo: T.BufferGeometry,
  paint: Paint,
  x: number,
  y: number,
  z: number,
  w = 1,
  h = w,
  d = w,
) {
  const m = new T.Mesh(geo, typeof paint === 'string' ? (paint.startsWith('!') ? flat : white) : paint);
  if (typeof paint === 'string') m.userData.tint = paint.replace('!', '');
  m.scale.set(w, h, d);
  m.position.set(x, y, z);
  p.add(m);
  return m;
}
export function box(
  p: T.Object3D,
  c: Paint,
  x: number,
  y: number,
  z: number,
  w: number,
  h: number,
  d: number,
) {
  return shape(p, cube, c, x, y, z, w, h, d);
}
export function ball(p: T.Object3D, c: Paint, x: number, y: number, z: number, w: number, h = w, d = w) {
  return shape(p, Math.max(w, h, d) < 0.15 ? stone : globe, c, x, y, z, w, h, d);
}
export function disc(p: T.Object3D, c: Paint, x: number, y: number, z: number, r: number, h: number) {
  return shape(p, cylinder, c, x, y, z, r, h, r);
}
export function point(p: T.Object3D, c: Paint, x: number, y: number, z: number, r: number, h: number) {
  return shape(p, cone, c, x, y, z, r, h, r);
}
export function panel(p: T.Object3D, c: T.Material, x: number, y: number, z: number, w: number, h: number) {
  return shape(p, plane, c, x, y, z, w, h, 1);
}
export function beam(p: T.Object3D, c: Paint, a: T.Vector3, b: T.Vector3, r: number) {
  const center = a.clone().lerp(b, 0.5);
  const m = disc(p, c, center.x, center.y, center.z, r, a.distanceTo(b));
  m.quaternion.setFromUnitVectors(beamAxis, b.clone().sub(a).normalize());
  return m;
}
export function lathe(p: T.Object3D, c: Paint, profile: number[][]) {
  const geo = new T.LatheGeometry(
    profile.map(([x, y]) => new T.Vector2(x, y)),
    32,
  );
  return shape(p, geo, c, 0, 0, 0);
}

// Each group of parts that move together gets a single draw per shape.
export function batch(root: T.Object3D) {
  root.updateWorldMatrix(true, true);
  const inverse = root.matrixWorld.clone().invert();
  const sets = new Map<string, T.Mesh<T.BufferGeometry, T.Material>[]>();
  root.traverse((m) => {
    if (!(m instanceof T.Mesh) || m instanceof T.InstancedMesh || m.material.transparent) return;
    const key = m.geometry.uuid + m.material.uuid;
    const set = sets.get(key) ?? [];
    set.push(m);
    sets.set(key, set);
  });
  const color = new T.Color(),
    matrix = new T.Matrix4();
  for (const chunks of sets.values()) {
    const { geometry, material } = chunks[0]!;
    const draw = new T.InstancedMesh(geometry, material, chunks.length);
    draw.castShadow = draw.receiveShadow = material instanceof T.MeshLambertMaterial;
    chunks.forEach((o, i) => {
      draw.setMatrixAt(i, matrix.multiplyMatrices(inverse, o.matrixWorld));
      draw.setColorAt(i, color.set(o.userData.tint ?? '#ffffff'));
      o.removeFromParent();
    });
    root.add(draw);
  }
}

export function dispose(root: T.Object3D) {
  // Shared materials retain each renderer through its disposal listener, even
  // when all the meshes that used them have left the scene.
  if (root instanceof T.Scene) {
    white.dispose();
    flat.dispose();
  }
  const materials = new Set<T.Material>();
  const geometry = new Set<T.BufferGeometry>();
  root.traverse((m) => {
    if (m instanceof T.InstancedMesh) m.dispose();
    if (m instanceof T.Mesh || m instanceof T.Sprite) {
      if (m instanceof T.Mesh) geometry.add(m.geometry);
      materials.add(m.material);
    }
  });
  for (const m of materials) {
    if ('map' in m && m.map instanceof T.Texture) m.map.dispose();
    if (m !== white && m !== flat) m.dispose();
  }
  for (const g of geometry) g.dispose();
  root.removeFromParent();
}
