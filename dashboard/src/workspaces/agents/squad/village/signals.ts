import type { Object3D } from 'three';
import { ball, box, disc, group } from './models.ts';

// A bright, outlined lantern stays readable at the folded street and district scales.
export function requestLantern(parent: Object3D) {
  const lantern = group(parent, -2.12, 4.7, 1.53);
  disc(lantern, '#5d3026', 0, -2.35, 0, 0.115, 4.7);
  const face = group(lantern);
  face.rotation.x = -0.86;
  for (const [color, size, z] of [
    ['!#492439', 2.24, 0],
    ['!#ffe69a', 1.96, 0.09],
    ['!#b82f20', 1.65, 0.18],
  ] as const) {
    box(face, color, 0, 0, z, size, size, 0.09).rotation.z = Math.PI / 4;
  }
  box(face, '!#fff6d3', 0, 0.27, 0.29, 0.32, 0.89, 0.13);
  ball(face, '!#fff6d3', 0, -0.52, 0.29, 0.19);
  ball(face, '!#ffd169', 0, 1.62, 0, 0.17);
}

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

export { traveller } from './operator.ts';

// Each additional occupied street contributes an adjoining house. A full
// district grows upward in tiers without expanding into the bridge landings.
export function districtHouses(parent: Object3D, population: number, seed: number) {
  const sites = [[-1.8, -1.45], [1.76, -1.42], [0, -2.36], [-2.46, 0.25], [2.46, 0.25]] as const;
  const count = Math.min(sites.length, Math.ceil(population / 4) - 1);
  for (const [i, [x, z]] of sites.entries()) {
    if (i >= count) break;
    const home = group(parent, x, 0, z);
    const floors = Math.min(7, 2 + Math.floor(population / 9) + ((seed >>> i) & 1) + (i === 2 ? 1 : 0));
    const height = floors * 0.81;
    const roof = ['#8b3b42', '#38557a', '#bd5726', '#457467'][(seed + i) & 3]!;
    box(home, '#eed2a1', 0, height / 2, 0, 1.18, height, 1.18);
    for (let j = 0; j < floors; j++) {
      box(home, '#71463c', 0, j * 0.81 + 0.08, 0, 1.27, 0.15, 1.27);
      for (const side of [-1, 1]) {
        box(home, '!#ffdfa0', side * 0.27, j * 0.81 + 0.45, 0.6, 0.26, 0.38, 0.04);
        box(home, '#764c46', side * 0.6, j * 0.81 + 0.45, 0, 0.04, 0.38, 0.54);
      }
    }
    for (const side of [-1, 1])
      box(home, roof, side * 0.36, height + 0.23, 0, 1.05, 0.19, 1.52).rotation.z = -side * 0.73;
    box(home, '#804739', 0.34, height + 0.54, -0.31, 0.24, 0.92, 0.27);
  }
}
