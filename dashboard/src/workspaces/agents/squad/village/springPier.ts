import * as T from 'three';
import { ball, beam, box, disc, group, point, shape, v } from './models.ts';
import { brush, paper } from './paint.ts';

const length = 2.55, half = 0.63, water = -0.65, coping = 0.13, floor = -0.25;
const landing = 0.21, tread = 0.15, rise = (coping - floor) / 4, start = landing + 3 * tread;
const timber = ['#8d5c3b', '#9a6842', '#86563a', '#a3714a'];
const iron = '#3f3133', brass = '#e2a345', rope = '#d6b27a', pile = '#5e3f2d', indigo = '#343465';

const staves = new T.LatheGeometry(
  [[0, 0], [0.098, 0], [0.116, 0.06], [0.124, 0.14], [0.116, 0.22], [0.098, 0.28], [0, 0.28]]
    .map(([r, h]) => new T.Vector2(r, h)),
  14,
);
const coil = new T.TorusGeometry(1, 0.17, 6, 22);
const pennant = new T.ShapeGeometry(
  new T.Shape([v(0, 1), v(0, 0), v(0.5, 0.17), v(1, 0), v(1, 1)].map((p) => new T.Vector2(p.x, p.y))),
);
let planks: T.MeshLambertMaterial | undefined;
let cloth: T.MeshLambertMaterial | undefined;

function deckPlanks() {
  if (!planks && typeof document !== 'undefined') {
    const w = 512, h = 192, count = 13, step = w / count;
    const { c, dab, random: r, finish } = paper(w, h, 47);
    c.fillStyle = '#3a2418';
    c.fillRect(0, 0, w, h);
    for (let i = 0; i < count; i++) {
      const x = i * step, tone = timber[Math.floor(r() * timber.length)]!;
      const g = c.createLinearGradient(x, 0, x + step, 0);
      g.addColorStop(0, '#d29a66');
      g.addColorStop(0.2, tone);
      g.addColorStop(0.8, tone);
      g.addColorStop(1, '#5c3b27');
      c.fillStyle = g;
      c.fillRect(x + 1.5, 0, step - 3, h);
      for (let k = 0; k < 8; k++) {
        const gx = x + 4 + r() * (step - 8);
        c.strokeStyle = k % 2 ? '#5a37233a' : '#f4c4902c';
        c.lineWidth = 1 + r() * 1.6;
        c.beginPath();
        c.moveTo(gx, 0);
        c.bezierCurveTo(gx + r() * 8 - 4, h * 0.3, gx + r() * 8 - 4, h * 0.7, gx + r() * 4 - 2, h);
        c.stroke();
      }
      if (r() < 0.55) dab('#4b2c1c', x + step * (0.3 + r() * 0.4), 20 + r() * (h - 40), 2.4, 5.5);
      c.fillStyle = '#3a2418';
      c.fillRect(x + 1.5, 24 + r() * (h - 48), step - 3, 2);
      for (const y of [9, h / 2, h - 9]) for (const s of [0.3, 0.7]) dab('#2a201d', x + step * s, y, 1.5);
      if (r() < 0.4) for (let k = 0; k < 9; k++) dab(k % 2 ? '#7d8a4566' : '#5d6a3655', x + r() * step, r() < 0.5 ? r() * 12 : h - r() * 12, 1 + r() * 3, 1 + r() * 2);
    }
    const map = finish(9);
    map.anisotropy = 8;
    planks = new T.MeshLambertMaterial({ map });
  }
  return planks ?? timber[1]!;
}

function banner() {
  if (!cloth && typeof document !== 'undefined') {
    const w = 128, h = 228;
    const { c, dab, wash, finish } = paper(w, h, 83);
    c.fillStyle = wash(['#3f4178', indigo, '#262650']);
    c.fillRect(0, 0, w, h);
    c.fillStyle = '#e9b348';
    c.fillRect(0, 0, w, 16);
    c.fillStyle = '#b97a2c';
    c.fillRect(0, 16, w, 3);
    c.strokeStyle = '#e9b348';
    c.lineWidth = 3;
    c.beginPath();
    c.moveTo(9, 26);
    c.lineTo(9, h - 12);
    c.lineTo(64, h - 42);
    c.lineTo(w - 9, h - 12);
    c.lineTo(w - 9, 26);
    c.stroke();
    c.lineCap = 'round';
    c.strokeStyle = '#d99a3a';
    c.lineWidth = 4.5;
    c.beginPath();
    c.moveTo(64, 172);
    c.bezierCurveTo(58, 140, 72, 100, 64, 46);
    c.stroke();
    for (let i = 0; i < 6; i++) {
      const y = 152 - i * 20, side = i % 2 ? 1 : -1, x = 64 + Math.sin(y * 0.06) * 3;
      for (const [color, k] of [['#b47528', 1], ['#f2c25a', 0.78]] as const)
        dab(color, x + side * 15, y - 5, 15 * k, 6 * k, side * -0.55);
      dab('#ffe7a0', x + side * 12, y - 7, 5, 1.6, side * -0.55);
    }
    dab('#f2c25a', 64, 40, 7, 10);
    dab('#ffe7a0', 62, 37, 2.5, 4);
    for (const [x, y] of [[52, 176], [76, 176], [64, 184]] as const) dab('#f2c25a', x, y, 4);
    cloth = new T.MeshLambertMaterial({ map: finish(10), side: T.DoubleSide });
  }
  return cloth ?? indigo;
}

