import { estateGrounds } from './estateGrounds.ts';
import * as T from 'three';
import { buildHome, type HomeStyle } from './architecture.ts';
import { archedWindow, balustrade, bays, brackets, cornice, faces, pyramidRoof, pinnacle, piers, railing, insetWall, stoneCourses } from './estateFacade.ts';
import type { folderLandmark } from './estateLayout.ts';
import { ball, beam, bevelBox, box, disc, group, point, v } from './models.ts';
import { clay, tiledGable } from './roofTiles.ts';
import { finishSurface, surface } from './surfaces.ts';
import { markTread } from './walking.ts';

type Landmark = ReturnType<typeof folderLandmark>;
type Role = Landmark['role'];
type Plan = Landmark['plan'];

export const enamel: Record<HomeStyle, string> = {
  mill: '#195b83',
  observatory: '#583970',
  forge: '#9e3823',
  cottage: '#734327',
  glasshouse: '#12655f',
  library: '#942e4c',
};

// Lot units. The lot is scaled by the landmark, so the footprint stays within 3.45 chart units.
export const FLOOR = 0.38;
const TERRACE = 0.22;
const PAD = 0.1;

const lit = '!#fff3ad',
  dusk = '#41506f',
  gold = '#ffaf36',
  paper = '#fff1c1',
  stone = '#b58d63',
  capstone = '#e8c99a',
  footing = '#7e5b45';

interface Palette {
  wall: string;
  trim: string;
  roof: string;
  accent: string;
  glass: string;
}

const corners = [[-1, -1], [-1, 1], [1, -1], [1, 1]] as const;

const palettes: Record<Exclude<Role, 'source'>, Palette> = {
  tests: { wall: '#e2d3b8', trim: '#39455b', roof: '#273f65', accent: '#84ded7', glass: '#778baf' },
  docs: { wall: '#efe0c4', trim: '#715342', roof: '#be5936', accent: gold, glass: '#546a83' },
  config: { wall: '#f3e4c9', trim: '#734d35', roof: '#c0603d', accent: '#78d3b6', glass: '#5f8f86' },
  assets: { wall: '#acddba', trim: '#17595c', roof: '#44b5a1', accent: '#ff7768', glass: '#87dec2' },
  generated: { wall: '#c38970', trim: '#472f37', roof: '#7a4a48', accent: '#ffac49', glass: '#5b4650' },
};

function palette(role: Role, style: HomeStyle): Palette {
  if (role !== 'source') return palettes[role];
  return { wall: '#f1e2c7', trim: '#6e4937',
    roof: style === 'observatory' || style === 'glasshouse' ? enamel[style] : '#be5936', accent: gold, glass: '#4f6f8f' };
}

// Deterministic lit and unlit windows, about three in four lit.
function glow(stamp: number, floor: number, face: number) {
  return (stamp ^ Math.imul(floor * 4 + face + 1, 0x9e3779b1)) >>> 29 < 6 ? lit : dusk;
}

function glazed(p: T.Object3D, stamp: number, floor: number, y: number, w: number, d: number, trim: string,
  reserveDoorway = false) {
  faces(p, w, d, y, (face, span, index) =>
    bays(face, span, FLOOR, 3, trim, (bay) =>
      reserveDoorway && index === 0 && bay === 1 ? null : glow(stamp ^ Math.imul(bay - 1, 0x45d9f3b), floor, index)));
}

function roundWindows(p: T.Object3D, stamp: number, floor: number, y: number, r: number, turn: number, trim: string) {
  for (let face = 0; face < 4; face++) {
    const a = turn + (face * Math.PI) / 2;
    const opening = group(p, Math.sin(a) * (r + 0.015), y + FLOOR * 0.26, Math.cos(a) * (r + 0.015));
    opening.rotation.y = a;
    opening.scale.z = 0.5;
    archedWindow(opening, 0, 0, 0, r * 0.5, FLOOR * 0.54, trim, glow(stamp, floor, face));
  }
}

// A 45 degree gable over a w x d room of height h. Returns the ridge height.
function gabled(p: T.Object3D, w: number, d: number, h: number, c: Palette, eave = 0.1) {
  box(p, c.wall, 0, h / 2, 0, w, h, d);
  box(p, c.trim, 0, 0.07, 0, w - 0.02, 0.14, d - 0.02);
  stoneCourses(p, w + 0.06, d + 0.06, 0.13, 0.005);
  for (const [side, end] of corners) {
    bevelBox(p, c.trim, side * (w / 2 - 0.025), h / 2, end * (d / 2 - 0.014), 0.07, h, 0.07);
    const brace = bevelBox(p, c.trim, side * w * 0.33, h * 0.78, end * (d / 2 + 0.01),
      0.047, Math.min(0.4, h * 0.45), 0.035);
    brace.rotation.z = -side * 0.6;
  }
  box(p, c.wall, 0, h, 0, w / Math.SQRT2, w / Math.SQRT2, d).rotation.z = Math.PI / 4;
  const run = w / 2 + eave;
  for (const side of [-1, 1])
    box(p, c.roof, side * (run / 2 + 0.035), h + w / 2 - run / 2 + 0.035, 0, run * Math.SQRT2 + 0.06, 0.1,
      d + 2 * eave).rotation.z = -side * Math.PI / 4;
  box(p, c.trim, 0, h + w / 2 + 0.06, 0, 0.12, 0.12, d + 2 * eave + 0.04);
  if (c.roof !== '#b7efd9') tiledGable(p, w, d, h, w / 2, c.roof === '#be5936' || c.roof === '#c0603d'
    ? clay : [c.roof, c.roof, c.trim], eave, false);
  return h + w / 2;
}

