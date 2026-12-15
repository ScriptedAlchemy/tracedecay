import * as T from 'three';
import { cagedLantern, clothFlag, ironRing, turned } from './craftedProps.ts';
import type { RoomFacts, RoomStyle } from './fileHouseEvidence.ts';
import { ball, batch, beam, bevelBox, box, disc, group, panel, v } from './models.ts';
import { finishSurface } from './surfaces.ts';

// One furnished cutaway room fills a house bay. Its local origin is the bay
// origin: the floor is at y = 0.095, the opening spans x = ±0.97 and rises to
// the ceiling beam at y = 1.2. Everything stays behind the bay sign (z < 0.9
// above the beam) and in front of the house glazing (z > 0.74).

export const oak = '#864d2b', oakDark = '#513323', oakLight = '#ae7345', walnut = '#3f2618';
export const iron = '#3f413d', brass = '#cf9845', brassLight = '#eed08a';
const timber = [oak, oakDark, oakLight, walnut];
const metal = [iron, brass, brassLight];
const bookTints = ['#7d3b32', '#3f5f78', '#5d7047', '#9b7a3c', '#6b4a6e', '#a4553c', '#3e6b62'];

const finishes: Record<RoomStyle, { wall: string; rug: string; trim: string }> = {
  routine: { wall: '#a46f3f', rug: '#8e2f2a', trim: '#d6a54e' },
  constructor: { wall: '#8f7448', rug: '#3f6a4c', trim: '#c58a3e' },
  getter: { wall: '#7f6f5e', rug: '#2f5079', trim: '#d6ac57' },
  setter: { wall: '#9c6648', rug: '#6e3f63', trim: '#cf9a52' },
  nested: { wall: '#94723f', rug: '#a0601f', trim: '#c99448' },
};

function random(seed: number) {
  let state = seed >>> 0 || 1;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

export function seedOf(text: string) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return hash >>> 0;
}

const facing = (m: T.Mesh) => ((m.rotation.x = Math.PI / 2), m);
const shade = (hex: string) => '#' + new T.Color(hex).multiplyScalar(0.62).getHexString();

/** A framed, readable plate. Labels draw only where a document exists. */
export function plate(parent: T.Object3D, text: string, x: number, y: number, z: number, w: number, h: number,
  face = '#3b2418', ink = '#ffe8b8', caption?: string) {
  const frame = group(parent, x, y, z);
  box(frame, walnut, 0, 0, 0, w + 0.036, h + 0.036, 0.024);
  box(frame, brass, 0, 0, 0.008, w + 0.014, h + 0.014, 0.02);
  box(frame, face, 0, 0, 0.016, w, h, 0.016);
  for (const side of [-1, 1]) ball(frame, brassLight, side * (w / 2 - 0.022), 0, 0.028, 0.011);
  if (typeof document === 'undefined') return frame;
  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = Math.max(32, Math.round(canvas.width * h / w));
  const pen = canvas.getContext('2d');
  if (!pen) return frame;
  pen.textBaseline = 'middle';
  pen.textAlign = 'center';
  pen.shadowColor = '#1d0b04';
  pen.shadowBlur = 4;
  pen.shadowOffsetY = 2;
  const width = canvas.width - 48;
  if (caption) {
    pen.fillStyle = '#e4b45c';
    pen.font = 'bold ' + Math.round(canvas.height * 0.3) + 'px Georgia, serif';
    pen.fillText(caption, canvas.width / 2, canvas.height * 0.27, width);
  }
  pen.fillStyle = ink;
  pen.font = 'bold ' + Math.round(canvas.height * (caption ? 0.46 : 0.7)) + 'px Georgia, serif';
  pen.fillText(text, canvas.width / 2, canvas.height * (caption ? 0.68 : 0.54), width);
  const map = new T.CanvasTexture(canvas);
  map.colorSpace = T.SRGBColorSpace;
  map.anisotropy = 4;
  panel(frame, new T.MeshBasicMaterial({ map, depthWrite: false, transparent: true, toneMapped: false }),
    0, 0, 0.026, w, h);
  return frame;
}

