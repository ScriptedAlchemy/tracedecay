import * as T from 'three';
import { beam, bevelBox, box, group, shape, v, type Paint } from './models.ts';
import { finishSurface } from './surfaces.ts';

// Faces and hands use the same smooth geometry at every size; the small stone
// primitive used by the landscape would turn an eyelid into a faceted pebble.
const rounded = new T.SphereGeometry(1, 20, 14);
const lid = new T.TorusGeometry(0.5, 0.045, 6, 20, Math.PI);
const rim = new T.TorusGeometry(0.5, 0.055, 8, 32);
const outline = new T.Shape();
outline.moveTo(0, -0.5);
outline.bezierCurveTo(-0.47, -0.49, -0.54, -0.14, -0.31, 0.2);
outline.quadraticCurveTo(-0.1, 0.48, 0, 0.55);
outline.quadraticCurveTo(0.1, 0.48, 0.31, 0.2);
outline.bezierCurveTo(0.54, -0.14, 0.47, -0.49, 0, -0.5);
const ear = new T.ExtrudeGeometry(outline, {
  depth: 0.13, steps: 1, bevelEnabled: true, bevelThickness: 0.04,
  bevelSize: 0.035, bevelSegments: 2, curveSegments: 8,
});
ear.computeBoundingBox();
const earSize = ear.boundingBox!.getSize(new T.Vector3());
ear.center();
ear.scale(1 / earSize.x, 1 / earSize.y, 1 / earSize.z);

