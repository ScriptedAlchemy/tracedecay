import type { Object3D } from 'three';
import { ball, box, disc, group } from './models.ts';

// A crossed pennant remains legible at street distance, even without its red paint.
export function distress(parent: Object3D, x: number, y: number, z: number, scale: number) {
  const flag = group(parent, x, y, z);
  flag.scale.setScalar(scale);
  disc(flag, '#663e39', -0.51, -0.39, 0, 0.044, 1.83);
  ball(flag, '#ffe390', -0.51, 0.56, 0, 0.109);
  box(flag, '#7a263d', 0, 0, 0, 1.1, 0.94, 0.085);
  box(flag, '!#d34231', 0, 0, 0.06, 1, 0.85, 0.073);
  for (const d of [-1, 1]) box(flag, '!#fff5c8', 0, 0, 0.12, 0.134, 0.84, 0.05).rotation.z = d * 0.785;
  flag.rotation.x = -0.54;
}

export function appleTree(parent: Object3D, x: number, z: number) {
  const tree = group(parent, x, 0, z);
  disc(tree, '#7d4434', 0, 0.97, 0, 0.19, 1.94);
  for (const s of [-1, 1]) {
    disc(tree, '#824938', s * 0.31, 1.38, 0, 0.11, 1).rotation.z = -s * 0.69;
    ball(tree, s < 0 ? '#507535' : '#60863b', s * 0.54, 2, 0, 0.98, 0.94, 1.08);
  }
  ball(tree, '#88aa40', 0, 2.56, 0, 1.13, 0.88, 0.88);
  for (let i = 0; i < 9; i++) {
    const a = i * 2.4;
    const fruit = group(tree, 1.01 * Math.sin(a), 1.98 + 0.48 * Math.cos(a), 0.85 + 0.13 * Math.sin(i));
    fruit.name = 'apple';
    ball(fruit, i % 3 ? '#dc4731' : '#fc9e37', 0, 0, 0, 0.16, 0.175, 0.15);
    ball(fruit, '#bfd551', 0.06, 0.19, 0, 0.095, 0.048, 0.06).rotation.z = 0.32;
  }
}