function books(p: T.Object3D, r: () => number, x0: number, x1: number, y: number, z: number, height: number) {
  for (let x = x0; x < x1 - 0.02;) {
    const w = 0.022 + r() * 0.022, h = height * (0.72 + r() * 0.28);
    if (x + w > x1) break;
    const lean = r() < 0.12 ? 0.18 : 0;
    const book = bevelBox(p, bookTints[Math.floor(r() * bookTints.length)]!, x + w / 2, y + h / 2, z, w, h, 0.075);
    book.rotation.z = lean;
    x += w + 0.004 + (lean ? 0.02 : 0);
  }
}

function bookcase(p: T.Object3D, r: () => number, x: number, w: number, h: number) {
  const base = 0.095;
  box(p, walnut, x, base + h / 2, 0.79, w, h, 0.03);
  for (const side of [-1, 1]) box(p, oakDark, x + side * (w / 2 - 0.018), base + h / 2, 0.83, 0.036, h, 0.1);
  box(p, oakDark, x, base + h - 0.02, 0.83, w + 0.04, 0.04, 0.11);
  const shelves = Math.max(2, Math.round(h / 0.26));
  for (let i = 0; i < shelves; i++) {
    const y = base + 0.03 + i * (h - 0.06) / shelves;
    box(p, oak, x, y, 0.83, w - 0.04, 0.022, 0.1);
    books(p, r, x - w / 2 + 0.04, x + w / 2 - 0.04, y + 0.011, 0.83, (h - 0.06) / shelves - 0.05);
  }
}

function desk(p: T.Object3D, x: number, w: number, top = 0.44) {
  box(p, oak, x, top, 0.9, w, 0.034, 0.2);
  box(p, oakDark, x, top - 0.045, 0.9, w - 0.05, 0.05, 0.17);
  for (const sx of [-1, 1]) for (const sz of [-1, 1])
    box(p, oakDark, x + sx * (w / 2 - 0.035), (top + 0.095) / 2, 0.9 + sz * 0.07, 0.034, top - 0.095, 0.034);
  box(p, oakLight, x + w * 0.24, top - 0.045, 1.0, w * 0.3, 0.04, 0.01);
  ball(p, brass, x + w * 0.24, top - 0.045, 1.008, 0.012);
}

function chair(p: T.Object3D, x: number) {
  box(p, oak, x, 0.29, 0.94, 0.19, 0.028, 0.16);
  box(p, oak, x, 0.46, 0.865, 0.19, 0.03, 0.025);
  for (const sx of [-1, 1]) {
    box(p, oakDark, x + sx * 0.08, 0.34, 0.865, 0.026, 0.5, 0.026);
    box(p, oakDark, x + sx * 0.08, 0.19, 1.0, 0.024, 0.19, 0.024);
  }
  box(p, '#a2443a', x, 0.31, 0.94, 0.16, 0.02, 0.13);
}

function hangingLantern(p: T.Object3D, x: number, y = 0.86) {
  beam(p, iron, v(x, 1.2, 0.9), v(x, y + 0.27, 0.9), 0.006);
  const lamp = group(p, x, y, 0.9);
  cagedLantern(lamp, 0.25);
}

function archWindowGlow(p: T.Object3D, x: number, y: number, w: number, h: number) {
  // A warm night pane at the back wall, with mullions and a deep timber reveal.
  box(p, '!#c9772f', x, y + h / 2, 0.763, w, h, 0.006);
  box(p, '!#f0a84c', x, y + h * 0.42, 0.766, w * 0.7, h * 0.55, 0.004);
  box(p, walnut, x, y + h / 2, 0.772, 0.018, h, 0.012);
  box(p, walnut, x, y + h * 0.55, 0.772, w, 0.018, 0.012);
  for (const side of [-1, 1]) box(p, oakDark, x + side * (w / 2 + 0.024), y + h / 2, 0.776, 0.05, h + 0.06, 0.03);
  box(p, oakDark, x, y + h + 0.03, 0.778, w + 0.1, 0.05, 0.034);
  box(p, oakLight, x, y - 0.02, 0.79, w + 0.12, 0.03, 0.06);
}

