import * as T from 'three';
import { pyramidRoof, stoneCourses } from './estateFacade.ts';
import { ball, beam, bevelBox, box, disc, group, panel, shape, v } from './models.ts';
import { brush, paper } from './paint.ts';
import { ashlar, bargeboard, corbel, pegs } from './springJoinery.ts';
import { bloom } from './springShopDetails.ts';
import { finishSurface } from './surfaces.ts';
import { archedFrame, archedPanel, archStones, curvedBracket, piercedWall } from './architecturalProfiles.ts';
import { clayTile, ridgeCaps } from './roofTiles.ts';

type Rng = () => number;

const plaster = '#f4e2bb',
  timber = '#5b3424',
  oak = '#7c4a2d',
  stone = '#b3aa9b',
  stoneDark = '#8f8679',
  brick = '#a65a3f',
  gold = '#e8b548',
  navy = '#28306f',
  glow = '!#ffc65e',
  lamp = '!#ffe3a0';
const clay = ['#c4542d', '#d3683a', '#b8492a', '#de7b47', '#ad4228', '#cc5f33'] as const;
const blooms = ['#f6a9c6', '#fff3f2', '#ffd85a', '#e77fa7'] as const;

const gableWall = new T.ExtrudeGeometry(
  new T.Shape([new T.Vector2(-0.5, 0), new T.Vector2(0.5, 0), new T.Vector2(0, 1)]),
  { depth: 1, bevelEnabled: false },
).translate(0, 0, -0.5);
gableWall.userData.shared = true;
const fanlight = new T.CircleGeometry(1, 24, 0, Math.PI);
fanlight.userData.shared = true;

function face(p: T.Object3D, x: number, y: number, z: number, turn: number) {
  const f = group(p, x, y, z);
  f.rotation.y = turn;
  return f;
}

function roof(p: T.Object3D, x: number, y: number, z: number, span: number, length: number, rise: number,
  turn: number, random: Rng, wall = plaster, eaves = 0.3, ends = 0.22, finial = span >= 1) {
  const r = group(p, x, y, z);
  r.name = 'tiled-roof';
  r.rotation.y = turn;
  shape(r, gableWall, wall, 0, 0, 0, span, rise, length);
  const slope = Math.atan2(rise, span / 2);
  const run = Math.hypot(span / 2, rise) + eaves;
  const len = length + 2 * ends;
  const step = 0.28;
  for (const s of [-1, 1]) {
    const deck = group(r, 0, rise, 0);
    deck.name = 'roof-slope';
    deck.rotation.z = -s * slope;
    box(deck, '#7b3222', (s * run) / 2, 0.02, 0, run, 0.05, len);
    const rows = Math.max(3, Math.ceil(run / step)), columns = Math.max(3, Math.ceil(len / 0.3));
    const along = run / rows, across = len / columns;
    for (let row = 0; row < rows; row++) {
      const offset = (row % 2) * 0.5;
      for (let column = -offset; column < columns; column++) {
        const from = Math.max(0, column), to = Math.min(columns, column + 1);
        const tile = clayTile(deck, clay[Math.floor(random() * clay.length)]!,
          s * (row + 0.5) * along, 0.074 + (rows - row) * 0.001,
          -len / 2 + (from + to) * across / 2, (to - from) * across - 0.012,
          along * 1.13, 0.5);
        tile.rotation.y = Math.PI / 2;
      }
    }
    for (const e of [-1, 1]) {
      box(deck, timber, (s * run) / 2, -0.02, e * (len / 2 + 0.045), run, 0.28, 0.09);
      box(deck, oak, (s * (run - 0.06)) / 2, -0.17, e * (len / 2 + 0.04), run - 0.06, 0.05, 0.07);
      beam(deck, '#a8432a', v(0, 0.13, e * (len / 2 - 0.02)), v(s * run, 0.13, e * (len / 2 - 0.02)), 0.055);
      bargeboard(deck, oak, v(0, -0.13, e * (len / 2 + 0.072)),
        v(s * run, -0.13, e * (len / 2 + 0.072)), 0.044, 0.2);
    }
    box(deck, timber, s * (run - 0.02), -0.03, 0, 0.08, 0.22, len);
    for (let at = -len / 2 + 0.22; at < len / 2 - 0.12; at += 0.42)
      box(deck, oak, s * (run - eaves / 2 - 0.03), -0.05, at, eaves, 0.07, 0.07);
  }
  ridgeCaps(r, v(0, rise + 0.1, -len / 2 - 0.02), v(0, rise + 0.1, len / 2 + 0.02), clay, 0.21, 0.3);
  if (finial) for (const e of [-1, 1]) {
    box(r, oak, 0, rise + 0.24, e * (len / 2 + 0.08), 0.08, 0.32, 0.08);
    pyramidRoof(r, gold, 0, rise + 0.38, e * (len / 2 + 0.08), 0.13, 0.28);
  }
  finishSurface(r, 'terracotta', mesh => [...clay, '#7b3222', '#9c3b25', '#8e3622', '#a8432a', '#b04a2c'].includes(mesh.userData.tint));
  finishSurface(r, 'timber', mesh => [timber, oak].includes(mesh.userData.tint));
  return r;
}

