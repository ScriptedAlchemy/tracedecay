import * as T from 'three';
import { ball, beam, box, disc, group, panel, point, v } from './models.ts';
import { paper } from './paint.ts';

type Random = () => number;
const timber = '#5a3322',
  iron = '#2f2a2a',
  oak = '#a66a3e',
  oakDark = '#87512f',
  leaf = ['#4f8a3f', '#5f9c48', '#3f7536', '#6fae52'],
  ember = '!#f8a33e',
  core = '!#ffdc85',
  hot = '!#fff1c0';
const pick = <C>(r: Random, list: readonly C[]) => list[(r() * list.length) | 0]!;
const facing = (m: T.Mesh) => ((m.rotation.x = Math.PI / 2), m);

export function archWindow(p: T.Object3D, x: number, y: number, z: number, w: number, h: number, sill: boolean, arch = true) {
  const g = group(p, x, y, z);
  const r = w / 2,
    top = arch ? h + r : h;
  box(g, timber, 0, h / 2, 0, w + 0.1, h + 0.06, 0.03);
  if (arch) facing(disc(g, timber, 0, h, 0, r + 0.05, 0.03));
  box(g, ember, 0, h / 2, 0.017, w, h, 0.004);
  if (arch) facing(disc(g, ember, 0, h, 0.017, r, 0.004));
  box(g, core, 0, h * 0.48, 0.02, w * 0.72, h * 0.78, 0.003);
  if (arch) facing(disc(g, core, 0, h, 0.02, r * 0.72, 0.003));
  box(g, hot, 0, h * 0.45, 0.022, w * 0.36, h * 0.4, 0.002);
  box(g, timber, 0, top / 2, 0.026, 0.026, top, 0.014);
  box(g, timber, 0, h * 0.5, 0.026, w, 0.024, 0.014);
  if (arch) box(g, timber, 0, h, 0.026, w, 0.024, 0.014);
  if (w > 0.4)
    for (const s of [-1, 1]) {
      const reach = h + (arch ? Math.sqrt(r * r - (w / 4) ** 2) : 0);
      box(g, timber, (s * w) / 4, reach / 2, 0.026, 0.02, reach, 0.012);
    }
  if (sill) box(g, '#7a4529', 0, -0.04, 0.04, w + 0.2, 0.05, 0.11);
  return g;
}

export function bloom(p: T.Object3D, r: Random, x: number, y: number, z: number, w: number, d: number, n: number, colors: readonly string[]) {
  const g = group(p, x, y, z);
  for (let i = 0; i < n; i++) {
    const s = 0.05 + r() * 0.04;
    ball(g, pick(r, leaf), (r() - 0.5) * w, r() * 0.06, (r() - 0.5) * d, s, s * 0.8, s);
  }
  for (let i = 0; i < n; i++) {
    const bx = (r() - 0.5) * w,
      by = 0.05 + r() * 0.07,
      bz = (r() - 0.5) * d + 0.02;
    ball(g, pick(r, colors), bx, by, bz, 0.035 + r() * 0.015, 0.025, 0.035 + r() * 0.015);
    if (i % 2) ball(g, '#ffcf3f', bx, by + 0.012, bz, 0.012);
  }
  return g;
}

export function vine(p: T.Object3D, r: Random, path: readonly T.Vector3[]) {
  const g = group(p);
  for (let k = 0; k + 1 < path.length; k++) {
    const a = path[k]!,
      b = path[k + 1]!;
    beam(g, '#4a6b2f', a, b, 0.008);
    const n = Math.ceil(a.distanceTo(b) / 0.06);
    for (let i = 0; i < n; i++) {
      const at = a.clone().lerp(b, i / n);
      const s = 0.035 + r() * 0.03;
      ball(g, pick(r, leaf), at.x + (r() - 0.5) * 0.09, at.y + (r() - 0.5) * 0.05, at.z + r() * 0.04, s, s * 0.7, s);
      if (r() < 0.45) ball(g, r() < 0.75 ? '#fffaf0' : '#ffc4d6', at.x + (r() - 0.5) * 0.1, at.y + (r() - 0.5) * 0.06, at.z + 0.03 + r() * 0.03, 0.03, 0.03, 0.018);
    }
  }
  return g;
}