function wallMap(p: T.Object3D, x: number, y: number, w: number, h: number) {
  box(p, walnut, x, y, 0.765, w + 0.05, h + 0.05, 0.02);
  box(p, '#e6cc94', x, y, 0.778, w, h, 0.006);
  box(p, '#8fb0a4', x - w * 0.18, y + h * 0.08, 0.782, w * 0.34, h * 0.42, 0.003);
  box(p, '#b8a36c', x + w * 0.2, y - h * 0.12, 0.782, w * 0.3, h * 0.36, 0.003);
  for (const t of [-0.3, 0, 0.3]) box(p, '#7a5535', x + w * t, y, 0.784, 0.006, h * 0.9, 0.002);
}

function mapChest(p: T.Object3D, x: number, w: number) {
  box(p, oakDark, x, 0.29, 0.86, w, 0.4, 0.16);
  for (let i = 0; i < 4; i++) {
    box(p, oak, x, 0.15 + i * 0.095, 0.945, w - 0.05, 0.08, 0.01);
    ball(p, brass, x, 0.15 + i * 0.095, 0.954, 0.011);
  }
  // A brass-ringed globe stands on the chest.
  turned(group(p, x, 0.49, 0.86), brass, [[0, 0], [0.06, 0], [0.02, 0.03], [0.012, 0.08], [0, 0.085]], 10);
  ball(p, '#4f7d8d', x, 0.66, 0.86, 0.085);
  ironRing(p, brass, x, 0.66, 0.86, 0.098, 0.098).rotation.y = 0.6;
}

function plant(p: T.Object3D, r: () => number, x: number, y: number) {
  turned(group(p, x, y, 0.88), '#a1563d', [[0, 0], [0.045, 0], [0.06, 0.07], [0.065, 0.09], [0, 0.09]], 10);
  for (let i = 0; i < 7; i++) {
    const a = -1.2 + i * 0.4 + (r() - 0.5) * 0.2;
    const leaf = bevelBox(p, i % 2 ? '#4f7b3e' : '#6a9449', x + Math.sin(a) * 0.05, y + 0.14 + Math.cos(a) * 0.04, 0.88,
      0.035, 0.13, 0.012);
    leaf.rotation.z = -a * 0.8;
  }
}

function wallClock(p: T.Object3D, x: number, y: number) {
  facing(disc(p, walnut, x, y, 0.77, 0.085, 0.03));
  facing(disc(p, '#f2e2bb', x, y, 0.785, 0.068, 0.006));
  box(p, walnut, x, y + 0.02, 0.79, 0.008, 0.045, 0.003);
  box(p, walnut, x + 0.016, y, 0.79, 0.035, 0.008, 0.003);
}

function draftingDesk(p: T.Object3D, x: number) {
  desk(p, x, 0.7);
  // A drafting board raised on the desk carries a ruled plan.
  const board = group(p, x - 0.02, 0.5, 0.88);
  board.rotation.x = -0.9;
  box(board, oakLight, 0, 0.07, 0, 0.44, 0.17, 0.02);
  box(board, '#ead2a0', 0, 0.07, 0.012, 0.4, 0.14, 0.004);
  for (const y of [0.03, 0.07, 0.11]) box(board, '#8a6a49', -0.03, y, 0.016, 0.24, 0.006, 0.002);
}

// Methods share a working desk; the rest of the furniture varies by address
// so neighbouring rooms stay distinct. It carries no claim about the code.
function routine(p: T.Object3D, r: () => number) {
  const variant = Math.floor(r() * 3);
  if (variant === 0) {
    archWindowGlow(p, -0.36, 0.56, 0.42, 0.46);
    draftingDesk(p, -0.38);
    chair(p, 0.06);
    bookcase(p, r, 0.62, 0.52, 0.98);
    hangingLantern(p, 0.14);
  } else if (variant === 1) {
    wallMap(p, -0.3, 0.8, 0.62, 0.38);
    draftingDesk(p, -0.3);
    chair(p, 0.14);
    mapChest(p, 0.62, 0.42);
    hangingLantern(p, -0.62, 0.8);
  } else {
    bookcase(p, r, -0.5, 0.56, 0.98);
    archWindowGlow(p, 0.38, 0.52, 0.36, 0.52);
    draftingDesk(p, 0.36);
    chair(p, -0.06);
    wallClock(p, -0.02, 0.86);
    plant(p, r, 0.78, 0.095);
    hangingLantern(p, 0.04, 0.72);
  }
}