function gableFrame(f: T.Object3D, span: number, rise: number, at = 0.42) {
  const y = rise * at,
    half = (span / 2) * (1 - at);
  box(f, timber, 0, y, 0.05, 2 * half - 0.06, 0.1, 0.1);
  box(f, timber, 0, (y + rise) / 2, 0.05, 0.1, rise - y - 0.06, 0.1);
  for (const s of [-1, 1]) {
    const x0 = s * span * 0.3,
      x1 = s * half * 0.45,
      dy = y - 0.1;
    box(f, oak, (x0 + x1) / 2, 0.1 + dy / 2, 0.045, 0.08, Math.hypot(x1 - x0, dy), 0.08).rotation.z = -Math.atan2(x1 - x0, dy);
  }
}

function timbers(f: T.Object3D, span: number, y0: number, y1: number, posts: number[], braces: number[] = []) {
  const h = y1 - y0;
  box(f, timber, 0, y0 + 0.06, 0.045, span + 0.04, 0.12, 0.09);
  box(f, timber, 0, y1 - 0.05, 0.045, span + 0.04, 0.1, 0.09);
  for (const x of [-span / 2 + 0.06, span / 2 - 0.06]) box(f, timber, x, y0 + h / 2, 0.05, 0.12, h, 0.1);
  for (const x of posts) box(f, timber, x, y0 + h / 2, 0.05, 0.1, h, 0.1);
  for (const x of braces) {
    const reach = 0.5;
    const len = Math.hypot(reach, h - 0.2);
    box(f, oak, x, y0 + h / 2, 0.04, 0.09, len, 0.08).rotation.z = Math.sign(x) * Math.atan2(reach, h - 0.2);
  }
  pegs(f, [-span / 2 + 0.06, span / 2 - 0.06, ...posts]
    .flatMap(x => [y0 + 0.1, y1 - 0.1].map(y => [x, y] as const)), 0.106, 0.017);
}

function quoins(p: T.Object3D, x: number, z: number, w: number, d: number, y0: number, y1: number) {
  for (const sx of [-1, 1])
    for (const sz of [-1, 1])
      for (let i = 0, y = y0 + 0.13; y < y1 - 0.1; i++, y += 0.27) {
        const a = i % 2 ? 0.36 : 0.2,
          b = 0.56 - a;
        box(p, i % 2 ? stone : '#c4bbab', x + sx * (w / 2 - a / 2 + 0.04), y, z + sz * (d / 2 - b / 2 + 0.04), a, 0.24, b);
      }
}

function plinth(p: T.Object3D, x: number, z: number, w: number, d: number) {
  box(p, stoneDark, x, 0.15, z, w + 0.02, 0.3, d + 0.02);
  stoneCourses(group(p, x, 0, z), w + 0.1, d + 0.1, 0.28, 0.01,
    [stone, stoneDark, '#c9bea8', '#a79a84']);
  box(p, stoneDark, x, 0.31, z, w + 0.14, 0.05, d + 0.14);
}

