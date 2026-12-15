import * as T from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { cagedLantern } from './craftedProps.ts';
import { finishSurface } from './surfaces.ts';
import { disc, group, shape } from './models.ts';

const oak = '#6b3934',
  cedar = '#9f5136',
  light = '!#fff1a1';
export const roofs = [
  ['#9b3530', '#d85831', '#d64823', '#e36834', '#b53a27'],
  ['#245160', '#2c7278', '#39878b', '#367382', '#4e9495'],
  ['#70405a', '#95405b', '#ac5264', '#873b53', '#bb5553'],
];
export const foliage = [
  ['#1d464b', '#27624f', '#508444', '#83ad47', '#bed751'],
  ['#243c49', '#16565a', '#217363', '#489863', '#7fba65'],
  ['#8d4236', '#bc5028', '#f38c29', '#ffb638', '#ffe575'],
  ['#87345a', '#cc5870', '#f28485', '#ffa289', '#ffd8ad'],
];

// The cage is shared as one bronze assembly and one luminous assembly. Distant
// bridge posts keep their detailed silhouette without adding a draw per fitting.
const postFixture = (() => {
  const source = new T.Group(), lantern = cagedLantern(source, 1);
  lantern.scale.set(0.8, 0.49, 0.8);
  source.updateMatrixWorld(true);
  const metal: T.BufferGeometry[] = [], glow: T.BufferGeometry[] = [];
  source.traverse(part => {
    if (!(part instanceof T.Mesh)) return;
    const geometry = part.geometry.index ? part.geometry.toNonIndexed() : part.geometry.clone();
    geometry.applyMatrix4(part.matrixWorld);
    (part.material instanceof T.MeshBasicMaterial ? glow : metal).push(geometry);
  });
  const join = (parts: T.BufferGeometry[]) => {
    const geometry = mergeGeometries(parts);
    geometry.userData.shared = true;
    for (const part of parts) part.dispose();
    return geometry;
  };
  return { metal: join(metal), glow: join(glow) };
})();

export function post(p: T.Object3D, x: number, z: number, h: number) {
  const root = group(p, x, 0, z);
  root.name = 'lantern-post';
  const stem = group(root);
  disc(stem, oak, 0, h * 0.5, 0, 0.043, h);
  for (const y of [0.035, h * 0.12, h - 0.035]) disc(stem, cedar, 0, y, 0, 0.055, 0.035);
  for (const side of [-1, 1])
    disc(stem, '#ac7850', side * 0.038, h * 0.48, 0, 0.004, h * 0.81);
  finishSurface(stem, 'timber');
  const cage = shape(root, postFixture.metal, '#795338', 0, h - 0.016, 0);
  finishSurface(cage, 'metal');
  shape(root, postFixture.glow, light, 0, h - 0.016, 0).name = 'amber-panes';
}
