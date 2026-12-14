import * as T from 'three';
import { railing } from './estateFacade.ts';
import { ball, beam, box, disc, group, lathe, point, shape, tau, v } from './models.ts';
import { brush } from './paint.ts';

const cream = '#f1ddb2',
  ashlar = '#d9c7a0',
  stone = '#b3aa9b',
  royal = '#2c3a8f',
  navy = '#1f2766',
  gold = '#eab84a',
  brass = '#c98f35',
  wood = '#5b3424',
  glow = '!#ffc65e',
  iron = '#eef2e4',
  sage = '#5d8c74';

const meridian = new T.TorusGeometry(1, 0.022, 4, 18, Math.PI / 2);
const hoop = new T.TorusGeometry(1, 0.025, 4, 48);
const vault = new T.CylinderGeometry(1, 1, 1, 18, 1, true, 0, Math.PI).rotateZ(Math.PI / 2);
const archGlass = new T.CircleGeometry(1, 18, 0, Math.PI);
const archRib = new T.TorusGeometry(1, 0.03, 4, 18, Math.PI);

function arched(p: T.Object3D, x: number, y: number, z: number, w: number, h: number, frame: string) {
  const win = group(p, x, y, z);
  box(win, frame, 0, 0, 0, w + 0.12, h, 0.08);
  disc(win, frame, 0, h / 2, 0, w / 2 + 0.06, 0.08).rotation.x = Math.PI / 2;
  box(win, glow, 0, 0, 0.04, w, h - 0.06, 0.02);
  disc(win, glow, 0, h / 2, 0.04, w / 2, 0.02).rotation.x = Math.PI / 2;
  box(win, frame, 0, 0.05, 0.06, 0.03, h + w / 2, 0.02);
  for (const y of [-h / 4, h / 4]) box(win, frame, 0, y, 0.06, w, 0.03, 0.02);
  box(win, stone, 0, -h / 2 - 0.05, 0.05, w + 0.22, 0.07, 0.14);
  return win;
}

function star(p: T.Object3D, at: T.Vector3, size: number) {
  const s = group(p, at.x, at.y, at.z);
  s.quaternion.setFromUnitVectors(v(0, 0, 1), at.clone().normalize());
  box(s, gold, 0, 0, 0, size, size * 0.22, 0.02);
  box(s, gold, 0, 0, 0, size * 0.22, size, 0.02);
  box(s, '!#ffe08a', 0, 0, 0.01, size * 0.32, size * 0.32, 0.02).rotation.z = Math.PI / 4;
}