function flowers(f: T.Object3D, x: number, y: number, z: number, w: number, random: Rng) {
  bevelBox(f, oak, x, y, z, w, 0.16, 0.18);
  box(f, '#493c28', x, y + 0.082, z, w - 0.04, 0.012, 0.14);
  for (const side of [-1, 1]) bevelBox(f, timber, x + side * w * 0.34, y - 0.055, z + 0.093, 0.035, 0.12, 0.014);
  const n = Math.max(3, Math.round(w / 0.1));
  bloom(f, random, x, y + 0.1, z + 0.015, w - 0.1, 0.14, n, blooms);
}

function pane(f: T.Object3D, x: number, y: number, w: number, h: number, random: Rng,
  opts: { arch?: boolean; box?: boolean; panes?: number } = {}) {
  const win = group(f, x, y, 0);
  win.name = 'window';
  if (opts.arch) {
    archedPanel(win, '#3b2a22', 0, -h / 2 - 0.06, -0.012, w + 0.12, h + w / 2 + 0.12, 0.04);
    archedFrame(win, timber, 0, -h / 2 - 0.08, 0.03, w + 0.16, h + w / 2 + 0.16, 0.1);
    archedPanel(win, glow, 0, -h / 2, 0.04, w, h + w / 2, 0.012);
    archedFrame(win, oak, 0, -h / 2, 0.067, w, h + w / 2, 0.025);
    archStones(win, 0, h / 2, 0.018, w / 2 + 0.13, 0.14, 0.12,
      [stone, '#c4bbab', '#d8cfbd'], 9);
    box(win, timber, 0, h / 2 + w / 4, 0.125, 0.035, w / 2, 0.03);
  } else {
    box(win, '#3b2a22', 0, 0, 0.018, w + 0.13, h + 0.13, 0.065);
    box(win, glow, 0, 0, 0.058, w, h, 0.012);
    for (const s of [-1, 1]) {
      bevelBox(win, timber, s * (w / 2 + 0.035), 0, 0.072, 0.09, h + 0.14, 0.12);
      bevelBox(win, timber, 0, s * (h / 2 + 0.035), 0.072, w + 0.14, 0.09, 0.12);
    }
    if (h >= 0.4) box(win, oak, 0, h / 2 + 0.12, 0.08, w + 0.3, 0.09, 0.13);
  }
  box(win, lamp, 0, -h * 0.06, 0.076, w * 0.58, h * 0.62, 0.004);
  const panes = opts.panes ?? 2;
  for (let i = 1; i < panes; i++) box(win, timber, -w / 2 + (w * i) / panes, 0, 0.125, 0.035, h, 0.03);
  for (const at of h > 0.5 ? [0.2, -0.16] : [0.12]) box(win, timber, 0, h * at, 0.125, w, 0.035, 0.03);
  box(win, stoneDark, 0, -h / 2 - 0.1, 0.1, w + 0.26, 0.07, 0.18);
  if (!opts.box) for (const s of [-1, 1]) box(win, stone, s * (w / 2), -h / 2 - 0.17, 0.08, 0.07, 0.08, 0.1);
  if (opts.box) flowers(win, 0, -h / 2 - 0.21, 0.15, w + 0.1, random);
  return win;
}

function oculus(f: T.Object3D, x: number, y: number, r: number) {
  disc(f, timber, x, y, 0.05, r + 0.08, 0.1).rotation.x = Math.PI / 2;
  disc(f, glow, x, y, 0.1, r, 0.02).rotation.x = Math.PI / 2;
  disc(f, lamp, x, y, 0.112, r * 0.6, 0.004).rotation.x = Math.PI / 2;
  box(f, timber, x, y, 0.125, 2 * r, 0.035, 0.03);
  box(f, timber, x, y, 0.125, 0.035, 2 * r, 0.03);
}

