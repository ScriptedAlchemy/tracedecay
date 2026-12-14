import type * as T from 'three';
import { box, group, point } from './models.ts';

export function bridgePost(bridge: T.Group, x: number, y: number, z: number, end: boolean) {
  box(bridge, '#364949', x, y + 0.009, z, 0.014, 0.008, 0.014);
  box(bridge, '#355254', x, y + 0.032, z, 0.015, 0.005, 0.013);
  if (end) {
    const side = Math.sign(z);
    box(bridge, '#71412c', x, y + 0.04, side * 0.038, 0.013, 0.005, 0.024);
    box(bridge, '#ffdb78', x, y + 0.047, side * 0.044, 0.011, 0.011, 0.011);
    point(bridge, '#116161', x, y + 0.057, side * 0.044, 0.012, 0.012);
  } else {
    box(bridge, '#375359', x, 0.008, z, 0.022, 0.026, 0.022);
    box(bridge, '#bd8952', x, 0.021, z, 0.024, 0.004, 0.024);
  }
}

type Bay = { x: number; y: number; run: number; rise: number };

export function bridgeBay(bridge: T.Group, { x, y, run, rise }: Bay, i: number, sections: number) {
  const slope = rise / run;
  if (i > 0) {
    box(bridge, '#633c2a', x, y - 0.02, 0, 0.02, 0.014, 0.096);
    for (const z of [-0.048, 0.048]) box(bridge, '#cd9353', x, y - 0.02, z, 0.011, 0.008, 0.003);
  }
  for (const z of [-0.032, 0.032]) {
    box(bridge, '#d68e4d', x + run / 2, y + rise / 2 + 0.03, z,
      Math.hypot(run, rise), 0.003, 0.008).rotation.z = Math.atan(slope);
  }
  const ends = [[x, y, 1, i === 0], [x + run, y + rise, -1, i + 1 === sections]] as const;
  for (const [at, level, sign, end] of ends) {
    const brace = (reach: number, bottom: number, top: number, width: number) => {
      const dx = sign * Math.min(run * 0.39, reach);
      const dy = top - bottom + dx * slope;
      for (const z of [-0.032, 0.032]) {
        box(bridge, '#965336', at + dx / 2, level + bottom + dy / 2, z,
          Math.hypot(dx, dy), width, width * 0.8).rotation.z = Math.atan2(dy, dx);
      }
    };
    brace(0.024, 0.009, 0.026, 0.005);
    if (end) {
      const wall = group(bridge, at, 0, 0);
      if (sign < 0) wall.rotation.y = Math.PI;
      abutment(wall, level, Math.min(0.084, run * 0.76), sign * slope);
    } else {
      brace(0.054, -0.063, -0.012, 0.012);
    }
  }
}

function abutment(wall: T.Group, level: number, depth: number, slope: number) {
  const seat = level + Math.min(0, slope * depth) - 0.022;
  const bearing = depth * 0.73;
  const timber = level + bearing * slope - seat - 0.014;
  box(wall, '#734227', bearing, seat + timber / 2, 0, 0.018, timber, 0.098);
  const footing = -0.005;
  const course = (seat - 0.01 - footing) / 4;
  for (let row = 0; row < 4; row++) {
    const width = row % 2 ? 0.124 : 0.133;
    const length = depth * (1 - row * 0.04);
    const split = length * (row % 2 ? 0.64 : 0.38);
    const h = footing + course * (row + 0.5);
    box(wall, row ? '#a9846b' : '#536666', split / 2, h, 0, split, course, width);
    box(wall, row ? '#bd9875' : '#637b73', (split + length) / 2, h, 0, length - split, course, width + 0.005);
  }
  box(wall, '#e0b27c', depth / 2, seat - 0.005, 0, depth, 0.011, 0.147);
}

export function rockShelves(root: T.Group, center: T.Vector3, outline: readonly T.Vector3[]) {
  for (let i = 0; i < outline.length; i += 3) {
    const p = outline[i]!, q = outline[(i + 1) % outline.length]!;
    const middle = p.clone().lerp(q, 0.5).multiplyScalar(1.06).add(center);
    const shelf = group(root, middle.x, 0, middle.z);
    shelf.rotation.y = Math.atan2(p.z - q.z, q.x - p.x);
    const width = p.distanceTo(q) * 0.72;
    const tilt = i % 2 ? 0.11 : -0.08;
    box(shelf, '#735447', 0, 0.012, 0, width, 0.033, 0.055).rotation.z = tilt;
    box(shelf, '#ad805e', 0, 0.03, 0.008, width * 0.91, 0.01, 0.052).rotation.z = tilt;
    box(shelf, '#896c57', width * 0.28, 0.007, -0.031, width * 0.68, 0.018, 0.041).rotation.y = -0.25;
  }
}
