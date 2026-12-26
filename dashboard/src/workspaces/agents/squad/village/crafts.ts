import * as T from 'three';
import { boatHull, gold, hemp } from './boatTimbers.ts';
import type { DeckPlan } from './boatDesign.ts';
import { barge } from './boatBarge.ts';
import { cog } from './boatCog.ts';
import { dhow } from './boatDhow.ts';
import { ferry } from './boatFerry.ts';
import { houseboat } from './boatHouseboat.ts';
import { junk } from './boatJunk.ts';
import { schooner } from './boatSchooner.ts';
import { steamer } from './boatSteamer.ts';
import { trawler } from './boatTrawler.ts';
import { boatRig, pennant, type BoatState } from './boatRig.ts';
import { ball, beam, disc, group, shape, tau, v } from './models.ts';
import { brush } from './paint.ts';
import { finishSurface, surface } from './surfaces.ts';
import { leafBlade, petalBlade, turned } from './craftedProps.ts';

const colors: Record<BoatState, string> = {
  unknown: '#546777',
  draft: '#ad632d',
  repair: '#b62e30',
  open: '#116563',
  approved: '#417132',
  merged: '#754281',
  closed: '#73636a',
};

export const boatDesigns = ['sloop', 'steamer', 'junk', 'schooner', 'barge', 'trawler', 'houseboat', 'dhow', 'ferry', 'cog'] as const;
type BoatDesign = typeof boatDesigns[number];

const decks = { steamer, junk, schooner, barge, trawler, houseboat, dhow, ferry, cog } satisfies Record<Exclude<BoatDesign, 'sloop'>, DeckPlan>;

export function boatDesign(seed: number) {
  return boatDesigns[seed % boatDesigns.length]!;
}

export function riverboat(parent: T.Object3D, state: BoatState, seed: number, label?: string, design: BoatDesign = 'sloop',
  unowned = false) {
  const boat = group(parent);
  const accent = colors[state];
  boat.name = design;
  boatHull(boat, state === 'closed', accent, brush(seed), design === 'sloop');
  if (design === 'sloop') boatRig(boat, accent, state, label, unowned);
  else {
    const top = decks[design](boat, accent, state === 'draft' || state === 'closed');
    pennant(boat, accent, label, top, unowned);
  }
  // Finish raw fittings while keeping the materials already assigned by the
  // lantern and barrel helpers, and the hulls' and sails' vertex paint.
  const grain = (part: T.Mesh<T.BufferGeometry, T.Material>) =>
    part.material === surface('plaster') &&
    part.geometry.hasAttribute('uv') && !part.geometry.hasAttribute('color');
  finishSurface(boat, 'metal', part => grain(part) && part.userData.tint === gold);
  finishSurface(boat, 'fabric', part => grain(part) && part.userData.tint === hemp);
  const furled = boat.getObjectByName('furled-sail');
  if (furled) finishSurface(furled, 'fabric', grain);
  finishSurface(boat, 'timber', grain);
  return boat;
}

const flowers = [
  ['#ca586a', '#f59887', '#ffe8ab'],
  ['#c66b40', '#f4ad55', '#fff0a1'],
  ['#a45079', '#e38cab', '#ffe3bb'],
] as const;
const gardenStone = new T.LatheGeometry(
  [[0.88, 0], [1.19, 0], [1.205, 0.035], [1.19, 0.19], [0.9, 0.2], [0.88, 0.165], [0.88, 0]]
    .map(([r, y]) => new T.Vector2(r, y)), 3, 0.025, tau / 13 - 0.05,
);
gardenStone.userData.shared = true;

