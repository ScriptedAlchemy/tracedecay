import type { Object3D } from 'three';
import { box, group } from './models.ts';
import { clothFlag, ironRing, turned } from './craftedProps.ts';
import { finishSurface } from './surfaces.ts';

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

export { traveller } from './operator.ts';