function casement(p: T.Object3D, c: Palette, x: number, y: number, z: number, w = 0.26, h = 0.32, glass = lit) {
  archedWindow(p, x, y - h / 2, z + 0.008, w + 0.06, h + 0.05, c.trim, glass);
}

function door(p: T.Object3D, c: Palette, z: number, w = 0.32, h = 0.62) {
  const panel = box(p, c.trim, 0, h / 2, z + 0.006, w, h, 0.02);
  for (const side of [-1, 1]) {
    bevelBox(p, c.trim, side * w * 0.27, h / 2, z + 0.02, w * 0.45, h * 0.95, 0.022);
    box(p, '#392b25', side * w * 0.15, h * 0.28, z + 0.035, w * 0.2, 0.022, 0.008);
    box(p, '#392b25', side * w * 0.15, h * 0.69, z + 0.035, w * 0.2, 0.022, 0.008);
  }
  ball(p, gold, w * 0.28, h * 0.48, z + 0.02, 0.035);
  for (const side of [-1, 1]) {
    box(p, c.wall, side * (w / 2 + 0.035), h / 2, z + 0.03, 0.07, h, 0.07);
    box(p, c.trim, side * (w / 2 + 0.035), h + 0.02, z + 0.1, 0.035, 0.07, 0.1);
  }
  box(p, c.wall, 0, h + 0.03, z + 0.03, w + 0.14, 0.06, 0.07);
  box(p, c.roof, 0, h + 0.08, z + 0.1, w + 0.24, 0.04, 0.2);
  box(p, stone, 0, 0.02, z + 0.08, w + 0.16, 0.04, 0.14);
  return panel;
}

function chimney(p: T.Object3D, c: Palette, x: number, z: number, from: number, to: number) {
  box(p, c.trim, x, (from + to) / 2, z, 0.2, to - from, 0.2);
  stoneCourses(group(p, x, 0, z), 0.207, 0.207, to - from, from, ['#ab8e76', '#c5aa8b', '#927963']);
  box(p, footing, x, to + 0.04, z, 0.26, 0.08, 0.26);
  box(p, '#302923', x, to + 0.079, z, 0.15, 0.002, 0.15);
}

