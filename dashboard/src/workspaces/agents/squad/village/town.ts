import * as T from 'three';
import { ball, box, disc, group, lathe, point, tau } from './models.ts';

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
  ball(frame, chocolate, 0, 0, 0, 0.35, 0.43, 0.105);
  ball(frame, light, 0, 0, 0.066, 0.27, 0.35, 0.063);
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
  box(door, oak, 0, 0.535, 0, 0.822, 1.12, 0.14);
  ball(door, oak, 0, 1.071, 0, 0.41, 0.465, 0.106);
  box(door, '#276963', 0, 0.551, 0.091, 0.665, 1.1, 0.054);
  ball(door, '#276963', 0, 1.063, 0.093, 0.332, 0.381, 0.047);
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
  lathe(h, roof, [
    [1.74, 2.18],
    [1.55, 2.33],
    [1.284, 2.62],
    [0.938, 3.02],
    [0.624, 3.52],
    [0.405, 3.92],
    [0.21, 4.37],
    [0.041, 4.93],
    [0, 4.95],
  ]);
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
  return h;
}
export function post(p: T.Object3D, x: number, z: number, h: number) {
  disc(p, oak, x, h * 0.5, z, 0.055, h);
  disc(p, chocolate, x, h, z, 0.18, 0.077);
  disc(p, light, x, h + 0.198, z, 0.134, 0.344);
  point(p, cedar, x, h + 0.46, z, 0.274, 0.22);
  ball(p, gold, x, h + 0.566, z, 0.047);
}
