import * as T from 'three';
import { Font } from 'three/addons/loaders/FontLoader.js';
import optimer from 'three/examples/fonts/optimer_bold.typeface.json';
import { BoatSurface, gold, hemp, oak, painted, shadow, spar } from './boatTimbers.ts';
import { ball, disc, group, shape, v } from './models.ts';

export type BoatState = 'unknown' | 'draft' | 'repair' | 'open' | 'approved' | 'merged' | 'closed';

const font = new Font(optimer);
const foot = v(-0.392, 0.35, 0.097), head = v(-0.44, 3.272, 0.28);
const mast = (y: number) => foot.clone().lerp(head, (y - foot.y) / (head.y - foot.y));
const sides = [-1, 1];

function pennantPoint(x: number, y: number) {
  const wave = x * 4.5;
  return v(x, y + 0.049 * Math.sin(wave) - 0.025 * x, 0.066 * Math.sin(wave + 0.2));
}

function swallowtail() {
  const flag = new BoatSurface();
  for (const side of sides) {
    flag.grid('#ffffff', 24, 2, (u, t) => {
      const x = u * (1.79 - 0.285 * (1 - Math.abs(2 * t - 1)));
      return pennantPoint(x, (0.5 - t) * (0.52 - 0.073 * u));
    }, side > 0);
  }
  return flag.finish();
}
const flag = swallowtail();

export function pennant(boat: T.Group, accent: string, label?: string, top = v(-0.432, 3.246, 0.268)) {
  const banner = group(boat, top.x, top.y - 0.29, top.z);
  banner.name = 'pennant';
  banner.rotation.y = 1.116;
  shape(banner, flag, accent, 0, 0, 0);
  for (const side of sides) {
    const edge = (n: number) => pennantPoint(1.79 * n / 12, side * (0.26 - 0.0365 * n / 12));
    for (let i = 0; i < 12; i++) spar(banner, gold, edge(i), edge(i + 1), 0.009);
  }
  if (!label?.trim()) return;
  // Paint each face in its own reading direction. Project the outlines onto the
  // cloth so labels survive instancing and work without a canvas or browser.
  const letters = new T.ShapeGeometry(font.generateShapes(label, 1), 3).center();
  letters.computeBoundingBox();
  const size = letters.boundingBox!.getSize(v());
  if (size.x === 0 || size.y === 0) return;
  const height = Math.min(0.298 / size.y, 1.48 / size.x);
  letters.scale(Math.min(height, 1.287 / size.x), height, 1);
  for (const side of sides) {
    // Reflecting x also reverses the triangle winding for the port face.
    const ink = side === 1 ? letters : letters.clone();
    const pos = ink.getAttribute('position');
    for (let i = 0; i < pos.count; i++) {
      const p = pennantPoint(0.791 + side * pos.getX(i), pos.getY(i));
      pos.setXYZ(i, p.x, p.y, p.z + side * 0.012);
    }
    ink.computeBoundingBox();
    ink.computeVertexNormals();
    const text = shape(banner, ink, '!#fff1bb', 0, 0, 0);
    text.name = 'lettering';
    text.userData.label = label;
  }
}

// t runs down the luff, u sweeps from the mast out to the leech.
function cloth(main: boolean, u: number, t: number) {
  const p = mast(2.635 - (main ? 1.646 : 1.478) * t);
  const depth = Math.sin(u * Math.PI);
  const width = 0.017 + t * (main ? 1.45 : 1.163);
  p.x += t * (main ? 0.612 * u + depth * (0.245 + 0.095 * Math.sin(t * Math.PI)) : 0.201 * u - depth * 0.155);
  p.z += (main ? -1 : 1) * (0.067 + width * u);
  p.y += t * ((main ? 0.18 : -0.03) * u + depth * 0.066);
  return p;
}

function canvas(main: boolean) {
  const sail = new BoatSurface();
  for (const side of sides) {
    const face = (u: number, t: number, offset = 0) => {
      const p = cloth(main, u, t);
      p.x += side * (0.002 + offset);
      return p;
    };
    const reverse = main === (side > 0);
    const panels = ['#ffebbc', '#fff3d5', '#fff0cb', '#ffe9bc'];
    for (const [i, color] of panels.entries()) {
      sail.grid(color, 3, 8, (u, t) => face((i + u) / 4, t), reverse);
      if (i) {
        sail.grid('#e9bf8d', 1, 8, (u, t) => face(i / 4 + u * 0.01, t, 0.004), reverse);
        for (let j = 0; j < 16; j++)
          sail.grid('#b98250', 1, 1, (u, t) => face(i / 4 + u * 0.008, 0.19 + (j + t * 0.45) * 0.05, 0.007), reverse);
      }
    }
    sail.grid('#e7b374', 12, 1, (u, t) => face(u, 0.978 + 0.022 * t, 0.004), reverse);
    sail.grid('#ce9255', 1, 8, (u, t) => face(0.98 + 0.02 * u, t, 0.004), reverse);
  }
  return sail.finish();
}
const mainCanvas = canvas(true), jibCanvas = canvas(false);