function constructorRoom(p: T.Object3D, r: () => number) {
  // An assembly bench, a framing jig on the wall and stacked crates of parts.
  box(p, oakLight, -0.18, 0.36, 0.91, 1.02, 0.05, 0.22);
  for (const sx of [-1, 1]) {
    box(p, oakDark, -0.18 + sx * 0.46, 0.225, 0.91, 0.05, 0.27, 0.18);
    box(p, oakDark, -0.18 + sx * 0.46, 0.13, 0.91, 0.05, 0.03, 0.22);
  }
  box(p, oakDark, -0.18, 0.15, 0.91, 0.92, 0.03, 0.04);
  const jig = group(p, -0.2, 0.82, 0.775);
  for (const [a, b] of [[[-0.3, -0.22], [0.3, -0.22]], [[0.3, -0.22], [0.3, 0.22]], [[0.3, 0.22], [-0.3, 0.22]],
    [[-0.3, 0.22], [-0.3, -0.22]], [[-0.3, -0.22], [0.3, 0.22]]] as const) {
    beam(jig, oak, v(a[0], a[1], 0), v(b[0], b[1], 0), 0.018);
  }
  for (const [x, y] of [[-0.3, -0.22], [0.3, -0.22], [0.3, 0.22], [-0.3, 0.22]] as const) facing(disc(jig, brass, x, y, 0.02, 0.025, 0.012));
  // Tools on the bench: mallet, square and a coil.
  box(p, oakDark, -0.42, 0.41, 0.93, 0.14, 0.05, 0.05);
  beam(p, oakLight, v(-0.35, 0.4, 0.93), v(-0.18, 0.4, 0.97), 0.012);
  box(p, brass, 0.02, 0.392, 0.95, 0.16, 0.012, 0.03);
  box(p, brass, 0.094, 0.43, 0.95, 0.012, 0.08, 0.03);
  for (const [x, y, s] of [[0.62, 0.21, 0.24], [0.66, 0.43, 0.2], [0.42, 0.18, 0.17]] as const) {
    bevelBox(p, '#b48751', x, y, 0.89, s, s * 0.9, 0.2);
    box(p, '#7a5530', x, y, 0.995, s + 0.006, 0.02, 0.004);
    box(p, '#7a5530', x, y, 0.995, 0.02, s * 0.9 + 0.004, 0.004);
  }
  box(p, '#6f8f75', 0.66, 0.58, 0.83, 0.16, 0.012, 0.1);
  hangingLantern(p, -0.5);
  void r;
}

function getter(p: T.Object3D, r: () => number) {
  bookcase(p, r, -0.64, 0.52, 1.0);
  bookcase(p, r, 0.64, 0.52, 1.0);
  archWindowGlow(p, 0, 0.62, 0.36, 0.4);
  // A turned lectern holding an open book faces the room.
  turned(group(p, 0, 0.095, 0.9), oakDark, [[0, 0], [0.09, 0], [0.09, 0.025], [0.035, 0.05], [0.028, 0.3],
    [0.05, 0.33], [0, 0.34]], 10);
  const top = group(p, 0, 0.47, 0.9);
  top.rotation.x = -0.55;
  box(top, oak, 0, 0, 0, 0.3, 0.02, 0.2);
  for (const side of [-1, 1]) {
    const page = box(top, '#f8ebc7', side * 0.07, 0.016, 0, 0.13, 0.01, 0.17);
    page.rotation.z = side * -0.08;
  }
  box(top, '#7d3b32', 0, 0.006, 0, 0.29, 0.008, 0.18);
  hangingLantern(p, -0.28);
  hangingLantern(p, 0.3);
}