// Outbuildings stand on the ground, face the street (+z) and fill a w x d footprint.
const halls: Record<Role, (p: T.Group, w: number, d: number, h: number, c: Palette) => void> = {
  source(p, w, d, h, c) {
    const ridge = gabled(p, w, d, h, c);
    door(p, c, d / 2);
    for (const side of [-1, 1]) casement(p, c, side * w * 0.3, h * 0.58, d / 2);
    chimney(p, c, -w * 0.22, -d * 0.18, h - 0.1, ridge + 0.3);
  },
  tests(p, w, d, h, c) {
    const r = Math.min(w, d) / 2;
    disc(p, c.wall, 0, h / 2, 0, r, h);
    disc(p, c.trim, 0, 0.07, 0, r + 0.04, 0.14);
    disc(p, c.trim, 0, h, 0, r + 0.08, 0.08);
    const cap = r * 1.15;
    point(p, c.roof, 0, h + 0.04 + cap / 2, 0, r + 0.1, cap);
    ball(p, c.accent, 0, h + 0.04 + cap + 0.04, 0, 0.07);
    door(p, c, r - 0.04);
    for (const a of [-1.1, 1.1]) {
      const pane = box(p, lit, Math.sin(a) * r, h * 0.58, Math.cos(a) * r, 0.2, 0.26, 0.04);
      pane.rotation.y = a;
    }
  },
  docs(p, w, d, h, c) {
    gabled(p, w, d, h, c, 0.08);
    for (let i = -1; i <= 1; i++) {
      box(p, c.trim, i * w * 0.3, h * 0.48, d / 2 + 0.015, 0.22, h * 0.56, 0.04);
      box(p, lit, i * w * 0.3, h * 0.48, d / 2 + 0.04, 0.15, h * 0.48, 0.02);
      ball(p, c.trim, i * w * 0.3, h * 0.76, d / 2 + 0.015, 0.11, 0.11, 0.04);
    }
    box(p, c.accent, 0, 0.18, d / 2 + 0.05, w * 0.8, 0.08, 0.06);
  },
  config(p, w, d, h, c) {
    // A pair of small cottages, one per configuration file family.
    for (const side of [-1, 1]) {
      const cottage = group(p, (side * w) / 4, 0, side * 0.06);
      const tall = side < 0 ? h : h * 0.84;
      const ridge = gabled(cottage, w / 2 - 0.05, d - 0.12, tall, side < 0 ? c : { ...c, roof: c.trim }, 0.07);
      door(cottage, c, (d - 0.12) / 2, 0.22, 0.46);
      chimney(cottage, c, side * w * 0.08, -d * 0.2, tall - 0.1, ridge + 0.22);
    }
  },
  assets(p, w, d, h, c) {
    gabled(p, w, d, h, { ...c, wall: c.glass, roof: '#b7efd9' }, 0.04);
    for (let i = 0; i <= 4; i++) {
      const x = -w / 2 + (i * w) / 4;
      for (const z of [-d / 2 - 0.01, d / 2 + 0.01]) box(p, c.trim, x, h / 2, z, 0.05, h, 0.03);
    }
    for (const side of [-1, 1]) ball(p, c.accent, side * w * 0.3, 0.22, d / 2 + 0.16, 0.13, 0.11, 0.11);
  },
  generated(p, w, d, h, c) {
    box(p, c.wall, 0, h / 2, 0, w, h, d);
    box(p, c.trim, 0, 0.07, 0, w + 0.06, 0.14, d + 0.06);
    box(p, c.wall, 0, h + 0.1, 0, w, 0.2, d);
    const tooth = w / 3,
      rise = 0.4;
    for (let i = 0; i < 3; i++) {
      const x = -w / 2 + i * tooth;
      box(p, c.roof, x + tooth / 2, h + rise / 2, 0, Math.hypot(tooth, rise), 0.07, d + 0.06).rotation.z =
        Math.atan2(rise, tooth);
      box(p, lit, x + tooth - 0.03, h + rise / 2, 0, 0.04, rise, d - 0.06);
    }
    box(p, c.glass, 0, 0.36, d / 2 + 0.015, w * 0.42, 0.72, 0.03);
    for (let i = 1; i < 4; i++) box(p, c.trim, 0, i * 0.18, d / 2 + 0.035, w * 0.42, 0.025, 0.02);
  },
};

function pennant(p: T.Object3D, c: Palette, y: number) {
  beam(p, c.trim, v(0, y - 0.05, 0), v(0, y + 0.5, 0), 0.03);
  box(p, c.accent, 0.17, y + 0.38, 0, 0.32, 0.18, 0.02);
}

// A buttressed base about a quarter of the height, then a shaft that steps back every six
// floors but never below 72% of its girth.
function massing(floors: number, girth: number) {
  const base = Math.max(1, Math.round(floors * 0.26));
  return Array.from({ length: floors }, (_, i) =>
    i < base ? girth * 1.2 : Math.max(girth * 0.72, girth - 0.09 * Math.floor((i - base) / 6)));
}

type Storey = (y: number, w: number, d: number, i: number) => void;

function entrance(p: T.Group, c: Palette, z: number) {
  box(p, stone, 0, 0.12, z + 0.12, 0.42, 0.24, 0.2);
  door(group(p, 0, 0.24, 0), c, z, 0.22, FLOOR * 0.8);
}

// Square towers: storeys of width w and depth w * depth, with corner buttresses on the base.
function squareTower(p: T.Group, floors: number, girth: number, depth: number, c: Palette, storey: Storey,
  bayCount = 0) {
  const widths = massing(floors, girth);
  const base = widths.filter((w) => w === widths[0]).length;
  box(p, footing, 0, 0.12, 0, widths[0]!, 0.24, widths[0]! * depth);
  stoneCourses(p, widths[0]! + 0.08, widths[0]! * depth + 0.08, 0.23, 0.005);
  let y = 0.24;
  for (const [i, w] of widths.entries()) {
    const below = widths[i - 1];
    if (below !== undefined && below !== w) box(p, c.trim, 0, y + 0.03, 0, below + 0.06, 0.06, below * depth + 0.06);
    storey(y, w, w * depth, i);
    if (bayCount && w !== widths[i + 1]) {
      const run = widths.filter((x) => x === w).length * FLOOR;
      faces(p, w, w * depth, y + FLOOR - run, (face, span) => piers(face, span, 0, run, bayCount, c.wall));
    }
    y += FLOOR;
  }
  const [bw, bd, bh] = [widths[0]!, widths[0]! * depth, base * FLOOR];
  entrance(p, c, bd / 2);
  for (const [x, z] of corners)
    box(p, c.trim, (x * bw) / 2, 0.24 + bh / 2, (z * bd) / 2, 0.15, bh, 0.15);
  const top = widths.at(-1)!;
  return { y, w: top, d: top * depth };
}

