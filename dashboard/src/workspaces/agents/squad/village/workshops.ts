import * as T from 'three';
import { ball, beam, bevelBox, box, disc, group, point, shape, v } from './models.ts';
import { post } from './town.ts';
import { brush } from './paint.ts';
import { ledgerShelf, stations, type Activity, type Outcome, type Outcomes, type RecordedActivity } from './activity.ts';
import { finishSurface } from './surfaces.ts';
import { boundBook, clearGlass, curledSheet, ironRing, leafBlade, petalBlade, turned } from './craftedProps.ts';
import { archedPanel, archedFrame } from './architecturalProfiles.ts';

const wood = '#83432f',
  brass = '#fab545',
  dark = '#4d3240';
export const seal = { delivered: '#f6f1d8', setback: '!#d34231' } as const;
const sealBar = new T.BoxGeometry();

export function workbench(parent: T.Group, width: number, depth: number, top: number) {
  const legX = width / 2 - 0.18, legZ = depth / 2 - 0.1;
  for (const side of [-1, 1]) {
    for (const end of [-1, 1]) {
      box(parent, wood, side * legX, 0.32, end * legZ, 0.105, 0.64, 0.105);
      ball(parent, '#5b3b2c', side * (legX + 0.054), 0.47, end * legZ, 0.009);
    }
    box(parent, '#a56a40', side * legX, 0.2, 0, 0.068, 0.09, legZ * 2 + 0.07);
  }
  box(parent, wood, 0, 0.22, 0, legX * 2, 0.075, 0.074);
  for (let plank = 0; plank < 4; plank++)
    box(parent, ['#d58346', '#c78a50', '#bc7544', '#d49a60'][plank]!, 0, top, (plank - 1.5) * depth / 4,
      width, 0.13, depth / 4 - 0.008);
  for (const side of [-1, 1]) {
    box(parent, '#a56a40', side * (width / 2 - 0.055), top, 0, 0.085, 0.145, depth + 0.008);
    beam(parent, wood, v(side * legX, 0.29, -legZ), v(side * legX, 0.55, legZ), 0.035);
    for (const end of [-1, 1]) disc(parent, '#704632', side * legX, top + 0.068, end * legZ, 0.012, 0.004);
  }
}

export function finishWorkbench(root: T.Group) {
  finishSurface(root, 'timber', part => [wood, '#d58346', '#c78a50', '#bc7544', '#d49a60', '#a56a40', '#8f5d39', '#704632'].includes(part.userData.tint));
  finishSurface(root, 'metal', part => part.userData.tint === brass);
}

// A short apron follows this resident's own threshold. Keep workstations
// accessible and don't paint roads to unrelated or unoccupied plots.
export function doorstep(parent: T.Group, seed: number, angle: number) {
  const random = brush(seed);
  const paving = group(parent);
  paving.rotation.y = angle;
  const tints = ['#debda3', '#e5c4a5', '#cfb5a6', '#eed2b6', '#c5a497'];
  for (let row = 0; row < 10; row++) {
    const width = row < 3 ? 8 : row === 9 ? 4 : 6;
    for (let i = 0; i < width; i++) {
      const x = (i - (width - 1) / 2 + (row % 2) * .35) * .46;
      bevelBox(paving, tints[Math.floor(random() * tints.length)]!, x, -.021, 1.28 + row * .326,
        .45, .062 + random() * .013, .317).rotation.y = (random() - .5) * .045;
    }
  }
}

