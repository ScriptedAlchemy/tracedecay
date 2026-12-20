import * as T from 'three';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { sharedSurface, surface } from './surfaces.ts';
import { indexedRaycast } from './raycast.ts';
export const v = (x = 0, y = 0, z = 0) => new T.Vector3(x, y, z);
export const tau = Math.PI * 2;
export const walkableLayer = 1;
export function group(parent: T.Object3D, x = 0, y = 0, z = 0) {
  const g = new T.Group();
  g.position.set(x, y, z);
  parent.add(g);
  return g;
}

const cube = new T.BoxGeometry();
// A single shared 44-triangle chamfer catches light on crafted edges. The outer
// bounds remain the unit cube, so existing placement and collision stay exact.
function chamferedCube() {
  const geometry = new T.BufferGeometry(), positions: number[] = [], uv: number[] = [];
  const inset = 0.465;
  function face(points: T.Vector3[]) {
    const normal = points[1]!.clone().sub(points[0]!).cross(points[2]!.clone().sub(points[0]!));
    const center = points.reduce((sum, point) => sum.add(point), v()).divideScalar(points.length);
    if (normal.dot(center) < 0) points.reverse();
    const axes = [Math.abs(normal.x), Math.abs(normal.y), Math.abs(normal.z)];
    const axis = axes.indexOf(Math.max(...axes));
    for (let i = 1; i < points.length - 1; i++) for (const p of [points[0]!, points[i]!, points[i + 1]!]) {
      positions.push(p.x, p.y, p.z);
      uv.push((axis === 0 ? p.z : p.x) + 0.5, (axis === 1 ? p.z : p.y) + 0.5);
    }
  }
  for (let axis = 0; axis < 3; axis++) for (const sign of [-1, 1]) {
    face([[-inset, -inset], [inset, -inset], [inset, inset], [-inset, inset]].map(([a, b]) =>
      v().setComponent(axis, sign * 0.5).setComponent((axis + 1) % 3, a!).setComponent((axis + 2) % 3, b!)));
  }
  for (let axis = 0; axis < 3; axis++) for (const a of [-1, 1]) for (const b of [-1, 1]) {
    const point = (x: number, y: number, z: number) => v().setComponent(axis, x)
      .setComponent((axis + 1) % 3, y).setComponent((axis + 2) % 3, z);
    face([point(-inset, a * 0.5, b * inset), point(inset, a * 0.5, b * inset),
      point(inset, a * inset, b * 0.5), point(-inset, a * inset, b * 0.5)]);
  }
  for (const x of [-1, 1]) for (const y of [-1, 1]) for (const z of [-1, 1]) {
    face([v(x * 0.5, y * inset, z * inset), v(x * inset, y * 0.5, z * inset), v(x * inset, y * inset, z * 0.5)]);
  }
  geometry.setAttribute('position', new T.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new T.Float32BufferAttribute(uv, 2));
  geometry.computeVertexNormals();
  geometry.computeBoundingBox();
  return mergeVertices(geometry);
}
const carvedCube = chamferedCube();
const globe = new T.SphereGeometry(1, 16, 12);
const stone = new T.SphereGeometry(1, 7, 5);
const cylinder = new T.CylinderGeometry(1, 1, 1, 12);
const cone = new T.ConeGeometry(1, 1, 16);
const plane = new T.PlaneGeometry();
for (const geometry of [cube, carvedCube, globe, stone, cylinder, cone, plane]) geometry.userData.shared = true;
const white = surface('plaster');
const untextured = new T.MeshStandardMaterial({ roughness: 0.93 });
const painted = new T.MeshStandardMaterial({ roughness: 0.93, vertexColors: true });
const paintedSurface = surface('plaster', true);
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
  const lit = geo.hasAttribute('color') ? (geo.hasAttribute('uv') ? paintedSurface : painted) :
    geo.hasAttribute('uv') ? white : untextured;
  const m = new T.Mesh(geo, typeof paint === 'string' ? (paint.startsWith('!') ? flat : lit) : paint);
  if (typeof paint === 'string') m.userData.tint = paint.replace('!', '');
  m.scale.set(w, h, d);
  m.position.set(x, y, z);
  m.castShadow = m.receiveShadow = !(m.material instanceof T.MeshBasicMaterial) && !m.material.transparent;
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
  const crafted = Math.max(w, h, d) >= 0.13 && Math.min(w, h, d) >= 0.018;
  return shape(p, crafted ? carvedCube : cube, c, x, y, z, w, h, d);
}
export function bevelBox(p: T.Object3D, c: Paint, x: number, y: number, z: number, w: number, h: number, d: number) {
  return shape(p, carvedCube, c, x, y, z, w, h, d);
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

// Keep each moving model together. Across a static district Three culls
// whole instance batches, so dense foliage needs local bounds.
export function batch(root: T.Object3D, cellSize?: number) {
  root.updateWorldMatrix(true, true);
  const inverse = root.matrixWorld.clone().invert();
  type Part = T.Mesh<T.BufferGeometry, T.Material>;
  const sets: Part[][] = [];
  const byGeometry = new Map<T.BufferGeometry, Map<T.Material, Part[][]>>();
  root.traverse((m) => {
    if (!(m instanceof T.Mesh) || m instanceof T.InstancedMesh || m.material.transparent) return;
    let materials = byGeometry.get(m.geometry);
    if (!materials) byGeometry.set(m.geometry, (materials = new Map()));
    let layers = materials.get(m.material);
    if (!layers) materials.set(m.material, (layers = []));
    let set = layers.find(([first]) => first!.layers.mask === m.layers.mask);
    if (!set) {
      layers.push((set = []));
      sets.push(set);
    }
    set.push(m);
  });
  const color = new T.Color(),
    matrix = new T.Matrix4(),
    tints = new Map<unknown, T.Color>(),
    batched = new Set<T.Object3D>();
  function tint(value: unknown) {
    const known = tints.get(value);
    if (known) return color.copy(known);
    color.set(value as T.ColorRepresentation);
    if (typeof value === 'string' && /^#(?:[\da-f]{3}){1,2}$/i.test(value)) tints.set(value, color.clone());
    return color;
  }
  function emit(chunks: Part[]) {
    const { geometry, material } = chunks[0]!;
    const draw = new T.InstancedMesh(geometry, material, chunks.length);
    draw.layers.mask = chunks[0]!.layers.mask;
    draw.castShadow = draw.receiveShadow = !(material instanceof T.MeshBasicMaterial);
    chunks.forEach((o, i) => {
      draw.setMatrixAt(i, matrix.multiplyMatrices(inverse, o.matrixWorld));
      draw.setColorAt(i, tint(o.userData.tint ?? '#ffffff'));
      batched.add(o);
    });
    indexedRaycast(draw);
    root.add(draw);
  }
  for (const chunks of sets) {
    // Leave small batches intact to limit extra draw calls.
    if (!cellSize || chunks.length < 512) {
      emit(chunks);
      continue;
    }
    const position = new T.Vector3();
    const cells = new Map<string, typeof chunks>();
    for (const mesh of chunks) {
      position.setFromMatrixPosition(mesh.matrixWorld).applyMatrix4(inverse);
      const key = Math.floor(position.x / cellSize) + ',' + Math.floor(position.z / cellSize);
      const cell = cells.get(key);
      if (cell) cell.push(mesh);
      else cells.set(key, [mesh]);
    }
    for (const cell of cells.values()) emit(cell);
  }
  detach(batched);
}

function detach(parts: Set<T.Object3D>) {
  const parents = new Set<T.Object3D>();
  for (const part of parts) if (part.parent) parents.add(part.parent);
  for (const parent of parents) {
    const { children } = parent;
    let kept = 0;
    for (const child of children) if (!parts.has(child)) children[kept++] = child;
    children.length = kept;
  }
  for (const part of parts) {
    const parent = part.parent;
    if (!parent) continue;
    part.parent = null;
    part.dispatchEvent({ type: 'removed' });
    parent.dispatchEvent({ type: 'childremoved', child: part });
  }
}

export function isMaterialTemplate(material: T.Material) {
  return sharedSurface(material) || material.userData.shared === true ||
    material === flat || material === untextured || material === painted;
}

export function dispose(root: T.Object3D) {
  const materials = new Set<T.Material>();
  const geometry = new Set<T.BufferGeometry>();
  root.traverse((m) => {
    if (m instanceof T.InstancedMesh) m.dispose();
    if (m instanceof T.Mesh || m instanceof T.Sprite) {
      if (m instanceof T.Mesh) geometry.add(m.geometry);
      if (Array.isArray(m.material)) for (const material of m.material) materials.add(material);
      else materials.add(m.material);
    }
  });
  const textures = new Set<T.Texture>();
  for (const m of materials) {
    if (isMaterialTemplate(m) || m.userData.shared === 'world') continue;
    for (const value of Object.values(m)) if (value instanceof T.Texture) textures.add(value);
    m.dispose();
  }
  for (const texture of textures) texture.dispose();
  // Shared source profiles can still belong to other live actors and districts.
  // Instance buffers are released above; only explicitly shared geometry stays.
  for (const g of geometry) if (g.userData.shared !== true && g.userData.shared !== 'world') g.dispose();
  root.removeFromParent();
}
