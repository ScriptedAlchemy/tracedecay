import * as T from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { ball, beam, box, disc, group, shape, tau, v, type Paint } from './models.ts';
import { finishSurface } from './surfaces.ts';

/** Repeating physical fittings share their geometry with every village asset. */
function shared<G extends T.BufferGeometry>(geometry: G): G {
  geometry.userData.shared = true;
  return geometry;
}

const profiles = new Map<string, T.LatheGeometry>();
export const clearGlass = new T.MeshStandardMaterial({ color: '#b6ded8', transparent: true,
  opacity: 0.34, roughness: 0.17, metalness: 0.08, depthWrite: false });
clearGlass.userData.shared = true;
export function turned(parent: T.Object3D, paint: Paint, profile: readonly (readonly [number, number])[], segments = 20) {
  const key = `${segments}:${JSON.stringify(profile)}`;
  let geometry = profiles.get(key);
  if (!geometry) {
    geometry = shared(new T.LatheGeometry(profile.map(([x, y]) => new T.Vector2(x, y)), segments));
    profiles.set(key, geometry);
  }
  return shape(parent, geometry, paint, 0, 0, 0);
}

const loop = shared(new T.TorusGeometry(1, 0.105, 6, 24));
export function ironRing(parent: T.Object3D, color: string, x: number, y: number, z: number,
  radius: number, height = radius) {
  return shape(parent, loop, color, x, y, z, radius, height, radius);
}

function botanicalGeometry(petal: boolean, rows = petal ? 8 : 6) {
  const positions: number[] = [], uv: number[] = [], indices: number[] = [];
  for (const side of [-1, 1]) {
    const start = positions.length / 3;
    for (let row = 0; row <= rows; row++) {
      const t = row / rows, y = 2 * t - 1;
      const width = Math.pow(Math.max(0, Math.sin(t * Math.PI)), petal ? 0.56 : 0.86) *
        (petal ? 0.78 + 0.22 * t : 1 - 0.25 * t);
      for (let col = 0; col < 3; col++) {
        const across = col - 1;
        const curl = (petal ? 0.42 : 0.26) * y * y + 0.16 * t;
        const fold = (1 - Math.abs(across)) * Math.sin(t * Math.PI) * (petal ? 0.17 : 0.32);
        positions.push(across * width, y, curl + fold + side * 0.025 * Math.sin(t * Math.PI));
        uv.push(col / 2, t);
        if (row === rows || col === 2) continue;
        const a = start + row * 3 + col, b = a + 3;
        if (side > 0) indices.push(a, a + 1, b, a + 1, b + 1, b);
        else indices.push(a, b, a + 1, a + 1, b, b + 1);
      }
    }
  }
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position', new T.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new T.Float32BufferAttribute(uv, 2));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return shared(geometry);
}

const blade = botanicalGeometry(false), petal = botanicalGeometry(true);
function sprayGeometry(source: T.BufferGeometry) {
  const pieces: T.BufferGeometry[] = [];
  for (let i = 0; i < 6; i++) {
    const angle = i * 2.39996;
    const leaf = source.clone();
    leaf.scale(0.17, 0.285, 0.17);
    leaf.rotateZ(angle);
    leaf.rotateY(Math.sin(angle) * 0.5);
    leaf.translate(Math.sin(angle) * 0.22, Math.cos(angle) * 0.2, 0.04 * Math.sin(angle * 2));
    pieces.push(leaf);
  }
  const geometry = shared(mergeGeometries(pieces));
  for (const piece of pieces) piece.dispose();
  return geometry;
}
const spray = sprayGeometry(blade);
// Sample the same folded leaves at the tips and midrib when the entire
// cluster spans only a few pixels. Both shapes share the six leaf poses.
const distantSpray = sprayGeometry(botanicalGeometry(false, 2));
export function distantFoliage(geometry: T.BufferGeometry) {
  return geometry === spray ? distantSpray : undefined;
}

export function leafSpray(parent: T.Object3D, paint: Paint, x: number, y: number, z: number, width: number, height: number) {
  return shape(parent, spray, paint, x, y, z, width, height, width);
}
export function leafBlade(parent: T.Object3D, paint: Paint, x: number, y: number, z: number,
  width: number, height: number, depth = width) {
  return shape(parent, blade, paint, x, y, z, width, height, depth);
}
export function petalBlade(parent: T.Object3D, paint: Paint, x: number, y: number, z: number,
  width: number, height: number, depth = width) {
  return shape(parent, petal, paint, x, y, z, width, height, depth);
}