// A curved, lenticular blade with a raised keel. Feather tips, fur locks and
// leaves have an actual tapered volume, including their backs, rather than
// being flattened spheres. Every instance shares the same indexed geometry.
function bladeGeometry() {
  const positions: number[] = [], uv: number[] = [], indices: number[] = [];
  const rows = 16, columns = 12;
  for (let row = 0; row <= rows; row++) {
    const t = row / rows;
    const width = Math.max(0.002, Math.sin(Math.PI * t) ** 0.73 * (1 - 0.24 * t));
    for (let column = 0; column <= columns; column++) {
      const angle = column / columns * Math.PI * 2;
      positions.push(Math.cos(angle) * width * 0.54 + 0.11 * t * t,
        t - 0.5, Math.sin(angle) * width * 0.3 + 0.2 * t * t);
      uv.push(column / columns, t);
      if (row < rows && column < columns) {
        const a = row * (columns + 1) + column, b = a + columns + 1;
        indices.push(a, b, a + 1, b, b + 1, a + 1);
      }
    }
  }
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position', new T.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new T.Float32BufferAttribute(uv, 2));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}
const blade = bladeGeometry();

// A sewn panel has a narrow shoulder, flared hem and soft longitudinal folds.
// It is closed at the edges so a cape remains solid when seen from behind.
function drapeGeometry() {
  const positions: number[] = [], uv: number[] = [], indices: number[] = [];
  const columns = 16, rows = 12, layerSize = (columns + 1) * (rows + 1);
  for (let face = 0; face < 2; face++) for (let row = 0; row <= rows; row++) {
    const t = row / rows;
    for (let column = 0; column <= columns; column++) {
      const u = column / columns, x = u - 0.5;
      positions.push(x * (1 - t * 0.26), t - 0.5 + 0.018 * Math.cos(u * Math.PI * 6) * (1 - t) ** 3,
        0.07 * Math.cos(x * Math.PI) + 0.055 * Math.cos(u * Math.PI * 6) * (1 - t * 0.6) + (face ? -0.026 : 0.026));
      uv.push(u, t);
      if (row < rows && column < columns) {
        const a = face * layerSize + row * (columns + 1) + column, b = a + columns + 1;
        if (face) indices.push(a, b, a + 1, b, b + 1, a + 1);
        else indices.push(a, a + 1, b, b, a + 1, b + 1);
      }
    }
  }
  const edge: number[] = [];
  for (let x = 0; x <= columns; x++) edge.push(x);
  for (let y = 1; y <= rows; y++) edge.push(y * (columns + 1) + columns);
  for (let x = columns - 1; x >= 0; x--) edge.push(rows * (columns + 1) + x);
  for (let y = rows - 1; y > 0; y--) edge.push(y * (columns + 1));
  for (let i = 0; i < edge.length; i++) {
    const a = edge[i]!, b = edge[(i + 1) % edge.length]!;
    indices.push(a, a + layerSize, b, b, a + layerSize, b + layerSize);
  }
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position', new T.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new T.Float32BufferAttribute(uv, 2));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}
const drape = drapeGeometry();

const buckleOutline = new T.Shape();
buckleOutline.moveTo(-0.38, -0.5);
buckleOutline.lineTo(0.38, -0.5);
buckleOutline.quadraticCurveTo(0.5, -0.5, 0.5, -0.37);
buckleOutline.lineTo(0.5, 0.37);
buckleOutline.quadraticCurveTo(0.5, 0.5, 0.38, 0.5);
buckleOutline.lineTo(-0.38, 0.5);
buckleOutline.quadraticCurveTo(-0.5, 0.5, -0.5, 0.37);
buckleOutline.lineTo(-0.5, -0.37);
buckleOutline.quadraticCurveTo(-0.5, -0.5, -0.38, -0.5);
const hole = new T.Path();
hole.moveTo(-0.33, -0.34); hole.lineTo(-0.33, 0.34); hole.lineTo(0.33, 0.34);
hole.lineTo(0.33, -0.34); hole.closePath();
buckleOutline.holes.push(hole);
const buckleGeometry = new T.ExtrudeGeometry(buckleOutline, {
  depth: 0.13, bevelEnabled: true, bevelSize: 0.035, bevelThickness: 0.025, bevelSegments: 2, curveSegments: 6,
});

for (const geometry of [rounded, lid, rim, ear, blade, drape, buckleGeometry]) geometry.userData.shared = true;

export function characterBall(parent: T.Object3D, colour: Paint, x: number, y: number, z: number,
  width: number, height = width, depth = width) {
  return shape(parent, rounded, colour, x, y, z, width, height, depth);
}

export function pointedEar(parent: T.Object3D, colour: Paint, x: number, y: number, z: number,
  width: number, height: number, depth: number) {
  return shape(parent, ear, colour, x, y, z, width, height, depth);
}

export function eyelid(parent: T.Object3D, colour: Paint, x: number, y: number, z: number,
  width: number, height: number) {
  return shape(parent, lid, colour, x, y, z, width, height, width * 0.4);
}

export function feather(parent: T.Object3D, colour: Paint, x: number, y: number, z: number,
  width: number, height: number, depth = width * 0.25) {
  return shape(parent, blade, colour, x, y, z, width, height, depth);
}

export function clothPanel(parent: T.Object3D, colour: Paint, x: number, y: number, z: number,
  width: number, height: number, depth = 1) {
  const panel = shape(parent, drape, colour, x, y, z, width, height, Math.abs(depth));
  // A rotated back panel keeps a positive transform when it is instanced.
  if (depth < 0) panel.rotation.y = Math.PI;
  return panel;
}

export function ring(parent: T.Object3D, colour: Paint, x: number, y: number, z: number,
  width: number, height = width, depth = width) {
  return shape(parent, rim, colour, x, y, z, width, height, depth);
}

export function buckle(parent: T.Object3D, colour: string, x: number, y: number, z: number,
  width: number, height: number) {
  const root = group(parent, x, y, z);
  shape(root, buckleGeometry, colour, 0, 0, 0, width, height, Math.min(width, height) * 0.65);
  beam(root, colour, v(-width * 0.32, 0, 0.012), v(width * 0.25, 0, 0.014), width * 0.043);
  return root;
}

export function stitches(parent: T.Object3D, colour: string, from: T.Vector3, to: T.Vector3,
  count: number, radius: number) {
  for (let i = 0; i < count; i++)
    beam(parent, colour, from.clone().lerp(to, (i + 0.15) / count), from.clone().lerp(to, (i + 0.62) / count), radius);
}

/** A flat leather/fabric strip, including its stitched edges, along a seam. */
export function strap(parent: T.Object3D, colour: string, from: T.Vector3, to: T.Vector3,
  width: number, thread?: string) {
  const middle = from.clone().lerp(to, 0.5), length = from.distanceTo(to);
  const root = group(parent, middle.x, middle.y, middle.z);
  root.quaternion.setFromUnitVectors(v(0, 1), to.clone().sub(from).normalize());
  bevelBox(root, colour, 0, 0, 0, width, length, width * 0.21);
  if (thread) for (const side of [-1, 1])
    stitches(root, thread, v(side * width * 0.35, -length * 0.48, width * 0.12),
      v(side * width * 0.35, length * 0.48, width * 0.12), Math.max(3, Math.ceil(length / width)), width * 0.025);
  return root;
}

/** Raised botanical embroidery is readable both on cloth and on wax seals. */
export function sprig(parent: T.Object3D, colour: string, x: number, y: number, z: number, size: number) {
  const root = group(parent, x, y, z);
  beam(root, colour, v(0, -size * 0.45), v(size * 0.08, size * 0.45), size * 0.027);
  for (let i = 0; i < 3; i++) for (const side of [-1, 1]) {
    const leaf = feather(root, colour, side * size * (0.18 - i * 0.024),
      size * (-0.25 + i * 0.25), 0, size * 0.19, size * 0.32, size * 0.1);
    leaf.rotation.z = -side * 0.82;
  }
  feather(root, colour, size * 0.07, size * 0.48, 0, size * 0.17, size * 0.3, size * 0.09);
  return root;
}

export function satchel(parent: T.Object3D, width: number, height: number, depth: number,
  leather = '#925331', metal = '#d8af62') {
  const root = group(parent);
  root.name = 'satchel';
  const body = group(root);
  bevelBox(body, '#58372a', 0, 0, 0, width, height, depth);
  bevelBox(body, leather, 0, 0.002, depth * 0.1, width * 0.96, height * 0.94, depth * 0.9);
  clothPanel(body, leather, 0, height * 0.16, depth * 0.55, width * 1.02, height * 0.65, depth * 0.6);
  for (const side of [-1, 1]) {
    strap(body, '#603e2b', v(side * width * 0.38, -height * 0.44, depth * 0.51),
      v(side * width * 0.38, height * 0.4, depth * 0.51), width * 0.065, '#cfa678');
    stitches(body, '#d4b082', v(side * width * 0.44, -height * 0.42, depth * 0.5),
      v(side * width * 0.44, height * 0.37, depth * 0.5), 7, width * 0.005);
    ring(root, metal, side * width * 0.49, height * 0.29, 0, width * 0.13).rotation.y = Math.PI / 2;
  }
  stitches(body, '#d4b082', v(-width * 0.42, -height * 0.43, depth * 0.52),
    v(width * 0.42, -height * 0.43, depth * 0.52), 9, width * 0.005);
  box(body, '#603e2b', 0, -height * 0.03, depth * 0.64, width * 0.12, height * 0.55, depth * 0.08);
  buckle(root, metal, 0, -height * 0.04, depth * 0.7, width * 0.2, height * 0.2);
  characterBall(root, metal, 0, -height * 0.27, depth * 0.7, width * 0.025);
  finishSurface(body, 'leather');
  finishSurface(root, 'metal', part => part.userData.tint === metal);
  return root;
}

export function expressiveEye(parent: T.Object3D, x: number, y: number, z: number,
  size: number, iris = '#965a29') {
  const root = group(parent, x, y, z);
  characterBall(root, '#f4e6c8', 0, 0, -size * 0.12, size * 1.12, size * 1.28, size * 0.57);
  characterBall(root, iris, 0, 0, size * 0.31, size * 0.89, size * 1.05, size * 0.28);
  characterBall(root, '!#28232a', 0, 0.025 * size, size * 0.55, size * 0.52, size * 0.76, size * 0.17);
  characterBall(root, '!#fff9dd', -size * 0.29, size * 0.42, size * 0.68, size * 0.25, size * 0.28, size * 0.08);
  characterBall(root, '!#fff9dd', size * 0.28, -size * 0.33, size * 0.59, size * 0.09);
  return root;
}

/** A folded feather wing. Rotation belongs to its parent shoulder pivot. */
export function featherWing(parent: T.Object3D, cream: string, shade: string, span: number, side: number) {
  const root = group(parent);
  const shoulder = v(), elbow = v(side * span * 0.36, span * 0.18, 0), tip = v(side * span * 0.82, span * 0.52, -span * 0.04);
  beam(root, shade, shoulder, elbow, span * 0.065);
  beam(root, shade, elbow, tip, span * 0.04);
  for (let layer = 0; layer < 3; layer++) for (let i = 0; i < 7; i++) {
    const t = i / 6, length = span * (0.47 - layer * 0.11 + t * 0.16);
    const angle = side * (-1.82 + t * 1.08 + layer * 0.12);
    const x = side * span * (0.12 + t * 0.65), y = span * (0.04 + t * 0.37 - layer * 0.025);
    const vane = group(root, x, y, layer * span * 0.027);
    vane.rotation.z = angle;
    feather(vane, (i + layer) % 3 ? cream : shade, 0, -length * 0.27, 0,
      span * (0.145 - layer * 0.026), length, span * 0.08);
    beam(vane, shade, v(0, length * 0.1, span * 0.023), v(0.015 * span, -length * 0.64, span * 0.013), span * 0.005);
  }
  return root;
}

export function finishCharacter(root: T.Object3D, cloth: readonly string[], metal: readonly string[]) {
  finishSurface(root, 'fabric', part => cloth.includes(part.userData.tint));
  finishSurface(root, 'metal', part => metal.includes(part.userData.tint));
}
