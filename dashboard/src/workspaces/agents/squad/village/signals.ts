import type { Object3D } from 'three';
import { districtRoof, districtStorey } from './townConstruction.ts';
import { orchardTree } from './streetTrees.ts';
import { ball, box, disc, group } from './models.ts';
import { cagedLantern, clothFlag, curledSheet, ironRing, turned } from './craftedProps.ts';
import { finishSurface } from './surfaces.ts';

// A bright, outlined lantern stays readable at the folded street and district scales.
export function requestLantern(parent: Object3D) {
  const lantern = group(parent, -2.12, 4.7, 1.53);
  lantern.name = 'request-lantern';
  const pole = turned(lantern, '#5d3026', [[0, 0], [0.11, 0], [0.11, 0.035],
    [0.078, 0.06], [0.078, 0.88], [0.105, 0.9], [0.105, 0.97], [0.07, 1], [0, 1]], 12);
  pole.position.y = -4.7;
  pole.scale.y = 4.7;
  finishSurface(pole, 'timber');
  const face = group(lantern);
  face.rotation.x = -0.86;
  for (const [color, size, z] of [
    ['!#492439', 2.24, 0],
    ['!#ffe69a', 1.96, 0.09],
    ['!#b82f20', 1.65, 0.18],
  ] as const) {
    const enamel = curledSheet(face, color, 0, 0, z, size, size);
    enamel.scale.z = 0.5;
    enamel.rotation.z = Math.PI / 4;
  }
  const rim = group(face);
  rim.rotation.z = Math.PI / 4;
  for (const side of [-1, 1]) {
    box(rim, '#987047', side * 1.095, 0, 0.035, 0.035, 2.21, 0.025);
    box(rim, '#987047', 0, side * 1.095, 0.035, 2.21, 0.035, 0.025);
    for (const end of [-1, 1]) ball(rim, '#e6bc6e', side * 1.055, end * 1.055, 0.057, 0.025);
  }
  finishSurface(rim, 'metal');
  box(face, '!#fff6d3', 0, 0.27, 0.29, 0.32, 0.89, 0.13);
  ball(face, '!#fff6d3', 0, -0.52, 0.29, 0.19);
  cagedLantern(face, 0.4, true, '#492439').position.set(0, 1.2, -0.02);
}

// A crossed pennant remains legible at street distance, even without its red paint.
export function distress(parent: Object3D, x: number, y: number, z: number, scale: number) {
  const flag = group(parent, x, y, z);
  flag.name = 'distress-pennant';
  flag.scale.setScalar(scale);
  const pole = turned(flag, '#663e39', [[0, 0], [0.044, 0], [0.044, 0.055],
    [0.032, 0.085], [0.032, 0.91], [0.044, 0.94], [0.044, 1], [0, 1]], 12);
  pole.position.set(-0.51, -1.305, 0);
  pole.scale.y = 1.83;
  finishSurface(pole, 'timber');
  const fittings = group(flag);
  const finial = turned(fittings, '#ffe390', [[0, 0], [0.045, 0], [0.045, 0.035],
    [0.095, 0.065], [0.1, 0.1], [0.07, 0.145], [0, 0.18]], 12);
  finial.position.set(-0.51, 0.475, 0);
  for (const y of [-0.32, 0.32]) ironRing(fittings, '#c99957', -0.51, y, 0.018, 0.047, 0.058);
  finishSurface(fittings, 'metal');
  const cloth = group(flag);
  cloth.name = 'distress-cloth';
  const hem = clothFlag(cloth, '#7a263d', 0, 0, 0, 1.1, 0.94);
  hem.scale.z = 0.22;
  finishSurface(hem, 'fabric');
  clothFlag(cloth, '!#d34231', 0, 0, 0.06, 1, 0.85).scale.z = 0.2;
  for (const side of [-1, 1]) for (let i = 0; i < 7; i++) {
    const x = -0.43 + i * 0.14;
    const edge = side > 0 ? 0.402 : -0.405 + 0.2125 * (1 - Math.abs(x * 2));
    box(cloth, '!#e99d76', x, edge, 0.09, 0.028, 0.012, 0.006);
  }
  for (const d of [-1, 1]) box(cloth, '!#fff5c8', 0, 0, 0.12, 0.134, 0.84, 0.05).rotation.z = d * 0.785;
  flag.rotation.x = -0.54;
}

export function appleTree(parent: Object3D, x: number, z: number) {
  orchardTree(parent).position.set(x, 0, z);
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
    home.name = 'district-home';
    const floors = Math.min(7, 2 + Math.floor(population / 9) + ((seed >>> i) & 1) + (i === 2 ? 1 : 0));
    const height = floors * 0.81;
    const roof = ['#8b3b42', '#38557a', '#bd5726', '#457467'][(seed + i) & 3]!;
    box(home, '#eed2a1', 0, height / 2, 0, 1.18, height, 1.18);
    for (let j = 0; j < floors; j++) {
      const level = group(home, 0, j * 0.81, 0);
      level.name = 'storey';
      box(level, '#71463c', 0, 0.08, 0, 1.27, 0.15, 1.27);
      districtStorey(level, j === 0);
    }
    for (const side of [-1, 1])
      box(home, roof, side * 0.36, height + 0.23, 0, 1.05, 0.19, 1.52).rotation.z = -side * 0.73;
    box(home, '#804739', 0.34, height + 0.54, -0.31, 0.24, 0.92, 0.27);
    districtRoof(home, height, roof);
  }
}