function sheetGeometry(flag: boolean) {
  const geometry = new T.PlaneGeometry(1, 1, 8, 4);
  const position = geometry.getAttribute('position');
  for (let i = 0; i < position.count; i++) {
    const x = position.getX(i), y = position.getY(i);
    const t = 0.5 - y;
    position.setXYZ(i, x, y + (flag ? Math.max(0, t - 0.75) * (1 - Math.abs(x) * 2) : 0),
      Math.sin((x + 0.5) * 5.4) * (flag ? 0.09 * t : 0.025) + Math.pow(Math.abs(x) * 2, 5) * 0.035);
  }
  geometry.computeVertexNormals();
  // A separate back face keeps the silhouette visible without a double-sided material.
  const front = geometry.toNonIndexed(), back = front.clone();
  const p = back.getAttribute('position'), n = back.getAttribute('normal');
  const u = back.getAttribute('uv');
  for (let i = 0; i < p.count; i += 3) {
    const b = v(p.getX(i + 1), p.getY(i + 1), p.getZ(i + 1));
    p.setXYZ(i + 1, p.getX(i + 2), p.getY(i + 2), p.getZ(i + 2));
    p.setXYZ(i + 2, b.x, b.y, b.z);
    const uv = [u.getX(i + 1), u.getY(i + 1)];
    u.setXY(i + 1, u.getX(i + 2), u.getY(i + 2));
    u.setXY(i + 2, uv[0]!, uv[1]!);
    const normal = v(n.getX(i + 1), n.getY(i + 1), n.getZ(i + 1));
    n.setXYZ(i + 1, n.getX(i + 2), n.getY(i + 2), n.getZ(i + 2));
    n.setXYZ(i + 2, normal.x, normal.y, normal.z);
  }
  for (let i = 0; i < n.count; i++) {
    n.setXYZ(i, -n.getX(i), -n.getY(i), -n.getZ(i));
    p.setZ(i, p.getZ(i) - 0.006);
  }
  const result = shared(mergeGeometries([front, back]));
  geometry.dispose(); front.dispose(); back.dispose();
  return result;
}
const page = sheetGeometry(false), cloth = sheetGeometry(true);
export function curledSheet(parent: T.Object3D, paint: Paint, x: number, y: number, z: number, width: number, height: number) {
  return shape(parent, page, paint, x, y, z, width, height, Math.min(width, height));
}
export function clothFlag(parent: T.Object3D, paint: Paint, x: number, y: number, z: number, width: number, height: number) {
  return shape(parent, cloth, paint, x, y, z, width, height, width);
}

/** Bound book centered on its spine/cover envelope; the front cover faces +Z. */
export function boundBook(parent: T.Object3D, color: string, width: number, height: number, depth: number) {
  const book = group(parent);
  book.name = 'bound-book';
  const pages = group(book);
  box(pages, '#ead4a5', width * 0.025, 0, 0, width * 0.88, height * 0.92, depth * 0.78);
  for (let i = 0; i < 6; i++) {
    const z = depth * (-0.32 + i * 0.128);
    box(pages, i % 2 ? '#c7ad83' : '#fff0ca', width * 0.474, 0, z, width * 0.013, height * 0.9, depth * 0.018);
    box(pages, '#c7ad83', width * 0.02, height * 0.464, z, width * 0.87, height * 0.008, depth * 0.017);
  }
  finishSurface(pages, 'paper');
  const covers = group(book);
  for (const side of [-1, 1]) {
    box(covers, color, 0, 0, side * depth * 0.455, width, height, depth * 0.09);
    box(covers, color, 0, 0, side * depth * 0.51, width * 0.82, height * 0.86, depth * 0.035);
    for (const x of [-1, 1]) for (const y of [-1, 1]) {
      box(covers, '#d6a251', x * width * 0.425, y * height * 0.44, side * depth * 0.53,
        width * 0.13, height * 0.035, depth * 0.025);
      box(covers, '#d6a251', x * width * 0.47, y * height * 0.405, side * depth * 0.53,
        width * 0.035, height * 0.1, depth * 0.025);
    }
  }
  const spine = group(covers, -width * 0.455, 0, 0);
  const binding = turned(spine, color, [[0, -0.5], [0.46, -0.5], [0.5, -0.46], [0.5, 0.46], [0.46, 0.5], [0, 0.5]], 12);
  binding.scale.set(width * 0.09, height, depth);
  for (const y of [-0.34, -0.2, 0.2, 0.34]) {
    box(covers, '#c69856', -width * 0.48, height * y, 0, width * 0.12, height * 0.027, depth * 1.02);
  }
  box(covers, '#e8c483', -width * 0.5, 0, 0, width * 0.025, height * 0.17, depth * 0.58);
  box(book, '#a04a47', width * 0.18, -height * 0.51, 0, width * 0.09, height * 0.09, depth * 0.06);
  finishSurface(covers, 'leather', mesh => mesh.userData.tint === color);
  finishSurface(covers, 'metal', mesh => mesh.userData.tint !== color);
  return book;
}

