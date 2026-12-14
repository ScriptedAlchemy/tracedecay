import * as T from 'three';
import { ball, beam, box, disc, group, point, shape, v } from './models.ts';
import { post } from './town.ts';
import { brush } from './paint.ts';
import { ledgerShelf, stations, type Activity, type Outcome, type Outcomes, type RecordedActivity } from './activity.ts';
import { finishSurface } from './surfaces.ts';

const wood = '#83432f',
  brass = '#fab545',
  dark = '#4d3240';
export const seal = { delivered: '#f6f1d8', setback: '!#d34231' } as const;
const sealBar = new T.BoxGeometry();

function workbench(parent: T.Group, width: number, depth: number, top: number) {
  const legX = width / 2 - 0.18, legZ = depth / 2 - 0.1;
  for (const side of [-1, 1]) {
    for (const end of [-1, 1]) {
      box(parent, wood, side * legX, 0.32, end * legZ, 0.105, 0.64, 0.105);
      ball(parent, '#5b3b2c', side * (legX + 0.054), 0.47, end * legZ, 0.009);
    }
    box(parent, '#a56a40', side * legX, 0.2, 0, 0.068, 0.09, legZ * 2 + 0.07);
  }
  box(parent, wood, 0, 0.22, 0, legX * 2, 0.075, 0.074);
  box(parent, '#d58346', 0, top, 0, width, 0.13, depth);
  for (const side of [-1, 1]) {
    box(parent, '#8f5d39', 0, top + 0.066, side * depth / 6, width - 0.02, 0.003, 0.008);
    for (const end of [-1, 1]) disc(parent, '#704632', side * legX, top + 0.068, end * legZ, 0.012, 0.004);
  }
}

function finishWorkbench(root: T.Group) {
  finishSurface(root, 'timber', part => [wood, '#d58346', '#a56a40', '#8f5d39', '#704632'].includes(part.userData.tint));
  finishSurface(root, 'metal', part => part.userData.tint === brass);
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
      const p = x + side * r() * 0.43;
      const z = 5.34 + r() * 0.58;
      ball(parent, '#488047', p, y * 0.48, z, 0.126, y, 0.126);
      ball(parent, ['#ffb51b', '#ff8495', '#fff6b8'][seed % 3]!, p, y + 0.12, z, 0.097);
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
    box(book, ['#278181', '#ca4554', '#64425d', '#ef9d21'][i]!, 0, h / 2, 0, 0.191, h, 0.48);
    box(book, '#ffdea2', 0, h - 0.106, 0.248, 0.16, 0.047, 0.028);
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

function workshopProp(shelf: T.Group, r: ReturnType<typeof brush>, activity: Activity, direction: number) {
  if (activity === 'command') {
    const console_ = group(shelf, -0.5, 1.2, 0.1);
    console_.name = 'terminal';
    box(console_, dark, 0, 0, 0, 0.8, 0.5, 0.12);
    box(console_, '#4ba99a', 0, 0.02, 0.065, 0.66, 0.36, 0.03);
    for (let i = 0; i < 3; i++)
      box(console_, '!#fff0b3', -0.2, 0.1 - i * 0.1, 0.085, 0.3 - i * 0.07, 0.035, 0.02);
    return;
  }
  if (activity === 'file_search') {
    const lens = group(shelf, -0.64, 1.39, 0.25);
    lens.name = 'magnifier';
    lens.rotation.z = -0.5;
    ball(lens, brass, 0, 0, 0, 0.39, 0.39, 0.082);
    ball(lens, '#95e4e0', 0, 0, 0.044, 0.31, 0.31, 0.08);
    box(lens, wood, 0, -0.52, 0, 0.109, 0.49, 0.12);
  } else if (activity === 'web_search') {
    const scope = group(shelf, -0.56, 1.42, 0);
    scope.name = 'telescope';
    for (const side of [-1, 1]) beam(scope, wood, v(0, 0, 0), v(0.39 * side, -0.72, 0), 0.05);
    const barrel = group(scope);
    barrel.name = 'barrel';
    barrel.rotation.z = direction * 0.86;
    disc(barrel, '#214d64', 0, 0, 0, 0.176, 1.52);
    disc(barrel, brass, 0, 0.51, 0, 0.247, 0.48);
    disc(barrel, '!#95e3e8', 0, 0.77, 0, 0.209, 0.061);
  } else if (activity === 'test') {
    for (let i = 0; i < 3; i++) {
      const x = -0.77 + i * 0.22;
      disc(shelf, '#fcde94', x, 1.02, 0, 0.1, 0.53);
      ball(shelf, ['#5995ce', '#f38345', '#8a50a5'][i]!, x, 0.92, 0.05, 0.15);
      for (let j = 0; j < 2; j++) ball(shelf, '!#fff0b3', x, 1.39 + r() * 0.38, 0.03, 0.054);
    }
  } else if (activity === 'subagent' || activity === 'message') {
    post(shelf, -0.65, 0, 1.67);
    box(shelf, '#bd4637', -0.65, 1.15, 0, 0.8, 0.59, 0.61);
    box(shelf, '#ffe0ac', -0.65, 1.15, 0.32, 0.48, 0.254, 0.025);
    ball(shelf, '#812b35', -0.65, 1.15, 0.35, 0.064);
  } else if (activity === 'file_change' || activity === 'work') {
    const page = group(shelf, -0.48, 1.09, 0.21);
    page.name = 'page';
    page.rotation.x = -0.42;
    box(page, '#fff1c2', 0, 0, 0, 0.69, 0.74, 0.07);
    for (let i = 0; i < 4; i++)
      box(page, dark, -0.04, 0.2 - 0.13 * i, 0.04, 0.42 - (i % 2) * 0.11, 0.042, 0.031);
    const pen = group(page, 0.24, 0, 0.13);
    pen.name = 'pen';
    pen.rotation.z = -0.47;
    disc(pen, brass, 0, 0, 0, 0.041, 0.83);
    point(pen, dark, 0, -0.49, 0, 0.042, 0.16).rotation.z = Math.PI;
    for (let i = 0; i < 5; i++)
      for (const side of [-1, 1])
        ball(pen, side < 0 ? '#ad7b58' : '#d9ba87', side * 0.037, 0.31 + i * 0.055, 0,
          0.035, 0.089 - i * 0.007, 0.012).rotation.z = -side * 0.47;
    disc(shelf, '#73534b', -0.94, 0.853, -0.075, 0.076, 0.134);
    disc(shelf, dark, -0.94, 0.925, -0.075, 0.052, 0.012);
  }
}
