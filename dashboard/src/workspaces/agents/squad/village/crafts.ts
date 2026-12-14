import * as T from 'three';
import { ball, beam, box, disc, group, point, shape, tau, v } from './models.ts';
import { brush } from './paint.ts';

type BoatState = 'unknown' | 'draft' | 'repair' | 'open' | 'approved' | 'merged' | 'closed';

const boats = {
  unknown: { hull: '#61777e', roof: '#4b646a', cloth: ['#849ca4', '#ecdfbf', '#b1ad94'] },
  draft: { hull: '#a87751', roof: '#865b49', cloth: ['#ebce9b', '#f5dbaf', '#bd8f60'] },
  repair: { hull: '#a95845', roof: '#744046', cloth: ['#c8724d', '#f6cb9b', '#954d4e'] },
  open: { hull: '#347878', roof: '#a8463c', cloth: ['#39a6a2', '#fff1bf', '#e98052'] },
  approved: { hull: '#52794f', roof: '#316a58', cloth: ['#92b844', '#fff3b8', '#dbaf50'] },
  merged: { hull: '#715984', roof: '#584477', cloth: ['#b86785', '#ffe9a3', '#e89343'] },
  closed: { hull: '#746972', roof: '#60535e', cloth: ['#a3998c', '#c2b3a0', '#8e807a'] },
} as const;

const wood = '#7b4a38',
  darkWood = '#54323a',
  brass = '#e1a04a',
  glow = '!#ffeab1';
const outline = new T.CatmullRomCurve3(
  [
    v(0, 0.5, -1.55),
    v(-0.53, 0.47, -1.41),
    v(-0.78, 0.38, -0.55),
    v(-0.74, 0.4, 0.42),
    v(-0.49, 0.48, 1.05),
    v(0, 0.71, 1.63),
    v(0.49, 0.48, 1.05),
    v(0.74, 0.4, 0.42),
    v(0.78, 0.38, -0.55),
    v(0.53, 0.47, -1.41),
  ],
  true,
).getPoints(40);