function lantern(p: T.Group, x: number, y: number, z: number) {
  const l = group(p, x, y, z);
  l.name = 'pier-lantern';
  disc(l, iron, 0, 0.012, 0, 0.062, 0.025);
  disc(l, '!#ffd46a', 0, 0.09, 0, 0.05, 0.13);
  disc(l, '!#fff4c4', 0, 0.09, 0, 0.026, 0.09);
  for (const [a, b] of [[1, 1], [1, -1], [-1, 1], [-1, -1]] as const) box(l, iron, a * 0.042, 0.09, b * 0.042, 0.014, 0.14, 0.014);
  disc(l, brass, 0, 0.163, 0, 0.068, 0.014);
  point(l, iron, 0, 0.205, 0, 0.07, 0.075);
  ball(l, brass, 0, 0.25, 0, 0.018);
}

function barrel(p: T.Group, x: number, z: number, tone: string) {
  const b = group(p, x, floor, z);
  b.name = 'pier-barrel';
  shape(b, staves, tone, 0, 0, 0);
  for (const [y, r] of [[0.05, 0.12], [0.14, 0.128], [0.23, 0.12]] as const) disc(b, iron, 0, y, 0, r, 0.018);
  disc(b, '#6d4a32', 0, 0.282, 0, 0.096, 0.008);
}