export function petals(p: T.Object3D, r: Random) {
  for (let i = 0; i < 36; i++) {
    const m = disc(p, r() < 0.7 ? '#f6b3c6' : '#fde3ea', -1.9 + r() * 3.8, 0.004, 0.6 + r() * 0.9, 0.022, 0.004);
    m.rotation.z = (r() - 0.5) * 0.3;
  }
}

export function hangingSign(p: T.Object3D, label: string, seed: number, x: number, y: number, z: number) {
  const g = group(p, x, 0, 0);
  g.name = 'sign';
  const barY = 2.15;
  beam(g, iron, v(-0.72, barY, z), v(0.72, barY, z), 0.014);
  for (const s of [-1, 1]) {
    const bx = s * 0.62;
    beam(g, iron, v(bx, barY, 0.02), v(bx, barY, z + 0.015), 0.016);
    beam(g, iron, v(bx, barY - 0.22, 0.02), v(bx, barY, z - 0.07), 0.011);
    for (let i = 0; i < 8; i++) {
      const a = i * 0.8;
      ball(g, iron, bx, barY - 0.09 + 0.045 * Math.sin(a) * (1 - i / 10), z * 0.45 + 0.045 * Math.cos(a) * (1 - i / 10), 0.014);
    }
    facing(disc(g, iron, bx, barY - 0.22, 0.025, 0.03, 0.02));
    ball(g, iron, s * 0.74, barY, z, 0.024);
    for (let i = 0; i < 2; i++) box(g, iron, s * 0.44, barY - 0.03 - i * 0.032, z, 0.01, 0.04, 0.026).rotation.y = i * 1.57;
  }
  const board = group(g, 0, y, z);
  box(board, '#3a2014', 0, 0, -0.014, 1.2, 0.38, 0.035);
  for (const s of [-1, 1]) facing(disc(board, '#3a2014', s * 0.6, 0, -0.014, 0.19, 0.035));
  box(board, '#5d3520', 0, 0, 0.006, 1.16, 0.34, 0.03);
  for (const s of [-1, 1]) facing(disc(board, '#5d3520', s * 0.58, 0, 0.006, 0.17, 0.03));
  for (const s of [-1, 1]) box(board, '#c79652', s * 0.44, 0.17, 0.01, 0.025, 0.04, 0.05);
  panel(board, new T.MeshLambertMaterial({ map: signLabel(label, seed) }), 0, 0, 0.0215, 1.16, 0.34);
  const mark = group(board, -0.44, -0.02, 0.06);
  mark.rotation.set(0.45, 0.78, 0);
  for (const [bx, by, bz, c] of [
    [0, 0, 0.05, '#e9c98d'],
    [0.1, 0, 0.05, '#f4dfb0'],
    [0, 0, -0.05, '#d9b273'],
    [0.05, 0.1, 0.0, '#f7e6c0'],
  ] as const)
    box(mark, c, bx - 0.05, by - 0.04, bz, 0.088, 0.088, 0.088);
  return g;
}

function signLabel(label: string, seed: number) {
  const { c, finish, random } = paper(512, 150, seed);
  c.fillStyle = '#5d3520';
  c.fillRect(0, 0, 512, 150);
  for (let i = 0; i < 26; i++) {
    c.fillStyle = random() < 0.5 ? '#6a3d25' : '#4e2c1a';
    c.fillRect(0, random() * 150, 512, 1 + random() * 3);
  }
  c.fillStyle = '#7f5130';
  for (const [x, y, w, h] of [
    [8, 8, 496, 4],
    [8, 138, 496, 4],
    [8, 8, 4, 134],
    [500, 8, 4, 134],
  ] as const)
    c.fillRect(x, y, w, h);
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  c.font = 'bold 66px Georgia, "Times New Roman", serif';
  c.fillStyle = '#2a160d';
  c.fillText(label, 318, 80, 340);
  c.fillStyle = '#f8e7c2';
  c.fillText(label, 315, 77, 340);
  return finish(8);
}

