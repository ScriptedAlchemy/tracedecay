import * as T from 'three';
import { ball, bevelBox, box, group, shape, v } from './models.ts';
import { finishSurface } from './surfaces.ts';
import { archedFrame, archedPanel } from './architecturalProfiles.ts';
import { clayTile, ridgeCaps } from './roofTiles.ts';

const pyramid = new T.ConeGeometry(Math.SQRT2 / 2, 1, 4);
pyramid.rotateY(Math.PI / 4);
pyramid.userData.shared = true;

export function archedWindow(p: T.Object3D, x: number, y: number, z: number, width: number, height: number,
  trim: string, glass: string) {
  const window = group(p, x, y, z);
  window.name = 'arched-window';
  archedPanel(window, '#46392d', 0, 0, -0.021, width * 0.97, height * 0.98, 0.019).name = 'window-reveal';
  archedFrame(window, trim, 0, 0, 0, width, height, 0.044);
  if (width >= 0.3) archedFrame(window, '#8d6946', 0, height * 0.085, 0.015, width * 0.82, height * 0.83, 0.012);
  archedPanel(window, glass, 0, height * 0.12, -0.014, width * 0.76, height * 0.76, 0.015);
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
  if (width >= 0.3) for (const side of [-1, 1])
    bevelBox(window, trim, side * width * 0.41, height * 0.1, 0.018, width * 0.13, height * 0.11, 0.055);
  return window;
}

export function pyramidRoof(p: T.Object3D, c: string, x: number, y: number, z: number, side: number, h: number) {
  const roof = group(p, x, y, z);
  roof.name = 'hipped-roof';
  const cap = shape(roof, pyramid, c, 0, h / 2, 0, side, h, side);
  if (side >= 0.32) {
    const length = Math.hypot(side / 2, h), rows = Math.max(3, Math.min(8, Math.ceil(length / 0.22)));
    for (let face = 0; face < 4; face++) {
      const pitch = group(roof, 0, h, 0);
      pitch.rotation.set(Math.atan2(h, side / 2), face * Math.PI / 2, 0, 'YXZ');
      for (let row = 0; row < rows; row++) {
        const span = side * (row + 0.2) / rows;
        const columns = Math.max(1, Math.ceil(span / 0.25));
        const tileWidth = span / columns;
        for (let column = 0; column < columns; column++)
          clayTile(pitch, c, -span / 2 + (column + 0.5) * tileWidth, 0.012,
            (row + 0.52) * length / rows, tileWidth * 0.96, length / rows * 1.08,
            Math.min(0.38, side * 0.14));
      }
      const angle = face * Math.PI / 2 + Math.PI / 4;
      ridgeCaps(roof, v(0, h + 0.014, 0),
        v(Math.sin(angle) * side / Math.SQRT2, 0.015, Math.cos(angle) * side / Math.SQRT2), [c],
        Math.min(0.12, side * 0.07), Math.min(0.26, side / 3), false);
    }
  }
  finishSurface(roof, 'terracotta');
  return cap;
}

/** Dressed masonry remains inside the wall envelope, including staggered end stones. */
export function stoneCourses(p: T.Object3D, width: number, depth: number, height: number, base = 0,
  colors: readonly string[] = ['#b9a58b', '#a18e77', '#c9b89f', '#ad9b83']) {
  const masonry = group(p, 0, base, 0);
  masonry.name = 'dressed-stone';
  const rows = Math.max(1, Math.min(10, Math.ceil(height / 0.14)));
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
