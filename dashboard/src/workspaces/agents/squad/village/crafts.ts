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
import { ball, beam, disc, group, tau, v } from './models.ts';
import { brush } from './paint.ts';
import { finishSurface } from './surfaces.ts';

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

export function riverboat(parent: T.Object3D, state: BoatState, seed: number, label?: string, design: BoatDesign = 'sloop') {
  const boat = group(parent);
  const accent = colors[state];
  boat.name = design;
  boatHull(boat, state === 'closed', accent, brush(seed), design === 'sloop');
  if (design === 'sloop') boatRig(boat, accent, state, label);
  else {
    const top = decks[design](boat, accent, state === 'draft' || state === 'closed');
    pennant(boat, accent, label, top);
  }
  // Hulls and sail panels carry their own vertex paint. Grain belongs only on
  // the UV-mapped fittings, leaving those coloured assemblies intact.
  const grain = (part: T.Mesh<T.BufferGeometry, T.Material>) =>
    part.geometry.hasAttribute('uv') && !part.geometry.hasAttribute('color');
  finishSurface(boat, 'timber', grain);
  finishSurface(boat, 'metal', part => grain(part) && part.userData.tint === gold);
  finishSurface(boat, 'fabric', part => grain(part) && part.userData.tint === hemp);
  const furled = boat.getObjectByName('furled-sail');
  if (furled) finishSurface(furled, 'fabric', grain);
  return boat;
}

const flowers = [
  ['#ca586a', '#f59887', '#ffe8ab'],
  ['#c66b40', '#f4ad55', '#fff0a1'],
  ['#a45079', '#e38cab', '#ffe3bb'],
] as const;

export function gardenSpirit(parent: T.Object3D, seed: number, face = true): T.Group {
  const bed = group(parent);
  const random = brush(seed);
  const [petalShadow, petalLight, pollen] = flowers[Math.floor(random() * flowers.length)]!;
  disc(bed, '#926653', 0, 0.105, 0, 1.091, 0.21);
  ball(bed, '#536e3f', 0, 0.206, 0, 1.059, 0.128, 1.059);
  for (let i = 0; i < 13; i++) {
    const a = (i * tau) / 13;
    ball(
      bed,
      i % 3 === 0 ? '#d4ae88' : '#b99176',
      Math.cos(a) * 1.033,
      0.17 + random() * 0.04,
      Math.sin(a) * 1.033,
      0.157,
      0.105 + random() * 0.026,
      0.235,
    ).rotation.y = -a;
  }
  for (let i = 0; i < 8; i++) {
    const a = ((i + random() * 0.44) * tau) / 8;
    const sprig = group(bed, Math.cos(a) * 0.827, 0.246, Math.sin(a) * 0.827);
    sprig.name = 'sprig';
    const h = 0.194 + random() * 0.24;
    beam(sprig, '#597c44', v(), v(0.016, h, 0), 0.024);
    ball(sprig, '#8fac57', -0.062, h * 0.41, 0, 0.045, 0.105, 0.033).rotation.z = 0.79;
    const color = ['#f8d995', '#f6a9a4', '#e9b3d8'][i % 3]!;
    for (let j = 0; j < 5; j++) {
      const d = (j * tau) / 5;
      ball(sprig, color, 0.016 + Math.cos(d) * 0.065, h, Math.sin(d) * 0.065, 0.062, 0.044, 0.062);
    }
    ball(sprig, '#e69049', 0.016, h + 0.033, 0, 0.053, 0.043, 0.053);
  }

  ball(bed, '#5e914f', 0, 0.725, 0.015, 0.323, 0.438, 0.276).rotation.z = 0.14;
  ball(bed, '#b4c966', 0, 0.696, 0.164, 0.242, 0.295, 0.156);
  beam(bed, '#598441', v(0.025, 0.983, 0.012), v(-0.046, 1.587, -0.019), 0.124);
  for (const side of [-1, 1]) {
    ball(bed, '#47804c', side * 0.191, 0.351, 0.152, 0.166, 0.091, 0.201).rotation.y = side * 0.28;
    const leaf = group(bed, side * 0.407, side === 1 ? 0.939 : 0.718, 0.047);
    leaf.name = 'leaf';
    leaf.rotation.z = -side * (side === 1 ? 0.71 : 1.92);
    leaf.rotation.x = -0.26;
    ball(leaf, '#559455', 0, 0.085, 0, 0.136, 0.318, 0.08);
    ball(leaf, '#a1be60', 0, 0.098, 0.054, 0.088, 0.258, 0.042);
    beam(leaf, '#cdce77', v(0, -0.066, 0.084), v(0, 0.245, 0.089), 0.013);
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
    ball(petal, petalShadow, 0, 0, 0, 0.222, length, 0.133);
    ball(petal, petalLight, 0.019, 0.037, 0.076, 0.173, length * 0.867, 0.091);
  }
  ball(blossom, '#e6a64d', 0, 0, 0.052, 0.458, 0.431, 0.277);
  ball(blossom, pollen, 0, 0, 0.143, 0.395, 0.36, 0.256);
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
