import * as T from 'three';
import { ball, beam, box, disc, group, point, shape, tau, v } from './models.ts';
import { archedFrame, archedPanel } from './architecturalProfiles.ts';
import { cagedLantern, turned } from './craftedProps.ts';
import { finishSurface } from './surfaces.ts';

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
const ashlarBlock = new T.CylinderGeometry(0.992, 1, 1, 3, 1, false, 0.012, tau / 20 - 0.024);
for (const geometry of [shaft, corbel, drum, glass, roof, plinth, ashlarBlock]) geometry.userData.shared = true;

function arch(p: T.Object3D, a: number, y: number, w: number, h: number, lit: boolean) {
  const r = radius(y) - 0.015;
  const slot = group(p, Math.sin(a) * r, y, Math.cos(a) * r);
  slot.rotation.y = a;
  const win = group(slot);
  win.rotation.x = Math.atan((high - low) / rise);
  box(win, trim, 0, -h / 2 - 0.035, 0.04, w + 0.14, 0.06, 0.1);
  archedPanel(win, lit ? glow : dusk, 0, -h / 2, 0.015, w, h, 0.03);
  archedFrame(win, trim, 0, -h / 2 - 0.04, 0.035, w + 0.1, h + 0.08, 0.065);
  if (w > 0.2) box(win, iron, 0, -0.02, 0.06, 0.02, h - 0.04, 0.02);
  return slot;
}

export function springLighthouse(parent: T.Group) {
  const l = group(parent);
  l.name = 'spring-lighthouse';

  const tower = group(l);
  tower.name = 'tower';
  shape(tower, plinth, stone, 0, 0, 0);
  shape(tower, shaft, '#9b8875', 0, 0, 0);
  for (let row = 0; row < 20; row++) {
    const y = foot + (row + 0.5) * rise / 20;
    for (let col = 0; col < 20; col++) {
      const block = shape(tower, ashlarBlock, ['#ded0b1', '#e8d8ba', '#d5c5a8', '#e2d0ae'][(row * 3 + col) % 4]!,
        0, y, 0, radius(y) + 0.012, rise / 20 - 0.008, radius(y) + 0.012);
      block.rotation.y = tau * (col + (row % 2) * 0.5) / 20;
    }
  }
  disc(tower, trim, 0, 1.6, 0, radius(1.6) + 0.025, 0.07);
  disc(tower, trim, 0, 2.85, 0, radius(2.85) + 0.025, 0.07);

  const door = group(l);
  door.name = 'door';
  const front = radius(0.85);
  box(door, stone, 0, foot - 0.08, 1.22, 0.66, 0.16, 0.22);
  archedPanel(door, oak, 0, foot, front + 0.018, 0.47, 0.84, 0.045);
  archedFrame(door, stone, 0, foot - 0.035, front - 0.03, 0.66, 1.0, 0.13);
  for (const x of [-0.14, -0.046, 0.046, 0.14]) box(door, '#503321', x, 0.77, front + 0.067, 0.008, 0.65, 0.005);
  for (const y of [0.62, 0.92]) box(door, iron, 0, y, front + 0.07, 0.46, 0.035, 0.02);
  ball(door, '#d6a54a', 0.13, 0.82, front + 0.08, 0.025);
  const lampAt = front + 0.12;
  box(door, iron, 0.42, 1.2, lampAt - 0.05, 0.03, 0.03, 0.12);
  cagedLantern(group(door, 0.42, 1.02, lampAt), 0.17, true, iron);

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
  const glazing = new T.MeshStandardMaterial({ color: '#ffe3a7', emissive: '#c27c32', emissiveIntensity: 0.14,
    transparent: true, opacity: 0.28, roughness: 0.22, metalness: 0.1, depthWrite: false });
  shape(lantern, glass, glazing, 0, deck + 0.64, 0, 1, 0.72, 1).rotation.y = Math.PI / 8;
  const lens = group(lantern, 0, deck + 0.35, 0);
  lens.name = 'fresnel-lens';
  const lensProfile: [number, number][] = [[0, 0], [0.12, 0]];
  for (let ring = 0; ring < 8; ring++) {
    const y = 0.04 + ring * 0.06;
    const r = 0.23 + 0.045 * Math.sin(ring * Math.PI / 7);
    lensProfile.push([r, y], [r + 0.018, y + 0.014], [r - 0.025, y + 0.043]);
  }
  lensProfile.push([0.12, 0.51], [0, 0.51]);
  turned(lens, lamp, lensProfile, 24);
  for (const y of [0, 0.53]) disc(lens, '#d6a54a', 0, y, 0, 0.29, 0.032);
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
  for (let i = 0; i < 8; i++) {
    const a = i * tau / 8;
    beam(cap, '#8f2f22', v(Math.sin(a) * 0.72, eave + 0.06, Math.cos(a) * 0.72), v(0, eave + 0.61, 0), 0.018);
  }
  disc(cap, iron, 0, eave + 0.64, 0, 0.08, 0.08);
  ball(cap, red, 0, eave + 0.72, 0, 0.1);
  beam(cap, iron, v(0, eave + 0.76, 0), v(0, 6, 0), 0.014);
  ball(cap, '#d6a54a', 0, 5.88, 0, 0.035);
  finishSurface(tower, 'stone');
  finishSurface(gallery, 'stone', mesh => mesh.userData.tint !== iron);
  finishSurface(gallery, 'metal', mesh => mesh.userData.tint === iron);
  finishSurface(door, 'timber', mesh => [oak, '#503321'].includes(mesh.userData.tint));
  finishSurface(cap, 'metal');
  return l;
}
