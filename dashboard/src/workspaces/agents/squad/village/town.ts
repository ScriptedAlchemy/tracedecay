import * as T from 'three';
import { ball, batch, beam, box, disc, group, lathe, panel, point, tau, v } from './models.ts';
import { brush, leaves, meadow, shingles } from './paint.ts';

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
export function awning(p: T.Object3D, x: number, z: number, color: string, angle: number) {
  const stall = group(p, x, 0, z);
  stall.rotation.y = angle;
  box(stall, oak, 0, 0.484, 0, 2.38, 0.91, 1.11);
  box(stall, cedar, 0, 0.982, 0, 2.56, 0.132, 1.26);
  for (let j = -5; j <= 5; j++) {
    const paint = j % 2 ? cream : color;
    box(stall, paint, j * 0.26, 2.21, 0, 0.263, 0.136, 1.91).rotation.x = 0.28;
    ball(stall, paint, j * 0.26, 1.93, 0.89, 0.135, 0.194, 0.051);
    box(stall, cedar, j * 0.205, 0.49, 0.574, 0.16, 0.78, 0.051);
  }
  for (const s of [-1, 1]) disc(stall, oak, s * 1.07, 1.38, 0.45, 0.061, 1.51);
  for (let j = 0; j < 36; j++)
    ball(
      stall,
      ['#e67b21', '#be3622', '#a1b52f'][Math.floor(j / 12)]!,
      -0.986 + (j % 12) * 0.177,
      1.121 + (j % 2) * 0.04,
      0.26 - Math.floor(j / 12) * 0.237,
      0.126,
    );
}
export function fountain(p: T.Object3D) {
  const f = group(p, 0, 0, 0.52);
  for (const [r, y, h, c] of [
    [1.068, 0.106, 0.21, '#8c6464'],
    [0.927, 0.27, 0.274, '#c29977'],
    [1, 0.431, 0.127, '#e7c99b'],
    [0.895, 0.5, 0.035, '#45b5b8'],
  ] as const)
    disc(f, c, 0, y, 0, r, h);
  disc(f, '#bd9473', 0, 0.827, 0, 0.166, 0.643);
  lathe(f, '#ffe4ae', [
    [0.157, 0.96],
    [0.45, 1.14],
    [0.491, 1.221],
    [0, 1.248],
  ]);
  ball(f, '#33bcc2', 0, 1.23, 0, 0.425, 0.049, 0.425);
  ball(f, gold, 0, 1.412, 0, 0.115, 0.181, 0.115);
  for (let j = 0; j < 7; j++) {
    const a = group(f);
    a.rotation.y = (tau / 7) * j;
    for (let k = 0; k < 8; k++)
      ball(a, '!#c2f5dd', 0, 1.24 - 0.704 * (k / 8) ** 2, 0.417 + k * 0.041, 0.034, 0.052, 0.041);
    ball(a, '!#d4fff0', 0, 0.527, 0.743, 0.111, 0.026, 0.076);
  }
}
function bunting(p: T.Object3D) {
  const corner = (t: number) =>
    v(t * 8 - 4, 2.335 + 0.745 * (2 * t - 1) ** 2, -3.25 + 0.16 * Math.sin(t * 6));
  for (let j = 0; j < 17; j++) {
    const a = corner(j / 17),
      b = corner((j + 1) / 17);
    beam(p, oak, a, b, 0.023);
    const mid = a.lerp(b, 0.5);
    point(
      p,
      ['#d24129', '#ffd575', '#439ba4', '#fff5bd'][j % 4]!,
      mid.x,
      mid.y - 0.172,
      mid.z,
      0.159,
      0.365,
    ).rotation.z = Math.PI;
  }
}
export function buildTown(scene: T.Scene) {
  const town = group(scene);
  const r = brush(935);
  const roof = roofs.map(
    (colors) => new T.MeshLambertMaterial({ map: shingles(colors), side: T.DoubleSide }),
  );
  const forests = foliage.map(
    (colors) => new T.MeshBasicMaterial({ map: leaves(colors), alphaTest: 0.46, side: T.DoubleSide }),
  );
  const earth = panel(town, new T.MeshLambertMaterial({ map: meadow() }), 0, 0, 4, 24, 24);
  earth.rotation.x = -Math.PI / 2;
  function bush(x: number, y: number, z: number, size: number, id: number) {
    const tuft = panel(town, forests[id]!, x, Math.max(y, size * 0.45), z, size * 1.36, size);
    tuft.rotation.x = -0.52;
    tuft.rotation.z = r() * 0.34 - 0.17;
  }
  function tree(x: number, z: number, s: number, id: number) {
    const trunk = group(town, x, 0, z);
    trunk.scale.setScalar(s);
    beam(trunk, oak, v(), v(0.13, 2.65, 0.06), 0.153);
    for (let i = 0; i < 6; i++) {
      const a = (i * tau) / 6;
      beam(trunk, oak, v(0, 0.24, 0), v(0.43 * Math.cos(a), 0.01, 0.43 * Math.sin(a)), 0.094);
      beam(trunk, oak, v(0.05, 1.24, 0), v(0.68 * Math.cos(a), 2.025, 0.68 * Math.sin(a)), 0.076);
      bush(x + s * 0.778 * Math.cos(a), s * (2.35 + r() * 0.3), z + s * 0.711 * Math.sin(a), s * 1.73, id);
    }
    bush(x + 0.09, 3.15 * s, z, s * 2.31, id);
  }
  for (let i = 0; i < 32; i++) bush(-11.2 + i * 0.74, 0.77 + r() * 0.26, -7.54, 2.64 + r(), i % 2);
  for (const s of [-1, 1]) {
    for (let i = 0; i < 4; i++) tree(s * (6.68 + r() * 1.61), -5.62 + 1.152 * i, 0.89 + r() * 0.543, i % 3);
    tree(2.397 * s, -6.412, 0.771, s < 0 ? 0 : 2);
    tree(8.484 * s, 1.9, 1.476, s < 0 ? 3 : 0);
    tree(7.351 * s, 6.36, 1.08, s < 0 ? 0 : 2);
    for (let i = 0; i < 36; i++) {
      const z = -5 + r() * 13;
      bush(s * (5.9 + r() * 2.63), 0.47, z, 1.39 + r(), i % 2);
    }
    for (let i = 0; i < 14; i++) bush(s * (2.52 + r() * 5.84), 0.51, 7.73 + r() * 2.58, 1.36 + r(), i % 2);
  }
  for (const [x, z, size, id, turn] of [
    [-7.28, -4.52, 0.774, 1, 0.56],
    [-4.797, -4.65, 1.024, 0, 0.324],
    [4.54, -4.47, 0.972, 1, -0.287],
    [7.18, -4.87, 0.715, 2, -0.612],
    [-8.52, 0.098, 1.16, 2, 1.137],
    [8.5, 0.72, 1.16, 0, -1.09],
  ] as const)
    house(town, roof[id]!, x, z, size, turn, id === 0 ? '#ffe09c' : '#ffdea7');
  const mill = house(town, roof[2]!, -0.87, -6.38, 0.744, -0.04, '#f8eab6');
  mill.scale.y = 0.816;
  const blades = group(scene, -0.91, 2.553, -5.13);
  for (let i = 0; i < 4; i++) {
    const blade = group(blades);
    blade.rotation.z = (i * tau) / 4;
    box(blade, oak, 0, 0.713, 0, 0.062, 1.462, 0.062);
    for (let j = 0; j < 7; j++)
      box(blade, cream, 0.12, 0.486 + j * 0.146, 0.011, 0.211 + 0.016 * j, 0.124, 0.039);
  }
  ball(blades, cedar, 0, 0, 0.045, 0.143);
  batch(blades);
  bunting(town);
  awning(town, -6.94, 2.526, '#d64e37', 0.793);
  awning(town, 6.93, 2.966, '#267f7e', -0.754);
  fountain(town);
  for (const s of [-1, 1]) {
    for (const z of [-2.08, 1.9, 5.35]) {
      const x = s * (z > 5 ? 4.323 : 5.471);
      post(town, x, z, 1.214);
      bush(x + s * 0.12, 0.31, z + 0.17, 0.941, 1);
    }
    for (let i = 0; i < 5; i++) {
      const x = s * (3.6 + i * 0.576);
      box(town, oak, x, 0.438, 5.81, 0.101, 0.868, 0.115);
      if (i < 4) for (const h of [0.276, 0.593]) box(town, cedar, x + s * 0.288, h, 5.81, 0.624, 0.11, 0.075);
    }
  }
  for (let i = 0; i < 116; i++) {
    const x = (r() - 0.5) * 15,
      z = -3.4 + r() * 11.6;
    if (Math.abs(x) < 1.42 || (z < 5 && Math.abs(x) < 5.34 && Math.abs(Math.abs(x) - 1.789) > 0.386))
      continue;
    const hue = ['#fff4ce', '#ffb807', '#ff6261', '#f59cb5'][i % 4]!;
    for (let j = 0; j < 6; j++) {
      const dx = x + r() * 0.6,
        dz = z + r() * 0.51,
        h = 0.126 + r() * 0.34;
      point(town, '#517c3d', dx, h * 0.51, dz, 0.073, h);
      ball(town, hue, dx, h, dz, 0.073, 0.061, 0.071);
    }
  }
  for (const side of [-1, 1]) {
    for (let i = 0; i < 6; i++) {
      const x = side * (4.46 + r() * 1.46),
        z = 4.01 + r() * 0.92;
      const height = 0.131 + 0.32 * r();
      disc(town, cream, x, height / 2, z, 0.069, height);
      ball(town, '#d33a25', x, height, z, height * 0.513, height * 0.315, height * 0.51);
      for (let j = 0; j < 3; j++)
        ball(
          town,
          cream,
          x + Math.cos(j * 2.093) * height * 0.253,
          height * 1.25,
          z + Math.sin(j * 2.093) * height * 0.253,
          0.034,
        );
    }
    for (let i = 0; i < 9; i++) bush(side * (5.832 + r() * 0.82), 0.253, -1.46 + r() * 3.33, 0.78, 1);
    for (let i = 0; i < 14; i++) bush(side * (1.58 + r() * 5.92), 0.587, 8.76 + r() * 1.54, 1.71, 1);
  }
  batch(town);
  return blades;
}