/** A hollow, belled metal roof, framed amber panes and a real carrying loop. */
export function cagedLantern(parent: T.Object3D, size: number, lit = true, frame = '#3f3430') {
  const lantern = group(parent);
  lantern.name = 'caged-lantern';
  lantern.scale.setScalar(size);
  const metal = group(lantern);
  turned(metal, frame, [[0, 0], [0.24, 0], [0.285, 0.045], [0.285, 0.085], [0.23, 0.13], [0.22, 0.16], [0, 0.16]], 8);
  turned(metal, frame, [[0.22, 0.65], [0.315, 0.685], [0.325, 0.72], [0.275, 0.745], [0.19, 0.89], [0.09, 0.96], [0.09, 1.005], [0, 1.025]], 8);
  turned(metal, '#b38449', [[0.11, 0.91], [0.13, 0.93], [0.13, 0.95], [0.09, 0.97]], 12);
  const panes = group(lantern);
  const glass = turned(panes, lit ? '!#eeb75c' : '#655d56', [[0.17, 0.16], [0.205, 0.2], [0.205, 0.61], [0.17, 0.65]], 8);
  glass.name = 'amber-panes';
  if (lit) {
    disc(panes, '!#fff0b4', 0, 0.32, 0, 0.095, 0.27);
    ball(panes, '!#fff5cf', 0, 0.485, 0, 0.065, 0.12, 0.065);
  }
  for (let i = 0; i < 8; i++) {
    const a = (i + 0.5) * tau / 8;
    const x = Math.sin(a) * 0.22, z = Math.cos(a) * 0.22;
    beam(metal, frame, v(x * 0.87, 0.12, z * 0.87), v(x, 0.25, z), 0.014);
    beam(metal, frame, v(x, 0.25, z), v(x, 0.62, z), 0.014);
    beam(metal, frame, v(x, 0.62, z), v(x * 0.87, 0.69, z * 0.87), 0.014);
  }
  for (const y of [0.19, 0.6]) turned(metal, '#b38449', [[0.211, y], [0.23, y], [0.23, y + 0.025], [0.211, y + 0.025]], 8);
  ironRing(metal, frame, 0, 1.105, 0, 0.105, 0.14);
  finishSurface(metal, 'metal');
  return lantern;
}

const staveGeometry = (() => {
  const parts: T.BufferGeometry[] = [];
  for (let i = 0; i < 14; i++) {
    const a = tau * i / 14;
    const profile = [[0, 0], [0.37, 0], [0.43, 0.08], [0.49, 0.28], [0.5, 0.5], [0.49, 0.72], [0.43, 0.92], [0.37, 1], [0, 1]];
    const stave = new T.LatheGeometry(profile.map(([r, y]) => new T.Vector2(r, y)), 2, a + 0.01, tau / 14 - 0.02);
    parts.push(stave);
  }
  const geometry = shared(mergeGeometries(parts));
  for (const part of parts) part.dispose();
  return geometry;
})();

/** Fourteen bowed staves with recessed joints, hoops, lid planks and bung. */
export function stavedBarrel(parent: T.Object3D, color: string, diameter: number, height: number) {
  const barrel = group(parent);
  barrel.name = 'staved-barrel';
  const wood = group(barrel);
  shape(wood, staveGeometry, color, 0, 0, 0, diameter, height, diameter);
  // Recess the dark backing behind the tapered ends as well as the belly.
  disc(wood, '#68432e', 0, height * 0.5, 0, diameter * 0.36, height * 0.95);
  disc(wood, '#b17c48', 0, height * 1.005, 0, diameter * 0.365, height * 0.018);
  for (const x of [-0.2, 0, 0.2]) {
    const chord = Math.sqrt(0.365 ** 2 - x ** 2) * 2;
    box(wood, '#68432e', diameter * x, height * 1.017, 0, diameter * 0.009, height * 0.003, diameter * chord);
  }
  const hoops = group(barrel);
  for (const [y, radius] of [[0.105, 0.445], [0.27, 0.49], [0.73, 0.49], [0.895, 0.445]]) {
    const hoop = turned(hoops, '#4d4542', [[radius! - 0.012, -0.026], [radius! + 0.015, -0.026], [radius! + 0.015, 0.026], [radius! - 0.012, 0.026]], 14);
    hoop.position.y = height * y!;
    hoop.scale.set(diameter, height, diameter);
  }
  disc(wood, '#69482e', diameter * 0.13, height * 1.027, 0, diameter * 0.042, height * 0.022);
  finishSurface(wood, 'timber');
  finishSurface(hoops, 'metal');
  return barrel;
}

/** A hollow ceramic vessel with a rolled lip and a distinct foot. */
export function ceramicPot(parent: T.Object3D, color: string, radius: number, height: number) {
  const pot = group(parent);
  const bowl = turned(pot, color, [[0, 0], [0.55, 0], [0.63, 0.06], [0.66, 0.16], [0.86, 0.75], [0.96, 0.8], [1, 0.9], [1, 1], [0.83, 1], [0.82, 0.84], [0.66, 0.68], [0.52, 0.13], [0, 0.13]], 16);
  bowl.scale.set(radius, height, radius);
  disc(pot, '#4c3b2d', 0, height * 0.79, 0, radius * 0.78, height * 0.025);
  return pot;
}