function setter(p: T.Object3D, r: () => number) {
  // Pigeonholes hold filed sheets above a stamping desk with a ledger.
  const holes = group(p, -0.5, 0.52, 0.79);
  box(holes, walnut, 0, 0.24, 0, 0.62, 0.5, 0.03);
  for (let i = 0; i <= 4; i++) box(holes, oakDark, -0.31 + i * 0.155, 0.24, 0.04, 0.02, 0.5, 0.08);
  for (let j = 0; j <= 3; j++) box(holes, oakDark, 0, j * 0.163 - 0.005, 0.04, 0.64, 0.02, 0.08);
  for (let i = 0; i < 4; i++) for (let j = 0; j < 3; j++) {
    if (r() < 0.3) continue;
    box(holes, r() < 0.5 ? '#f3e3bd' : '#e7cf9c', -0.232 + i * 0.155, 0.06 + j * 0.163 + r() * 0.02, 0.05,
      0.1, 0.05 + r() * 0.04, 0.05);
  }
  desk(p, 0.3, 0.84, 0.42);
  box(p, '#5a2f3c', 0.16, 0.455, 0.92, 0.26, 0.03, 0.15);
  box(p, '#f7e8c4', 0.16, 0.472, 0.92, 0.24, 0.006, 0.13);
  turned(group(p, 0.5, 0.437, 0.93), brass, [[0, 0], [0.04, 0], [0.04, 0.02], [0.012, 0.03], [0.012, 0.09],
    [0.026, 0.1], [0.026, 0.13], [0, 0.135]], 10);
  facing(disc(p, '#9a3a2d', 0.42, 0.444, 0.94, 0.018, 0.01));
  chair(p, 0.3);
  hangingLantern(p, -0.06);
}

function nested(p: T.Object3D, r: () => number, wall: string) {
  // A narrower alcove inside its owner: thick inner jambs and a low table.
  for (const side of [-1, 1]) {
    box(p, '#a89272', side * 0.74, 0.66, 0.8, 0.46, 1.16, 0.08);
    for (let row = 0; row < 5; row++) box(p, '#8d775a', side * 0.74, 0.2 + row * 0.2, 0.842, 0.46, 0.012, 0.004);
    box(p, wall, side * 0.74, 0.2, 0.845, 0.46, 0.25, 0.012);
    box(p, oakDark, side * 0.505, 0.66, 0.86, 0.04, 1.16, 0.06);
  }
  box(p, oakDark, 0, 1.06, 0.86, 1.06, 0.05, 0.06);
  archWindowGlow(p, 0, 0.6, 0.3, 0.32);
  box(p, oak, 0, 0.33, 0.91, 0.4, 0.03, 0.16);
  turned(group(p, 0, 0.095, 0.91), oakDark, [[0, 0], [0.05, 0], [0.03, 0.04], [0.025, 0.22], [0.04, 0.235], [0, 0.235]], 8);
  turned(group(p, 0.07, 0.345, 0.91), '#efe2c4', [[0, 0], [0.018, 0], [0.018, 0.07], [0, 0.07]], 8);
  ball(p, '!#ffd98a', 0.07, 0.43, 0.91, 0.012, 0.022, 0.012);
  box(p, oakDark, -0.1, 0.36, 0.92, 0.1, 0.03, 0.08);
  for (const shelf of [0.62, 0.86]) {
    box(p, oak, -0.74, shelf, 0.86, 0.36, 0.02, 0.06);
    books(p, r, -0.9, -0.58, shelf + 0.01, 0.86, 0.15);
  }
  turned(group(p, 0.74, 0.62, 0.86), '#a1563d', [[0, 0], [0.05, 0], [0.06, 0.06], [0.04, 0.1], [0, 0.1]], 10);
  hangingLantern(p, 0.22, 0.8);
}

const furnish: Record<RoomStyle, (p: T.Object3D, r: () => number, wall: string) => void> = {
  routine, constructor: constructorRoom, getter, setter, nested,
};