function lantern(f: T.Object3D, x: number, y: number) {
  const l = group(f, x, y, 0);
  l.name = 'lantern';
  box(l, timber, 0, 0.32, 0.14, 0.04, 0.04, 0.28);
  box(l, timber, 0, 0.2, 0.25, 0.03, 0.22, 0.03);
  box(l, '#30241f', 0, 0, 0.27, 0.2, 0.26, 0.2);
  box(l, lamp, 0, 0, 0.27, 0.16, 0.22, 0.21);
  box(l, lamp, 0, 0, 0.27, 0.21, 0.22, 0.16);
  pyramidRoof(l, '#30241f', 0, 0.13, 0.27, 0.26, 0.14);
  ball(l, gold, 0, 0.29, 0.27, 0.04);
}

function doorway(f: T.Object3D, random: Rng) {
  const d = group(f, 0, 0, -0.075);
  d.name = 'doorway';
  const r = 0.58,
    spring = 1.38;
  archedPanel(d, '#3b2619', 0, 0, -0.025, 2 * r, spring + r, 0.07);
  shape(d, fanlight, lamp, 0, spring, 0.022, r, r, 1);
  for (let i = 1; i < 6; i++) {
    const a = (i * Math.PI) / 6;
    box(d, timber, (Math.cos(a) * r) / 2, spring + (Math.sin(a) * r) / 2, 0.05, 0.03, r, 0.02).rotation.z = a - Math.PI / 2;
  }
  disc(d, timber, 0, spring, 0.05, 0.16, 0.03).rotation.x = Math.PI / 2;
  for (const s of [-1, 1]) {
    const leaf = group(d, s * r * 0.5, 0, 0.05);
    box(leaf, '#6e3c22', 0, spring / 2 + 0.02, 0, r - 0.03, spring - 0.04, 0.06);
    for (let i = 0; i < 3; i++) box(leaf, '#5a2f1b', -r / 3 + (i * r) / 3, spring / 2, 0.035, 0.02, spring - 0.1, 0.01);
    for (const y of [0.35, 1.05]) box(leaf, '#2a2220', 0, y, 0.04, r - 0.08, 0.06, 0.02);
    box(leaf, glow, 0, 1.02, 0.035, r * 0.5, 0.22, 0.012);
    ball(leaf, gold, -s * (r / 2 - 0.1), 0.7, 0.07, 0.045);
  }
  box(d, timber, 0, spring, 0.06, 2 * r + 0.05, 0.06, 0.05);
  for (const s of [-1, 1]) {
    box(d, stone, s * (r + 0.13), spring / 2, 0.06, 0.26, spring, 0.18);
    for (let y = 0.25; y < spring; y += 0.36) box(d, stoneDark, s * (r + 0.13), y, 0.155, 0.28, 0.03, 0.01);
  }
  archStones(d, 0, spring, -0.035, r + 0.13, 0.26, 0.23,
    [stone, '#c4bbab', '#d8cfbd'], 11);
  box(d, gold, 0, spring + r + 0.2, 0.19, 0.12, 0.12, 0.03).rotation.z = Math.PI / 4;
  box(d, stone, 0, 0.04, 0.12, 2 * r + 0.7, 0.08, 0.28);
  for (const s of [-1, 1]) {
    const vine = group(d, s * (r + 0.32), 0, 0.08);
    for (let i = 0; i < 9; i++) {
      const y = 0.25 + i * 0.21;
      ball(vine, i % 2 ? '#4c8a3a' : '#3a6e33', s * random() * 0.08, y, 0, 0.13, 0.11, 0.07);
      if (i % 2) ball(vine, blooms[Math.floor(random() * 2)]!, s * 0.05, y + 0.04, 0.06, 0.05);
    }
  }
}