export function yard(
  parent: T.Group,
  seed: number,
  activity: Activity,
  files: readonly string[],
  direction: number,
  recorded?: readonly RecordedActivity[],
  outcomes: Outcomes = {},
) {
  const r = brush(seed);
  const side = direction;
  for (let j = 0; j < 4; j++) {
    const x = side * (2.06 + 0.54 * j);
    box(parent, wood, x, 0.32, 5.14, 0.11, 0.64, 0.1);
    if (j !== 3) box(parent, '#bf7548', x + side * 0.27, 0.41, 5.14, 0.56, 0.09, 0.11);
    for (let k = 0; k < 5; k++) {
      const y = 0.13 + r() * 0.24;
      // Leave the outer lane clear of the final cluster's leaves and petals.
      const p = x + side * r() * (j === 3 ? 0.22 : 0.43);
      const z = 5.34 + r() * 0.58;
      const sprig = leafBlade(parent, '#488047', p, y * 0.48, z, 0.09, y, 0.13);
      sprig.rotation.y = r() * Math.PI;
      for (let petal = 0; petal < 5; petal++) {
        const angle = petal * Math.PI * 2 / 5;
        petalBlade(parent, ['#ffb51b', '#ff8495', '#fff6b8'][seed % 3]!,
          p + Math.sin(angle) * 0.046, y + 0.12 + Math.cos(angle) * 0.046, z, 0.041, 0.061, 0.055).rotation.z = -angle;
      }
    }
  }
  if (activity === 'settled') {
    const moon = group(parent, side * 1.05, 3.41, 1.86);
    moon.name = 'moon';
    for (let i = 0; i < 11; i++) {
      const a = 0.41 * Math.PI + i * 0.37;
      ball(moon, '!#fff0a4', 0.32 * Math.cos(a), 0.32 * Math.sin(a), 0, 0.058 + Math.sin(i * 0.314) * 0.093);
    }
    return;
  }
  // A little bound volume stands for a distinct changed file. Additional files stay in the ledger.
  const shelf = group(parent, side * ledgerShelf.x, 0, ledgerShelf.z);
  shelf.name = 'shelf';
  workbench(shelf, ledgerShelf.width, ledgerShelf.depth, 0.69);
  for (const [i, path] of files.slice(0, 4).entries()) {
    const book = group(shelf, 0.54 - 0.21 * i, 0.76, 0);
    book.name = 'book';
    const h = 0.42 + (path.length % 5) * 0.065;
    const volume = boundBook(book, ['#278181', '#ca4554', '#64425d', '#ef9d21'][i]!, 0.48, h, 0.175);
    volume.position.y = h / 2;
    volume.rotation.y = Math.PI / 2;
  }
  if (!recorded) {
    workshopProp(shelf, r, activity, direction);
    finishWorkbench(shelf);
    return;
  }
  finishWorkbench(shelf);
  for (const task of recorded) {
    const { x, z } = stations[task];
    const station = group(parent, side * x, 0, z);
    station.name = task;
    workbench(station, 1.08, 0.74, 0.69);
    outcomeMark(station, outcomes[task]);
    if (task === 'command') {
      box(station, dark, 0, 0.81, 0.14, 0.8, 0.12, 0.51);
      box(station, wood, 0, 1.16, -0.15, 0.76, 0.62, 0.13).rotation.x = -0.13;
      box(station, '#4ba99a', 0, 1.16, -0.068, 0.59, 0.44, 0.06).rotation.x = -0.13;
      for (let i = 0; i < 3; i++) box(station, '!#fff0b3', -0.11, 1.28 - i * 0.1, -0.03, 0.3 - i * 0.07, 0.035, 0.02);
      for (let row = 0; row < 3; row++) for (let key = 0; key < 7; key++)
        box(station, '#ead2a5', (key - 3) * 0.085, 0.885, 0.05 + row * 0.08, 0.064, 0.025, 0.054);
      for (const side of [-1, 1]) {
        box(station, brass, side * 0.346, 1.16, -0.041, 0.021, 0.5, 0.025);
        disc(station, brass, side * 0.31, 0.89, -0.1, 0.035, 0.055);
      }
    } else {
      workshopProp(group(station, 0.57, 0, 0), r, task, direction);
    }
    finishWorkbench(station);
  }
}

function outcomeMark(station: T.Group, outcome: Outcome | undefined) {
  if (!outcome) return;
  const mark = group(station, 0.38, 0.83, 0.27);
  mark.name = outcome;
  if (outcome === 'completed') {
    disc(mark, seal.delivered, 0, 0, 0, 0.085, 0.03);
    return;
  }
  for (const d of [-1, 1]) shape(mark, sealBar, seal.setback, 0, 0, 0, 0.19, 0.042, 0.03).rotation.z = d * 0.785;
}