// Evidence fittings share one column on the left jamb, top to bottom.
function hourglass(p: T.Object3D, x: number, y: number) {
  box(p, oakDark, x, y - 0.075, 0.87, 0.11, 0.018, 0.08);
  box(p, oakDark, x, y + 0.075, 0.87, 0.11, 0.018, 0.08);
  for (const side of [-1, 1]) beam(p, oakDark, v(x + side * 0.045, y - 0.07, 0.87), v(x + side * 0.045, y + 0.07, 0.87), 0.007);
  turned(group(p, x, y, 0.87), '!#f1dfb0', [[0, -0.066], [0.036, -0.06], [0.03, -0.02], [0.006, 0], [0.03, 0.02],
    [0.036, 0.06], [0, 0.066]], 12);
  turned(group(p, x, y, 0.87), '!#e6a64a', [[0, -0.064], [0.032, -0.058], [0.02, -0.032], [0, -0.03]], 12);
}

function returnWheel(p: T.Object3D, x: number, y: number) {
  ironRing(p, brass, x, y, 0.8, 0.075, 0.075).rotation.x = Math.PI / 2;
  for (let i = 0; i < 6; i++) {
    const a = i * Math.PI / 3;
    beam(p, oakDark, v(x, y, 0.8), v(x + Math.cos(a) * 0.07, y + Math.sin(a) * 0.07, 0.8), 0.007);
  }
  facing(disc(p, brassLight, x, y, 0.81, 0.017, 0.02));
  // The arrowhead marks the returning direction of a loop.
  const tip = group(p, x + 0.074, y + 0.03, 0.81);
  tip.rotation.z = Math.PI;
  bevelBox(tip, brass, 0, 0, 0, 0.032, 0.032, 0.012).rotation.z = Math.PI / 4;
}

function releaseLever(p: T.Object3D, x: number, y: number) {
  box(p, iron, x, y - 0.03, 0.8, 0.07, 0.11, 0.02);
  beam(p, iron, v(x, y - 0.02, 0.81), v(x + 0.05, y + 0.07, 0.84), 0.008);
  ball(p, '#a83a2c', x + 0.05, y + 0.075, 0.84, 0.02);
}

function padlock(p: T.Object3D, x: number, y: number) {
  ironRing(p, iron, x, y + 0.035, 0.995, 0.026, 0.03).rotation.x = Math.PI / 2;
  bevelBox(p, brass, x, y, 1.0, 0.07, 0.06, 0.03);
  facing(disc(p, walnut, x, y + 0.006, 1.017, 0.008, 0.006));
  box(p, walnut, x, y - 0.012, 1.018, 0.006, 0.018, 0.004);
}

function seal(p: T.Object3D, x: number, y: number) {
  facing(disc(p, '#a52f25', x, y, 1.0, 0.04, 0.014));
  facing(disc(p, '#c5483a', x, y, 1.009, 0.026, 0.006));
  box(p, '#a52f25', x - 0.012, y - 0.05, 0.998, 0.018, 0.05, 0.004).rotation.z = 0.25;
  box(p, '#a52f25', x + 0.012, y - 0.05, 0.998, 0.018, 0.05, 0.004).rotation.z = -0.25;
}

function boundaryHatch(p: T.Object3D, x: number, y: number) {
  box(p, '#2a211c', x, y, 0.79, 0.2, 0.15, 0.012);
  for (const dy of [-0.05, 0, 0.05]) box(p, oakDark, x, y + dy, 0.8, 0.2, 0.036, 0.012);
  beam(p, iron, v(x - 0.1, y - 0.075, 0.81), v(x + 0.1, y + 0.075, 0.81), 0.008);
  beam(p, iron, v(x - 0.1, y + 0.075, 0.81), v(x + 0.1, y - 0.075, 0.81), 0.008);
}

