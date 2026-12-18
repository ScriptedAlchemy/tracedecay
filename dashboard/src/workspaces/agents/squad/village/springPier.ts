import * as T from 'three';
import { landing as apron, quay, river } from './springRoutes.ts';
import { ball, beam, box, disc, group, point, shape, v, walkableLayer } from './models.ts';
import { brush, paper } from './paint.ts';
import { cagedLantern, clothFlag, stavedBarrel } from './craftedProps.ts';
import { finishSurface } from './surfaces.ts';

const length = 2.55, half = 0.63, water = -0.65, coping = 0.13, floor = -0.25;
const landing = 0.25, tread = 0.15, overlap = 0.01, rise = (coping - floor) / 4, start = landing + 3 * tread;
// The timber steps run straight out from the sloping quay. Each foot can
// meet the stone cap at a different distance along the approach.
const capHalfWidth = quay.capWidth / 2 * Math.hypot(1, quay.slope);
export function pierHeight(x: number, z: number) {
  if (x < 0) return x + z * quay.slope < -capHalfWidth ? 0 : quay.capY + quay.capHeight / 2;
  if (x < landing) return coping + 0.04;
  if (x >= start + overlap) return floor;
  return coping - (1 + Math.max(0, Math.floor((x - landing - overlap) / tread))) * rise;
}

const timber = ['#8d5c3b', '#9a6842', '#86563a', '#a3714a'];
const iron = '#3f3133', brass = '#e2a345', rope = '#d6b27a', pile = '#5e3f2d', indigo = '#343465';

const coil = new T.TorusGeometry(1, 0.17, 6, 22);
coil.userData.shared = true;
let cloth: T.MeshStandardMaterial | undefined;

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
    cloth = new T.MeshStandardMaterial({ map: finish(10), side: T.DoubleSide, roughness: 0.86 });
    cloth.userData.shared = true;
  }
  return cloth ?? indigo;
}

function lantern(p: T.Group, x: number, y: number, z: number) {
  const l = group(p, x, y, z);
  l.name = 'pier-lantern';
  cagedLantern(l, 0.21, true, iron);
}

function barrel(p: T.Group, x: number, z: number, tone: string) {
  const b = group(p, x, floor, z);
  b.name = 'pier-barrel';
  stavedBarrel(b, tone, 0.25, 0.28);
}

