import type { Group, Vector3 } from 'three';
import { BoatSurface, gold, hemp, oak, painted, shadow, spar } from './boatTimbers.ts';
import { ball, box, disc, group, point, shape, v } from './models.ts';

const green = '#3f7d4e', cream = '#f6e8c6', wicker = '#c58a45', reed = '#8a5428', leaf = '#5f9a4a';
const glow = '!#ffed99';
const sides = [-1, 1];
const ridge = 1.7, eave = 1.24, half = 0.78, back = -1.3, front = -0.06;
const bays = 10;

const deckY = (z: number) => 0.36 + Math.max(0, -0.9 - z) * 0.12;
const along = (s: number) => back + s * (front - back);
function roofAt(side: number, s: number, t: number) {
  const sag = 0.024 * Math.abs(Math.sin(3 * Math.PI * s)) * Math.sin(Math.PI * t);
  return v(side * half * t, ridge - (ridge - eave) * t - sag, along(s));
}

function canopy() {
  const skin = new BoatSurface();
  for (const side of sides) for (const face of sides) {
    const lift = (p: Vector3) => p.setY(p.y + 0.003 * face);
    for (let i = 0; i < bays; i++) {
      const tone = i % 2 ? cream : green;
      skin.grid(tone, 1, 3, (u, t) => lift(roofAt(side, (i + u) / bays, t)), face * side > 0);
      skin.grid(tone, 4, 1, (u, t) => {
        const p = roofAt(side, (i + u) / bays, 1);
        p.x += side * (0.004 * face + 0.018 * t);
        p.y -= t * (0.07 + 0.075 * Math.sin(Math.PI * u));
        return p;
      }, face * side < 0);
    }
    for (const end of [0, 1]) for (let k = 0; k < 4; k++) {
      skin.grid(k % 2 ? green : cream, 4, 1, (u, t) => {
        const p = roofAt(side, end, (k + u) / 4);
        p.z += (end ? 1 : -1) * (0.012 * t) + 0.004 * face;
        p.y -= t * (0.06 + 0.06 * Math.sin(Math.PI * u));
        return p;
      }, face * side * (end ? 1 : -1) > 0);
    }
  }
  return skin.finish();
}
const awning = canopy();

function bunting(boat: Group, a: Vector3, b: Vector3, flags: number, inks: string[]) {
  const line = (s: number) => a.clone().lerp(b, s).setY(a.y + (b.y - a.y) * s - 0.11 * Math.sin(Math.PI * s));
  for (let i = 0; i < 6; i++) spar(boat, hemp, line(i / 6), line((i + 1) / 6), 0.007);
  const cloth = new BoatSurface();
  for (let k = 0; k < flags; k++) {
    const s = (k + 0.5) / flags, l = line(s - 0.3 / flags), r = line(s + 0.3 / flags);
    const tip = line(s).add(v(0, -0.13, 0));
    for (const face of sides) cloth.grid(inks[k % inks.length]!, 1, 1, (u, t) => t ? tip : l.clone().lerp(r, u), face > 0);
  }
  shape(boat, cloth.finish(), painted, 0, 0, 0).name = 'bunting';
}

function basket(parent: Group, x: number, y: number, z: number, r: number, fruit: string, bright?: string) {
  disc(parent, wicker, x, y + 0.05, z, r, 0.1);
  ball(parent, fruit, x, y + 0.1, z, r * 0.88, 0.055, r * 0.88);
  if (bright) ball(parent, bright, x + r * 0.3, y + 0.14, z - r * 0.2, 0.032);
}

function blooms(parent: Group, x: number, y: number, z: number, inks: string[]) {
  point(parent, leaf, x, y + 0.01, z, 0.09, 0.1);
  inks.forEach((ink, i) => {
    const a = i * 2.1 + 0.4;
    ball(parent, ink, x + 0.045 * Math.cos(a), y + 0.045, z + 0.045 * Math.sin(a), 0.036);
  });
}

