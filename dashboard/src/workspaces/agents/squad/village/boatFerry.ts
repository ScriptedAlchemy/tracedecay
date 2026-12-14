import * as T from 'three';
import { BoatSurface, gold, hemp, oak, painted, shadow, spar } from './boatTimbers.ts';
import { ball, box, disc, group, point, shape, tau, v } from './models.ts';

const sides = [-1, 1];
const posts = [-1.17, -0.77, -0.37, 0.03];
const wide = 0.58, eave = 1.34, crown = 1.86, fore = 0.11, aft = -1.25;
const cream = '#fff0cc', mast = v(-0.43, 0, 0.1);

function roof(s: number, z: number, drop = 0) {
  const a = Math.abs(s), flare = Math.max(0, a - 0.88) / 0.12;
  const y = crown - (crown - eave) * (0.82 * (1 - Math.sqrt(1 - a * a)) + 0.18 * a) - 0.04 * flare * flare;
  return v(s * (wide + 0.06 * Math.min(a, 0.88) / 0.88 + 0.02 * flare), y - drop, z);
}

function arch(parent: T.Object3D, from: T.Vector3, to: T.Vector3, rise: number, color: string, radius: number) {
  const at = (u: number) => from.clone().lerp(to, u).add(v(0, rise * (1 - Math.abs(2 * u - 1)) ** 0.45, 0));
  for (let i = 0; i < 6; i++) spar(parent, color, at(i / 6), at((i + 1) / 6), radius);
  return at(0.5);
}

function lantern(parent: T.Object3D, p: T.Vector3, lit: boolean, warm: boolean, cord = 0) {
  if (cord) spar(parent, hemp, p.clone().add(v(0, cord, 0)), p, 0.007);
  box(parent, shadow, p.x, p.y - 0.012, p.z, 0.05, 0.022, 0.05);
  ball(parent, lit ? (warm ? '!#ffb347' : '!#ffd36b') : (warm ? '#c98f5b' : '#d9b98f'), p.x, p.y - 0.085, p.z, 0.068, 0.072, 0.068);
  spar(parent, '#e9a448', p.clone().add(v(0, -0.17, 0)), p.clone().add(v(0, -0.22, 0)), 0.006);
}

function festoon(parent: T.Object3D, a: T.Vector3, b: T.Vector3, sag: number, stops: number[], lit: boolean) {
  const at = (u: number) => a.clone().lerp(b, u).add(v(0, -sag * Math.sin(u * Math.PI), 0));
  for (let i = 0; i < 8; i++) spar(parent, hemp, at(i / 8), at((i + 1) / 8), 0.009);
  stops.forEach((u, i) => lantern(parent, at(u), lit, i % 2 === 0));
}

function canopy(accent: string) {
  const skin = new BoatSurface();
  for (let i = 0; i < 10; i++) {
    const tone = i % 2 ? cream : accent;
    for (const side of sides) skin.grid(side > 0 ? tone : i % 2 ? '#f3d5a4' : accent, 4, 1, (u, t) =>
      roof(-1 + (i + u) * 0.2, aft + (fore - aft) * t, side > 0 ? 0 : 0.012), side > 0);
  }
  for (const side of sides) for (const face of sides) {
    skin.grid(accent, 27, 1, (u, t) => v(side * (wide + 0.08) - face * 0.004 * side,
      eave - 0.05 - t * (0.03 + 0.05 * Math.abs(Math.sin(u * Math.PI * 9))), aft + (fore - aft) * u), face * side < 0);
    const z = side > 0 ? fore : aft;
    skin.grid(cream, 18, 1, (u, t) => roof(-1 + 2 * u, z + face * 0.004, 0.012 + t * (0.03 + 0.04 * Math.abs(Math.sin(u * Math.PI * 6)))),
      face * side > 0);
  }
  return skin.finish();
}

function curtain(skin: BoatSurface, x0: number, x1: number, z: number, pinch: number) {
  for (const face of sides) {
    skin.grid('#f6dcae', 6, 4, (u, t) => {
      const squeeze = 1 - pinch * Math.sin(Math.min(t, 0.8) / 0.8 * Math.PI / 2) * (t < 0.8 ? 1 : 1 - (t - 0.8) * 2);
      return v(x0 + (x1 - x0) * u * squeeze, eave - 0.07 - t * 0.66, z + 0.018 * Math.sin(u * tau * 2.5) + face * 0.003);
    }, face * Math.sign(x1 - x0) > 0);
  }
}

