import * as T from 'three';
import { ball, beam, box, disc, group, point, shape, tau, v } from './models.ts';
import { paper } from './paint.ts';

const stone = '#a89d8c',
  trim = '#ddcfb0',
  red = '#b5402e',
  ember = '#8f2f22',
  iron = '#3a3631',
  oak = '#6b4128',
  glow = '!#ffc65e',
  lamp = '!#fff0b8',
  dusk = '#2f3a4c';

const foot = 0.42,
  rise = 3.5,
  low = 1.08,
  high = 0.8,
  deck = 4.22;
const radius = (y: number) => low + ((high - low) * (y - foot)) / rise;

const shaft = new T.CylinderGeometry(high, low, rise, 28, 1, true).translate(0, foot + rise / 2, 0);
const corbel = new T.LatheGeometry(
  [[high - 0.02, foot + rise - 0.06], [0.98, deck - 0.2], [1.26, deck - 0.08], [1.26, deck], [0, deck]].map(
    ([x, y]) => new T.Vector2(x, y),
  ),
  28,
);
const drum = new T.CylinderGeometry(0.6, 0.64, 1, 8);
const glass = new T.CylinderGeometry(0.54, 0.54, 1, 8);
const roof = new T.ConeGeometry(1, 1, 8);
const plinth = new T.LatheGeometry(
  [[0, 0], [1.3, 0], [1.3, 0.2], [1.22, 0.26], [1.16, 0.26], [1.16, foot], [0, foot]].map(([x, y]) => new T.Vector2(x, y)),
  8,
);

function ashlar() {
  const size = 256,
    courses = 20,
    blocks = 24;
  const { c, random, finish } = paper(size, size, 1846);
  c.fillStyle = '#d8c9a6';
  c.fillRect(0, 0, size, size);
  const h = size / courses,
    w = size / blocks;
  for (let row = 0; row < courses; row++) {
    const shift = row % 2 ? w / 2 : 0;
    for (let col = -1; col <= blocks; col++) {
      const tone = 232 + Math.floor(random() * 18),
        warm = Math.floor(random() * 8);
      c.fillStyle = `rgb(${tone + 8},${tone - 4 - warm},${tone - 30 - warm})`;
      c.fillRect(col * w + shift + 0.8, row * h + 0.8, w - 1.6, h - 1.6);
      c.fillStyle = 'rgba(255,250,235,0.35)';
      c.fillRect(col * w + shift + 1.2, row * h + 1.2, w - 2.4, 1.6);
      c.fillStyle = 'rgba(150,120,80,0.14)';
      c.fillRect(col * w + shift + 1.2, row * h + h - 3, w - 2.4, 1.8);
    }
  }
  for (let i = 0; i < 70; i++) {
    c.fillStyle = `rgba(${110 + random() * 40},${120 + random() * 40},${80 + random() * 30},${0.08 + random() * 0.12})`;
    const y = size - Math.pow(random(), 2.2) * size * 0.35;
    c.beginPath();
    c.ellipse(random() * size, y, 3 + random() * 8, 2 + random() * 4, 0, 0, tau);
    c.fill();
  }
  const map = finish(9);
  map.wrapS = T.RepeatWrapping;
  return new T.MeshLambertMaterial({ map });
}

function arch(p: T.Object3D, a: number, y: number, w: number, h: number, lit: boolean) {
  const r = radius(y) - 0.015;
  const slot = group(p, Math.sin(a) * r, y, Math.cos(a) * r);
  slot.rotation.y = a;
  const win = group(slot);
  win.rotation.x = Math.atan((high - low) / rise);
  const top = h / 2 - w / 2;
  box(win, trim, 0, -h / 2 - 0.035, 0.04, w + 0.14, 0.06, 0.1);
  box(win, trim, 0, 0, 0.01, w + 0.1, h, 0.06);
  disc(win, trim, 0, top, 0.01, w / 2 + 0.05, 0.06).rotation.x = Math.PI / 2;
  box(win, lit ? glow : dusk, 0, -0.02, 0.035, w, h - w / 2, 0.04);
  disc(win, lit ? glow : dusk, 0, top, 0.035, w / 2, 0.04).rotation.x = Math.PI / 2;
  if (w > 0.2) box(win, iron, 0, -0.02, 0.06, 0.02, h - 0.04, 0.02);
  return slot;
}