export function springPier(parent: T.Group, seed: number) {
  const r = brush(seed);
  const tone = () => timber[Math.floor(r() * timber.length)]!;
  const pier = group(parent);
  pier.name = 'timber-pier';

  const deck = group(pier);
  deck.name = 'pier-deck';
  box(deck, deckPlanks(), (start + length) / 2, floor - 0.03, 0, length - start, 0.06, 2 * half - 0.06);
  for (const side of [-1, 1]) box(deck, '#6c4430', (landing + length) / 2, floor - 0.07, side * (half - 0.025), length - landing, 0.13, 0.05);
  box(deck, '#6c4430', length - 0.025, floor - 0.07, 0, 0.05, 0.13, 2 * half - 0.1);

  const steps = group(pier);
  steps.name = 'pier-steps';
  box(steps, '#7a4e33', landing / 2, coping + 0.02, 0, landing, 0.04, 2 * half - 0.06);
  for (let i = 0; i < 3; i++) {
    const x = landing + (i + 0.5) * tread, top = coping - (i + 1) * rise;
    box(steps, tone(), x, top - 0.025, 0, tread + 0.02, 0.05, 2 * half - 0.12);
    box(steps, '#563828', x + 0.01, (top - 0.05 + floor - 0.12) / 2, 0, tread - 0.02, top - 0.05 - floor + 0.12, 2 * half - 0.16);
  }
  const slope = Math.atan2(floor - coping, start - landing), run = Math.hypot(floor - coping, start - landing);
  for (const side of [-1, 1])
    box(steps, '#6c4430', (landing + start) / 2, (coping + floor) / 2 - 0.04, side * (half - 0.025), run + 0.06, 0.12, 0.05).rotation.z = slope;

  const piles = group(pier);
  piles.name = 'pier-piles';
  const posts = [0.72, 1.62, 2.47];
  for (const x of posts) {
    box(piles, '#4f3324', x, floor - 0.12, 0, 0.1, 0.1, 2 * half - 0.1);
    for (const side of [-1, 1]) {
      const z = side * 0.56;
      disc(piles, pile, x, (water - 0.45 + floor - 0.06) / 2, z, 0.062, floor - 0.06 - water + 0.45);
      disc(piles, '#55613b', x, water + 0.03, z, 0.066, 0.09);
      disc(piles, '#3f4a33', x, water - 0.03, z, 0.065, 0.05);
    }
  }
  for (let i = 0; i < 2; i++)
    for (const side of [-1, 1])
      beam(piles, '#57392a', v(posts[i]!, floor - 0.14, side * 0.57), v(posts[i + 1]!, water + 0.06, side * 0.57), 0.022);
  for (const side of [-1, 1]) beam(piles, '#57392a', v(2.47, floor - 0.14, side * 0.56), v(2.47, water + 0.06, -side * 0.56), 0.022);

  const rail = group(pier);
  rail.name = 'pier-rail';
  for (const [x, z, high] of [[0.72, 0.56, 0.6], [2.47, 0.56, 0.6], [2.47, -0.56, 0.6], [1.62, -0.56, 0.44]] as const) {
    disc(rail, pile, x, floor + high / 2, z, 0.06, high);
    disc(rail, '#4b3226', x, floor + high + 0.012, z, 0.068, 0.025);
    if (high > 0.5) lantern(rail, x, floor + high + 0.025, z);
    else ball(rail, '#4b3226', x, floor + high + 0.04, z, 0.045);
  }
  box(rail, '#a26b42', (0.72 + 2.47) / 2, floor + 0.42, -0.56, 2.47 - 0.72, 0.055, 0.06);
  box(rail, '#80523a', (0.72 + 2.47) / 2, floor + 0.2, -0.56, 2.47 - 0.72, 0.04, 0.04);
  disc(rail, pile, landing + 0.04, coping + 0.24, -0.56, 0.05, 0.48);
  ball(rail, '#4b3226', landing + 0.04, coping + 0.5, -0.56, 0.042);
  beam(rail, '#a26b42', v(landing + 0.04, coping + 0.42, -0.56), v(0.72, floor + 0.42, -0.56), 0.028);

  const mooring = group(pier);
  mooring.name = 'mooring-rope';
  const bollards = [1.2, 1.98];
  for (const x of bollards) {
    disc(mooring, pile, x, floor + 0.11, 0.52, 0.055, 0.22);
    disc(mooring, '#4b3226', x, floor + 0.225, 0.52, 0.064, 0.03);
    for (const [y, s] of [[0.1, 0.064], [0.135, 0.066]] as const) {
      const loop = shape(mooring, coil, rope, x, floor + y, 0.52, s, s, 0.12);
      loop.rotation.x = Math.PI / 2;
    }
  }
  const swag = [v(0.72, floor + 0.46, 0.56), v(0.96, floor + 0.22, 0.55)];
  for (const x of bollards) swag.push(v(x, floor + 0.135, 0.52), v(x + 0.25, floor + 0.05, 0.55));
  swag.push(v(2.47, floor + 0.46, 0.56));
  shape(mooring, new T.TubeGeometry(new T.CatmullRomCurve3(swag), 64, 0.013, 5), rope, 0, 0, 0);
  const cx = 2.1 + r() * 0.12, cz = 0.22 + r() * 0.06;
  for (let i = 0; i < 4; i++) {
    const s = 0.12 - i * 0.017;
    shape(mooring, coil, rope, cx, floor + 0.02 + i * 0.028, cz, s, s, 0.13).rotation.x = Math.PI / 2;
  }
  beam(mooring, rope, v(cx + 0.05, floor + 0.11, cz), v(1.98, floor + 0.1, 0.46), 0.012);

  const cargo = group(pier);
  cargo.name = 'pier-cargo';
  barrel(cargo, 0.98, -0.38, tone());
  barrel(cargo, 1.24, -0.42, tone());
  barrel(cargo, 2.22, -0.36, tone());
  const crate = box(cargo, '#b07c4c', 1.44, floor + 0.1, -0.4, 0.2, 0.2, 0.2);
  crate.rotation.y = r() * 0.4 - 0.2;
  box(cargo, '#7a4e33', 1.44, floor + 0.1, -0.4, 0.21, 0.04, 0.21).rotation.y = crate.rotation.y;

  const flag = group(pier, 0.72, floor, -0.56);
  flag.name = 'pier-banner';
  const top = 1.86;
  disc(flag, '#6b4630', 0, top / 2, 0, 0.034, top);
  point(flag, brass, 0, top + 0.07, 0, 0.04, 0.14);
  disc(flag, brass, 0, top - 0.02, 0, 0.042, 0.03);
  box(flag, '#7b522e', 0.27, top - 0.11, 0, 0.54, 0.035, 0.035);
  ball(flag, brass, 0.55, top - 0.11, 0, 0.026);
  shape(flag, pennant, banner(), 0.05, top - 0.92, 0, 0.44, 0.79, 1);
}