export function springPier(parent: T.Group, seed: number) {
  const r = brush(seed);
  const tone = () => timber[Math.floor(r() * timber.length)]!;
  const pier = group(parent);
  pier.name = 'timber-pier';

  const deck = group(pier);
  deck.name = 'pier-deck';
  box(deck, '#3a2418', (start + length) / 2, floor - 0.045, 0, length - start, 0.04, 2 * half - 0.06).layers.enable(walkableLayer);
  const spacing = (length - start) / 13;
  for (let plank = 0; plank < 13; plank++) {
    const x = start + (plank + 0.5) * spacing;
    box(deck, tone(), x, floor - 0.03, 0, spacing - 0.004, 0.06, 2 * half - 0.06).layers.enable(walkableLayer);
    for (const side of [-1, 1]) {
      for (const offset of [-0.033, 0.033]) disc(deck, iron, x + offset, floor + 0.001, side * 0.5, 0.006, 0.002);
    }
  }
  for (const side of [-1, 1]) box(deck, '#6c4430', (landing + length) / 2, floor - 0.07, side * (half - 0.025), length - landing, 0.13, 0.05);
  box(deck, '#6c4430', length - 0.025, floor - 0.07, 0, 0.05, 0.13, 2 * half - 0.1);

  const steps = group(pier);
  steps.name = 'pier-steps';
  box(steps, '#7a4e33', landing / 2, coping + 0.02, 0, landing, 0.04, 2 * half - 0.06).layers.enable(walkableLayer);
  for (let i = 0; i < 3; i++) {
    const x = landing + (i + 0.5) * tread, top = coping - (i + 1) * rise;
    box(steps, tone(), x, top - 0.025, 0, tread + 2 * overlap, 0.05, 2 * half - 0.12).layers.enable(walkableLayer);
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
  // Lead the line over the seaward face of each upper wrap.
  for (const x of bollards) swag.push(v(x, floor + 0.135, 0.6), v(x + 0.25, floor + 0.05, 0.55));
  swag.push(v(2.47, floor + 0.46, 0.56));
  shape(mooring, new T.TubeGeometry(new T.CatmullRomCurve3(swag), 64, 0.013, 5), rope, 0, 0, 0);
  const cx = 2.34 + r() * 0.04, cz = 0.26 + r() * 0.04;
  for (let i = 0; i < 4; i++) {
    const s = 0.12 - i * 0.017;
    shape(mooring, coil, rope, cx, floor + 0.02 + i * 0.028, cz, s, s, 0.13).rotation.x = Math.PI / 2;
  }
  const bend = v(cx - 0.06, floor + 0.02, 0.44);
  beam(mooring, rope, v(cx + 0.05, floor + 0.11, cz), bend, 0.012);
  beam(mooring, rope, bend, v(1.98, floor + 0.1, 0.46), 0.012);

  const cargo = group(pier);
  cargo.name = 'pier-cargo';
  barrel(cargo, 0.92, -0.38, tone());
  barrel(cargo, 1.18, -0.4, tone());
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
  clothFlag(flag, banner(), 0.27, top - 0.525, 0, 0.44, 0.79);
  finishSurface(deck, 'timber', mesh => mesh.userData.tint !== iron);
  finishSurface(steps, 'timber');
  finishSurface(piles, 'timber');
  finishSurface(rail, 'timber', mesh => [pile, '#4b3226', '#a26b42', '#80523a'].includes(mesh.userData.tint));
  finishSurface(mooring, 'fabric', mesh => mesh.userData.tint === rope);
}

// The loading dock turns the south quay back toward the boats. Its public
// aisle meets the cobbles at grade, with the sling and cargo on the far side.
export function loadingDock(parent: T.Group, seed: number) {
  const r = brush(seed ^ 0x91af);
  const { edge, center, half } = apron;
  const width = river.right - edge;
  const dock = group(parent, edge, 0, center);
  dock.name = 'loading-dock';
  const wood = group(dock);
  const pitch = 2 * half / 24;
  // The backing reaches the walking plane between the planks.
  box(wood, '#543420', width / 2, -0.064, 0, width, 0.12, 2 * half).layers.enable(walkableLayer);
  for (let i = 0; i < 24; i++) {
    const z = -half + (i + 0.5) * pitch;
    box(wood, timber[Math.floor(r() * timber.length)]!, width / 2, -0.035, z, width, 0.07, pitch - 0.004)
      .layers.enable(walkableLayer);
    for (const x of [0.29, width - 0.29]) disc(dock, iron, x, 0.001, z, 0.012, 0.002);
  }
  for (const x of [0.11, width - 0.11]) {
    box(wood, pile, x, -0.16, 0, 0.15, 0.17, 2 * half);
    for (let i = 0; i <= 4; i++) {
      const z = (half - 0.14) * (i / 2 - 1);
      if (x > 1 && i === 2) continue;
      disc(wood, pile, x, -0.38, z, 0.093, 1.72);
      disc(dock, brass, x, 0.46, z, 0.107, 0.044);
      for (const y of [0.32, 0.36, 0.4]) disc(dock, rope, x, y, z, 0.104, 0.041);
      if (i === 0 || i === 4) lantern(dock, x, 0.482, z);
      if (x < 1 && i) {
        const prev = z - (half - 0.14) / 2;
        const knot = v(x, 0.21, (prev + z) / 2);
        beam(dock, rope, v(x, 0.36, prev), knot, 0.018);
        beam(dock, rope, knot, v(x, 0.36, z), 0.018);
      }
    }
  }
  const derrick = group(wood, 1.56, 0, 1.64);
  const tip = v(-1.98, 2.12, 0);
  box(derrick, pile, 0, 1.25, 0, 0.18, 2.5, 0.18);
  for (const z of [-0.065, 0.065]) {
    beam(derrick, '#875032', v(0, 0.86, z), v(tip.x, tip.y, z), 0.074);
    beam(derrick, '#aa7047', v(0, 0.24, z), v(-0.96, 1.47, z), 0.056);
  }
  for (const y of [0.16, 0.85, 2.4]) box(dock, iron, 1.56, y, 1.64, 0.21, 0.08, 0.21);
  const tackle = group(dock, 1.56, 0, 1.64);
  beam(tackle, rope, v(0, 2.41, 0), tip, 0.025);
  beam(tackle, rope, tip, v(tip.x, 1.06, 0), 0.021);
  for (const y of [1.06, tip.y])
    disc(tackle, brass, tip.x, y, 0, 0.105, 0.09).rotation.x = Math.PI / 2;
  shape(tackle, coil, iron, tip.x, 0.91, 0, 0.09);
  point(tackle, brass, 0, 2.61, 0, 0.09, 0.22);
  box(wood, pile, 1.9, 2.31, 1.64, 0.74, 0.042, 0.043);
  clothFlag(tackle, banner(), 0.38, 1.8, 0, 0.54, 0.99);
  for (const [x, z] of [[0.53, 1.62], [0.95, 1.77], [1.77, -1.75]] as const)
    stavedBarrel(group(dock, x, 0, z), '#a05b36', 0.39, 0.51);
  finishSurface(wood, 'timber');
}
