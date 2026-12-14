import * as T from 'three';
import { ball, beam, bevelBox, box, disc, group, panel, point, shape, v } from './models.ts';
import { paper } from './paint.ts';
import { finishSurface } from './surfaces.ts';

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
  g.name = 'recessed-window';
  const r = w / 2,
    top = arch ? h + r : h;
  box(g, timber, 0, h / 2, 0, w + 0.1, h + 0.06, 0.03);
  if (arch) facing(disc(g, timber, 0, h, 0, r + 0.05, 0.03));
  box(g, ember, 0, h / 2, 0.017, w, h, 0.004);
  if (arch) facing(disc(g, ember, 0, h, 0.017, r, 0.004));
  box(g, core, 0, h * 0.48, 0.02, w * 0.72, h * 0.78, 0.003);
  if (arch) facing(disc(g, core, 0, h, 0.02, r * 0.72, 0.003));
  box(g, '!#e4ad61', 0, h * 0.28, 0.022, w * 0.78, h * 0.3, 0.002);
  // A shadowed inner shelf and distinct objects read through the warm panes.
  // Everything remains behind the dressed frame and inside its existing sill.
  if (w > 0.35) {
    bevelBox(g, oakDark, 0, h * 0.27, 0.034, w * 0.82, 0.025, 0.07);
    for (let i = 0; i < 4; i++) {
      const height = h * (0.16 + (i % 3) * 0.045);
      bevelBox(g, ['#657b68', '#9d5140', '#c49b54', '#566b8a'][i]!, -w * 0.31 + i * w * 0.115,
        h * 0.28 + height / 2, 0.04, w * 0.08, height, 0.045);
    }
  }
  for (const side of [-1, 1]) {
    bevelBox(g, timber, side * (w / 2 + 0.018), h / 2, 0.038, 0.065, h + 0.03, 0.1);
    if (sill && w > 0.35) {
      bevelBox(g, oakDark, side * (w / 2 + 0.065), h * 0.45, 0.043, 0.065, h * 0.73, 0.095);
      for (let row = 0; row < 4; row++)
        bevelBox(g, oak, side * (w / 2 + 0.065), h * (0.18 + row * 0.17), 0.093, 0.06, 0.028, 0.004);
    }
  }
  box(g, timber, 0, top / 2, 0.026, 0.026, top, 0.014);
  box(g, timber, 0, h * 0.5, 0.026, w, 0.024, 0.014);
  if (arch) box(g, timber, 0, h, 0.026, w, 0.024, 0.014);
  if (w > 0.4)
    for (const s of [-1, 1]) {
      const reach = h + (arch ? Math.sqrt(r * r - (w / 4) ** 2) : 0);
      box(g, timber, (s * w) / 4, reach / 2, 0.026, 0.02, reach, 0.012);
    }
  if (sill) bevelBox(g, '#7a4529', 0, -0.04, 0.04, w + 0.2, 0.05, 0.11);
  finishSurface(g, 'timber', mesh => [timber, oak, oakDark, '#7a4529'].includes(mesh.userData.tint));
  return g;
}

