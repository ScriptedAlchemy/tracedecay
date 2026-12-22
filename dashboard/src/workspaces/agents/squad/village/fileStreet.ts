import * as T from 'three';
import { ball, box, disc, group } from './models.ts';
import { finishSurface } from './surfaces.ts';
import { clothFlag, ironRing, turned } from './craftedProps.ts';

export function flag(lot: T.Group, changed = 1, at = { x: 2.61, z: 2, scale: 1 }) {
  const parent = group(lot, at.x, 0, at.z);
  parent.scale.setScalar(at.scale);
  const width = 0.97 + Math.min(0.45, 0.13 * Math.log2(Math.max(1, changed)));
  const pole = turned(parent, '#714331', [[0, 0], [0.045, 0], [0.045, 0.05],
    [0.032, 0.07], [0.032, 0.91], [0.045, 0.94], [0.045, 1], [0, 1]], 12);
  pole.scale.y = 3.48;
  finishSurface(pole, 'timber');
  ball(parent, '#fbab35', 0, 3.57, 0, 0.13);
  const banner = group(parent, 0, 3.06, 0);
  banner.rotation.y = Math.PI / 4;
  banner.name = 'changed-file-flag';
  const fittings = group(banner);
  for (const side of [-1, 1]) {
    ironRing(fittings, '#d49138', 0.018, side * 0.28, 0, 0.048, 0.06);
    disc(fittings, '#d49138', 0, side * 0.31, 0, 0.047, 0.037);
  }
  finishSurface(fittings, 'metal');
  // Turning the shared notched cloth onto its side gives one continuous,
  // bowed swallowtail while preserving the change-count-dependent width.
  const hem = clothFlag(banner, '#c87620', width / 2, 0, 0, 0.64, width);
  hem.rotation.z = Math.PI / 2;
  finishSurface(hem, 'fabric');
  for (const side of [-1, 1]) {
    const cloth = clothFlag(banner, '!#ffce4c', width / 2, 0, side * 0.02, 0.57, width - 0.04);
    cloth.rotation.z = Math.PI / 2;
  }
  for (const side of [-1, 1]) for (let i = 1; i < 12; i++) {
    const u = i / 12, across = side * 0.46;
    const fold = Math.sin((across + 0.5) * 5.4) * 0.09 * u + 0.92 ** 5 * 0.035;
    box(banner, '!#ffe396', width * u, across * 0.57, 0.027 + fold * 0.57, 0.025, 0.008, 0.006);
  }
  box(banner, '#a64830', width * 0.31, 0.036, 0.14, 0.245, 0.245, 0.04).rotation.z = Math.PI / 4;
  box(banner, '!#ffcd47', width * 0.31, 0.036, 0.165, 0.13, 0.13, 0.022).rotation.z = Math.PI / 4;
  return parent;
}