// Round towers: drums of radius r, with four buttress fins on the base.
function roundTower(p: T.Group, floors: number, girth: number, c: Palette, storey: Storey) {
  const radii = massing(floors, girth / 2);
  const base = radii.filter((r) => r === radii[0]).length;
  disc(p, footing, 0, 0.12, 0, radii[0]! + 0.08, 0.24);
  let y = 0.24;
  for (const [i, r] of radii.entries()) {
    const below = radii[i - 1];
    if (below !== undefined && below !== r) disc(p, c.trim, 0, y + 0.03, 0, below + 0.04, 0.06);
    storey(y, r, r, i);
    y += FLOOR;
  }
  const bh = base * FLOOR;
  entrance(p, c, radii[0]!);
  for (let i = 0; i < 4; i++) {
    const a = Math.PI / 4 + (i * Math.PI) / 2;
    box(p, c.trim, Math.sin(a) * radii[0]!, 0.24 + bh / 2, Math.cos(a) * radii[0]!, 0.14, bh, 0.22).rotation.y = a;
  }
  return { y, r: radii.at(-1)! };
}

function clockStage(p: T.Group, c: Palette, w: number, y: number) {
  cornice(p, w, w, y, c.trim, c.wall, 0.07);
  faces(p, w - 0.16, w - 0.16, y + 0.1, (face, span) => balustrade(face, span, 0, c.wall, c.trim));
  for (const [x, z] of corners)
    pinnacle(p, (x * (w - 0.1)) / 2, y + 0.1, (z * (w - 0.1)) / 2, 0.1, c.wall, c.roof, gold);
  const clock = w * 0.8,
    stage = clock * 0.68;
  box(p, c.wall, 0, y + 0.1 + stage / 2, 0, clock, stage, clock);
  for (const [x, z] of corners)
    box(p, c.trim, (x * clock) / 2, y + 0.1 + stage / 2, (z * clock) / 2, 0.09, stage, 0.09);
  for (let face = 0; face < 4; face++) {
    const a = (face * Math.PI) / 2,
      r = clock / 2 + 0.02;
    disc(p, paper, Math.sin(a) * r, y + 0.1 + clock * 0.34, Math.cos(a) * r, clock * 0.3, 0.03).rotation.set(
      Math.PI / 2, a, 0, 'YXZ');
    box(p, c.trim, Math.sin(a) * (r + 0.02), y + 0.14 + clock * 0.38, Math.cos(a) * (r + 0.02), 0.04,
      clock * 0.22, 0.02).rotation.y = a;
  }
  y += 0.1 + stage;
  box(p, c.trim, 0, y - 0.025, 0, clock + 0.12, 0.05, clock + 0.12);
  return { clock, y };
}

function clockSpire(p: T.Group, c: Palette, w: number, y: number, clock: number) {
  const spire = 0.35 + w * 0.5,
    side = clock + 0.06;
  pyramidRoof(p, c.roof, 0, y, 0, side, spire);
  faces(p, side * 0.8, side * 0.8, y + spire * 0.14, (face) => {
    box(face, c.wall, 0, 0.07, -0.04, 0.13, 0.14, 0.14);
    box(face, lit, 0, 0.07, 0.032, 0.07, 0.09, 0.01);
    pyramidRoof(face, c.roof, 0, 0.14, -0.04, 0.2, 0.12);
  });
  y += spire;
  ball(p, gold, 0, y + 0.03, 0, 0.08);
  pennant(p, c, y);
  return y + 0.5;
}

function observingGallery(p: T.Group, c: Palette, r: number, y: number) {
  disc(p, c.trim, 0, y + 0.06, 0, r + 0.12, 0.12);
  brackets(p, r, y, 0.14, c.trim, 12);
  railing(p, r + 0.09, y + 0.12, c.trim, 18);
  const base = y + 0.12,
    dome = r * 0.95;
  ball(p, c.roof, 0, base, 0, dome);
  disc(p, gold, 0, base + 0.02, 0, dome + 0.02, 0.05);
  const a = 0.7;
  box(p, c.trim, 0, base + dome * Math.sin(a), dome * Math.cos(a) + 0.01, dome * 0.32, dome * 0.62, 0.04)
    .rotation.x = -a;
  beam(p, c.trim, v(0, base + dome - 0.05, 0), v(0, base + dome + 0.5, 0), 0.03);
  ball(p, c.accent, 0, base + dome + 0.52, 0, 0.08);
  return base + dome + 0.6;
}