export function wallLantern(p: T.Object3D, x: number, y: number, z: number, bracket: boolean) {
  const g = group(p, x, y, z);
  g.name = 'lantern';
  const out = bracket ? 0.25 : 0;
  if (bracket) {
    beam(g, iron, v(0, 0.33, 0), v(0, 0.33, out + 0.02), 0.014);
    beam(g, iron, v(0, 0.06, 0), v(0, 0.33, out - 0.09), 0.011);
    for (let i = 0; i < 7; i++) ball(g, iron, 0, 0.24 + 0.04 * Math.sin(i * 0.9), 0.1 + 0.04 * Math.cos(i * 0.9), 0.013);
    facing(disc(g, iron, 0, 0.2, 0.01, 0.045, 0.02));
  } else beam(g, iron, v(0, 0.33, 0), v(0, 0.17, 0), 0.008);
  const l = group(g, 0, 0, out);
  const s = bracket ? 1 : 0.7;
  l.scale.setScalar(s);
  beam(l, iron, v(0, 0.33 / s, 0), v(0, 0.2, 0), 0.008);
  point(l, '#3a3330', 0, 0.165, 0, 0.12, 0.1);
  box(l, '#3a3330', 0, 0.11, 0, 0.17, 0.025, 0.17);
  ball(l, '#c88a35', 0, 0.225, 0, 0.022);
  box(l, ember, 0, 0, 0, 0.13, 0.2, 0.13);
  box(l, hot, 0, -0.01, 0, 0.135, 0.1, 0.135);
  for (const a of [-1, 1]) for (const b of [-1, 1]) box(l, '#3a3330', a * 0.068, 0, b * 0.068, 0.018, 0.22, 0.018);
  box(l, '#3a3330', 0, -0.11, 0, 0.16, 0.025, 0.16);
  point(l, '#3a3330', 0, -0.145, 0, 0.05, 0.05).rotation.x = Math.PI;
  return g;
}