export function ferry(boat: T.Group, accent: string, furled: boolean) {
  const lit = !furled;
  const deck = group(boat);
  deck.name = 'ferry';

  const pole = new BoatSurface();
  for (let k = 0; k < 4; k++) pole.grid(k % 2 ? cream : accent, 2, 14, (u, t) => {
    const r = 0.052 - 0.012 * t, a = (k + u) / 4 * tau + t * tau * 3.2;
    return v(mast.x + r * Math.cos(a), 0.34 + t * 2.18, mast.z + r * Math.sin(a));
  }, true);
  shape(deck, pole.finish(), painted, 0, 0, 0).name = 'mast';
  spar(deck, oak, v(mast.x, 2.5, mast.z), v(mast.x, 3.24, mast.z), 0.032);
  disc(deck, gold, mast.x, 0.4, mast.z, 0.068, 0.07);
  for (const y of [2.52, 3.17]) disc(deck, gold, mast.x, y, mast.z, 0.048, 0.032);
  ball(deck, gold, mast.x, 3.25, mast.z, 0.045);

  const pavilion = group(deck);
  pavilion.name = 'pavilion';
  shape(pavilion, canopy(accent), painted, 0, 0, 0).name = 'canopy';
  for (const side of sides) {
    spar(pavilion, gold, v(side * (wide + 0.08), eave - 0.05, aft), v(side * (wide + 0.08), eave - 0.05, fore), 0.016);
    for (const [j, z] of posts.entries()) {
      const base = z < -1 ? 0.37 : 0.34;
      spar(pavilion, oak, v(side * wide, base, z), v(side * wide, eave - 0.03, z), 0.032);
      box(pavilion, gold, side * wide, base + 0.05, z, 0.08, 0.05, 0.08);
      box(pavilion, gold, side * wide, 0.86, z, 0.075, 0.03, 0.075);
      if (j === posts.length - 1) continue;
      const top = arch(pavilion, v(side * wide, 0.86, z), v(side * wide, 0.86, posts[j + 1]!), 0.32, gold, 0.017);
      lantern(pavilion, top, lit, j % 2 === 0, 0.1);
    }
  }
  for (const z of [fore, aft]) {
    const ridge = roof(0, z);
    point(pavilion, gold, 0, ridge.y + 0.09, z, 0.045, 0.16);
    ball(pavilion, gold, 0, ridge.y + 0.19, z, 0.034);
    const top = arch(pavilion, v(-wide, 0.86, z), v(wide, 0.86, z), 0.48, gold, 0.02);
    lantern(pavilion, top, lit, z > 0, 0.08);
  }
  spar(pavilion, gold, roof(0, aft).add(v(0, 0.012, 0)), roof(0, fore).add(v(0, 0.012, 0)), 0.014);

  const drapes = new BoatSurface();
  for (const side of sides) {
    if (furled) curtain(drapes, side * wide, side * 0.02, fore - 0.03, 0.05);
    else {
      curtain(drapes, side * wide, side * (wide - 0.15), fore - 0.03, 0.7);
      box(pavilion, accent, side * (wide - 0.02), 0.86, fore - 0.03, 0.07, 0.03, 0.05);
    }
  }
  shape(pavilion, drapes.finish(), painted, 0, 0, 0).name = 'curtains';

  const seats = group(deck);
  seats.name = 'benches';
  for (const side of sides) {
    box(seats, oak, side * 0.42, 0.6, -0.62, 0.22, 0.045, 0.98);
    box(seats, accent, side * 0.42, 0.64, -0.6, 0.19, 0.04, 0.9);
    for (const z of [-0.18, -0.4, -0.62, -0.84, -1.06]) box(seats, gold, side * 0.42, 0.645, z, 0.192, 0.042, 0.012);
    spar(seats, gold, v(side * 0.53, 0.86, -1.11), v(side * 0.53, 0.86, -0.13), 0.016);
    for (const z of [-0.4, -0.84]) spar(seats, oak, v(side * 0.53, 0.62, z), v(side * 0.53, 0.86, z), 0.014);
    for (const z of [-0.18, -0.62, -1.04]) box(seats, shadow, side * 0.42, 0.47, z, 0.18, 0.22, 0.035);
  }
  box(seats, oak, 0, 0.62, -1.08, 0.62, 0.045, 0.2);
  box(seats, accent, 0, 0.66, -1.08, 0.6, 0.04, 0.17);
  spar(seats, gold, v(-0.53, 0.86, -1.11), v(0.53, 0.86, -1.11), 0.016);
  box(seats, shadow, 0, 0.49, -1.08, 0.5, 0.2, 0.16);
  box(seats, '#7a3a2d', 0, 0.37, -0.58, 0.4, 0.014, 0.86);
  for (const x of [-0.2, 0.2]) box(seats, gold, x, 0.375, -0.58, 0.025, 0.014, 0.86);

  const staff = v(0, 0.43, -1.4);
  spar(deck, oak, staff, v(0, 1.94, -1.4), 0.026);
  ball(deck, gold, 0, 1.96, -1.4, 0.04);
  festoon(deck, v(mast.x, 2.32, mast.z), v(0, 1.92, -1.4), 0.12, [0.3, 0.55, 0.8], lit);
  festoon(deck, v(mast.x, 2.2, mast.z), v(0, 0.86, 1.62), 0.1, [0.62, 0.78], lit);
  return v(mast.x, 3.22, mast.z);
}