function bannerMaterial(label: string, seed: number) {
  const W = 384,
    H = 548;
  const { c, finish } = paper(W, H, seed);
  const tail = (inset: number, notch: number) => {
    c.beginPath();
    c.moveTo(inset, inset);
    c.lineTo(W - inset, inset);
    c.lineTo(W - inset, H - inset * 1.6);
    c.lineTo(W / 2, H - notch);
    c.lineTo(inset, H - inset * 1.6);
    c.closePath();
  };
  tail(0, 80);
  c.fillStyle = '#242c6a';
  c.fill();
  tail(19, 116);
  c.lineWidth = 9;
  c.strokeStyle = '#e8b548';
  c.stroke();
  const cube = (x: number, y: number, s: number) => {
    const k = s * 0.866;
    const faces: [string, number[][]][] = [
      ['#f7d276', [[x, y - s], [x + k, y - s / 2], [x, y], [x - k, y - s / 2]]],
      ['#d9a13c', [[x - k, y - s / 2], [x, y], [x, y + s], [x - k, y + s / 2]]],
      ['#a8721f', [[x + k, y - s / 2], [x, y], [x, y + s], [x + k, y + s / 2]]],
    ];
    for (const [color, pts] of faces) {
      c.beginPath();
      pts.forEach(([px, py], i) => (i ? c.lineTo(px!, py!) : c.moveTo(px!, py!)));
      c.closePath();
      c.fillStyle = color;
      c.fill();
      c.lineWidth = 3.5;
      c.strokeStyle = '#1b2153';
      c.stroke();
    }
  };
  const s = 40;
  cube(W / 2 - s * 0.866, 206, s);
  cube(W / 2 + s * 0.866, 206, s);
  cube(W / 2, 146, s);
  let size = 78;
  const font = (n: number) => `600 ${n}px Georgia, 'Times New Roman', serif`;
  for (c.font = font(size); size > 40 && c.measureText(label).width > 320; c.font = font(--size));
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  c.fillStyle = '#fbe8bd';
  c.fillText(label, W / 2, 342, 326);
  c.fillRect(W / 2 - 70, 394, 140, 4);
  return new T.MeshLambertMaterial({ map: finish(8), alphaTest: 0.5 });
}

function banner(f: T.Object3D, y: number, label: string, seed: number) {
  const w = 1.05,
    h = 1.5;
  const b = group(f, 0, y, 0);
  b.name = 'banner';
  panel(b, bannerMaterial(label, seed), 0, -h / 2, 0.11, w, h).material.userData.scopeLabel = true;
  beam(b, oak, v(-w / 2 - 0.12, 0.03, 0.13), v(w / 2 + 0.12, 0.03, 0.13), 0.03);
  for (const s of [-1, 1]) {
    ball(b, gold, s * (w / 2 + 0.15), 0.03, 0.13, 0.055);
    box(b, '#2a2220', s * (w / 2 + 0.02), 0.03, 0.06, 0.04, 0.04, 0.14);
  }
}

function dormer(p: T.Object3D, x: number, y: number, z: number, random: Rng) {
  const d = group(p, x, y, z);
  const w = 0.78,
    h = 0.62,
    depth = 1.1;
  box(d, plaster, 0, h / 2, -depth / 2, w, h, depth);
  const f = face(d, 0, 0, 0, 0);
  timbers(f, w, 0, h, []);
  pane(f, 0, h * 0.5, 0.38, 0.34, random);
  roof(d, 0, h, -depth / 2 + 0.05, w, depth + 0.1, 0.42, 0, random, plaster, 0.14, 0.1);
}

function chimney(p: T.Object3D, x: number, z: number, y0: number, y1: number) {
  box(p, brick, x, (y0 + y1) / 2, z, 0.44, y1 - y0, 0.44);
  for (let y = y0 + 0.35; y < y1 - 0.2; y += 0.3) box(p, '#8f4a34', x, y, z, 0.45, 0.025, 0.45);
  box(p, stoneDark, x, y1 + 0.04, z, 0.56, 0.09, 0.56);
  for (const s of [-1, 1]) disc(p, '#b8653f', x + s * 0.1, y1 + 0.17, z, 0.07, 0.18);
  for (let y = y0 + 0.16; y < y1 - 0.18; y += 0.3)
    for (const s of [-1, 1]) box(p, '#753f30', x + s * 0.11, y, z + 0.223, 0.012, 0.25, 0.01);
}