export function workshopProp(shelf: T.Group, r: ReturnType<typeof brush>, activity: Activity, direction: number) {
  if (activity === 'command') {
    const console_ = group(shelf, -0.5, 1.2, 0.1);
    console_.name = 'terminal';
    box(console_, dark, 0, 0, 0, 0.8, 0.5, 0.12);
    box(console_, '#4ba99a', 0, 0.02, 0.065, 0.66, 0.36, 0.03);
    for (const x of [-0.36, 0.36]) for (const y of [-0.21, 0.21])
      ball(console_, brass, x, y, 0.073, 0.018);
    box(console_, wood, 0, -0.23, 0.18, 0.8, 0.07, 0.29);
    for (let i = 0; i < 8; i++) box(console_, '#ead2a5', -0.28 + i * 0.08, -0.18, 0.19, 0.054, 0.03, 0.072);
    for (let i = 0; i < 3; i++)
      box(console_, '!#fff0b3', -0.2, 0.1 - i * 0.1, 0.085, 0.3 - i * 0.07, 0.035, 0.02);
    return;
  }
  if (activity === 'file_search') {
    const lens = group(shelf, -0.64, 1.39, 0.25);
    lens.name = 'magnifier';
    lens.rotation.z = -0.5;
    ironRing(lens, brass, 0, 0, 0, 0.345);
    ironRing(lens, '#8d603a', 0, 0, -0.025, 0.37);
    ball(lens, '#95e4e0', 0, 0, 0, 0.31, 0.31, 0.045);
    beam(lens, '#e5fbeb', v(-0.19, 0.15, 0.046), v(-0.08, 0.23, 0.046), 0.012);
    box(lens, wood, 0, -0.52, 0, 0.109, 0.49, 0.12);
    for (const y of [-0.39, -0.63]) disc(lens, brass, 0, y, 0, 0.074, 0.045);
  } else if (activity === 'web_search') {
    const scope = group(shelf, -0.56, 1.42, 0);
    scope.name = 'telescope';
    for (let i = 0; i < 3; i++) {
      const angle = i * Math.PI * 2 / 3;
      beam(scope, wood, v(0, -0.04, 0), v(0.39 * Math.sin(angle), -0.72, 0.39 * Math.cos(angle)), 0.05);
    }
    disc(scope, brass, 0, -0.04, 0, 0.13, 0.11);
    const barrel = group(scope);
    barrel.name = 'barrel';
    barrel.rotation.z = direction * 0.86;
    disc(barrel, '#214d64', 0, 0, 0, 0.176, 1.52);
    disc(barrel, brass, 0, 0.51, 0, 0.247, 0.48);
    disc(barrel, '!#95e3e8', 0, 0.77, 0, 0.209, 0.061);
    for (const y of [-0.66, -0.37, 0.21, 0.49, 0.75]) disc(barrel, brass, 0, y, 0, y > 0.2 ? 0.255 : 0.187, 0.045);
    box(barrel, wood, 0, -0.44, 0.168, 0.09, 0.37, 0.025);
  } else if (activity === 'test') {
    for (let i = 0; i < 3; i++) {
      const x = -0.77 + i * 0.22;
      const flask = group(shelf, x, 0.77, 0);
      turned(flask, clearGlass, [[0, 0], [0.105, 0], [0.145, 0.04], [0.15, 0.17], [0.12, 0.24], [0.048, 0.32], [0.048, 0.47], [0.064, 0.47], [0.064, 0.51], [0.038, 0.51], [0.038, 0.33]], 18);
      turned(flask, ['#5995ce', '#f38345', '#8a50a5'][i]!, [[0, 0.02], [0.1, 0.02], [0.136, 0.06], [0.14, 0.16], [0.13, 0.2], [0, 0.2]], 18);
      disc(flask, '#a27544', 0, 0.515, 0, 0.047, 0.04);
      box(flask, '#ffedbc', 0, 0.14, 0.145, 0.12, 0.09, 0.008);
      box(flask, dark, 0, 0.14, 0.151, 0.07, 0.012, 0.005);
      for (let j = 0; j < 2; j++) ball(shelf, '!#fff0b3', x, 1.39 + r() * 0.38, 0.03, 0.054);
    }
  } else if (activity === 'subagent' || activity === 'message') {
    post(shelf, -0.65, 0, 1.67);
    box(shelf, '#bd4637', -0.65, 1.15, 0, 0.8, 0.59, 0.61);
    archedPanel(shelf, '#bd4637', -0.65, 1.06, -0.315, 0.8, 0.55, 0.62);
    archedFrame(shelf, brass, -0.65, 1.07, 0.305, 0.78, 0.52, 0.025);
    box(shelf, '#ffe0ac', -0.65, 1.15, 0.32, 0.48, 0.254, 0.025);
    ball(shelf, '#812b35', -0.65, 1.15, 0.35, 0.064);
    box(shelf, dark, -0.65, 1.38, 0.34, 0.43, 0.035, 0.018);
    for (const side of [-1, 1]) ironRing(shelf, brass, -0.65 + side * 0.3, 1.12, 0.34, 0.034, 0.05);
  } else if (activity === 'file_change' || activity === 'work') {
    const page = group(shelf, -0.48, 1.09, 0.21);
    page.name = 'page';
    page.rotation.x = -0.42;
    box(page, wood, 0, 0, -0.035, 0.73, 0.79, 0.045);
    curledSheet(page, '#fff1c2', 0, 0, 0, 0.69, 0.74);
    box(page, brass, 0, 0.35, 0.036, 0.16, 0.065, 0.03);
    for (let i = 0; i < 4; i++)
      box(page, dark, -0.04, 0.2 - 0.13 * i, 0.04, 0.42 - (i % 2) * 0.11, 0.042, 0.031);
    const pen = group(page, 0.24, 0, 0.13);
    pen.name = 'pen';
    pen.rotation.z = -0.47;
    disc(pen, brass, 0, 0, 0, 0.041, 0.83);
    point(pen, dark, 0, -0.49, 0, 0.042, 0.16).rotation.z = Math.PI;
    leafBlade(pen, '#eadbc0', 0, 0.39, 0, 0.095, 0.25, 0.06).rotation.z = -0.2;
    for (let i = 0; i < 5; i++) for (const side of [-1, 1])
      beam(pen, '#ad7b58', v(0, 0.22 + i * 0.07, 0.025), v(side * 0.063, 0.3 + i * 0.06, 0.028), 0.005);
    disc(shelf, '#73534b', -0.94, 0.853, -0.075, 0.076, 0.134);
    disc(shelf, dark, -0.94, 0.925, -0.075, 0.052, 0.012);
  }
}