export function craftCounter(p: T.Object3D, r: Random, x: number, z: number) {
  const g = group(p, x, 0, z);
  g.name = 'counter';
  const w = 1.32,
    d = 0.36;
  box(g, oak, 0, 0.54, 0, w, 0.06, d);
  box(g, oakDark, 0, 0.495, d / 2 - 0.015, w, 0.05, 0.03);
  for (let i = 1; i < 4; i++) box(g, '#7d4a2b', -w / 2 + (i * w) / 4, 0.571, 0, 0.006, 0.003, d);
  for (const lx of [-0.6, 0.6])
    for (const lz of [-0.14, 0.14]) box(g, oakDark, lx, 0.255, lz, 0.08, 0.51, 0.08);
  box(g, oakDark, 0, 0.12, 0, w - 0.08, 0.04, d - 0.06);
  for (const s of [-1, 1]) box(g, oak, s * 0.6, 0.38, 0, 0.04, 0.14, d - 0.08);
  for (let i = 0; i < 3; i++) {
    const roll = disc(g, ['#f3e4bf', '#e9d3a2', '#a9c6dc'][i]!, -0.38 + i * 0.07, 0.18, 0.02, 0.03, 0.3);
    roll.rotation.x = Math.PI / 2;
  }
  box(g, '#9c5d34', 0.32, 0.2, 0, 0.3, 0.12, 0.2);
  box(g, '#3c3634', 0.32, 0.27, 0, 0.22, 0.02, 0.03);

  const top = 0.57;
  const sheet = box(g, '#f1e1b9', -0.12, top + 0.003, 0.03, 0.5, 0.006, 0.3);
  sheet.rotation.y = 0.06;
  for (let i = 0; i < 4; i++) box(g, '#6e88a8', -0.3 + i * 0.03, top + 0.007, 0.08 - i * 0.04, 0.12, 0.002, 0.008);
  const book = group(g, -0.06, top + 0.01, 0.02);
  book.rotation.y = -0.12;
  box(book, '#7b2f30', 0, 0, 0, 0.42, 0.012, 0.27);
  for (const s of [-1, 1]) {
    const page = group(book, s * 0.1, 0.016, 0);
    page.rotation.z = s * 0.1;
    box(page, '#fbf1d6', 0, 0, 0, 0.19, 0.018, 0.25);
    for (let i = 0; i < 6; i++) box(page, '#7a6655', -0.005, 0.0095, -0.09 + i * 0.035, 0.14 - (i % 3) * 0.03, 0.002, 0.008);
  }
  for (const [bx, by, bz, c] of [
    [0.36, 0, 0.06, '#e8be82'],
    [0.46, 0, 0.04, '#d7a265'],
    [0.41, 0.09, 0.05, '#f2d29b'],
    [0.53, 0, -0.08, '#c98f54'],
  ] as const)
    box(g, c, bx, top + 0.045 + by, bz, 0.09, 0.09, 0.09).rotation.y = (r() - 0.5) * 0.5;
  const mallet = group(g, -0.5, top + 0.02, 0.06);
  mallet.rotation.y = 0.5;
  disc(mallet, '#c59158', 0, 0, 0, 0.014, 0.26).rotation.z = Math.PI / 2;
  box(mallet, oakDark, -0.13, 0.015, 0, 0.07, 0.05, 0.11);
  disc(g, '#24303a', 0.18, top + 0.025, -0.1, 0.03, 0.05);
  const quill = ball(g, '#fbf7ee', 0.2, top + 0.1, -0.1, 0.018, 0.1, 0.01);
  quill.rotation.z = -0.4;
  disc(g, '#f3ead8', -0.48, top + 0.04, -0.1, 0.03, 0.08);
  ball(g, hot, -0.48, top + 0.1, -0.1, 0.014, 0.026, 0.014);
  for (let i = 0; i < 6; i++) ball(g, '#f0c88f', 0.22 + r() * 0.1, top + 0.006, 0.08 + r() * 0.06, 0.02, 0.006, 0.012);
  return g;
}

export function stallShelves(p: T.Object3D, r: Random, x: number, z: number, seed: number) {
  const g = group(p, x, 0, z);
  g.name = 'shelves';
  const w = 1.04,
    spines = ['#2f7f7c', '#c2464f', '#5f405c', '#e59b2a', '#3f6aa0', '#7c9b48', '#a55a34', '#e8d7b0'];
  for (const s of [-1, 1]) box(g, oakDark, (s * w) / 2, 0.76, 0, 0.05, 1.52, 0.24);
  box(g, oak, 0, 0.27, 0.02, w, 0.54, 0.24);
  for (const s of [-1, 1]) {
    box(g, oakDark, (s * w) / 4, 0.36, 0.142, w / 2 - 0.05, 0.16, 0.01);
    ball(g, '#e0a23f', (s * w) / 4, 0.36, 0.152, 0.018);
    box(g, oakDark, (s * w) / 4, 0.15, 0.142, w / 2 - 0.05, 0.16, 0.01);
  }
  const rows = [0.56, 0.9, 1.24];
  for (const [k, y] of rows.entries()) {
    box(g, oak, 0, y, 0, w, 0.035, 0.24);
    let at = -w / 2 + 0.04;
    while (at < w / 2 - 0.06) {
      const roll = r();
      if (roll < 0.1) {
        disc(g, '#9fd3c8', at + 0.04, y + 0.075, 0.02, 0.035, 0.12);
        disc(g, '#7a4a2e', at + 0.04, y + 0.145, 0.02, 0.025, 0.025);
        at += 0.09;
      } else if (roll < 0.16 && k) {
        box(g, '#e8be82', at + 0.04, y + 0.058, 0.02, 0.08, 0.08, 0.08).rotation.y = 0.4;
        at += 0.1;
      } else {
        const bw = 0.03 + r() * 0.03,
          bh = 0.15 + r() * 0.12,
          lean = roll > 0.93 ? 0.3 : 0;
        const book = box(g, pick(r, spines), at + bw / 2 + lean * 0.12, y + 0.018 + bh / 2, 0.01, bw, bh, 0.17 + r() * 0.04);
        book.rotation.z = -lean;
        if (bh > 0.2) box(g, '#f1d48a', at + bw / 2 + lean * 0.12, y + bh * 0.7, 0.105, bw * 0.8, 0.012, 0.004).rotation.z = -lean;
        at += bw + 0.006 + lean * 0.2;
      }
    }
  }
  box(g, oak, 0, 1.52, 0, w + 0.06, 0.04, 0.26);
  for (let i = 0; i < 3; i++) disc(g, ['#c46b45', '#8fa66a', '#d8b48a'][(seed + i) % 3]!, -0.3 + i * 0.28, 1.6, 0, 0.05, 0.1);
  return g;
}