function lookout(p: T.Object3D, x: number, z: number, base: number, random: Rng) {
  const t = group(p, x, 0.7, z);
  t.name = 'lookout';
  const w = 1.2,
    body = 5.25,
    deck = 5.72;
  box(t, plaster, 0, (base + body) / 2, 0, w, body - base, w);
  for (let i = 0; i < 4; i++) {
    const f = face(t, Math.sin((i * Math.PI) / 2) * (w / 2), 0, Math.cos((i * Math.PI) / 2) * (w / 2), (i * Math.PI) / 2);
    timbers(f, w, 4.3, body, [-0.3, 0.3]);
    pane(f, 0, 4.98, 0.42, 0.3, random, { panes: 3 });
  }
  box(t, timber, 0, body + 0.04, 0, w + 0.18, 0.08, w + 0.18);
  box(t, '#3b2a22', 0, (body + deck) / 2, 0, w - 0.2, deck - body, w - 0.2);
  box(t, glow, 0, (body + deck) / 2 + 0.04, 0, w - 0.16, deck - body - 0.18, w - 0.16);
  for (const sx of [-1, 1])
    for (const sz of [-1, 1]) box(t, timber, (sx * (w - 0.04)) / 2, (body + deck) / 2, (sz * (w - 0.04)) / 2, 0.09, deck - body, 0.09);
  for (let i = 0; i < 4; i++) {
    const a = (i * Math.PI) / 2;
    const f = face(t, Math.sin(a) * (w / 2 + 0.05), 0, Math.cos(a) * (w / 2 + 0.05), a);
    box(f, oak, 0, body + 0.25, 0, w + 0.1, 0.05, 0.06);
    for (let k = -2; k <= 2; k++) box(f, oak, k * 0.22, body + 0.15, 0, 0.035, 0.2, 0.035);
    for (const k of [-1, 1]) box(f, timber, k * 0.2, (body + deck) / 2 + 0.12, -0.02, 0.04, 0.3, 0.03);
  }
  box(t, timber, 0, deck + 0.03, 0, w + 0.22, 0.07, w + 0.22);
  for (let i = 0; i < 4; i++) {
    const a = (i * Math.PI) / 2;
    const f = face(t, Math.sin(a) * (w / 2 + 0.2), deck + 0.06, Math.cos(a) * (w / 2 + 0.2), a);
    box(f, timber, 0, -0.04, 0.02, w + 0.5, 0.14, 0.06);
  }
  pyramidRoof(t, '#b84a2b', 0, deck + 0.06, 0, w + 0.45, 1.25);
  disc(t, gold, 0, deck + 1.36, 0, 0.05, 0.12);
  ball(t, gold, 0, deck + 1.46, 0, 0.07);
  pyramidRoof(t, gold, 0, deck + 1.5, 0, 0.07, 0.2);
  beam(t, '#2a2220', v(0, deck + 1.46, 0), v(0, deck + 1.78, 0), 0.015);
  box(t, navy, 0.12, deck + 1.7, 0, 0.22, 0.11, 0.015);
}

function climber(p: T.Object3D, x: number, z: number, top: number, random: Rng) {
  for (let y = 0.4; y < top; y += 0.22) {
    ball(p, random() > 0.5 ? '#4b8a3b' : '#36693a', x + (random() - 0.5) * 0.14, y, z, 0.14, 0.12, 0.08);
    if (random() > 0.45) ball(p, blooms[Math.floor(random() * 2)]!, x + (random() - 0.5) * 0.16, y + 0.05, z + 0.06, 0.05);
  }
}

