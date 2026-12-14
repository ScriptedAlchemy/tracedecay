import * as T from 'three';
import { archedFrame, archedPanel } from './architecturalProfiles.ts';
import { roundHouseDetails, roundRoofProfile } from './townConstruction.ts';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { cagedLantern } from './craftedProps.ts';
import { finishSurface } from './surfaces.ts';
import { ball, box, disc, group, lathe, point, shape, tau } from './models.ts';

const oak = '#6b3934',
  cedar = '#9f5136',
  cream = '#ffe1a6',
  chocolate = '#4b2b34',
  gold = '#e9a044',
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
function windowPane(p: T.Object3D, x: number, y: number, z: number, s: number) {
  const frame = group(p, x, y, z);
  frame.name = 'window';
  frame.scale.setScalar(s);
  archedFrame(frame, chocolate, 0, -0.43, 0, 0.7, 0.86, 0.12);
  archedPanel(frame, light, 0, -0.35, 0.071, 0.54, 0.7, 0.014);
  box(frame, oak, 0, 0, 0.138, 0.048, 0.73, 0.045);
  box(frame, oak, 0, 0.058, 0.138, 0.56, 0.06, 0.051);
  box(frame, cedar, 0, -0.386, 0.08, 0.792, 0.094, 0.244);
}

export function house(
  p: T.Object3D,
  roof: T.Material,
  x: number,
  z: number,
  size: number,
  turn: number,
  wall: string,
) {
  const h = group(p, x, 0, z);
  h.rotation.y = turn;
  h.scale.setScalar(size);
  disc(h, '#816055', 0, 0.16, 0, 1.37, 0.38);
  disc(h, wall, 0, 1.23, 0, 1.32, 1.93);
  for (const y of [0.39, 1.89, 2.11]) disc(h, oak, 0, y, 0, 1.36, 0.097);
  for (let i = 0; i < 12; i++) {
    const side = group(h);
    side.rotation.y = (i * tau) / 12;
    box(side, cedar, 0.349, 1.23, 1.28, 0.093, 1.79, 0.085);
    if (i % 2 === 0 && i !== 0) windowPane(side, 0, 1.27, 1.301, 0.93);
    if (i % 2 === 1) {
      const bar = box(side, cedar, 0, 1.598, 1.306, 0.092, 0.864, 0.092);
      bar.rotation.z = i % 4 === 1 ? 0.64 : -0.64;
    }
  }
  const door = group(h, 0, 0, 1.32);
  door.name = 'door';
  archedFrame(door, oak, 0, -0.025, -0.045, 0.822, 1.56, 0.16);
  archedPanel(door, '#276963', 0, 0.005, 0.05, 0.665, 1.44, 0.035);
  for (const x of [-0.22, -0.11, 0, 0.11, 0.22])
    box(door, cedar, x, 0.56, 0.088, 0.008, 1.03, 0.012);
  for (const y of [0.38, 0.78]) box(door, oak, -0.23, y, 0.102, 0.18, 0.043, 0.024);
  ball(door, light, 0, 1.116, 0.14, 0.162, 0.168, 0.036);
  ball(door, gold, 0.221, 0.606, 0.146, 0.061);
  for (let j = 0; j < 3; j++)
    box(door, '#b99575', 0, 0.18 - j * 0.065, 0.18 + j * 0.16, 1.08 + j * 0.1, 0.131, 0.29);
  for (const s of [-1, 1]) {
    box(door, oak, s * 0.606, 1.51, -0.09, 0.16, 0.319, 0.2);
    box(door, light, s * 0.606, 1.511, 0.02, 0.113, 0.234, 0.054);
    point(door, oak, s * 0.606, 1.738, -0.09, 0.19, 0.14);
  }
  disc(h, chocolate, 0, 2.18, 0, 1.64, 0.108);
  lathe(h, roof, roundRoofProfile);
  ball(h, gold, 0, 4.92, 0, 0.115);
  disc(h, oak, 0, 5.19, 0, 0.024, 0.56);
  box(h, '#dd4630', 0.28, 5.32, 0, 0.553, 0.219, 0.04).rotation.z = 0.091;
  box(h, '#edc286', -0.998, 3.167, -0.152, 0.341, 1.345, 0.348);
  for (const y of [3.57, 3.761]) box(h, cedar, -0.998, y, -0.152, 0.421, 0.106, 0.415);
  const dormer = group(h, 0, 2.73, 1.178);
  dormer.name = 'dormer';
  box(dormer, cream, 0, 0, 0, 0.66, 0.585, 0.395);
  windowPane(dormer, 0, 0, 0.21, 0.663);
  for (const s of [-1, 1]) box(dormer, oak, s * 0.234, 0.331, 0, 0.68, 0.116, 0.72).rotation.z = -s * 0.72;
  roundHouseDetails(h, roof);
  finishSurface(h, 'timber', mesh => [oak, cedar, chocolate, '#276963'].includes(mesh.userData.tint));
  finishSurface(h, 'stone', mesh => mesh.userData.tint === '#816055');
  finishSurface(h, 'metal', mesh => mesh.userData.tint === gold);
  return h;
}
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
