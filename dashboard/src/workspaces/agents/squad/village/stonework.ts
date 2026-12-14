import type * as T from 'three';
import { box, group } from './models.ts';
import { brush } from './paint.ts';

const stones = ['#d5c4a6', '#c6b99d', '#e4d4b8', '#b9af98', '#d7cbb2'];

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
      const stone = box(root, stones[Math.floor(random() * stones.length)]!, (left + right) / 2,
        0.004, (row + 0.5) * dz - width / 2, right - left - 0.0013, 0.003, dz - 0.0013);
      stone.rotation.y = (random() - 0.5) * 0.035;
    }
  }
  return root;
}

// The masonry sits below the existing pitched deck, keeping its walking surface
// and rail clearance unchanged. The open arch leaves the channel visible below.
export function bridgeArch(parent: T.Object3D, span: number, from: number, to: number, width = 0.079) {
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
      const stone = box(parent, stones[i % stones.length]!, x, y, side * (width / 2 - 0.01), run * 0.97, 0.019, 0.025);
      stone.name = 'bridge-arch-stone';
      stone.rotation.z = pitch;
    }
  }
}
