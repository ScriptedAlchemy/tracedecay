import * as T from 'three';
import { beam, group, shape, v } from './models.ts';
import { brush } from './paint.ts';

const foliage = new T.IcosahedronGeometry(1, 1);
const palettes = {
  green: ['#315d3d', '#457747', '#649349', '#8bab56', '#afbf68'],
  blossom: ['#8d4e64', '#ba6c84', '#d98fa0', '#edb0b7', '#f5c8c7'],
  amber: ['#765932', '#9c773b', '#bd9649', '#d4b164', '#e4c77d'],
} as const;

/** Static, branch-supported canopy. Root is at the soil; height <=1 and radius <=.44.
 * The scene owns positioning, scale, route clearance, batching and disposal. */
export function canopyTree(parent: T.Object3D, seed: number, tone: keyof typeof palettes = 'green'): T.Group {
  const tree = group(parent);
  tree.name = 'canopy-tree';
  const random = brush(seed);
  const colors = palettes[tone];
  const turn = random() * Math.PI * 2;
  const trunk = group(tree);
  trunk.name = 'trunk';
  const bend = v(Math.sin(turn) * 0.045, 0.5, Math.cos(turn) * 0.045);
  beam(trunk, '#6b4b37', v(0, 0.03, 0), bend, 0.039);
  for (let i = 0; i < 3; i++) {
    const a = turn + (i * Math.PI * 2) / 3;
    beam(trunk, '#79583c', v(0, 0.13, 0), v(Math.sin(a) * 0.11, 0.018, Math.cos(a) * 0.11), 0.021);
  }
  const crown = group(tree);
  crown.name = 'canopy';
  const branches = group(tree);
  branches.name = 'branches';
  const crowns = [
    [0, 0.8, 0, 0.22, 0.2, 0.22],
    [-0.19, 0.7, 0.03, 0.22, 0.17, 0.2],
    [0.19, 0.73, -0.05, 0.21, 0.19, 0.21],
    [-0.06, 0.85, -0.15, 0.19, 0.15, 0.21],
    [0.06, 0.77, 0.19, 0.2, 0.18, 0.21],
  ] as const;
  for (const [i, [x, y, z, rx, ry, rz]] of crowns.entries()) {
    const tip = v(x, y - 0.07, z).applyAxisAngle(v(0, 1, 0), turn);
    beam(branches, i % 2 ? '#79583c' : '#6b4b37', bend.clone().multiplyScalar(0.8), tip, 0.023);
    const center = v(x, y, z).applyAxisAngle(v(0, 1, 0), turn);
    const clump = shape(crown, foliage, colors[1 + i % 3]!, center.x, center.y, center.z, rx, ry, rz);
    clump.rotation.y = turn;
    // Small offset tufts break the spherical edge without billboards, particles,
    // individual leaves or a per-frame animation/shader budget.
    for (let j = 0; j < 2; j++) {
      const a = random() * Math.PI * 2;
      const r = 0.06 + random() * 0.025;
      shape(crown, foliage, colors[3 + (i + j) % 2]!,
        center.x + Math.sin(a) * 0.1, Math.min(0.92, center.y + 0.045), center.z + Math.cos(a) * 0.1,
        r, r * 0.8, r);
    }
  }
  return tree;
}