export function springHall(parent: T.Group, label: string, seed: number) {
  const random = brush(seed);
  const hall = group(parent);
  hall.name = 'spring-hall';
  const lower = 2.15,
    eave = 3.45,
    back = -4.4,
    jetty = 0.15,
    rise = 1.8;

  plinth(hall, 0, back / 2, 3, -back);
  box(hall, plaster, 0, lower / 2, (back - 0.28) / 2, 3, lower, -back - 0.28);
  piercedWall(group(hall, 0, 0, -0.28), '#c4bbab', 3, lower, 0.28,
    [{ x: 0, bottom: 0.03, width: 1.16, height: 1.93 }]);
  quoins(hall, 0, back / 2, 3, -back, 0.33, lower);
  box(hall, plaster, 0, (lower + eave) / 2, (back + jetty) / 2, 3.1, eave - lower, jetty - back);
  roof(hall, 0, eave, (back + jetty) / 2, 3.1, jetty - back, rise, 0, random);
  const front = face(hall, 0, 0, 0, 0);
  for (const s of [-1, 1]) {
    const masonry = ashlar(front, random, s < 0 ? -1.5 : 0.86, s < 0 ? -0.86 : 1.5,
      0.34, lower - 0.04, 0.012, [stone, '#c4bbab', '#d8cfbd'], 0.25);
    masonry.name = 'front-masonry';
    finishSurface(masonry, 'stone');
  }
  timbers(front, 3, 0.3, lower, [-0.86, 0.86], [-1.18, 1.18]);
  doorway(front, random);
  for (const s of [-1, 1]) lantern(front, s * 1.12, 1.72);
  box(front, timber, 0, lower + 0.02, 0.1, 3.2, 0.14, 0.2);
  for (let i = 0; i < 6; i++)
    corbel(front, oak, -1.4 + i * 0.56, lower - 0.04, 0.035, 0.3);
  const upper = face(hall, 0, 0, jetty, 0);
  timbers(upper, 3.1, lower + 0.07, eave, [-0.56, 0.56]);
  box(upper, timber, 0, 2.6, 0.03, 3.1, 0.07, 0.05);
  for (const s of [-1, 1]) pane(upper, s * 1.04, 2.88, 0.5, 0.6, random, { box: true });
  const pediment = face(hall, 0, eave, jetty, 0);
  box(pediment, timber, 0, 0.05, 0.03, 3.1, 0.1, 0.06);
  gableFrame(pediment, 3.1, rise);
  banner(pediment, 0.74, label, seed);
  climber(front, -1.42, 0.1, 2.0, random);
  climber(front, 1.42, 0.1, 1.7, random);

  for (const s of [-1, 1]) {
    const side = face(hall, s * 1.5, 0, back / 2, (s * Math.PI) / 2);
    timbers(side, -back, 0.3, lower, [-0.9, 0.9]);
    const upperSide = face(hall, s * 1.55, 0, (back + jetty) / 2, (s * Math.PI) / 2);
    timbers(upperSide, jetty - back, lower + 0.07, eave, [-1.1, 0, 1.1]);
    for (const x of [-1.65, 0, 1.65])
      curvedBracket(upperSide, oak, x, eave - 0.08, 0.035, 0.11, 0.26, 0.17);
    pane(upperSide, s * 1.6, 2.85, 0.42, 0.55, random);
  }
  const rear = face(hall, 0, 0, back, Math.PI);
  timbers(rear, 3, 0.3, lower, [0]);
  for (const s of [-1, 1]) pane(rear, s * 0.75, 1.15, 0.5, 0.65, random);
  const rearUpper = face(hall, 0, 0, back, Math.PI);
  timbers(rearUpper, 3.1, lower + 0.07, eave, [0]);
  for (const s of [-1, 1]) pane(rearUpper, s * 0.75, 2.85, 0.45, 0.55, random);
  const rearGable = face(hall, 0, eave, back, Math.PI);
  box(rearGable, timber, 0, 0.05, 0.045, 3.1, 0.1, 0.09);
  gableFrame(rearGable, 3.1, rise);
  oculus(rearGable, 0, 0.4, 0.2);

  for (const s of [-1, 1]) {
    const wx = s * 2.225,
      wz = -2.2,
      wd = 3.2;
    plinth(hall, wx, wz, 1.45, wd);
    box(hall, plaster, wx, 1.3, wz, 1.45, 2.6, wd);
    roof(hall, wx, 2.6, wz, wd, 1.45, 1.35, Math.PI / 2, random, plaster, 0.3, 0.22, false);
    const wing = face(hall, wx, 0, wz + wd / 2, 0);
    timbers(wing, 1.45, 0.3, 2.6, [-0.32, 0.32]);
    pane(wing, 0, 1.25, 0.56, 0.78, random, { box: true, panes: 3 });
    dormer(hall, wx, 2.72, -0.95, random);
    const wingBack = face(hall, wx, 0, wz - wd / 2, Math.PI);
    timbers(wingBack, 1.45, 0.3, 2.6, [0]);

    const px = s * 3.7,
      pz = -1.95,
      pd = 3.3,
      pw = 1.5,
      pr = 1.4,
      floor = 1.85;
    plinth(hall, px, pz, pw, pd);
    box(hall, plaster, px, 1.45, pz, pw, 2.9, pd);
    quoins(hall, px, pz, pw, pd, 0.33, floor);
    box(hall, stoneDark, px, floor, pz, pw + 0.12, 0.09, pd + 0.12);
    roof(hall, px, 2.9, pz, pw, pd, pr, 0, random, plaster, 0.22);
    const pav = face(hall, px, 0, pz + pd / 2, 0);
    timbers(pav, pw, 0.3, floor, [], [-0.45, 0.45]);
    timbers(pav, pw, floor, 2.9, []);
    pane(pav, 0, 0.98, 0.52, 0.72, random, { arch: true, box: true });
    pane(pav, 0, 2.3, 0.46, 0.46, random);
    const pg = face(hall, px, 2.9, pz + pd / 2 + 0.01, 0);
    box(pg, timber, 0, 0.05, 0.03, pw, 0.1, 0.09);
    gableFrame(pg, pw, pr, 0.6);
    oculus(pg, 0, 0.42, 0.17);
    const end = face(hall, px + (s * pw) / 2, 0, pz, (s * Math.PI) / 2);
    timbers(end, pd, 0.3, 2.9, [-0.55, 0.55]);
    for (const z of [-1, 1]) pane(end, z * 1.05, 1.15, 0.5, 0.7, random, { box: z > 0 });
    pane(end, 0, 2.32, 0.4, 0.45, random);
    const pavBack = face(hall, px, 0, pz - pd / 2, Math.PI);
    timbers(pavBack, pw, 0.3, 2.9, []);
    pane(pavBack, 0, 1.2, 0.44, 0.6, random);
    const pgBack = face(hall, px, 2.9, pz - pd / 2 - 0.01, Math.PI);
    box(pgBack, timber, 0, 0.05, 0.03, pw, 0.1, 0.09);
    gableFrame(pgBack, pw, pr, 0.6);
  }

  chimney(hall, -0.92, -3.65, 3.6, 5.75);
  chimney(hall, -2.55, -2.9, 2.6, 4.5);
  chimney(hall, 3.95, -2.9, 3.2, 4.75);
  lookout(hall, 0, -3.0, 3.6, random);
  finishSurface(hall, 'timber', mesh => [timber, oak, '#b88a56', '#6e3c22', '#5a2f1b', '#3b2a22', '#3b2619', '#3a2116', '#8a5a3a'].includes(mesh.userData.tint));
  finishSurface(hall, 'stone', mesh => [stone, stoneDark, '#d8cfbd', '#c4bbab'].includes(mesh.userData.tint));
  finishSurface(hall, 'terracotta', mesh => [brick, '#8f4a34', '#b8653f', '#753f30', '#b84a2b', '#a8432a', '#c4542d', '#9c3b25'].includes(mesh.userData.tint));
  finishSurface(hall, 'metal', mesh => [gold, '#2a2220', '#30241f'].includes(mesh.userData.tint));
}