/** Room `bay` belongs to one declaration; every fitting here is picked as that declaration. */
export function furnishRoom(bay: T.Group, room: RoomFacts) {
  const r = random(seedOf(room.id));
  const finish = finishes[room.style];
  const fittings = group(bay);
  fittings.name = 'file-room';
  box(fittings, finish.wall, 0, 0.66, 0.745, 1.94, 1.2, 0.03);
  box(fittings, oakDark, 0, 0.21, 0.765, 1.94, 0.24, 0.016);
  box(fittings, finish.trim, 0, 0.335, 0.776, 1.94, 0.024, 0.03);
  for (const x of [-0.72, -0.24, 0.24, 0.72]) box(fittings, walnut, x, 0.21, 0.776, 0.012, 0.22, 0.006);
  box(fittings, oak, 0, 0.065, 0.88, 1.96, 0.06, 0.3);
  for (const x of [-0.65, -0.33, 0, 0.33, 0.65]) box(fittings, oakDark, x, 0.096, 0.88, 0.006, 0.002, 0.3);
  box(fittings, finish.rug, 0, 0.1, 0.92, room.style === 'nested' ? 0.62 : 1.18, 0.012, 0.16);
  box(fittings, finish.trim, 0, 0.107, 0.92, room.style === 'nested' ? 0.54 : 1.08, 0.004, 0.12);
  // Darker plaster under the ceiling and beside the jambs reads as a shaded recess.
  box(fittings, shade(finish.wall), 0, 1.1, 0.748, 1.94, 0.2, 0.03);
  for (const side of [-1, 1]) box(fittings, shade(finish.wall), side * 0.86, 0.66, 0.748, 0.16, 1.2, 0.03);
  box(fittings, oakDark, 0, 1.235, 0.83, 1.98, 0.08, 0.18);
  for (const x of [-0.66, 0, 0.66]) box(fittings, walnut, x, 1.185, 0.86, 0.06, 0.05, 0.18);
  // Jambs and carved corner brackets frame the section cut.
  for (const side of [-1, 1]) {
    box(fittings, oak, side * 0.955, 0.66, 0.88, 0.07, 1.2, 0.12);
    const knee = group(fittings, side * 0.86, 1.1, 0.88);
    knee.rotation.z = side * Math.PI / 4;
    box(knee, oak, 0, 0, 0, 0.2, 0.05, 0.08);
  }
  furnish[room.style](fittings, r, finish.wall);
  const evidence: ((p: T.Object3D, x: number, y: number) => void)[] = [];
  if (room.loops) evidence.push(returnWheel);
  if (room.awaits) evidence.push(hourglass);
  if (room.throws) evidence.push(releaseLever);
  if (room.bounded) evidence.push(boundaryHatch);
  const column = room.style === 'nested' ? -0.74 : -0.8;
  evidence.forEach((fit, i) => {
    box(fittings, oak, column, 1.0 - i * 0.24 - 0.09, 0.84, 0.2, 0.018, 0.09);
    fit(fittings, column, 1.0 - i * 0.24);
  });
  if (room.locked) padlock(fittings, -0.955, 0.52);
  if (room.diagnostics) seal(fittings, 0.955, 0.6);
  if (room.exported) {
    beam(fittings, brass, v(0.955, 1.1, 0.95), v(0.86, 1.1, 1.0), 0.008);
    clothFlag(fittings, '#2f4f86', 0.86, 0.95, 1.0, 0.13, 0.26);
    box(fittings, '#e2b85a', 0.86, 0.95, 1.012, 0.03, 0.12, 0.004);
  }
  plate(fittings, room.plate, 0, 1.165, 0.93, 1.36, 0.15);
  finishSurface(fittings, 'timber', mesh => timber.includes(mesh.userData.tint));
  finishSurface(fittings, 'metal', mesh => metal.includes(mesh.userData.tint));
  finishSurface(fittings, 'plaster', mesh => mesh.userData.tint === finish.wall || mesh.userData.tint === shade(finish.wall));
  const lamp = new T.PointLight(0xffb45c, 0.8, 2.2, 1.6);
  lamp.position.set(0.1, 0.92, 1.18);
  bay.add(lamp);
  batch(fittings);
}
