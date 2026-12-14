import * as T from 'three';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { ball, bevelBox, box, group, shape } from './models.ts';
import { finishSurface } from './surfaces.ts';

const pyramid = new T.ConeGeometry(Math.SQRT2 / 2, 1, 4);
pyramid.rotateY(Math.PI / 4);

const opening = new T.Shape();
opening.moveTo(-0.5, 0);
opening.lineTo(0.5, 0);
opening.lineTo(0.5, 0.65);
opening.absellipse(0, 0.65, 0.5, 0.35, 0, Math.PI, false, 0);
opening.closePath();
// Repeated windows share the same triangle corners. Index matching complete
// vertices once, retaining the flat normals and UV seams without resurveying
// those duplicate corners in every storey and lot.
const glassArch = mergeVertices(new T.ExtrudeGeometry(opening, {
  depth: 1, bevelEnabled: false, curveSegments: 6,
}), 1e-8);
const frameShape = opening.clone();
const aperture = new T.Path();
aperture.moveTo(-0.38, 0.12);
aperture.lineTo(0.38, 0.12);
aperture.lineTo(0.38, 0.65);
aperture.absellipse(0, 0.65, 0.38, 0.23, 0, Math.PI, false, 0);
aperture.closePath();
frameShape.holes.push(aperture);
const archFrame = mergeVertices(new T.ExtrudeGeometry(frameShape, {
  depth: 0.9, bevelEnabled: true, bevelSize: 0.014, bevelThickness: 0.05, bevelSegments: 1, curveSegments: 4,
}));
archFrame.computeBoundingBox();
const frameBounds = archFrame.boundingBox!.clone();
archFrame.translate(0, -frameBounds.min.y, -frameBounds.min.z);
archFrame.scale(1 / (frameBounds.max.x - frameBounds.min.x),
  1 / (frameBounds.max.y - frameBounds.min.y), 1 / (frameBounds.max.z - frameBounds.min.z));

export function archedWindow(p: T.Object3D, x: number, y: number, z: number, width: number, height: number,
  trim: string, glass: string) {
  const window = group(p, x, y, z);
  window.name = 'arched-window';
  shape(window, glassArch, '#46392d', 0, 0, -0.021, width * 0.97, height * 0.98, 0.019).name = 'window-reveal';
  shape(window, archFrame, trim, 0, 0, 0, width, height, 0.044);
  shape(window, glassArch, glass, 0, height * 0.12, -0.014, width * 0.76, height * 0.76, 0.015);
  if (glass.startsWith('!') && width >= 0.3) {
    box(window, '!#ffd28a', 0, height * 0.28, 0.003, width * 0.64, height * 0.22, 0.004);
    box(window, '#69432c', 0, height * 0.26, 0.011, width * 0.65, height * 0.026, 0.018);
    for (const side of [-1, 1])
      bevelBox(window, side < 0 ? '#9e6247' : '#65817a', side * width * 0.21, height * 0.34, 0.014,
        width * 0.09, height * 0.12, 0.018);
  }
  box(window, trim, 0, height * 0.42, 0.018, Math.min(0.026, width * 0.1), height * 0.61, 0.035);
  box(window, trim, 0, height * 0.42, 0.018, width * 0.76, Math.min(0.022, height * 0.08), 0.035);
  bevelBox(window, trim, 0, height * 0.08, 0.025, width * 1.12, 0.035, 0.09);
  for (const side of [-1, 1])
    bevelBox(window, trim, side * width * 0.41, height * 0.1, 0.018, width * 0.13, height * 0.11, 0.055);
  return window;
}

export function pyramidRoof(p: T.Object3D, c: string, x: number, y: number, z: number, side: number, h: number) {
  const roof = group(p, x, y, z);
  roof.name = 'hipped-roof';
  const cap = shape(roof, pyramid, c, 0, h / 2, 0, side, h, side);
  const courses = Math.max(2, Math.min(6, Math.ceil(h / 0.12)));
  for (let row = 1; row < courses; row++) {
    const t = row / courses, span = side * (1 - t), lip = Math.min(0.023, side * 0.04);
    for (let face = 0; face < 4; face++) {
      const edge = group(roof, 0, h * t, 0);
      edge.rotation.y = face * Math.PI / 2;
      bevelBox(edge, c, 0, -lip / 3, span / 2 - lip / 4, span, lip, lip);
    }
  }
  finishSurface(roof, 'terracotta', mesh => mesh === cap);
  return cap;
}

/** Dressed masonry remains inside the wall envelope, including staggered end stones. */
export function stoneCourses(p: T.Object3D, width: number, depth: number, height: number, base = 0,
  colors: readonly string[] = ['#b9a58b', '#a18e77', '#c9b89f', '#ad9b83']) {
  const masonry = group(p, 0, base, 0);
  masonry.name = 'dressed-stone';
  const rows = Math.max(1, Math.min(4, Math.ceil(height / 0.12)));
  const step = height / rows;
  faces(masonry, width, depth, 0, (face, span, side) => {
    const columns = Math.max(2, Math.ceil(span / 0.32));
    for (let row = 0; row < rows; row++) {
      const offset = row % 2 / 2;
      for (let column = -offset; column < columns; column++) {
        const from = Math.max(0, column), to = Math.min(columns, column + 1);
        const w = (to - from) * span / columns;
        const color = colors[(row * 7 + Math.round(column * 2) + side * 3 + 16) % colors.length]!;
        bevelBox(face, color, -span / 2 + (from + to) * span / (2 * columns),
          (row + 0.5) * step, -0.025, Math.max(0.006, w - 0.009), Math.max(0.012, step - 0.008), 0.05);
      }
    }
  });
  finishSurface(masonry, 'stone');
  return masonry;
}