export function barrel(p: T.Object3D, r: Random, x: number, z: number, radius: number, height: number, flowers: boolean) {
  const g = group(p, x, 0, z);
  disc(g, '#9a6036', 0, height / 2, 0, radius * 0.94, height);
  disc(g, '#a76a3d', 0, height / 2, 0, radius, height * 0.62);
  for (const y of [0.1, 0.32, 0.68, 0.9]) disc(g, '#3f3633', 0, height * y, 0, radius * (y > 0.2 && y < 0.8 ? 1.02 : 0.97), 0.025);
  disc(g, '#6b4025', 0, height + 0.002, 0, radius * 0.86, 0.01);
  if (flowers) bloom(g, r, 0, height + 0.02, 0, radius * 1.6, radius * 1.6, 16, ['#ffd23f', '#ffe678', '#fff7e6', '#ffb43a']);
  return g;
}

export function pot(p: T.Object3D, r: Random, x: number, y: number, z: number) {
  const g = group(p, x, y, z);
  disc(g, '#c7643c', 0, 0.07, 0, 0.075, 0.14);
  disc(g, '#b0532f', 0, 0.14, 0, 0.088, 0.03);
  bloom(g, r, 0, 0.16, 0, 0.16, 0.16, 7, ['#ff8fb0', '#fff8ec', '#c98ef0']);
  return g;
}

export function crate(p: T.Object3D, r: Random, x: number, z: number, parcel: boolean) {
  const g = group(p, x, 0, z);
  g.name = 'crate';
  const s = 0.42;
  box(g, '#b07a48', 0, s / 2, 0, s, s, s);
  for (const y of [0.08, 0.21, 0.34]) {
    box(g, '#c48d58', 0, y, s / 2 + 0.006, s, 0.1, 0.012);
    box(g, '#c48d58', s / 2 + 0.006, y, 0, 0.012, 0.1, s);
  }
  for (const c of [-1, 1]) {
    box(g, '#7d522f', c * (s / 2 - 0.02), s / 2, s / 2 + 0.014, 0.04, s, 0.012);
    box(g, '#7d522f', s / 2 + 0.014, s / 2, c * (s / 2 - 0.02), 0.012, s, 0.04);
  }
  if (!parcel) return g;
  const box_ = group(g, 0.02, s, 0.02);
  box_.rotation.y = 0.25;
  box(box_, '#c9a06a', 0, 0.11, 0, 0.3, 0.22, 0.24);
  box(box_, '#f0e2c0', 0, 0.11, 0, 0.305, 0.225, 0.03);
  box(box_, '#f0e2c0', 0, 0.11, 0, 0.03, 0.225, 0.245);
  ball(box_, '#a8282c', 0, 0.225, 0, 0.03, 0.012, 0.03);
  box(box_, '#fff5df', 0.09, 0.15, 0.122, 0.08, 0.05, 0.004).rotation.z = 0.12;
  const small = group(g, -0.1, s, -0.08);
  small.rotation.y = -0.3;
  bloom(small, r, 0, 0.02, 0, 0.12, 0.1, 4, ['#ff8fb0', '#ffd15c']);
  return g;
}