// Each tower is a stack of full-height storeys with a role-specific crown. It stands on the
// ground at its origin, is `girth` wide at the shaft and returns its height.
type Tower = (p: T.Group, floors: number, girth: number, c: Palette, stamp: number, index: number) => number;
const towers: Record<Role, Tower> = {
  // A stepped office block with a clock crown and pyramid roof.
  source(p, floors, girth, c, stamp) {
    const { y, w } = squareTower(p, floors, girth, 1, c, (y, w, d, i) => {
      insetWall(p, c.wall, y + FLOOR / 2, w, FLOOR, d);
      if (i % 4 === 0 && i) cornice(p, w, d, y - 0.06, c.roof, c.trim, 0.06);
      glazed(p, stamp, i, y, w, d, c.trim, i === 0);
      faces(p, w, d, y, (face, span) => {
        for (const side of [-1, 1])
          box(face, c.trim, side * span * 0.42, FLOOR * 0.5, 0.014, 0.035, FLOOR * 0.86, 0.038)
            .rotation.z = side * 0.28;
      });
    }, 3);
    const crown = clockStage(p, c, w, y);
    return clockSpire(p, c, w, crown.y, crown.clock);
  },
  // A round instrument tower with balcony rings and an observing dome.
  tests(p, floors, girth, c, stamp) {
    const { y, r } = roundTower(p, floors, girth, c, (y, r, _d, i) => {
      disc(p, c.wall, 0, y + FLOOR / 2, 0, r, FLOOR);
      disc(p, c.trim, 0, y + 0.025, 0, r + 0.03, 0.05);
      if (i % 4 === 3) {
        disc(p, c.trim, 0, y + FLOOR - 0.02, 0, r + 0.12, 0.05);
        brackets(p, r, y + FLOOR - 0.045, 0.12, c.trim);
        railing(p, r + 0.1, y + FLOOR, c.trim, 16);
      }
      roundWindows(p, stamp, i, y, r, (i % 2) * (Math.PI / 4), c.trim);
    });
    return observingGallery(p, c, r, y);
  },
  // A cream-stone reading tower with arched bays and a warm reading lantern.
  docs(p, floors, girth, c, stamp) {
    let { y, w } = squareTower(p, floors, girth, 0.84, c, (y, w, d, i) => {
      insetWall(p, c.wall, y + FLOOR / 2, w, FLOOR, d);
      glazed(p, stamp, i, y, w, d, c.trim, i === 0);
      if (i % 3 === 2) cornice(p, w, d, y + FLOOR - 0.08, c.trim, capstone, 0.055);
      for (const [x, z] of corners)
        box(p, capstone, (x * w) / 2, y + FLOOR / 2, (z * d) / 2, 0.07, FLOOR, 0.07);
    });
    const lantern = w * 0.36;
    disc(p, c.trim, 0, y + 0.05, 0, lantern + 0.12, 0.1);
    brackets(p, lantern, y, 0.12, gold, 8);
    railing(p, lantern + 0.09, y + 0.1, c.trim, 12);
    disc(p, c.wall, 0, y + 0.1 + 0.25, 0, lantern, 0.5);
    for (let i = 0; i < 6; i++) {
      const a = (i * Math.PI) / 3;
      box(p, lit, Math.sin(a) * lantern, y + 0.35, Math.cos(a) * lantern, lantern * 0.6, 0.3, 0.03).rotation.y = a;
    }
    y += 0.6;
    const cap = 0.45 + w * 0.3;
    point(p, c.roof, 0, y + cap / 2, 0, lantern + 0.14, cap);
    ball(p, gold, 0, y + cap + 0.04, 0, 0.08);
    return y + cap + 0.12;
  },
  // A half-timbered signal tower with a gabled loft and weathervane.
  config(p, floors, girth, c, stamp) {
    let { y, w } = squareTower(p, floors, girth, 1, c, (y, w, d, i) => {
      box(p, c.wall, 0, y + FLOOR / 2, 0, w, FLOOR, d);
      if (i % 4 === 0) {
        box(p, c.roof, 0, y + 0.035, 0, w + 0.14, 0.07, d + 0.14);
        box(p, c.trim, 0, y + 0.081, 0, w + 0.06, 0.025, d + 0.06);
      }
      for (const z of [-1, 1])
        for (const x of [-1, 1])
          box(p, c.trim, (x * w) / 4, y + FLOOR / 2, z * (d / 2 + 0.012), 0.05, FLOOR * 1.12, 0.03).rotation.z =
            x * (i % 2 ? 1 : -1) * 0.55;
      for (const [x, z] of corners)
        box(p, c.trim, (x * w) / 2, y + FLOOR / 2, (z * d) / 2, 0.06, FLOOR, 0.06);
      faces(p, w, d, y, (face, _span, index) =>
        casement(face, c, 0, FLOOR * 0.55, 0, 0.12, FLOOR * 0.4, glow(stamp, i, index)));
    });
    faces(p, w, w, y, (face, span) => {
      for (const x of [-1, 0, 1]) box(face, c.trim, (x * span) / 3, -0.03, 0.05, 0.05, 0.07, 0.1);
    });
    const loft = group(p, 0, y, 0);
    const ridge = gabled(loft, w, w, 0.4, c, 0.08);
    casement(loft, c, 0, 0.22, w / 2, w * 0.3, 0.2);
    y += ridge;
    beam(p, c.trim, v(0, y, 0), v(0, y + 0.55, 0), 0.03);
    box(p, c.accent, 0, y + 0.42, 0, 0.4, 0.06, 0.03);
    point(p, c.accent, 0.24, y + 0.42, 0, 0.07, 0.12).rotation.z = -Math.PI / 2;
    box(p, c.trim, 0, y + 0.3, 0, 0.03, 0.03, 0.26);
    return y + 0.58;
  },
  // A glazed lantern tower with ribs and a glass spire.
  assets(p, floors, girth, c, stamp) {
    const { y, r } = roundTower(p, floors, girth, c, (y, r, _d, i) => {
      const pane = glow(stamp, i, 0) === lit && i % 3 === 1 ? '!#d9fff0' : i % 2 ? '#73c2c2' : c.glass;
      disc(p, pane, 0, y + FLOOR / 2, 0, r, FLOOR);
      disc(p, c.trim, 0, y + 0.025, 0, r + 0.03, 0.05);
      for (let j = 0; j < 6; j++) {
        const a = (j * Math.PI) / 3;
        box(p, c.trim, Math.sin(a) * r, y + FLOOR / 2, Math.cos(a) * r, 0.05, FLOOR, 0.05).rotation.y = a;
      }
    });
    disc(p, c.trim, 0, y + 0.06, 0, r + 0.1, 0.12);
    brackets(p, r, y, 0.1, c.trim, 12);
    railing(p, r + 0.08, y + 0.12, c.trim, 16);
    const spire = 0.4 + r * 1.4;
    point(p, '#b7efd9', 0, y + 0.12 + spire / 2, 0, r + 0.04, spire);
    ball(p, gold, 0, y + 0.12 + spire + 0.04, 0, 0.09);
    return y + 0.12 + spire + 0.13;
  },
  // Tapering smokestacks on brick bases, then domed silos in the outer slots of a metropolis.
  generated(p, floors, girth, c, _stamp, index) {
    const r = girth / 2;
    if (index >= 2) {
      const h = floors * FLOOR * 0.78;
      disc(p, footing, 0, 0.1, 0, r * 1.15 + 0.05, 0.2);
      disc(p, c.wall, 0, 0.2 + h / 2, 0, r * 1.15, h);
      for (let y = 0.2 + FLOOR * 2; y < h; y += FLOOR * 2.5) disc(p, c.trim, 0, y, 0, r * 1.15 + 0.025, 0.05);
      box(p, c.trim, 0, 0.2 + h / 2, r * 1.15 + 0.03, 0.16, h, 0.03);
      disc(p, c.trim, 0, 0.2 + h - 0.02, 0, r * 1.15 + 0.1, 0.04);
      brackets(p, r * 1.15, 0.2 + h - 0.04, 0.1, c.trim, 12);
      railing(p, r * 1.15 + 0.08, 0.2 + h, c.trim, 18);
      ball(p, c.roof, 0, 0.2 + h, 0, r * 1.15, r * 0.7, r * 1.15);
      ball(p, gold, 0, 0.2 + h + r * 0.7, 0, 0.08);
      return 0.2 + h + r * 0.7 + 0.08;
    }
    const block = Math.max(2, Math.round(floors * 0.22)) * FLOOR;
    box(p, footing, 0, 0.1, 0, girth * 1.3 + 0.08, 0.2, girth * 1.3 + 0.08);
    box(p, c.wall, 0, 0.2 + block / 2, 0, girth * 1.3, block, girth * 1.3);
    box(p, c.trim, 0, 0.2 + block, 0, girth * 1.36, 0.08, girth * 1.36);
    door(group(p, 0, 0.2, 0), c, girth * 0.65, girth * 0.4, block * 0.6);
    for (const [x, z] of corners)
      box(p, c.trim, x * girth * 0.65, 0.2 + block / 2, z * girth * 0.65, 0.12, block, 0.12);
    const h = floors * FLOOR * 1.5 - block,
      segments = Math.max(2, Math.ceil(floors / 5));
    let y = 0.2 + block;
    for (let s = 0; s < segments; s++) {
      const rs = r * (1 - (0.32 * s) / segments),
        part = h / segments;
      disc(p, c.wall, 0, y + part / 2, 0, rs, part);
      disc(p, c.trim, 0, y + part - 0.035, 0, rs + 0.03, 0.07);
      if (s === Math.floor((segments * 2) / 3)) disc(p, c.trim, 0, y + 0.02, 0, rs + 0.14, 0.04);
      y += part;
    }
    const top = r * 0.68;
    brackets(p, top, y + 0.01, 0.07, c.trim, 12);
    disc(p, '#f2eadb', 0, y - 0.3, 0, top + 0.015, 0.12);
    disc(p, c.accent, 0, y - 0.18, 0, top + 0.015, 0.12);
    disc(p, c.trim, 0, y + 0.06, 0, top + 0.05, 0.12);
    disc(p, '#2c2128', 0, y + 0.125, 0, top - 0.04, 0.02);
    return y + 0.13;
  },
};