export function faces(p: T.Object3D, w: number, d: number, y: number,
  visit: (outwardFace: T.Group, span: number, index: number) => void) {
  for (let i = 0; i < 4; i++) {
    const a = (i * Math.PI) / 2;
    const reach = (i % 2 ? w : d) / 2;
    const face = group(p, Math.sin(a) * reach, y, Math.cos(a) * reach);
    face.rotation.y = a;
    visit(face, i % 2 ? d : w, i);
  }
}

const REVEAL = 0.045;

export function insetWall(p: T.Group, c: string, y: number, width: number, h: number, depth: number,
  front?: { recess: number; opening: number }, through = false) {
  const inner = through ? width : width - 2 * REVEAL;
  const recess = front?.recess ?? REVEAL;
  box(p, c, 0, y, (REVEAL - recess) / 2, inner, h, depth - REVEAL - recess);
  if (!front) return;
  const flank = (inner - front.opening) / 2;
  for (const side of [-1, 1])
    box(p, c, side * (inner - flank) / 2, y, (depth - recess - REVEAL) / 2, flank, h, recess - REVEAL);
}

export function bays(face: T.Object3D, span: number, h: number, count: number, trim: string,
  paneOrOpening: (bay: number) => string | null) {
  box(face, trim, 0, 0.022, -REVEAL / 2 + 0.006, span, 0.044, REVEAL + 0.012);
  const bay = span / count;
  for (let i = 0; i < count; i++) {
    const glass = paneOrOpening(i);
    if (!glass) continue;
    const x = -span / 2 + bay * (i + 0.5);
    archedWindow(face, x, h * 0.1, -REVEAL + 0.022, bay * 0.68, h * 0.74, trim, glass);
  }
}

export function piers(face: T.Object3D, span: number, y: number, h: number, count: number, c: string, width = 0.06) {
  for (let i = 0; i <= count; i++) {
    const x = Math.min(span / 2 - width / 2, Math.max(-span / 2 + width / 2, -span / 2 + (i * span) / count));
    box(face, c, x, y + h / 2, -REVEAL / 2 + 0.004, width, h, REVEAL + 0.008);
  }
}

export function cornice(p: T.Object3D, w: number, d: number, y: number, trim: string, bed: string,
  reach = 0.09, doorwayWidth = 0) {
  box(p, bed, 0, y + 0.018, 0, w + reach, 0.036, d + reach);
  box(p, trim, 0, y + 0.066, 0, w + 2 * reach, 0.06, d + 2 * reach);
  faces(p, w, d, y, (face, span, index) => {
    const n = Math.max(2, Math.round(span / 0.22));
    for (let i = 0; i < n; i++) {
      const x = -span / 2 + (span * (i + 0.5)) / n;
      if (index === 0 && Math.abs(x) < doorwayWidth / 2) continue;
      box(face, trim, x, -0.03, reach / 2, 0.05, 0.07, reach);
    }
  });
}

export function brackets(p: T.Object3D, r: number, y: number, reach: number, c: string, n = 10) {
  for (let i = 0; i < n; i++) {
    const a = (i * 2 * Math.PI) / n;
    const bracket = box(p, c, Math.sin(a) * (r + reach / 2), y - 0.04, Math.cos(a) * (r + reach / 2), 0.05, 0.08, reach);
    bracket.rotation.y = a;
  }
}

export function railing(p: T.Object3D, r: number, y: number, c: string, n = 14) {
  const chord = 2 * r * Math.sin(Math.PI / n);
  for (let i = 0; i < n; i++) {
    const a = (i * 2 * Math.PI) / n;
    box(p, c, Math.sin(a) * r, y + 0.07, Math.cos(a) * r, 0.025, 0.14, 0.025);
    const mid = a + Math.PI / n;
    box(p, c, Math.sin(mid) * r * Math.cos(Math.PI / n), y + 0.14, Math.cos(mid) * r * Math.cos(Math.PI / n),
      chord, 0.025, 0.03).rotation.y = mid;
  }
}

export function balustrade(face: T.Object3D, span: number, y: number, c: string, rail: string) {
  box(face, rail, 0, y + 0.02, -0.04, span, 0.04, 0.09);
  box(face, rail, 0, y + 0.16, -0.04, span, 0.035, 0.1);
  const n = Math.max(2, Math.round(span / 0.12));
  for (let i = 0; i <= n; i++) box(face, c, -span / 2 + (span * i) / n, y + 0.08, -0.04, 0.035, 0.1, 0.035);
}

export function pinnacle(p: T.Object3D, x: number, y: number, z: number, side: number, c: string, roof: string, gilt: string) {
  box(p, c, x, y + side * 0.6, z, side, side * 1.2, side);
  pyramidRoof(p, roof, x, y + side * 1.2, z, side * 1.25, side * 2.2);
  ball(p, gilt, x, y + side * 3.45, z, side * 0.28);
}