export function springObservatory(parent: T.Group) {
  const o = group(parent);
  o.name = 'spring-observatory';
  lathe(o, stone, [[0, 0], [1.8, 0], [1.8, 0.26], [1.72, 0.34], [0, 0.34]]);
  lathe(o, cream, [[0, 0.33], [1.62, 0.33], [1.62, 2.4], [0, 2.4]]);
  lathe(o, gold, [[0, 2.38], [1.68, 2.38], [1.68, 2.48], [0, 2.48]]);
  lathe(o, royal, [[0, 2.47], [1.64, 2.47], [1.64, 2.92], [0, 2.92]]);
  lathe(o, gold, [[0, 2.9], [1.74, 2.9], [1.8, 2.97], [1.8, 3.04], [0, 3.04]]);
  railing(o, 1.74, 3.03, gold, 24);
  const dome = 1.52,
    base = 3.03;
  const profile: number[][] = [];
  for (let i = 0; i <= 12; i++) {
    const a = (i / 12) * (Math.PI / 2);
    profile.push([dome * Math.cos(a), base + dome * Math.sin(a)]);
  }
  profile.push([0, base + dome]);
  lathe(o, royal, profile);

  for (let i = 0; i < 8; i++) {
    const a = (i * tau) / 8;
    const bay = group(o);
    bay.rotation.y = a;
    if (i === 0) {
      const door = group(bay, 0, 0, 1.6);
      door.name = 'door';
      box(door, stone, 0, 0.98, 0, 1.08, 1.3, 0.14);
      disc(door, stone, 0, 1.6, 0, 0.54, 0.14).rotation.x = Math.PI / 2;
      box(door, navy, 0, 0.98, 0.06, 0.78, 1.28, 0.06);
      disc(door, glow, 0, 1.62, 0.06, 0.39, 0.04).rotation.x = Math.PI / 2;
      box(door, gold, 0, 1.62, 0.1, 0.8, 0.04, 0.02);
      box(door, gold, 0, 0.98, 0.1, 0.03, 1.2, 0.02);
      for (const s of [-1, 1]) ball(door, gold, s * 0.09, 1.0, 0.12, 0.04);
      box(door, stone, 0, 0.37, 0.08, 1.2, 0.06, 0.2);
      box(door, gold, 0, 2.15, 0.06, 0.14, 0.14, 0.04).rotation.z = Math.PI / 4;
    } else arched(bay, 0, 1.3, 1.6, 0.5, 1.05, navy);
    const pier = group(o);
    pier.rotation.y = a + tau / 16;
    box(pier, ashlar, 0, 1.37, 1.6, 0.22, 2.06, 0.1);
    box(pier, gold, 0, 2.7, 1.63, 0.1, 0.1, 0.04).rotation.z = Math.PI / 4;
    const port = group(o);
    port.rotation.y = a;
    disc(port, gold, 0, 2.7, 1.63, 0.15, 0.05).rotation.x = Math.PI / 2;
    disc(port, glow, 0, 2.7, 1.66, 0.11, 0.02).rotation.x = Math.PI / 2;
  }

  const cap = group(o, 0, base, 0);
  cap.name = 'cap';
  for (let i = 0; i < 8; i++) {
    const rib = group(cap);
    rib.rotation.y = (i * tau) / 8 + tau / 16;
    shape(rib, meridian, gold, 0, 0, 0, dome + 0.01, dome + 0.01, dome + 0.01);
  }
  for (const lat of [0.04, 0.55, 1.05]) {
    const r = (dome + 0.01) * Math.cos(lat);
    shape(cap, hoop, gold, 0, dome * Math.sin(lat), 0, r, r, r).rotation.x = Math.PI / 2;
  }

  const sky = brush(7);
  const ray = (lat: number, lon: number, r = dome + 0.015) =>
    v(r * Math.cos(lat) * Math.sin(lon), r * Math.sin(lat), r * Math.cos(lat) * Math.cos(lon));
  for (let i = 0; i < 26; i++) {
    const lon = sky() * tau;
    star(cap, ray(0.12 + sky() * 1.15, lon), 0.1 + sky() * 0.08);
  }
  const plough = [[0.3, -0.9], [0.5, -0.75], [0.62, -0.52], [0.52, -0.3], [0.78, -0.18], [0.92, -0.42]] as const;
  plough.forEach(([lat, lon], i) => {
    star(cap, ray(lat, lon), 0.15);
    const next = plough[i + 1];
    if (next) beam(cap, gold, ray(lat, lon, dome + 0.03), ray(next[0], next[1], dome + 0.03), 0.012);
  });

  const scope = group(cap, -0.5, 1.02, 0.5);
  scope.name = 'telescope';
  scope.rotation.set(0.3, 0, 0.72);
  disc(scope, navy, 0, 0.05, 0, 0.3, 0.3);
  disc(scope, brass, 0, 0.75, 0, 0.21, 1.6);
  for (let i = 0; i < 3; i++) disc(scope, gold, 0, 0.25 + i * 0.5, 0, 0.235, 0.08);
  disc(scope, gold, 0, 1.58, 0, 0.27, 0.2);
  disc(scope, '!#9fe4ea', 0, 1.69, 0, 0.21, 0.02);
  disc(scope, brass, 0, -0.05, 0, 0.12, 0.3);

  disc(o, gold, 0, base + dome + 0.04, 0, 0.2, 0.08);
  disc(o, royal, 0, base + dome + 0.14, 0, 0.14, 0.14);
  point(o, gold, 0, base + dome + 0.48, 0, 0.1, 0.55);
  ball(o, gold, 0, base + dome + 0.8, 0, 0.07);
  star(group(o, 0, base + dome + 0.95, 0), v(0, 0, 0.001), 0.2);
}

