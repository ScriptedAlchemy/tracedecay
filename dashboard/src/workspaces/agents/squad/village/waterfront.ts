import type * as T from 'three';
import { bevelBox, box, group, point } from './models.ts';
import { finishSurface, surface } from './surfaces.ts';

export function bridgePost(bridge: T.Group, x: number, y: number, z: number, end: boolean) {
  const detail = group(bridge);
  detail.name = 'bridge-post-fittings';
  bevelBox(detail, '#505a55', x, y + 0.009, z, 0.011, 0.004, 0.011);
  bevelBox(detail, '#58635b', x, y + 0.032, z, 0.012, 0.003, 0.011);
  if (end) {
    const side = Math.sign(z), rail = Math.abs(z);
    box(detail, '#65503d', x, y + 0.04, side * (rail + 0.006), 0.013, 0.005, 0.024);
    box(detail, '!#ffe4a0', x, y + 0.047, side * (rail + 0.012), 0.011, 0.011, 0.011);
    point(detail, '#405a58', x, y + 0.057, side * (rail + 0.012), 0.012, 0.012);
    for (const offset of [-0.0045, 0.0045])
      box(detail, '#69523a', x + offset, y + 0.047, side * (rail + 0.018), 0.001, 0.011, 0.001);
  } else {
    bevelBox(detail, '#737e72', x, 0.008, z, 0.022, 0.026, 0.022);
    bevelBox(detail, '#b9ae91', x, 0.021, z, 0.024, 0.004, 0.024);
  }
  finishSurface(detail, 'metal');
}

type Bay = { x: number; y: number; run: number; rise: number };

export function bridgeBay(bridge: T.Group, { x, y, run, rise }: Bay, i: number, sections: number, rail: number) {
  const slope = rise / run;
  if (i > 0) {
    box(bridge, '#633c2a', x, y - 0.02, 0, 0.02, 0.014, rail * 2 + 0.032);
    for (const side of [-1, 1]) box(bridge, '#cd9353', x, y - 0.02,
      side * (rail + 0.016), 0.011, 0.008, 0.003);
  }
  for (const z of [-rail, rail]) {
    bevelBox(bridge, '#b38e60', x + run / 2, y + rise / 2 + 0.03, z,
      Math.hypot(run, rise), 0.002, 0.007).rotation.z = Math.atan(slope);
  }
  const ends = [[x, y, 1, i === 0], [x + run, y + rise, -1, i + 1 === sections]] as const;
  for (const [at, level, sign, end] of ends) {
    const brace = (reach: number, bottom: number, top: number, width: number) => {
      const dx = sign * Math.min(run * 0.39, reach);
      const dy = top - bottom + dx * slope;
      for (const z of [-rail, rail]) {
        box(bridge, '#965336', at + dx / 2, level + bottom + dy / 2, z,
          Math.hypot(dx, dy), width, width * 0.8).rotation.z = Math.atan2(dy, dx);
      }
    };
    brace(0.024, 0.009, 0.026, 0.005);
    if (end) {
      const wall = group(bridge, at, 0, 0);
      if (sign < 0) wall.rotation.y = Math.PI;
      abutment(wall, level, Math.min(0.084, run * 0.76), sign * slope, rail);
    } else {
      brace(0.054, -0.063, -0.012, 0.012);
    }
  }
}

function abutment(wall: T.Group, level: number, depth: number, slope: number, rail: number) {
  const seat = level + Math.min(0, slope * depth) - 0.022;
  const bearing = depth * 0.73;
  const timber = level + bearing * slope - seat - 0.014;
  box(wall, '#734227', bearing, seat + timber / 2, 0, 0.018, timber, rail * 2 + 0.034)
    .material = surface('timber');
  const footing = -0.005;
  const course = (seat - 0.01 - footing) / 4;
  for (let row = 0; row < 4; row++) {
    const width = rail * 2 + (row % 2 ? 0.06 : 0.069);
    const length = depth * (1 - row * 0.04);
    const split = length * (row % 2 ? 0.64 : 0.38);
    const h = footing + course * (row + 0.5);
    for (let column = 0; column < 4; column++) {
      const from = Math.max(-0.5, (column - (row % 2 ? 0.5 : 0)) / 3 - 0.5);
      const to = Math.min(0.5, (column + 1 - (row % 2 ? 0.5 : 0)) / 3 - 0.5);
      if (to <= from) continue;
      const z = width * (from + to) / 2, stoneWidth = width * (to - from) - 0.0006;
      bevelBox(wall, row ? column % 2 ? '#a7a28b' : '#b6b09a' : '#637566',
        split / 2, h, z, split - 0.0006, course - 0.0007, stoneWidth);
      bevelBox(wall, row ? '#bcb49c' : '#7a8c7c', (split + length) / 2, h, z,
        length - split - 0.0006, course - 0.0007, stoneWidth);
    }
  }
  const width = rail * 2 + 0.083;
  for (let column = 0; column < 5; column++)
    bevelBox(wall, column % 2 ? '#beb69d' : '#cac1a7', depth / 2, seat - 0.005,
      width * ((column + 0.5) / 5 - 0.5), depth, 0.009, width / 5 - 0.0005);
  finishSurface(wall, 'stone', part => part.material === surface('plaster'));
}

export function rockShelves(root: T.Group, center: T.Vector3, outline: readonly T.Vector3[]) {
  const shore = group(root);
  shore.name = 'weathered-shore-rocks';
  for (let i = 0; i < outline.length; i += 3) {
    const p = outline[i]!, q = outline[(i + 1) % outline.length]!;
    const middle = p.clone().lerp(q, 0.5).multiplyScalar(1.06).add(center);
    const shelf = group(shore, middle.x, 0, middle.z);
    shelf.rotation.y = Math.atan2(p.z - q.z, q.x - p.x);
    const width = p.distanceTo(q) * 0.72;
    const tilt = i % 2 ? 0.11 : -0.08;
    bevelBox(shelf, '#7d8479', 0, 0.012, 0, width, 0.033, 0.055).rotation.z = tilt;
    bevelBox(shelf, '#b8b39b', 0, 0.03, 0.008, width * 0.91, 0.01, 0.052).rotation.z = tilt;
    bevelBox(shelf, '#919b87', width * 0.28, 0.007, -0.031, width * 0.68, 0.018, 0.041).rotation.y = -0.25;
    // Loose face chips and a thin moss cap break up the horizontal courses.
    for (const side of [-1, 1]) {
      bevelBox(shelf, side < 0 ? '#a5aa95' : '#c5beaa', side * width * 0.27, 0.018,
        0.026, width * 0.23, 0.014, 0.018).rotation.set(0.13 * side, 0.11 * side, tilt);
      bevelBox(shelf, '#78915a', side * width * 0.21, 0.035, 0.01,
        width * 0.19, 0.002, 0.019).rotation.z = tilt;
    }
  }
  finishSurface(shore, 'stone');
}
