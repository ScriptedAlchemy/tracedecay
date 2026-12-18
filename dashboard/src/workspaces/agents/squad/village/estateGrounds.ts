import type { Group } from 'three';
import { ball, box, group, point } from './models.ts';
import type { folderPlan } from './estateLayout.ts';
import { markTread, rectangularGround } from './walking.ts';

type Plan = ReturnType<typeof folderPlan>;

// All approaches face south. Only the buildings have foundations, leaving
// the native grass and the lane visible between the wings of an estate.
export function estateGrounds(lot: Group, plan: Plan, roof: string, trim: string, stamp: number) {
  const yard = group(lot);
  const manor = plan.podium > 0;
  const stone = '#998d79', coping = '#d8c7a6';
  const depth = plan.terraces ? 3.46 : 2.8;
  box(yard, stone, 0, 0.02, -0.06, plan.terraces ? 3.78 : 3.14, 0.16, depth);
  box(yard, coping, 0, 0.083, -0.06, plan.terraces ? 3.82 : 3.18, 0.035, depth + 0.05);
  const gateZ = manor ? 2.62 : 2.16;
  const start = 1.18, length = gateZ + 0.24 - start;
  if (manor) markTread(yard, rectangularGround(0, start + length / 2, 1.1, length, 0.1));
  for (let i = 0; i < 6; i++) {
    const run = length / 6;
    const split = (i % 2 ? 0.36 : 0.64);
    for (const side of [-1, 1]) {
      const w = side < 0 ? split : 1 - split;
      box(yard, (stamp + i + side) % 3 ? '#e5be89' : '#f9dba5',
        side * (1 - w) * 0.55, 0.046, start + run * (i + 0.5), w * 1.1 - 0.016, 0.108, run - 0.014);
    }
  }
  // Paired clipped hedges and banks of flowers leave a clear walk to the stairs.
  for (const side of [-1, 1]) {
    const bed = group(yard, side * (manor ? 1.96 : 1.72), 0, manor ? 0.8 : 0.9);
    box(bed, stone, 0, 0.06, 0, 0.67, 0.16, 1.02);
    box(bed, '#426137', 0, 0.19, 0, 0.58, 0.16, 0.95);
    for (let j = 0; j < 4; j++) {
      const z = j * 0.24 - 0.36;
      ball(bed, j % 2 ? '#789e42' : '#568241', 0, 0.29, z, 0.29, 0.21, 0.22);
      ball(bed, (stamp + j) % 3 ? '#ffae53' : '#fff0b2', 0.08 * side, 0.48, z, 0.076);
    }
    if (!manor) continue;
    const pier = group(yard, 0.79 * side, 0, gateZ);
    box(pier, stone, 0, 0.48, 0, 0.43, 0.96, 0.48);
    for (const y of [0.14, 0.86]) box(pier, coping, 0, y, 0, 0.55, 0.13, 0.56);
    box(pier, trim, 0, 0.51, 0.25, 0.23, 0.39, 0.05);
    box(pier, '!#ffdd82', 0, 0.51, 0.28, 0.14, 0.28, 0.02);
    box(pier, coping, 0, 1.01, 0, 0.57, 0.13, 0.58);
    box(pier, trim, 0, 1.16, 0, 0.18, 0.22, 0.18);
    box(pier, '!#ffe4a1', 0, 1.16, 0, 0.13, 0.17, 0.19);
    point(pier, roof, 0, 1.33, 0, 0.19, 0.13);
    ball(pier, '#cda258', 0, 1.41, 0, 0.035);
    const reach = 1.12, splay = 0.1;
    const wall = group(yard, side * (0.92 + reach / 2 * Math.cos(splay)), 0, gateZ + 0.06 - reach / 2 * Math.sin(splay));
    wall.name = 'gate-wall';
    wall.rotation.y = side * splay;
    box(wall, stone, 0, 0.18, 0, reach - 0.05, 0.42, 0.18);
    box(wall, coping, 0, 0.42, 0, reach, 0.11, 0.25);
    for (let j = -2; j <= 2; j++)
      box(wall, trim, j * 0.25, 0.56, 0, 0.081, 0.22, 0.085);
  }
  // Keep the centre open to the sky. The paired lantern piers mark arrival
  // without a low lintel intersecting an eye-height camera or hiding the lane.
}