// A connecting block of offices between two towers. Both ends sit inside the towers.
function wing(p: T.Group, from: readonly [number, number], to: readonly [number, number], floors: number,
  c: Palette, stamp: number) {
  const span = Math.hypot(to[0] - from[0], to[1] - from[1]);
  const block = group(p, (from[0] + to[0]) / 2, PAD, (from[1] + to[1]) / 2);
  block.name = 'wing';
  block.rotation.y = -Math.atan2(to[1] - from[1], to[0] - from[0]);
  const depth = 0.72,
    h = floors * FLOOR;
  box(p, footing, block.position.x, PAD / 2, block.position.z, span, PAD, depth).rotation.y = block.rotation.y;
  insetWall(block, c.wall, h / 2, span, h, depth, undefined, true);
  const count = Math.max(2, Math.round(span / 0.36));
  for (const z of [-1, 1]) {
    const face = group(block, 0, 0, (z * depth) / 2);
    face.rotation.y = z < 0 ? Math.PI : 0;
    for (let i = 0; i < floors; i++)
      bays(group(face, 0, i * FLOOR, 0), span, FLOOR, count, capstone, (bay) => glow(stamp ^ bay, i, z + 1));
    piers(face, span, 0, h, count, c.wall);
  }
  pitchedRoof(block, c, span, depth, h);
}