function sprig() {
  const motif = new BoatSurface();
  for (const face of sides) {
    function leaf(u: number, t: number, dx: number, dy: number, width: number) {
      motif.grid('#ffffff', 2, 4, (a, b) => {
        const w = (a - 0.5) * width * (0.03 + Math.sin(b * Math.PI));
        const p = cloth(true, u + dx * b + w, t + dy * b + w * dx);
        p.x += face * 0.013;
        return p;
      }, face < 0);
    }
    for (const s of sides) {
      const stem = (t: number) => 0.47 + 0.134 * s * Math.sin(t * 1.5);
      motif.grid('#ffffff', 1, 10, (u, t) => {
        const p = cloth(true, stem(t) + (u - 0.5) * 0.015, 0.854 - t * 0.257);
        p.x += face * 0.013;
        return p;
      }, face < 0);
      for (const t of [0.17, 0.43, 0.7]) {
        leaf(stem(t), 0.854 - t * 0.257, s * 0.116, -0.047, 0.066);
        leaf(stem(t), 0.832 - t * 0.257, -s * 0.036, -0.081, 0.048);
      }
      leaf(stem(0.94), 0.615, s * 0.044, -0.112, 0.076);
    }
    leaf(0.47, 0.786, 0, -0.194, 0.07);
  }
  return motif.finish();
}
const leaves = sprig();

function spread(boat: T.Group, main: boolean, accent: string) {
  const sail = group(boat);
  sail.name = main ? 'sail' : 'jib';
  shape(sail, main ? mainCanvas : jibCanvas, painted, 0, 0, 0);
  if (main) shape(sail, leaves, accent, 0, 0, 0).name = 'laurel';
  const clew = cloth(main, 1, 1);
  spar(sail, oak, mast(cloth(main, 0, 1).y), clew, 0.029);
  spar(sail, hemp, clew, main ? v(0.5, 0.647, -1.397) : v(0, 0.833, 1.615), 0.013);
  for (const t of [0, 0.25, 0.5, 0.75, 1]) {
    const p = cloth(main, 0, t);
    spar(sail, hemp, mast(p.y), p, 0.017);
    if (t === 0 || t === 1) ball(sail, gold, p.x, p.y, p.z, 0.028);
  }
  ball(sail, gold, clew.x, clew.y, clew.z, 0.049);
}

function repairPatch() {
  const patch = new BoatSurface();
  for (const side of sides) {
    const patchPoint = (u: number, t: number, depth: number) => {
      const p = cloth(false, 0.32 + 0.32 * u + 0.058 * t, 0.66 + 0.19 * t - 0.031 * u);
      p.x += side * depth;
      return p;
    };
    patch.grid('#e98d52', 6, 3, (u, t) => patchPoint(u, t, 0.014), side < 0);
    for (const y of [0, 1]) for (let i = 0; i < 5; i++) {
      patch.grid('#94382a', 1, 1, (u, t) => patchPoint(0.077 + i * 0.19 + u * 0.045, y + (t - 0.5) * 0.195, 0.02), side < 0);
    }
  }
  return patch.finish();
}
const patch = repairPatch();

export function boatRig(boat: T.Group, accent: string, state: BoatState, label?: string) {
  spar(boat, oak, foot, head, 0.048).name = 'mast';
  ball(boat, gold, head.x, head.y, head.z, 0.077);
  for (const y of [0.43, 0.49, 1, 1.17, 2.635, 2.696, 3.195]) {
    const p = mast(y);
    disc(boat, y < 1 ? shadow : gold, p.x, p.y, p.z, 0.063, 0.038);
  }
  const stay = mast(2.68);
  for (const anchor of [v(0, 0.842, 1.638), v(-0.46, 0.802, -1.425), v(-0.773, 0.445, -0.123)]) {
    spar(boat, hemp, stay, anchor, 0.012);
    ball(boat, oak, anchor.x, anchor.y, anchor.z, 0.041);
  }
  if (state === 'closed' || state === 'draft') {
    const roll = group(boat, -0.442, 1.787, 0.035);
    roll.name = 'furled-sail';
    roll.rotation.x = 0.063;
    roll.rotation.z = 0.016;
    ball(roll, '#ffecc2', 0, 0, 0, 0.116, 0.814, 0.147);
    ball(roll, '#e7bd89', 0.039, 0, 0.068, 0.082, 0.74, 0.113);
    for (const y of [-0.46, 0, 0.46]) disc(roll, accent, 0.006, y, 0.02, y === 0 ? 0.18 : 0.149, 0.054);
  } else {
    spread(boat, true, accent);
    spread(boat, false, accent);
    if (state === 'repair') shape(boat, patch, painted, 0, 0, 0).name = 'patch';
    if (state === 'merged') {
      const streamer = shape(boat, flag, '#ffbd36', -0.423, 2.597, 0.238, 0.7, 0.21, 0.86);
      streamer.name = 'streamer';
      streamer.rotation.y = 1.58;
    }
  }
  pennant(boat, accent, label);
}
