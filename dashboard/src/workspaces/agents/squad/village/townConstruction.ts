import * as T from 'three';
import { archedFrame, archedPanel } from './architecturalProfiles.ts';
import { bevelBox, group } from './models.ts';
import { tiledGable } from './roofTiles.ts';
import { finishSurface } from './surfaces.ts';
import { tone } from './springJoinery.ts';

function districtWindow(parent: T.Object3D, x: number, z: number, turn = 0) {
  const window = group(parent, x, 0.45, z);
  window.name = 'district-window';
  window.rotation.y = turn;
  archedFrame(window, '#71463c', 0, -0.25, 0, 0.34, 0.5, 0.065);
  archedPanel(window, '!#ffdfa0', 0, -0.19, 0.04, 0.26, 0.38, 0.014);
  bevelBox(window, '#764c46', 0, -0.015, 0.075, 0.025, 0.37, 0.025);
  bevelBox(window, '#764c46', 0, -0.23, 0.047, 0.38, 0.045, 0.11);
}

/** One occupied level. Detail stays inside the body and roof envelope. */
export function districtStorey(parent: T.Group, ground: boolean) {
  for (const side of [-1, 1]) {
    districtWindow(parent, side * 0.6, 0, side * Math.PI / 2);
    for (const end of [-1, 1])
      bevelBox(parent, '#71463c', side * 0.56, 0.43, end * 0.56, 0.08, 0.75, 0.08);
  }
  if (ground) {
    const entry = group(parent, 0, 0, 0.6);
    entry.name = 'district-entry';
    archedFrame(entry, '#71463c', 0, 0.08, 0, 0.48, 0.65, 0.075);
    archedPanel(entry, '#596e61', 0, 0.1, 0.025, 0.36, 0.54, 0.025);
    for (const x of [-0.11, 0, 0.11])
      bevelBox(entry, '#764c46', x, 0.31, 0.058, 0.008, 0.35, 0.01);
    archedPanel(entry, '!#ffdfa0', 0, 0.49, 0.06, 0.19, 0.12, 0.008);
    bevelBox(entry, '#d6ad64', 0.12, 0.34, 0.075, 0.035, 0.035, 0.035);
  } else for (const side of [-1, 1]) districtWindow(parent, side * 0.27, 0.6);
  finishSurface(parent, 'timber');
}

/** Curved tile courses sit above the roof deck; its outer edge stays fixed. */
export function districtRoof(parent: T.Group, height: number, color: string) {
  tiledGable(parent, 1.18, 1.16, height - 0.02, 0.53,
    [color, tone(color, 0.035), tone(color, -0.025)], 0.12, false);
  const stack = group(parent, 0.34, height, -0.31);
  stack.name = 'chimney-courses';
  for (let row = 0; row < 5; row++) for (const side of [-1, 1]) {
    const tint = row % 2 ? '#9b6150' : '#804739';
    bevelBox(stack, tint, side * 0.112, 0.18 + row * 0.165, 0, 0.018, 0.145, 0.25);
    for (const half of [-1, 1])
      bevelBox(stack, tint, half * 0.056, 0.18 + row * 0.165, side * 0.126, 0.104, 0.145, 0.018);
  }
  bevelBox(stack, '#804739', 0, 0.96, 0, 0.29, 0.055, 0.31);
  finishSurface(stack, 'terracotta');
}