function pitchedRoof(block: T.Group, c: Palette, span: number, depth: number, h: number) {
  box(block, c.trim, 0, h + 0.03, 0, span, 0.06, depth + 0.1);
  const run = depth / 2 + 0.08,
    pitch = 0.5;
  for (const side of [-1, 1])
    box(block, c.roof, 0, h + 0.06 + (Math.sin(pitch) * run) / 2, (side * Math.cos(pitch) * run) / 2, span, 0.06,
      run).rotation.x = side * pitch;
  box(block, c.trim, 0, h + 0.07 + Math.sin(pitch) * run, 0, span, 0.06, 0.08);
}

function platform(p: T.Group, plan: Plan, home: number, c: Palette, stamp: number) {
  let y = PAD;
  const back = home - 1.45, front = home + 1.75;
  for (let k = 0; k < plan.terraces; k++) {
    const half = 1.85 + 0.2 * (plan.terraces - 1 - k);
    const level = group(p, 0, y, (front + back) / 2);
    level.name = 'terrace';
    box(level, stone, 0, TERRACE / 2, 0, half * 2, TERRACE, front - back);
    box(level, capstone, 0, TERRACE - 0.02, 0, half * 2 + 0.06, 0.04, front - back + 0.06);
    y += TERRACE;
  }
  const risers = 2 * plan.terraces;
  const rise = TERRACE / 2;
  for (let i = 1; i < risers; i++) {
    const depth = (risers - i) * TERRACE / plan.terraces;
    const tread = box(p, capstone, 0, PAD + (i - 0.5) * rise, front + depth / 2, 1, rise, depth);
    if (plan.podium) markTread(tread);
  }
  return podium(p, plan, c, stamp, y, back, front);
}

function podium(p: T.Group, plan: Plan, c: Palette, stamp: number, y: number, back: number, front: number) {
  const depth = front - back;
  const width = 3.7,
    bay = width / 5,
    // A low cornice hides a deeply recessed door from the lantern gate.
    recess = plan.podium === 1 ? 0.14 : 0.34,
    loggia = depth / 2 - recess;
  const storeys = Array.from({ length: plan.podium }, (_, k) => {
    const storey = group(p, 0, y + k * FLOOR, (front + back) / 2);
    storey.name = 'podium';
    insetWall(storey, c.wall, FLOOR / 2, width, FLOOR, depth, { recess, opening: bay });
    faces(storey, width, depth, 0, (face, span, index) =>
      bays(face, span, FLOOR, index % 2 ? 4 : 5, c.trim,
        (b) => (index === 0 && b === 2 ? null : glow(stamp, k * 5 + b, index))));
    if (k === 0) {
      const panel = door(storey, c, loggia, 0.42, FLOOR * 0.68);
      panel.name = 'street-entrance';
    } else {
      box(storey, c.trim, 0, 0.03, depth / 2 - recess / 2, bay, 0.06, recess);
      casement(storey, c, 0, FLOOR * 0.55, loggia, 0.24, FLOOR * 0.46);
      balustrade(group(storey, 0, 0, depth / 2), bay - 0.06, 0.06, capstone, c.trim);
    }
    return storey;
  });
  y += plan.podium * FLOOR;
  const [ground, roof] = [storeys[0], storeys.at(-1)];
  if (ground && roof) {
    faces(ground, width, depth, 0, (face, span, index) =>
      piers(face, span, 0, plan.podium * FLOOR, index % 2 ? 4 : 5, c.wall, 0.08));
    roofTerrace(roof, c, width, depth, ground === roof ? bay : 0);
  }
  return y;
}

function roofTerrace(roof: T.Group, c: Palette, width: number, depth: number, doorwayWidth: number) {
  cornice(roof, width, depth, FLOOR - 0.096, c.trim, c.wall, 0.08, doorwayWidth);
  const rail = group(roof, 0, FLOOR, depth / 2 - 0.06);
  const stairClearance = 0.98;
  const span = width / 2 - 0.23 - stairClearance;
  for (const side of [-1, 1])
    balustrade(group(rail, side * (stairClearance + span / 2), 0, 0), span, 0, capstone, c.trim);
  for (const [x, z] of corners) {
    box(roof, capstone, x * (width / 2 - 0.1), FLOOR + 0.09, z * (depth / 2 - 0.1), 0.18, 0.18, 0.18);
    ball(roof, '#568241', x * (width / 2 - 0.1), FLOOR + 0.28, z * (depth / 2 - 0.1), 0.11);
  }
}