function lamp(parent: Group, x: number, y: number, z: number, lit: boolean) {
  spar(parent, oak, v(x, y + 0.13, z), v(x, y + 0.06, z), 0.008);
  disc(parent, lit ? glow : '#957979', x, y, z, 0.038, 0.08);
  point(parent, gold, x, y + 0.06, z, 0.052, 0.045);
}

export function barge(boat: Group, accent: string, furled: boolean) {
  const stall = group(boat);
  stall.name = 'market-stall';
  const postX = 0.57, top = ridge - (ridge - eave) * postX / half - 0.05;
  for (const side of sides) {
    for (const z of [-1.16, -0.2]) {
      spar(stall, oak, v(side * postX, deckY(z), z), v(side * postX, top, z), 0.028);
    }
    spar(stall, oak, v(side * postX, top, back + 0.06), v(side * postX, top, front - 0.06), 0.026);
    for (const s of furled ? [0.03, 1 / 3, 2 / 3, 0.97] : [0.03, 0.97]) {
      const lo = roofAt(side, s, 0.97).add(v(0, -0.032, 0)), hi = roofAt(side, s, 0).add(v(0, -0.032, 0));
      spar(stall, '#a65929', hi, lo, 0.016);
    }
  }
  spar(stall, oak, v(0, ridge - 0.032, back - 0.02), v(0, ridge - 0.032, front + 0.02), 0.026);
  for (const z of [back - 0.03, front + 0.03]) ball(stall, gold, 0, ridge + 0.03, z, 0.045);
  if (furled) {
    for (const side of sides) {
      const roll = disc(stall, green, side * (postX + 0.04), top + 0.06, -0.68, 0.06, 1.18);
      roll.rotation.x = Math.PI / 2;
      for (const z of [-1.08, -0.68, -0.28]) {
        disc(stall, cream, side * (postX + 0.04), top + 0.06, z + 0.09, 0.062, 0.08).rotation.x = Math.PI / 2;
        disc(stall, accent, side * (postX + 0.04), top + 0.06, z, 0.068, 0.03).rotation.x = Math.PI / 2;
      }
    }
  } else {
    shape(stall, awning, painted, 0, 0, 0).name = 'awning';
    for (const side of sides) {
      spar(stall, gold, roofAt(side, -0.01, 1), roofAt(side, 1.01, 1), 0.013);
      for (const end of [0, 1]) spar(stall, gold, roofAt(side, end, 0), roofAt(side, end, 1), 0.012);
    }
  }
  for (const side of sides) lamp(stall, side * 0.7, eave - 0.18, front - 0.03, !furled);

  const sign = group(stall, 0, ridge - 0.33, front - 0.02);
  sign.name = 'shop-sign';
  for (const x of [-0.12, 0.12]) spar(sign, hemp, v(x, 0.06, 0), v(x * 0.6, 0.27, 0), 0.006);
  box(sign, gold, 0, 0, 0, 0.34, 0.15, 0.024);
  box(sign, oak, 0, 0, 0, 0.3, 0.115, 0.032);
  box(sign, accent, 0, 0, 0, 0.065, 0.065, 0.04).rotation.z = Math.PI / 4;

  const goods = group(boat);
  goods.name = 'goods';
  const base = deckY(-0.68);
  box(goods, '#9d542f', 0, base + 0.11, -0.68, 0.5, 0.22, 0.78);
  box(goods, gold, 0, base + 0.215, -0.68, 0.52, 0.025, 0.8);
  box(goods, '#b8693a', 0, base + 0.32, -0.68, 0.22, 0.2, 0.66);
  box(goods, gold, 0, base + 0.415, -0.68, 0.24, 0.022, 0.68);
  if (furled) {
    box(goods, '#efe0bd', 0, base + 0.29, -0.68, 0.56, 0.2, 0.84);
    box(goods, green, 0, base + 0.29, -0.68, 0.565, 0.06, 0.845);
    box(goods, '#efe0bd', 0, base + 0.44, -0.68, 0.27, 0.12, 0.72);
  } else {
    const t1 = base + 0.225, t2 = base + 0.425;
    basket(goods, -0.15, t1, -0.94, 0.085, '#f08a2a', '#ffc34d');
    basket(goods, 0.15, t1, -0.94, 0.085, '#d2453a', '#9cc24a');
    basket(goods, -0.15, t1, -0.42, 0.085, '#9cc24a', '#f4d24a');
    basket(goods, 0.15, t1, -0.42, 0.085, '#7b3f7a', '#d2453a');
    basket(goods, 0, t2, -0.86, 0.09, '#f4d24a');
    basket(goods, 0, t2, -0.5, 0.09, '#e0603c');
  }

  for (const [z, inks] of [[-0.95, ['#f29bb8', '#ffd25a', '#fff4e0']], [-0.45, ['#e85a4f', '#f7a8c4', '#ffe27a']]] as const) {
    disc(goods, '#6f8f8a', -0.43, deckY(z) + 0.07, z, 0.075, 0.14);
    blooms(goods, -0.43, deckY(z) + 0.18, z, [...inks]);
  }
  const crate = group(goods, 0.43, deckY(-0.85) + 0.1, -0.85);
  crate.rotation.y = 0.12;
  box(crate, '#cb7739', 0, 0, 0, 0.2, 0.2, 0.3);
  for (const y of [-0.06, 0.06]) box(crate, oak, 0, y, 0, 0.204, 0.012, 0.304);
  for (const [i, ink] of [accent, cream].entries()) {
    disc(crate, ink, 0, 0.13, -0.065 + i * 0.13, 0.055, 0.19).rotation.z = Math.PI / 2;
  }
  disc(goods, '#a65929', 0.43, deckY(-0.4) + 0.11, -0.4, 0.07, 0.22);

  const planter = group(goods, 0.04, 0.49, 1.13);
  planter.name = 'bow-planter';
  box(planter, '#a65929', 0, 0, 0, 0.36, 0.1, 0.15);
  box(planter, gold, 0, 0.052, 0, 0.38, 0.016, 0.17);
  blooms(planter, -0.09, 0.08, 0, ['#f29bb8', '#ffd25a', '#e85a4f']);
  blooms(planter, 0.09, 0.08, 0, ['#fff4e0', accent, '#f7a8c4']);

  const foot = v(-0.43, 0.36, 0.1), tip = v(-0.43, 3.22, 0.1);
  spar(boat, oak, foot, tip, 0.046).name = 'mast';
  ball(boat, gold, tip.x, tip.y + 0.02, tip.z, 0.058);
  disc(boat, shadow, foot.x, 0.4, foot.z, 0.07, 0.06);
  for (const y of [1.05, 2.32, 3.08]) disc(boat, gold, foot.x, y, foot.z, 0.06, 0.035);
  const end = v(-0.93, 1.5, 0.5), mast = (y: number) => v(foot.x, y, foot.z);
  spar(boat, oak, mast(1.05), end, 0.024).name = 'boom';
  spar(boat, hemp, mast(2.32), end, 0.009);
  ball(boat, gold, end.x, end.y, end.z, 0.032);
  spar(boat, hemp, end, end.clone().setY(1.13), 0.008);
  if (furled) disc(boat, reed, end.x, 1.12, end.z, 0.02, 0.06);
  else {
    const hoist = group(boat, end.x, 1.0, end.z);
    hoist.name = 'hoist-basket';
    for (const x of [-0.06, 0.06]) spar(hoist, hemp, v(x, 0.09, 0), v(0, 0.13, 0), 0.006);
    basket(hoist, 0, 0, 0, 0.07, '#d2453a', '#f08a2a');
  }
  const inks = [accent, cream, green, gold];
  bunting(boat, mast(2.28), v(0, ridge + 0.04, back - 0.04), 7, inks);
  bunting(boat, mast(2.0), v(half + 0.01, eave + 0.01, front), 5, inks.slice(1).concat(accent));
  return tip;
}