function meshGeometry(vertices: number[], indices: number[]) {
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position', new T.Float32BufferAttribute(vertices, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

function hullBand(lower: (p: T.Vector3) => T.Vector3, upper: (p: T.Vector3) => T.Vector3) {
  const vertices = outline.flatMap((p) => [...lower(p).toArray(), ...upper(p).toArray()]);
  const indices: number[] = [];
  for (let i = 0; i < outline.length * 2 - 2; i += 2) indices.push(i, i + 2, i + 1, i + 1, i + 2, i + 3);
  return meshGeometry(vertices, indices);
}

const keel = (p: T.Vector3) => v(p.x * 0.52, -0.24, p.z * 0.81);
const waterline = (p: T.Vector3) => v(p.x * 0.88, 0.045, p.z * 0.96);
const shoulder = (p: T.Vector3) => v(p.x * 0.98, p.y - 0.11, p.z * 0.99);
const rim = (p: T.Vector3) => v(p.x * 1.025, p.y, p.z);
const deckEdge = (p: T.Vector3) => v(p.x * 0.94, p.y - 0.062, p.z * 0.97);
const keelBand = hullBand(keel, waterline);
const paintedBand = hullBand(waterline, shoulder);
const gunwale = hullBand(shoulder, rim);
const gunwaleTop = hullBand(rim, deckEdge);
const deck = meshGeometry(
  [0, 0.319, 0, ...outline.flatMap((p) => deckEdge(p).toArray())],
  outline.slice(1).flatMap((_, i) => [0, i + 1, i + 2]),
);
const keelBottom = meshGeometry(
  [0, -0.24, 0, ...outline.flatMap((p) => keel(p).toArray())],
  outline.slice(1).flatMap((_, i) => [0, i + 2, i + 1]),
);

// Build both faces with independent normals so cloth can share the village's opaque paint.
function clothGeometry(surface: (u: number, t: number) => T.Vector3, columns: number, rows: number) {
  const vertices: number[] = [],
    indices: number[] = [];
  for (const side of [1, -1]) {
    const start = vertices.length / 3;
    for (let row = 0; row <= rows; row++)
      for (let col = 0; col <= columns; col++) {
        const p = surface(col / columns, row / rows);
        vertices.push(p.x, p.y, p.z + side * 0.003);
        if (col === columns || row === rows) continue;
        const a = start + row * (columns + 1) + col;
        const b = a + columns + 1;
        indices.push(...(side === 1 ? [a, b, a + 1, a + 1, b, b + 1] : [a, a + 1, b, a + 1, b + 1, b]));
      }
  }
  return meshGeometry(vertices, indices);
}

function sailPoint(u: number, t: number) {
  return v(
    -0.355 + u * (0.028 + 1.14 * t ** 0.88),
    3.16 - t * (1.82 - 0.27 * u + 0.075 * Math.sin(Math.PI * u)),
    0.3 + 0.25 * t + t * (-0.52 * u + 0.55 * Math.sin(Math.PI * u)),
  );
}

const sailStrips = [
  [0, 0.46],
  [0.46, 0.73],
  [0.73, 1],
] as const;
const sailGores = sailStrips.map(([a, b]) =>
  clothGeometry((u, t) => sailPoint(T.MathUtils.lerp(a, b, u), t), 5, 12),
);
const patch = clothGeometry(
  (u, t) => sailPoint(0.23 + 0.23 * u + 0.016 * t, 0.56 + t * 0.22 - 0.028 * u).add(v(0, 0, 0.017)),
  5,
  4,
);
const ribbon = clothGeometry(
  (u, t) => v(t, Math.sin(t * 4.8) * 0.16 - t * 0.65 + (u - 0.5) * (1 - t * 0.94), t * -0.48),
  2,
  12,
);

function cabinWindow(frame: T.Object3D, shuttered: boolean) {
  ball(frame, darkWood, 0, 0, 0, 0.175, 0.176, 0.04);
  ball(frame, shuttered ? '#a08b78' : glow, 0, 0, 0.034, 0.13, 0.126, 0.033);
  box(frame, wood, 0, 0, 0.071, 0.027, 0.26, 0.018);
  box(frame, wood, 0, 0, 0.071, 0.272, 0.026, 0.018);
}

export function riverboat(parent: T.Object3D, state: BoatState, seed: number): T.Group {
  const boat = group(parent);
  const { hull, roof, cloth } = boats[state];
  const closed = state === 'closed';
  const draft = state === 'draft';
  const random = brush(seed);
  const trim = closed ? '#bfac96' : '#f2c77e';
  const shell = group(boat);
  shell.name = 'hull';
  shape(shell, keelBottom, darkWood, 0, 0, 0);
  shape(shell, keelBand, '#704340', 0, 0, 0);
  shape(shell, paintedBand, hull, 0, 0, 0);
  shape(shell, gunwale, hull, 0, 0, 0);
  shape(shell, gunwaleTop, trim, 0, 0, 0);
  shape(boat, deck, '#b8875b', 0, 0, 0).name = 'deck';
  for (let i = -2; i <= 2; i++)
    box(boat, '#9c6a49', i * 0.19, 0.346, 0.45 - Math.abs(i) * 0.045, 0.017, 0.027, 0.85);
  for (const side of [-1, 1])
    for (const z of [-0.9, -0.46, 0.36, 0.72]) ball(boat, trim, side * (0.75 - 0.19 * z * z), 0.295, z, 0.033);

  const cabin = group(boat, 0.04, 0, -0.73);
  cabin.name = 'cabin';
  const wall = closed ? '#b7a78e' : '#f2ce96';
  box(cabin, wood, 0, 0.437, 0, 0.995, 0.13, 1.013);
  box(cabin, wall, 0, 0.727, 0, 0.918, 0.503, 0.936);
  ball(cabin, wall, 0, 0.97, 0, 0.469, 0.18, 0.454);
  cabinWindow(group(cabin, 0, 0.75, 0.478), closed);
  for (const side of [-1, 1]) {
    const window = group(cabin, side * 0.463, 0.744, -0.055);
    window.name = 'window';
    window.rotation.y = (side * Math.PI) / 2;
    cabinWindow(window, closed);
    for (const z of [-0.44, 0.44]) box(cabin, wood, side * 0.43, 0.72, z, 0.09, 0.51, 0.08);
    const eave = group(cabin, side * 0.278, 1.086, 0);
    eave.name = 'eave';
    eave.rotation.z = -side * 0.4;
    box(eave, roof, 0, 0, 0, 0.65, 0.092, 1.141);
    for (const z of [-0.336, -0.112, 0.112, 0.336, 0.552]) box(eave, roof, 0, 0.035, z, 0.658, 0.055, 0.056);
    box(eave, trim, 0, -0.027, 0.58, 0.66, 0.055, 0.052);
  }
  beam(cabin, roof, v(0, 1.22, -0.604), v(0, 1.22, 0.598), 0.062);
  const chimney = group(cabin, 0.313, 0, -0.278);
  chimney.name = 'chimney';
  box(chimney, '#99574a', 0, 1.197, 0, 0.162, 0.33, 0.171);
  box(chimney, darkWood, 0, 1.355, 0, 0.215, 0.068, 0.23);

  const mastFoot = v(-0.443, 0.368, 0.576),
    masthead = v(-0.443, 3.29, 0.282);
  beam(boat, wood, mastFoot, masthead, 0.046).name = 'mast';
  ball(boat, trim, masthead.x, masthead.y, masthead.z, 0.066);
  beam(boat, closed ? '#aa9783' : '#c7a273', masthead, v(-0.26, 0.509, -1.43), 0.011);

  if (draft || closed) {
    const roll = group(boat, -0.316, 2.195, 0.417);
    roll.name = 'furled-sail';
    roll.rotation.x = -0.105;
    ball(roll, cloth[0], 0, 0, 0, 0.121, 0.825, 0.145);
    ball(roll, cloth[1], 0.067, 0.005, 0.034, 0.067, 0.731, 0.084);
    for (const y of [-0.47, -0.008, 0.45]) disc(roll, cloth[2], 0.012, y, 0.012, 0.146, 0.051);
    if (draft) {
      for (const z of [0.06, 0.92]) beam(boat, wood, v(0.52, 0.362, z), v(0.48, 1.64, z), 0.046);
      for (const y of [0.99, 1.45]) beam(boat, '#daa572', v(0.5, y, 0.03), v(0.5, y, 0.96), 0.035);
      beam(boat, '#c08c62', v(0.5, 0.57, 0.09), v(0.5, 1.59, 0.9), 0.027);
      box(boat, '#e0b583', 0.21, 0.961, 0.48, 0.66, 0.075, 0.98);
    }
  } else {
    const sail = group(boat);
    sail.name = 'sail';
    for (const [i, gore] of sailGores.entries()) shape(sail, gore, cloth[i]!, 0, 0, 0);
    beam(boat, trim, v(-0.437, 1.329, 0.552), v(-0.437, 3.177, 0.317), 0.024);
    for (const t of [0.12, 0.39, 0.66, 0.94]) {
      const cringle = sailPoint(0, t);
      beam(boat, trim, v(-0.468, cringle.y, cringle.z), cringle, 0.022);
    }
    beam(boat, '#bd9666', sailPoint(1, 1), v(0.38, 0.442, -0.18), 0.013);
    if (state === 'repair') {
      shape(boat, patch, '#ffe0aa', 0, 0, 0);
      for (const u of [0.26, 0.31, 0.36, 0.41, 0.46]) {
        const stitch = sailPoint(u, 0.752 - (u - 0.26) * 0.12).add(v(0, 0, 0.034));
        beam(boat, '#a44d47', stitch, stitch.clone().add(v(0.019, -0.033, 0)), 0.011);
      }
      shape(boat, ribbon, '#ce3d42', -0.437, 3.132, 0.285, 0.73, 0.245, 0.86);
    }
    if (state === 'merged') {
      shape(boat, ribbon, '#ffcb53', -0.439, 3.221, 0.267, 1.21, 0.196, 1.14);
      shape(boat, ribbon, '#eea53d', -0.442, 3.091, 0.257, 0.95, 0.133, 1.39);
    }
  }

  const lamp = group(boat, 0.169, 0, 1.092);
  lamp.name = 'bow-lamp';
  beam(lamp, wood, v(-0.104, 0.491, 0), v(-0.104, 1.123, 0), 0.034);
  beam(lamp, wood, v(-0.104, 1.123, 0), v(0.096, 1.123, 0.037), 0.031);
  disc(lamp, darkWood, 0.092, 0.85, 0.037, 0.103, 0.052);
  disc(lamp, closed ? '#bf9f7b' : glow, 0.092, 0.942, 0.037, 0.073, 0.167);
  point(lamp, closed ? '#836857' : brass, 0.092, 1.047, 0.037, 0.125, 0.132);
  const mooring = group(boat, -0.258, 0.505, 0.91);
  mooring.name = 'mooring';
  mooring.rotation.y = random() * tau;
  disc(mooring, '#ccaa7b', 0, 0, 0, 0.142, 0.065);
  disc(mooring, '#eacd9b', 0, 0.042, 0, 0.118, 0.034);
  beam(mooring, '#eacd9b', v(0.033, 0.04, 0.064), v(0.24, -0.028, 0.048), 0.019);
  return boat;
}

const flowers = [
  ['#ca586a', '#f59887', '#ffe8ab'],
  ['#c66b40', '#f4ad55', '#fff0a1'],
  ['#a45079', '#e38cab', '#ffe3bb'],
] as const;

export function gardenSpirit(parent: T.Object3D, seed: number, face = true): T.Group {
  const bed = group(parent);
  const random = brush(seed);
  const [petalShadow, petalLight, pollen] = flowers[Math.floor(random() * flowers.length)]!;
  disc(bed, '#926653', 0, 0.105, 0, 1.091, 0.21);
  ball(bed, '#536e3f', 0, 0.206, 0, 1.059, 0.128, 1.059);
  for (let i = 0; i < 13; i++) {
    const a = (i * tau) / 13;
    ball(
      bed,
      i % 3 === 0 ? '#d4ae88' : '#b99176',
      Math.cos(a) * 1.033,
      0.17 + random() * 0.04,
      Math.sin(a) * 1.033,
      0.157,
      0.105 + random() * 0.026,
      0.235,
    ).rotation.y = -a;
  }
  for (let i = 0; i < 8; i++) {
    const a = ((i + random() * 0.44) * tau) / 8;
    const sprig = group(bed, Math.cos(a) * 0.827, 0.246, Math.sin(a) * 0.827);
    sprig.name = 'sprig';
    const h = 0.194 + random() * 0.24;
    beam(sprig, '#597c44', v(), v(0.016, h, 0), 0.024);
    ball(sprig, '#8fac57', -0.062, h * 0.41, 0, 0.045, 0.105, 0.033).rotation.z = 0.79;
    const color = ['#f8d995', '#f6a9a4', '#e9b3d8'][i % 3]!;
    for (let j = 0; j < 5; j++) {
      const d = (j * tau) / 5;
      ball(sprig, color, 0.016 + Math.cos(d) * 0.065, h, Math.sin(d) * 0.065, 0.062, 0.044, 0.062);
    }
    ball(sprig, '#e69049', 0.016, h + 0.033, 0, 0.053, 0.043, 0.053);
  }

  ball(bed, '#5e914f', 0, 0.725, 0.015, 0.323, 0.438, 0.276).rotation.z = 0.14;
  ball(bed, '#b4c966', 0, 0.696, 0.164, 0.242, 0.295, 0.156);
  beam(bed, '#598441', v(0.025, 0.983, 0.012), v(-0.046, 1.587, -0.019), 0.124);
  for (const side of [-1, 1]) {
    ball(bed, '#47804c', side * 0.191, 0.351, 0.152, 0.166, 0.091, 0.201).rotation.y = side * 0.28;
    const leaf = group(bed, side * 0.407, side === 1 ? 0.939 : 0.718, 0.047);
    leaf.name = 'leaf';
    leaf.rotation.z = -side * (side === 1 ? 0.71 : 1.92);
    leaf.rotation.x = -0.26;
    ball(leaf, '#559455', 0, 0.085, 0, 0.136, 0.318, 0.08);
    ball(leaf, '#a1be60', 0, 0.098, 0.054, 0.088, 0.258, 0.042);
    beam(leaf, '#cdce77', v(0, -0.066, 0.084), v(0, 0.245, 0.089), 0.013);
  }

  const blossom = group(bed, -0.047, 1.733, 0.012);
  blossom.name = 'blossom';
  blossom.rotation.set(-0.53, 0.04, (random() - 0.5) * 0.16);
  for (let i = 0; i < 8; i++) {
    const a = (i * tau) / 8;
    const petal = group(blossom, -Math.sin(a) * 0.474, Math.cos(a) * 0.474, -0.06);
    petal.name = 'petal';
    petal.rotation.set(0.23 + random() * 0.23, 0, a, 'ZXY');
    const length = 0.307 + random() * 0.054;
    ball(petal, petalShadow, 0, 0, 0, 0.222, length, 0.133);
    ball(petal, petalLight, 0.019, 0.037, 0.076, 0.173, length * 0.867, 0.091);
  }
  ball(blossom, '#e6a64d', 0, 0, 0.052, 0.458, 0.431, 0.277);
  ball(blossom, pollen, 0, 0, 0.143, 0.395, 0.36, 0.256);
  if (!face) return bed;
  const spirit = group(blossom);
  spirit.name = 'garden-spirit';
  for (const side of [-1, 1]) {
    const x = side * 0.154;
    ball(spirit, '!#412b3a', x, 0.028, 0.371, 0.094, 0.123, 0.051).rotation.z = side * -0.094;
    ball(spirit, '!#b26e52', x + 0.014, -0.011, 0.418, 0.047, 0.028, 0.011);
    ball(spirit, '!#fffbe4', x - 0.024, 0.069, 0.417, 0.035);
    ball(spirit, '!#fff1c2', x + 0.02, 0.022, 0.425, 0.014);
    ball(spirit, '!#e78a69', side * 0.258, -0.079, 0.336, 0.064, 0.035, 0.026).rotation.y = side * 0.43;
  }
  ball(spirit, '!#603746', 0, -0.104, 0.388, 0.06, 0.043, 0.026);
  ball(spirit, '!#e69883', 0, -0.123, 0.41, 0.025, 0.012, 0.007);
  return bed;
}