// The central building and its outbuildings, all within plan.footprint of the lot centre.
// Returns where the street plaque stands.
export function folderComplex(lot: T.Group, landmark: Landmark, stamp: number) {
  const { role, style, stage, height, plan } = landmark;
  const c = palette(role, style);
  const side = style === 'mill' ? 1 : -1;
  estateGrounds(lot, plan, c.roof, c.trim, stamp);

  const tier = plan.tier;
  const urban = plan.terraces > 0;
  const towering = plan.floors.length > 0;
  const homeZ = tier === 'shed' ? 0 : tier === 'workshop' ? -0.1 : towering ? -0.15 : -0.4;
  const homeScale = { shed: 0.74, workshop: 0.8, hall: 0.76, complex: 0.76, quarter: 0.66, metropolis: 0.66 }[tier];
  const top = platform(lot, plan, homeZ, c, stamp);
  const seat = group(lot, 0, top, homeZ);
  seat.name = 'centre';
  seat.scale.setScalar(homeScale);
  // Districts retain the house silhouette and curved roof, while omitting
  // joinery smaller than a pixel among the surrounding folder buildings.
  const home = buildHome(seat, style, stamp, stage, false, 0, 'district');
  home.scale.y = height;
  if (!urban) home.rotation.y = (((stamp >>> 10) % 9) - 4) * 0.04;

  // Outbuildings go on the side away from the home's own stage-two annex.
  const away = style === 'library' || style === 'observatory' ? 1 : -1;
  const [wide, z, w, d] = plan.terraces >= 2 ? [2.55, -0.45, 0.95, 1.1] : [2.45, -0.5, 1, 1.15];
  const annexes: [number, number, number, number, number][] = [];
  if (tier === 'workshop') annexes.push([-2.2, -0.75, 0.85, 1, 0.8]);
  else if (plan.annexes >= 1) annexes.push([away * wide, z, w, d, 1]);
  if (plan.annexes >= 2 && plan.floors.length < 4) annexes.push([-away * wide, z, w * 0.95, d * 0.92, 0.92]);
  if (plan.floors.length >= 4) annexes.push([-side * 1.95, 1.84, 0.76, 0.64, 0.75]);
  for (const [x, z, w, d, h] of annexes) {
    const annex = group(lot, x, PAD, z);
    annex.name = 'annex';
    box(lot, footing, x, PAD / 2, z, w, PAD, d);
    halls[role](annex, w, d, h, c);
  }

  // Towers form a connected back row, away from the street plaque, so the skyline rises
  // behind the central building. A single tower stands beside it rather than behind it.
  const centre = [0, -2.25, 1.15] as const,
    near = [-side * 1.72, -1.82, 0.92] as const,
    far = [side * 1.72, -1.82, 0.92] as const,
    flank = [-away * 2.6, -0.6, 0.82] as const;
  const slots = plan.floors.length === 1 ? [near] : [centre, near, far, flank];
  for (const [index, floors] of plan.floors.entries()) {
    const [x, z, girth] = slots[index]!;
    const tower = group(lot, x, PAD, z);
    tower.name = 'tower';
    box(lot, footing, x, PAD / 2, z, girth, PAD, girth);
    towers[role](tower, floors, girth, c,
      stamp ^ (index * 0x51ed), index);
  }
  for (let i = 1; i <= plan.wings; i++) {
    const to = slots[i]!;
    wing(lot, [centre[0], centre[1]], [to[0], to[1]], Math.max(2, Math.round(plan.floors[i]! * 0.42)), c, stamp ^ i);
  }

  // Surface relief is shared by material, leaving labels, warm glass and the
  // measured growth geometry untouched. Completed home/roof finishes retain
  // their own material instead of being recoloured by an enclosing complex.
  const unpainted = surface('plaster');
  finishSurface(lot, role === 'generated' ? 'metal' : 'timber', mesh =>
    mesh.material === unpainted && ['BufferGeometry', 'BoxGeometry'].includes(mesh.geometry.type) &&
    mesh.userData.tint === c.trim);
  finishSurface(lot, 'stone', mesh => mesh.material === unpainted &&
    ['BufferGeometry', 'BoxGeometry'].includes(mesh.geometry.type) && [stone, capstone, footing].includes(mesh.userData.tint));

  if (plan.podium) return { x: side * 1.18, z: 2.98, scale: 0.72 };
  if (tier === 'shed') return { x: side * 1.55, z: 1.95, scale: 0.72 };
  if (tier === 'workshop') return { x: side * 1.62, z: 2, scale: 0.74 };
  return { x: side * 1.7, z: 2.08, scale: 0.76 };
}