export function gardenSpirit(parent: T.Object3D, seed: number, face = true): T.Group {
  const bed = group(parent);
  const random = brush(seed);
  const [petalShadow, petalLight, pollen] = flowers[Math.floor(random() * flowers.length)]!;
  disc(bed, '#926653', 0, 0.105, 0, 1.091, 0.21);
  const soil = group(bed);
  disc(soil, '#536e3f', 0, 0.23, 0, 1.03, 0.12);
  finishSurface(soil, 'earth');
  const edging = group(bed);
  for (let i = 0; i < 13; i++) {
    const a = (i * tau) / 13;
    shape(edging, gardenStone, i % 3 === 0 ? '#d4ae88' : '#b99176', 0, 0.075 + random() * 0.02, 0).rotation.y = a;
  }
  finishSurface(edging, 'stone');
  for (let i = 0; i < 8; i++) {
    const a = ((i + random() * 0.44) * tau) / 8;
    const sprig = group(bed, Math.cos(a) * 0.827, 0.246, Math.sin(a) * 0.827);
    sprig.name = 'sprig';
    const h = 0.194 + random() * 0.24;
    beam(sprig, '#597c44', v(), v(0.016, h, 0), 0.024);
    leafBlade(sprig, '#8fac57', -0.062, h * 0.41, 0, 0.045, 0.105, 0.075).rotation.z = 0.79;
    const color = ['#f8d995', '#f6a9a4', '#e9b3d8'][i % 3]!;
    for (let j = 0; j < 5; j++) {
      const d = (j * tau) / 5;
      const petal = petalBlade(sprig, color, 0.016 + Math.cos(d) * 0.065, h, Math.sin(d) * 0.065, 0.047, 0.066, 0.055);
      petal.rotation.set(-Math.PI / 2, 0, d - Math.PI / 2);
    }
    ball(sprig, '#e69049', 0.016, h + 0.033, 0, 0.053, 0.043, 0.053);
  }

  const stem = group(bed);
  const torso = turned(stem, '#5e914f', [[0, 0.32], [0.18, 0.32], [0.28, 0.47], [0.29, 0.72], [0.22, 0.92], [0.12, 1.07], [0.09, 1.45], [0.13, 1.59], [0, 1.59]], 18);
  torso.rotation.z = 0.045;
  leafBlade(stem, '#b4c966', 0, 0.696, 0.22, 0.23, 0.32, 0.1);
  for (const side of [-1, 1]) {
    leafBlade(stem, '#6ca45d', side * 0.17, 0.61, 0.09, 0.14, 0.31, 0.12).rotation.z = -side * 0.25;
    beam(stem, '#b6cd7b', v(side * 0.06, 0.4, 0.255), v(side * 0.16, 0.77, 0.28), 0.008);
  }
  finishSurface(stem, 'foliage');
  for (const side of [-1, 1]) {
    for (let root = 0; root < 3; root++) {
      const foot = v(side * (0.13 + root * 0.055), 0.31, 0.16 + root * 0.065);
      beam(bed, '#47804c', v(side * 0.15, 0.45, 0.065), foot, 0.045 - root * 0.006);
      ball(bed, '#6d9b50', foot.x, foot.y, foot.z, 0.06, 0.035, 0.09);
    }
    const leaf = group(bed, side * 0.407, side === 1 ? 0.939 : 0.718, 0.047);
    leaf.name = 'leaf';
    leaf.rotation.z = -side * (side === 1 ? 0.71 : 1.92);
    leaf.rotation.x = -0.26;
    leafBlade(leaf, '#559455', 0, 0.085, 0, 0.136, 0.318, 0.19);
    leafBlade(leaf, '#a1be60', 0, 0.098, 0.03, 0.088, 0.258, 0.17);
    beam(leaf, '#cdce77', v(0, -0.066, 0.084), v(0, 0.245, 0.089), 0.013);
    for (const y of [0.02, 0.11]) for (const s of [-1, 1])
      beam(leaf, '#a4bf6a', v(0, y, 0.091), v(s * 0.075, y + 0.062, 0.075), 0.005);
    finishSurface(leaf, 'foliage');
  }

  const blossom = group(bed, -0.047, 1.733, 0.012);
  blossom.name = 'blossom';
  blossom.rotation.set(-0.53, 0.04, (random() - 0.5) * 0.16);
  for (let i = 0; i < 8; i++) {
    const a = (i * tau) / 8;
    const petal = group(blossom, -Math.sin(a) * 0.474, Math.cos(a) * 0.474, -0.06);
    petal.name = 'petal';
    petal.rotation.set(0.23 + random() * 0.23, 0, a, 'ZXY');
    const length = 0.307 + random() * 0.054;
    petalBlade(petal, petalShadow, 0, 0, 0, 0.232, length, 0.23);
    petalBlade(petal, petalLight, 0.009, 0.023, 0.021, 0.19, length * 0.92, 0.23);
    for (const side of [-1, 1])
      beam(petal, petalLight, v(side * 0.025, -length * 0.48, 0.076), v(side * 0.075, length * 0.57, 0.075), 0.005);
  }
  ball(blossom, '#e6a64d', 0, 0, 0.052, 0.458, 0.431, 0.277);
  ball(blossom, pollen, 0, 0, 0.143, 0.395, 0.36, 0.256);
  for (let i = 0; i < 24; i++) {
    const a = i * tau / 24;
    ball(blossom, i % 2 ? '#f8d270' : '#dca34b', Math.sin(a) * 0.35, Math.cos(a) * 0.32, 0.263,
      0.018, 0.018, 0.012);
  }
  if (!face) return bed;
  const spirit = group(blossom);
  spirit.name = 'garden-spirit';
  for (const side of [-1, 1]) {
    const x = side * 0.154;
    ball(spirit, '!#412b3a', x, 0.028, 0.371, 0.094, 0.123, 0.051).rotation.z = side * -0.094;
    ball(spirit, '!#b26e52', x + 0.014, -0.011, 0.418, 0.047, 0.028, 0.011);
    ball(spirit, '!#fffbe4', x - 0.024, 0.069, 0.417, 0.035);
    ball(spirit, '!#fff1c2', x + 0.02, 0.022, 0.425, 0.014);
    ball(spirit, '!#e78a69', side * 0.258, -0.079, 0.336, 0.064, 0.035, 0.026).rotation.y = side * 0.43;
  }
  ball(spirit, '!#603746', 0, -0.104, 0.388, 0.06, 0.043, 0.026);
  ball(spirit, '!#e69883', 0, -0.123, 0.41, 0.025, 0.012, 0.007);
  return bed;
}
