import * as T from 'three';
import { bevelBox, box, group, shape } from './models.ts';
import { brush } from './paint.ts';
import { finishSurface } from './surfaces.ts';

const stones = ['#d5c4a6', '#c6b99d', '#e4d4b8', '#b9af98', '#d7cbb2'];

function dressedStone(outline: readonly (readonly [number, number])[], horizontal: boolean) {
  const profile = new T.Shape(outline.map(([x, y]) => new T.Vector2(x, y)));
  const geometry = new T.ExtrudeGeometry(profile, { depth: 1, bevelEnabled: true,
    bevelSegments: 1, bevelSize: 0.075, bevelThickness: 0.075, steps: 1 });
  geometry.center();
  if (horizontal) geometry.rotateX(-Math.PI / 2);
  geometry.computeBoundingBox();
  const size = geometry.boundingBox!.getSize(new T.Vector3());
  geometry.scale(1 / size.x, 1 / size.y, 1 / size.z);
  geometry.userData.shared = true;
  return geometry;
}
const cobble = dressedStone([[-0.48, -0.32], [-0.36, -0.48], [0.31, -0.5], [0.49, -0.32],
  [0.5, 0.33], [0.3, 0.5], [-0.33, 0.46], [-0.5, 0.25]], true);
const voussoir = dressedStone([[-0.39, -0.5], [0.39, -0.5], [0.5, 0.5], [-0.5, 0.5]], false);

/** A local garden approach has loose stepping stones, without an edge traffic grade. */
export function gardenPath(parent: T.Object3D, length: number, width: number, seed: number) {
  const root = group(parent), random = brush(seed);
  root.name = 'garden-path';
  box(root, '#9b9575', 0, 0.0015, 0, length, 0.003, width);
  const columns = Math.max(1, Math.ceil(length / 0.026)), dx = length / columns;
  for (let col = 0; col < columns; col++) for (let row = 0; row < 3; row++) {
    if (row !== 1 && random() < 0.32) continue;
    const dz = width / 3, inset = row === 1 ? 0.84 : 0.72;
    const stone = shape(root, cobble, stones[Math.floor(random() * stones.length)]!,
      (col + 0.5) * dx - length / 2, 0.0045,
      (row + 0.5) * dz - width / 2 + (random() - 0.5) * dz * 0.11,
      dx * inset, 0.003, dz * inset);
    stone.rotation.y = (random() - 0.5) * 0.13;
    if ((col + row) % 3 === 0)
      box(root, '#7d894e', (col + 0.08) * dx - length / 2, 0.0032,
        (row + 0.5) * dz - width / 2, dx * 0.07, 0.0005, dz * 0.54);
  }
  finishSurface(root, 'stone');
  return root;
}

// The strip runs along local X. Individual shallow stones have the same shared
// box geometry as the town, so extra paving still batches into one draw.
export function cobbledStrip(parent: T.Object3D, length: number, width: number, seed: number) {
  const root = group(parent);
  root.name = 'cobbled-lane';
  const random = brush(seed);
  box(root, '#8f8b70', 0, 0.002, 0, length, 0.004, width);
  const rows = 3;
  const columns = Math.max(1, Math.ceil(length / 0.028));
  const dx = length / columns, dz = width / rows;
  for (let row = 0; row < rows; row++) {
    const offset = row % 2 ? 0.5 : 0;
    for (let col = -1; col < columns; col++) {
      const left = Math.max(-length / 2, (col + offset) * dx - length / 2);
      const right = Math.min(length / 2, (col + 1 + offset) * dx - length / 2);
      if (right - left < 0.003) continue;
      const stone = shape(root, cobble, stones[Math.floor(random() * stones.length)]!, (left + right) / 2,
        0.0037, (row + 0.5) * dz - width / 2, right - left - 0.0015, 0.0036, dz - 0.0015);
      stone.rotation.y = (random() - 0.5) * 0.035;
      if ((row + col * 3) % 5 === 0)
        box(root, '#7f8f59', left + 0.001, 0.0044, (row + 0.5) * dz - width / 2,
          0.0008, 0.0006, dz * 0.42);
    }
  }
  finishSurface(root, 'stone');
  return root;
}

// The masonry sits below the existing pitched deck, keeping its walking surface
// and rail clearance unchanged. The open arch leaves the channel visible below.
export function bridgeArch(parent: T.Object3D, span: number, from: number, to: number, width = 0.079) {
  const masonry = group(parent);
  masonry.name = 'bridge-masonry';
  const count = Math.max(7, Math.min(19, Math.ceil(span / 0.035)));
  const rise = Math.min(0.061, Math.min(from, to) * 0.6);
  for (let i = 0; i < count; i++) {
    const angle = Math.PI * (i + 0.5) / count;
    const x = span * (0.5 - 0.46 * Math.cos(angle));
    const deck = from + (to - from) * x / span;
    const y = deck - 0.018 - rise * (1 - Math.sin(angle));
    const pitch = Math.atan2(rise * Math.cos(angle), span * 0.46 * Math.sin(angle)) + Math.atan2(to - from, span);
    const run = Math.hypot(span * 0.46 * Math.sin(angle), rise * Math.cos(angle)) * Math.PI / count;
    for (const side of [-1, 1]) {
      const stone = shape(masonry, voussoir, stones[i % stones.length]!, x, y, side * (width / 2 - 0.01), run * 0.97, 0.019, 0.025);
      stone.name = 'bridge-arch-stone';
      stone.rotation.z = pitch;
      // The arch's extrados is a second narrow course, beneath the unchanged
      // walkable deck. The gaps between voussoirs remain visible from the bank.
      const rim = bevelBox(masonry, i % 2 ? '#a89f87' : '#c2b59b', x,
        y + 0.009, side * (width / 2 + 0.002), run * 0.94, 0.006, 0.006);
      rim.rotation.z = pitch;
    }
  }
  finishSurface(masonry, 'stone');
}