export function springGlasshouse(parent: T.Group) {
  const g = group(parent, 0, 0, -0.42);
  g.name = 'spring-glasshouse';
  const glass = new T.MeshLambertMaterial({
    color: '#bfe8d6', transparent: true, opacity: 0.38, depthWrite: false, side: T.DoubleSide,
  });
  const w = 3.92,
    half = 1.0,
    sill = 0.5,
    eave = 1.55,
    rise = 0.82;

  box(g, stone, 0, sill / 2, 0, w, sill, 2 * half);
  box(g, '#e8e0cf', 0, sill + 0.03, 0, w + 0.08, 0.06, 2 * half + 0.08);
  box(g, '#9d9485', 0, 0.06, 0, w + 0.06, 0.12, 2 * half + 0.06);
  box(g, glass, 0, (sill + eave) / 2 + 0.03, 0, w - 0.04, eave - sill - 0.06, 2 * half - 0.04);
  shape(g, vault, glass, 0, eave, 0, w - 0.04, rise, half - 0.02);
  for (const s of [-1, 1]) {
    const end = group(g, s * (w / 2 - 0.02), eave, 0);
    end.rotation.y = (s * Math.PI) / 2;
    shape(end, archGlass, glass, 0, 0, 0, half, rise, 1);
    for (let i = -2; i <= 2; i++) {
      const x = (i * half) / 2.5;
      const top = rise * Math.sqrt(1 - (x / half) ** 2);
      box(end, iron, x, top / 2, 0.01, 0.035, top, 0.04);
    }
  }

  const n = 11;
  for (let i = 0; i < n; i++) {
    const x = -w / 2 + (i * w) / (n - 1);
    const rib = group(g, x, eave, 0);
    rib.rotation.y = Math.PI / 2;
    shape(rib, archRib, iron, 0, 0, 0, half, rise, 1);
    for (const s of [-1, 1]) box(g, iron, x, (sill + eave) / 2, s * half, 0.05, eave - sill, 0.05);
  }
  for (const s of [-1, 1]) {
    for (const y of [sill + 0.06, 0.98, eave]) box(g, iron, 0, y, s * half, w, 0.04, 0.05);
    for (const z of [-half, half]) box(g, iron, s * (w / 2), (sill + eave) / 2, z, 0.06, eave - sill, 0.06);
    for (let i = 1; i < 3; i++) box(g, iron, s * (w / 2), (sill + eave) / 2, -half + (i * 2 * half) / 3, 0.04, eave - sill, 0.04);
    box(g, iron, s * (w / 2), 0.98, 0, 0.04, 0.04, 2 * half);
    ball(g, gold, s * (w / 2 - 0.05), eave + rise + 0.12, 0, 0.07);
    disc(g, iron, s * (w / 2 - 0.05), eave + rise + 0.03, 0, 0.035, 0.12);
  }
  box(g, iron, 0, eave + rise, 0, w, 0.05, 0.07);
  for (let i = 0; i < 19; i++) {
    const x = -w / 2 + 0.2 + i * ((w - 0.4) / 18);
    point(g, i % 2 ? iron : gold, x, eave + rise + 0.08, 0, 0.03, 0.12);
  }

  const porch = group(g, 0, 0, half);
  porch.name = 'porch';
  const pw = 1.1,
    pd = 0.45,
    pe = 1.72,
    pr = 0.62;
  box(porch, stone, 0, sill / 2, pd / 2, pw, sill, pd);
  box(porch, '#e8e0cf', 0, sill + 0.03, pd / 2, pw + 0.06, 0.06, pd + 0.06);
  box(porch, glass, 0, (sill + pe) / 2 + 0.03, pd / 2, pw - 0.04, pe - sill - 0.06, pd);
  const pv = group(porch, 0, pe, -0.35 + (pd + 0.35) / 2);
  pv.rotation.y = Math.PI / 2;
  shape(pv, vault, glass, 0, 0, 0, pd + 0.35, pr * 0.85, pw / 2);
  const face = group(porch, 0, pe, pd);
  shape(face, archGlass, glass, 0, 0, 0, pw / 2, pr * 0.85, 1);
  shape(face, archRib, iron, 0, 0, 0.01, pw / 2, pr * 0.85, 1.4);
  shape(face, hoop, gold, 0, 0.26, 0.02, 0.2, 0.2, 1.2);
  disc(face, '#f6d77a', 0, 0.26, 0.015, 0.06, 0.03).rotation.x = Math.PI / 2;
  for (let i = 0; i < 6; i++)
    box(face, gold, 0, 0.26, 0.02, 0.38, 0.018, 0.018).rotation.z = (i * Math.PI) / 6;
  box(face, iron, 0, 0, 0.01, pw, 0.05, 0.05);
  for (const s of [-1, 1]) {
    box(porch, iron, s * (pw / 2), (sill + pe) / 2, pd, 0.06, pe - sill, 0.06);
    box(porch, iron, s * 0.26, (sill + pe) / 2 - 0.05, pd + 0.01, 0.04, pe - sill - 0.1, 0.04);
    box(porch, iron, s * (pw / 2), (sill + pe) / 2, 0.02, 0.05, pe - sill, 0.05);
    ball(porch, gold, s * 0.06, 1.0, pd + 0.04, 0.03);
  }
  box(porch, iron, 0, (sill + pe) / 2 - 0.05, pd + 0.01, 0.05, pe - sill - 0.1, 0.04);
  box(porch, iron, 0, 1.3, pd + 0.01, pw, 0.04, 0.04);
  point(porch, gold, 0, pe + pr * 0.85 + 0.14, pd - 0.05, 0.05, 0.22);
  ball(porch, gold, 0, pe + pr * 0.85 + 0.04, pd - 0.05, 0.06);
  for (let i = 0; i < 3; i++) box(porch, stone, 0, 0.06 + i * 0.12, pd + 0.36 - i * 0.12, pw + 0.3 - i * 0.1, 0.12, 0.24);

  const leafy = ['#2f6b45', '#3f8a4a', '#5aa04f', '#7cb653'] as const;
  const blooms = ['#f6a9c6', '#ffffff', '#ffd85a', '#e77fa7'] as const;
  const soil = brush(3);
  box(g, '#6a4a34', 0, sill + 0.08, -half + 0.3, w - 0.3, 0.12, 0.36);
  box(g, '#6a4a34', 0, sill + 0.08, half - 0.3, w - 0.3, 0.12, 0.36);
  for (let i = 0; i < 14; i++) {
    const x = -w / 2 + 0.35 + (i % 7) * ((w - 0.7) / 6);
    const z = (i < 7 ? -1 : 1) * (half - 0.3);
    const h = 0.25 + soil() * 0.35;
    ball(g, leafy[Math.floor(soil() * leafy.length)]!, x, sill + 0.14 + h / 2, z, 0.2 + soil() * 0.08, h, 0.18);
    if (soil() > 0.35) ball(g, blooms[i % blooms.length]!, x + 0.06, sill + 0.18 + h, z + 0.05, 0.07);
  }
  for (const x of [-1.2, 1.2]) {
    disc(g, '#b85a32', x, sill + 0.15, 0, 0.14, 0.3);
    disc(g, wood, x, sill + 0.55, 0, 0.03, 0.6);
    for (let i = 0; i < 5; i++) {
      const frond = group(g, x, sill + 0.85, 0);
      frond.name = 'frond';
      frond.rotation.set(0.9, (i * tau) / 5, 0);
      ball(frond, '#3f8a4a', 0, 0.22, 0, 0.07, 0.3, 0.03);
    }
  }
  disc(g, sage, 0, sill + 0.06, 0, 0.3, 0.05);
}