export function springLighthouse(parent: T.Group) {
  const l = group(parent);
  l.name = 'spring-lighthouse';

  const tower = group(l);
  tower.name = 'tower';
  shape(tower, plinth, stone, 0, 0, 0);
  shape(tower, shaft, ashlar(), 0, 0, 0);
  disc(tower, trim, 0, 1.6, 0, radius(1.6) + 0.025, 0.07);
  disc(tower, trim, 0, 2.85, 0, radius(2.85) + 0.025, 0.07);

  const door = group(l);
  door.name = 'door';
  const front = radius(0.85);
  box(door, stone, 0, foot - 0.08, 1.22, 0.66, 0.16, 0.22);
  box(door, stone, 0, 0.83, front - 0.03, 0.62, 0.82, 0.14);
  disc(door, stone, 0, 1.08, front - 0.03, 0.31, 0.14).rotation.x = Math.PI / 2;
  box(door, oak, 0, 0.8, front + 0.03, 0.44, 0.76, 0.06);
  disc(door, oak, 0, 1.02, front + 0.03, 0.22, 0.06).rotation.x = Math.PI / 2;
  for (const y of [0.62, 0.92]) box(door, iron, 0, y, front + 0.07, 0.46, 0.035, 0.02);
  ball(door, '#d6a54a', 0.13, 0.82, front + 0.08, 0.025);
  const lampAt = front + 0.12;
  box(door, iron, 0.42, 1.2, lampAt - 0.05, 0.03, 0.03, 0.12);
  box(door, glow, 0.42, 1.12, lampAt, 0.08, 0.12, 0.08);
  point(door, iron, 0.42, 1.22, lampAt, 0.07, 0.08);

  const stair = group(l);
  stair.name = 'stair-windows';
  for (let i = 0; i < 6; i++) arch(stair, 0.55 + i * 2.05, 1.45 + i * 0.42, 0.16, 0.3, i % 2 === 1);
  arch(stair, 0, 3.45, 0.24, 0.42, true);

  const gallery = group(l);
  gallery.name = 'gallery';
  shape(gallery, corbel, trim, 0, 0, 0);
  for (let i = 0; i < 16; i++) {
    const a = (i / 16) * tau;
    const c = group(gallery, Math.sin(a) * 0.93, deck - 0.2, Math.cos(a) * 0.93);
    c.rotation.y = a;
    box(c, stone, 0, 0, 0, 0.09, 0.2, 0.22);
  }
  disc(gallery, stone, 0, deck + 0.015, 0, 1.24, 0.03);
  const rail = 1.2,
    posts = 20;
  for (let i = 0; i < posts; i++) {
    const a = (i / posts) * tau;
    box(gallery, iron, Math.sin(a) * rail, deck + 0.15, Math.cos(a) * rail, 0.03, 0.3, 0.03);
    const mid = a + Math.PI / posts,
      chord = 2 * rail * Math.sin(Math.PI / posts),
      inset = rail * Math.cos(Math.PI / posts);
    for (const y of [deck + 0.15, deck + 0.3])
      box(gallery, iron, Math.sin(mid) * inset, y, Math.cos(mid) * inset, chord + 0.02, 0.025, 0.025).rotation.y = mid;
  }

  const lantern = group(l);
  lantern.name = 'lantern';
  shape(lantern, drum, red, 0, deck + 0.14, 0, 1, 0.28, 1).rotation.y = Math.PI / 8;
  shape(lantern, glass, glow, 0, deck + 0.64, 0, 1, 0.72, 1).rotation.y = Math.PI / 8;
  ball(lantern, lamp, 0, deck + 0.64, 0, 0.22, 0.3, 0.22);
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * tau;
    box(lantern, iron, Math.sin(a) * 0.55, deck + 0.64, Math.cos(a) * 0.55, 0.04, 0.74, 0.04).rotation.y = a;
  }
  for (const y of [deck + 0.29, deck + 0.99]) shape(lantern, drum, iron, 0, y, 0, 0.96, 0.04, 0.96).rotation.y = Math.PI / 8;

  const cap = group(l);
  cap.name = 'cap';
  const eave = deck + 1.03;
  shape(cap, roof, ember, 0, eave + 0.02, 0, 0.8, 0.06, 0.8).rotation.y = Math.PI / 8;
  shape(cap, roof, red, 0, eave + 0.33, 0, 0.78, 0.58, 0.78).rotation.y = Math.PI / 8;
  disc(cap, iron, 0, eave + 0.64, 0, 0.08, 0.08);
  ball(cap, red, 0, eave + 0.72, 0, 0.1);
  beam(cap, iron, v(0, eave + 0.76, 0), v(0, 6, 0), 0.014);
  ball(cap, '#d6a54a', 0, 5.88, 0, 0.035);
  return l;
}