export function bloom(p: T.Object3D, r: Random, x: number, y: number, z: number, w: number, d: number, n: number, colors: readonly string[]) {
  const g = group(p, x, y, z);
  for (let i = 0; i < n; i++) {
    const s = 0.05 + r() * 0.04;
    ball(g, pick(r, leaf), (r() - 0.5) * w, r() * 0.06, (r() - 0.5) * d, s, s * 0.3, s * 0.65)
      .rotation.set((r() - 0.5) * 0.7, r() * Math.PI, (r() - 0.5) * 0.6);
  }
  for (let i = 0; i < n; i++) {
    const bx = (r() - 0.5) * w,
      by = 0.05 + r() * 0.07,
      bz = (r() - 0.5) * d + 0.02;
    const color = pick(r, colors), radius = 0.025 + r() * 0.012;
    beam(g, '#506d39', v(bx, 0, bz), v(bx, by, bz), 0.003);
    for (let petal = 0; petal < 5; petal++) {
      const a = petal * Math.PI * 2 / 5;
      ball(g, color, bx + Math.cos(a) * radius * 0.6, by, bz + Math.sin(a) * radius * 0.6,
        radius, 0.012, radius * 0.7).rotation.y = -a;
    }
    ball(g, '#e8b846', bx, by + 0.012, bz, 0.012, 0.008, 0.012);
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
  const g = group(p, x + 0.135, 0, 0);
  g.name = 'sign';
  const reach = z + 0.65, yaw = 0.14, barY = y + 0.33;
  const rail = group(g, 0, barY, reach);
  rail.rotation.y = yaw;
  beam(rail, iron, v(-0.74), v(0.74), 0.023);
  const ring = new T.TorusGeometry(1, 0.22, 5, 12);
  for (const s of [-1, 1]) {
    const bx = s * 0.65 * Math.cos(yaw), end = reach - s * 0.65 * Math.sin(yaw);
    const arm = group(g, bx, barY, 0);
    box(arm, iron, 0, -0.19, 0.052, 0.068, 0.43, 0.034);
    beam(arm, iron, v(0, 0, 0.05), v(0, 0, end), 0.019);
    beam(arm, iron, v(0, -0.32, 0.06), v(0, 0, end - 0.09), 0.016);
    facing(disc(arm, '#cd9148', 0, -0.36, 0.07, 0.017, 0.012));
    const scroll = shape(arm, ring, iron, 0, -0.1, 0.16, 0.08);
    scroll.rotation.y = Math.PI / 2;
    disc(rail, '#bc7836', s * 0.687, 0, 0, 0.033, 0.032).rotation.z = Math.PI / 2;
    ball(rail, iron, s * 0.74, 0, 0, 0.045);
    ball(rail, '#eda84a', s * 0.78, 0, 0, 0.015);
    const hook = s * 0.45;
    for (let i = 0; i < 3; i++) {
      const link = shape(rail, ring, iron, hook, -0.018 - i * 0.047, 0, 0.027, 0.037, 0.027);
      link.rotation.y = i % 2 ? 0 : Math.PI / 2;
    }
    box(rail, iron, hook, -0.119, 0, 0.043, 0.062, 0.11);
    facing(disc(rail, '#e7ab55', hook, -0.135, 0.056, 0.013, 0.01));
  }
  const board = group(rail, 0, y - barY, 0);
  const outline = new T.Shape();
  outline.moveTo(-0.66, 0.208);
  outline.lineTo(0.66, 0.208);
  outline.lineTo(0.768, 0.1);
  outline.lineTo(0.768, -0.1);
  outline.lineTo(0.66, -0.208);
  outline.lineTo(-0.66, -0.208);
  outline.lineTo(-0.768, -0.1);
  outline.lineTo(-0.768, 0.1);
  outline.closePath();
  const oakBlank = new T.ExtrudeGeometry(outline, { depth: 0.064, bevelSize: 0.022, bevelThickness: 0.018, bevelSegments: 2 });
  shape(board, oakBlank.translate(0, 0, -0.032), '#9f6036', 0, 0, 0);
  panel(board, new T.MeshStandardMaterial({ map: signLabel(label, seed), roughness: 0.82, alphaTest: 0.5 }), 0, 0, 0.051, 1.536, 0.416);
  finishSurface(g, 'timber', mesh => mesh.userData.tint === '#9f6036');
  finishSurface(g, 'metal', mesh => [iron, '#cd9148', '#bc7836', '#eda84a', '#e7ab55'].includes(mesh.userData.tint));
  return g;
}

function signLabel(label: string, seed: number) {
  const { c, dab, wash, finish, random } = paper(768, 208, seed);
  const rim = (d: number) => {
    const corner = 54 + 0.42 * d;
    c.beginPath();
    c.moveTo(corner, d);
    c.lineTo(768 - corner, d);
    c.lineTo(768 - d, corner);
    c.lineTo(768 - d, 208 - corner);
    c.lineTo(768 - corner, 208 - d);
    c.lineTo(corner, 208 - d);
    c.lineTo(d, 208 - corner);
    c.lineTo(d, corner);
    c.closePath();
  };
  rim(0);
  c.clip();
  c.fillStyle = wash(['#d79852', '#86502c', '#ad6b38', '#62361f']);
  c.fillRect(0, 0, 768, 208);
  rim(14);
  c.strokeStyle = wash(['#572a16', '#7e4523', '#d78e48']);
  c.lineWidth = 10;
  c.stroke();
  c.fillStyle = wash(['#29140f', '#432316', '#512e1d', '#341910']);
  c.fill();
  for (let i = 0; i < 110; i++) {
    const x = random() * 900 - 200, y = random() * 208;
    c.beginPath();
    c.moveTo(x, y);
    c.bezierCurveTo(x + 86, y - random() * 9, x + 165, y + random() * 8, x + 280, y - 2);
    c.strokeStyle = random() < 0.5 ? '#f8b36a1c' : '#1c0b0838';
    c.lineWidth = 0.6 + random() * 2.8;
    c.stroke();
  }
  rim(23);
  c.lineWidth = 2;
  c.strokeStyle = '#de9a4e99';
  c.stroke();
  for (const [x, y] of [[106, 73], [74, 132], [138, 132]] as const) {
    c.save();
    c.translate(x, y);
    c.lineJoin = 'round';
    c.strokeStyle = '#ffcb6b';
    c.lineWidth = 5;
    c.beginPath();
    c.moveTo(0, -31);
    c.lineTo(27, -16);
    c.lineTo(27, 15);
    c.lineTo(0, 31);
    c.lineTo(-27, 15);
    c.lineTo(-27, -16);
    c.closePath();
    c.stroke();
    c.beginPath();
    c.moveTo(-27, -16);
    c.lineTo(0, 0);
    c.lineTo(27, -16);
    c.lineTo(27, 15);
    c.lineTo(0, 31);
    c.lineTo(-27, 15);
    c.lineTo(-27, -16);
    c.fillStyle = '#efa43e';
    c.fill();
    c.beginPath();
    c.moveTo(-27, -16);
    c.lineTo(0, 0);
    c.lineTo(0, 31);
    c.lineTo(-27, 15);
    c.fillStyle = '#ffe497';
    c.fill();
    c.restore();
  }
  for (const y of [31, 177]) {
    dab('#ffcc74', 448, y, 5, 3);
    for (const side of [-1, 1]) dab('#d49651', 448 + side * 38, y, 28, 1);
  }
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  const type = (size: number) => `bold ${size}px Georgia, "Times New Roman", serif`;
  c.font = type(100);
  const width = c.measureText(label).width;
  let lines = [label];
  if (width > 740) {
    const letters = Array.from(label);
    const mid = letters.length / 2;
    const cuts = letters.flatMap((letter, i) => /[-_./ ]/.test(letter) ? [i + 1] : []);
    const nearest = cuts.sort((a, b) => Math.abs(a - mid) - Math.abs(b - mid))[0];
    const cut = nearest && Math.abs(nearest - mid) < mid * 0.35 ? nearest : Math.ceil(mid);
    lines = [letters.slice(0, cut).join(''), letters.slice(cut).join('')];
  }
  c.font = type(lines.length === 2 ? 68 : Math.min(116, Math.max(88, 57000 / width)));
  for (const [i, line] of lines.entries()) {
    const y = lines.length === 2 ? 74 + i * 66 : 106;
    c.fillStyle = '#1f0d06';
    c.fillText(line, 452, y + 5, 532);
    c.fillStyle = '#bb6929';
    c.fillText(line, 450, y + 2, 532);
    c.fillStyle = wash(['#ffdb86', '#fff5cf', '#ffe498'], y - 42, 84);
    c.fillText(line, 449, y, 532);
  }
  const texture = finish(10);
  texture.anisotropy = 4;
  return texture;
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
  finishSurface(g, 'metal');
  return g;
}

export function craftCounter(p: T.Object3D, r: Random, x: number, z: number) {
  const g = group(p, x, 0, z);
  g.name = 'counter';
  const w = 1.32,
    d = 0.36,
    top = 0.57,
    lip = d / 2 + 0.03,
    brass = '#d9a441',
    steel = '#aeb6ba';
  box(g, oak, 0, 0.54, 0.02, w + 0.06, 0.06, d + 0.04);
  beam(g, oakDark, v(-w / 2 - 0.03, 0.54, lip), v(w / 2 + 0.03, 0.54, lip), 0.032);
  for (const s of [-1, 1]) box(g, oakDark, s * (w / 2 + 0.03), 0.54, 0.02, 0.014, 0.064, d + 0.045);
  for (let i = 1; i < 4; i++) box(g, '#7d4a2b', -w / 2 + (i * w) / 4, top + 0.001, 0.02, 0.006, 0.003, d + 0.04);
  for (const lx of [-0.6, 0.6])
    for (const lz of [-0.14, 0.14]) {
      disc(g, oakDark, lx, 0.27, lz, 0.04, 0.5);
      for (const y of [0.08, 0.36]) disc(g, oak, lx, y, lz, 0.052, 0.035);
      disc(g, '#4a2a1b', lx, 0.015, lz, 0.05, 0.03);
    }
  box(g, oakDark, 0, 0.455, 0.15, w - 0.1, 0.11, 0.03);
  for (const dx of [-0.37, 0, 0.37]) {
    box(g, oak, dx, 0.455, 0.17, 0.33, 0.08, 0.014);
    box(g, brass, dx, 0.455, 0.181, 0.075, 0.014, 0.01);
    for (const s of [-1, 1]) ball(g, brass, dx + s * 0.04, 0.455, 0.181, 0.011);
  }
  for (const s of [-1, 1]) {
    box(g, oak, s * 0.6, 0.36, 0, 0.035, 0.1, d - 0.08);
    box(g, oak, s * 0.6, 0.1, 0, 0.035, 0.05, d - 0.08);
  }
  box(g, oakDark, 0, 0.1, 0.04, w - 0.1, 0.035, 0.22);
  const shelf = 0.1175;
  for (const [rx, ry, c] of [
    [-0.45, 0, '#f3e4bf'],
    [-0.39, 0, '#a9c6dc'],
    [-0.42, 0.052, '#e9d3a2'],
  ] as const) {
    disc(g, c, rx, shelf + 0.028 + ry, 0.04, 0.028, 0.22).rotation.x = Math.PI / 2;
    disc(g, '#b0473f', rx, shelf + 0.028 + ry, 0.06, 0.03, 0.012).rotation.x = Math.PI / 2;
  }
  box(g, '#e8be82', -0.14, shelf + 0.04, 0.08, 0.08, 0.08, 0.08);
  box(g, '#d7a265', -0.04, shelf + 0.04, 0.06, 0.08, 0.08, 0.08).rotation.y = 0.3;
  box(g, '#f2d29b', -0.1, shelf + 0.12, 0.07, 0.08, 0.08, 0.08).rotation.y = -0.2;
  box(g, '#9c5d34', 0.32, shelf + 0.06, 0.03, 0.3, 0.12, 0.2);
  box(g, '#7d4a2b', 0.32, shelf + 0.1, 0.131, 0.3, 0.012, 0.004);
  for (const s of [-1, 1]) box(g, '#3c3634', 0.32 + s * 0.1, shelf + 0.14, 0.03, 0.014, 0.06, 0.014);
  box(g, '#3c3634', 0.32, shelf + 0.17, 0.03, 0.22, 0.02, 0.02);
  disc(g, '#c59158', 0.22, shelf + 0.15, 0.03, 0.012, 0.12).rotation.z = 0.5;

  const vise = group(g, 0.56, 0.47, lip + 0.045);
  box(vise, oakDark, 0, 0, 0, 0.16, 0.1, 0.035);
  beam(vise, iron, v(0, 0.005, -0.05), v(0, 0.005, 0.06), 0.012);
  beam(vise, '#c59158', v(-0.08, 0.005, 0.06), v(0.08, 0.005, 0.06), 0.008);
  for (const s of [-1, 1]) ball(vise, oakDark, s * 0.085, 0.005, 0.06, 0.016);
  const saw = group(g, -0.63, 0.4, 0.01);
  disc(saw, iron, 0.012, 0.03, 0, 0.008, 0.03).rotation.z = Math.PI / 2;
  box(saw, oak, 0, 0, 0, 0.018, 0.07, 0.09);
  box(saw, steel, 0.003, -0.14, 0.005, 0.005, 0.22, 0.085);
  box(saw, '#7f878b', 0.003, -0.25, 0.005, 0.006, 0.006, 0.06);

  const { c, finish } = paper(256, 100, 23);
  c.fillStyle = '#f3e4bf';
  c.fillRect(0, 0, 256, 100);
  c.strokeStyle = '#c4a271';
  c.lineWidth = 3;
  c.strokeRect(6, 6, 244, 88);
  c.strokeStyle = '#3f5f86';
  c.lineJoin = 'round';
  const iso = (cx: number, cy: number, s: number) => {
    const h = s * 0.87;
    c.beginPath();
    c.moveTo(cx, cy - s);
    c.lineTo(cx + h, cy - s / 2);
    c.lineTo(cx + h, cy + s / 2);
    c.lineTo(cx, cy + s);
    c.lineTo(cx - h, cy + s / 2);
    c.lineTo(cx - h, cy - s / 2);
    c.closePath();
    c.moveTo(cx - h, cy - s / 2);
    c.lineTo(cx, cy);
    c.lineTo(cx + h, cy - s / 2);
    c.moveTo(cx, cy);
    c.lineTo(cx, cy + s);
    c.stroke();
  };
  c.lineWidth = 2.5;
  iso(66, 48, 26);
  c.lineWidth = 2;
  for (const [ix, iy] of [
    [188, 34],
    [174, 60],
    [202, 60],
  ] as const)
    iso(ix, iy, 13);
  c.lineWidth = 1.5;
  c.beginPath();
  for (const [ax, ay, bx, by] of [
    [40, 86, 92, 86],
    [40, 82, 40, 90],
    [92, 82, 92, 90],
    [112, 22, 112, 74],
    [108, 22, 116, 22],
    [108, 74, 116, 74],
    [140, 84, 236, 84],
    [140, 90, 210, 90],
  ] as const) {
    c.moveTo(ax, ay);
    c.lineTo(bx, by);
  }
  c.stroke();
  const plan = group(g, -0.02, top, 0.05);
  plan.rotation.y = 0.05;
  panel(plan, new T.MeshStandardMaterial({ map: finish(8), roughness: 0.95 }), 0, 0.003, 0, 0.62, 0.24).rotation.x = -Math.PI / 2;
  for (const s of [-1, 1]) disc(plan, '#e9d3a2', s * 0.32, 0.022, 0, 0.022, 0.26).rotation.x = Math.PI / 2;

  const piece = group(g, 0, top + 0.006, -0.048);
  piece.name = 'workpiece';
  piece.rotation.y = -0.12;
  box(piece, '#d9a46a', 0, 0.035, 0, 0.15, 0.07, 0.12);
  box(piece, '#7a4a2c', 0, 0.0705, 0, 0.12, 0.002, 0.09);
  for (const a of [-1, 1]) for (const b of [-1, 1]) box(piece, brass, a * 0.07, 0.035, b * 0.055, 0.016, 0.074, 0.016);
  const lid = box(g, '#e2b47c', -0.19, top + 0.012, 0.14, 0.15, 0.012, 0.11);
  lid.rotation.y = 0.35;
  const chisel = group(g, 0.2, top + 0.012, 0.15);
  chisel.rotation.y = 0.55;
  disc(chisel, '#c59158', -0.04, 0, 0, 0.011, 0.08).rotation.z = Math.PI / 2;
  box(chisel, steel, 0.035, -0.004, 0, 0.07, 0.005, 0.016);
  const mallet = group(g, -0.33, top + 0.025, 0.06);
  mallet.rotation.y = 0.5;
  disc(mallet, '#c59158', 0, -0.01, 0, 0.014, 0.26).rotation.z = Math.PI / 2;
  box(mallet, oakDark, -0.13, 0, 0, 0.07, 0.05, 0.11);
  box(g, '#e8c25a', 0.04, top + 0.004, lip - 0.015, 0.36, 0.006, 0.024);
  for (let i = 0; i < 7; i++) box(g, '#5a4632', -0.12 + i * 0.053, top + 0.0075, lip - 0.02, 0.003, 0.002, 0.012);

  for (const [bx, by, bz, c] of [
    [0.36, 0, 0.06, '#e8be82'],
    [0.46, 0, 0.04, '#d7a265'],
    [0.41, 0.09, 0.05, '#f2d29b'],
    [0.53, 0, -0.08, '#c98f54'],
  ] as const)
    box(g, c, bx, top + 0.045 + by, bz, 0.09, 0.09, 0.09).rotation.y = (r() - 0.5) * 0.5;
  disc(g, '#24303a', 0.3, top + 0.025, -0.09, 0.03, 0.05);
  disc(g, '#3a4a58', 0.3, top + 0.052, -0.09, 0.014, 0.008);
  const quill = ball(g, '#fbf7ee', 0.32, top + 0.1, -0.09, 0.018, 0.1, 0.01);
  quill.rotation.z = -0.4;
  disc(g, '#7d9fb0', -0.56, top + 0.04, 0.07, 0.034, 0.08);
  for (const [tx, tz, c] of [
    [-0.57, 0.06, '#c59158'],
    [-0.55, 0.08, '#cc4842'],
    [-0.56, 0.07, '#3f6aa0'],
  ] as const) {
    const tool = disc(g, c, tx, top + 0.11, tz, 0.007, 0.13);
    tool.rotation.z = (tx + 0.56) * 12;
  }
  disc(g, '#f3ead8', -0.48, top + 0.04, -0.1, 0.03, 0.08);
  ball(g, hot, -0.48, top + 0.1, -0.1, 0.014, 0.026, 0.014);
  for (let i = 0; i < 6; i++) ball(g, '#f0c88f', -0.15 + r() * 0.35, top + 0.008, 0.13 + r() * 0.04, 0.02, 0.006, 0.012);
  finishSurface(g, 'timber', mesh => [oak, oakDark, '#7d4a2b', '#4a2a1b', '#9c5d34', '#c59158', '#d9a46a', '#7a4a2c', '#e2b47c', '#e8be82', '#d7a265', '#f2d29b', '#c98f54'].includes(mesh.userData.tint));
  finishSurface(g, 'metal', mesh => [iron, brass, steel, '#7f878b', '#3c3634'].includes(mesh.userData.tint));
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
  finishSurface(g, 'timber', mesh => [oak, oakDark, '#7a4a2e'].includes(mesh.userData.tint));
  finishSurface(g, 'fabric', mesh => spines.includes(mesh.userData.tint));
  finishSurface(g, 'metal', mesh => mesh.userData.tint === '#e0a23f');
  return g;
}

export function barrel(p: T.Object3D, r: Random, x: number, z: number, radius: number, height: number, flowers: boolean) {
  const g = group(p, x, 0, z);
  g.name = 'staved-barrel';
  disc(g, '#9a6036', 0, height / 2, 0, radius * 0.94, height);
  disc(g, '#a76a3d', 0, height / 2, 0, radius, height * 0.62);
  for (const y of [0.1, 0.32, 0.68, 0.9]) disc(g, '#3f3633', 0, height * y, 0, radius * (y > 0.2 && y < 0.8 ? 1.02 : 0.97), 0.025);
  disc(g, '#6b4025', 0, height + 0.002, 0, radius * 0.86, 0.01);
  for (let i = 0; i < 12; i++) {
    const a = i * Math.PI / 6, stave = group(g);
    stave.rotation.y = a;
    bevelBox(stave, i % 2 ? '#a76a3d' : '#9a6036', 0, height / 2, radius * 0.98,
      radius * 0.44, height * 0.61, radius * 0.04);
    box(stave, '#70452c', radius * 0.23, height / 2, radius * 1.001, 0.008, height * 0.61, 0.003);
    for (const y of [0.32, 0.68]) ball(stave, '#79715b', 0, height * y, radius * 1.017, 0.009, 0.009, 0.003);
  }
  for (const side of [-1, 1])
    box(g, '#9a6036', side * radius * 0.34, height + 0.007, 0, radius * 0.015, 0.002, radius * 1.55);
  finishSurface(g, 'timber');
  finishSurface(g, 'metal', mesh => ['#3f3633', '#79715b'].includes(mesh.userData.tint));
  if (flowers) bloom(g, r, 0, height + 0.02, 0, radius * 1.6, radius * 1.6, 16, ['#ffd23f', '#ffe678', '#fff7e6', '#ffb43a']);
  return g;
}

export function pot(p: T.Object3D, r: Random, x: number, y: number, z: number) {
  const g = group(p, x, y, z);
  disc(g, '#c7643c', 0, 0.07, 0, 0.075, 0.14);
  disc(g, '#b0532f', 0, 0.14, 0, 0.088, 0.03);
  finishSurface(g, 'terracotta');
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
  finishSurface(g, 'timber');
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
