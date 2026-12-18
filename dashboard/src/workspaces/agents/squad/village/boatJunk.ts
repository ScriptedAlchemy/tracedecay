import type { Group, Object3D, Vector3 } from 'three';
import { BoatSurface, gold, hemp, oak, painted, shadow, spar } from './boatTimbers.ts';
import { ball, box, disc, group, shape, v } from './models.ts';

const sides = [-1, 1];
const lacquer = '#b3352b', teak = '#5b2d22', lamp = '!#ff8a4c', glow = '!#ffe08f';
const cloth = ['#d8432b', '#e7593a', '#de4b30'];
const tip = v(-0.42, 3.22, 0.1), heel = v(-0.42, 0.36, 0.08);
const mast = (y: number) => heel.clone().lerp(tip, (y - heel.y) / (tip.y - heel.y));
const foreHeel = v(0.02, 0.44, 1.2), foreTop = v(0.02, 1.98, 1.4);
const foremast = (y: number) => foreHeel.clone().lerp(foreTop, (y - foreHeel.y) / (foreTop.y - foreHeel.y));

type Fan = { luff: (s: number) => Vector3; leech: (s: number) => Vector3; rest: [number, number]; panels: number; billow: number };
const main: Fan = {
  luff: s => v(-0.36, 2.22 - 1.18 * s, 0.17 + 0.02 * s),
  leech: s => v(-0.36, 2.58 - 1.4 * s, -0.62 - 0.4 * s - 0.15 * Math.sin(Math.PI * s)),
  rest: [1.04, 1.18], panels: 6, billow: 0.17,
};
const fore: Fan = {
  luff: s => foremast(1.86 - 0.78 * s).add(v(0.04, 0, -0.045)),
  leech: s => v(0.06, 1.98 - 0.86 * s, 1.06 - 0.05 * Math.sin(Math.PI * s)),
  rest: [1.06, 1.12], panels: 4, billow: 0.08,
};

function at(fan: Fan, furled: boolean, u: number, s: number) {
  const a = fan.luff(s), b = fan.leech(s);
  if (furled) {
    a.y = fan.rest[0] + (1 - s) * 0.034 * fan.panels;
    b.y = fan.rest[1] + (1 - s) * 0.04 * fan.panels;
  }
  const p = a.lerp(b, u), fold = Math.abs(Math.sin(Math.PI * s * fan.panels)), belly = Math.sin(Math.PI * u);
  p.x += belly * (furled ? 0.015 + 0.05 * fold : fan.billow * (0.7 + 0.3 * Math.sin(Math.PI * s)) + 0.03 * fold);
  if (furled) p.y -= 0.018 * fold * belly;
  return p;
}

function canvas(fan: Fan, furled: boolean, emblem: boolean) {
  const skin = new BoatSurface(), mark = new BoatSurface();
  const ring = (side: number, r0: number, r1: number, lift: number) => (a: number, t: number) =>
    at(fan, false, 0.47 + 0.15 * (r0 + (r1 - r0) * t) * Math.cos(a * 2 * Math.PI),
      0.42 + 0.1 * (r0 + (r1 - r0) * t) * Math.sin(a * 2 * Math.PI)).add(v(side * lift, 0, 0));
  for (const side of sides) {
    const face = (u: number, s: number, lift = 0.003) => at(fan, furled, u, s).add(v(side * lift, 0, 0));
    for (let k = 0; k < fan.panels; k++) {
      const s = (t: number) => (k + t) / fan.panels;
      skin.grid(cloth[k % 3]!, 6, 2, (u, t) => face(u * 0.97, s(t)), side > 0);
      skin.grid('#a52d22', 1, 2, (u, t) => face(0.97 + u * 0.03, s(t)), side > 0);
      skin.grid('#f07a52', 6, 1, (u, t) => face(u * 0.97, s(0.48 + 0.04 * t), 0.005), side > 0);
    }
    if (!emblem || furled) continue;
    skin.grid(gold, 14, 1, ring(side, 0.8, 1, side > 0 ? 0.007 : 0.022), side < 0);
    mark.grid('#ffffff', 14, 1, ring(side, 0, 0.72, side > 0 ? 0.008 : 0.023), side < 0);
  }
  return { cloth: skin.finish(), mark: mark.finish() };
}
const sails = [false, true].map(furled => ({ main: canvas(main, furled, true), fore: canvas(fore, furled, false) }));

function rig(boat: Object3D, fan: Fan, furled: boolean, sheet: Vector3, sheets: number[], mastAt: (y: number) => Vector3) {
  for (let k = 0; k <= fan.panels; k++) {
    const s = k / fan.panels, edge = k === 0 || k === fan.panels;
    for (let i = 0; i < 3; i++)
      spar(boat, edge ? oak : teak, at(fan, furled, i / 3, s), at(fan, furled, (i + 1) / 3, s), edge ? 0.024 : 0.013);
    const luff = at(fan, furled, 0, s), end = at(fan, furled, 1, s);
    spar(boat, hemp, luff, mastAt(luff.y), 0.011);
    box(boat, gold, end.x, end.y, end.z, 0.03, 0.03, 0.03);
    if (sheets.includes(k)) spar(boat, hemp, end, sheet, 0.007);
  }
  const yard = at(fan, furled, 0.32, 0);
  spar(boat, hemp, yard, mastAt(Math.min(yard.y + 0.5, fan === main ? 3.0 : 1.95)), 0.01);
  if (!furled) return;
  for (const side of sides) for (const u of [0.35, 0.8]) {
    const boom = at(fan, true, u, 1).add(v(side * 0.07, 0, 0));
    spar(boat, hemp, mastAt(fan === main ? 2.62 : 1.8), boom, 0.007);
  }
}

const beam = (z: number) => 0.69 - 0.42 * Math.max(0, -0.62 - z) ** 2;
const poopY = (z: number) => 0.8 + 0.05 * Math.max(0, -0.62 - z) ** 2;
const stern = (x: number, t: number) => {
  const r = (x / 0.46) ** 2;
  return v(x, 0.58 + t * (0.44 + 0.22 * r), -1.505 + 0.08 * r - 0.13 * t);
};
const bulwark = (side: number, u: number, t: number) => {
  const z = -0.62 - 0.79 * u, d = u * u;
  return v(side * (beam(z) + 0.03), 0.58 + t * (0.32 + 0.32 * d), z);
};

function sterncastle() {
  const skin = new BoatSurface();
  for (let n = 0; n < 7; n++) for (const seam of [false, true]) {
    const a = (n + (seam ? 0.93 : 0)) / 7, b = (n + 1) / 7 - (seam ? 0 : 0.07 / 7);
    skin.grid(seam ? '#844324' : ['#d99750', '#e4a45f', '#ce8445'][n % 3]!, 1, 4, (u, t) => {
      const z = -0.62 - 0.79 * t;
      return v(beam(z) * (2 * (a + (b - a) * u) - 1), poopY(z), z);
    });
  }
  const bands: [string, number, number][] = [['#8a432c', 0, 0.3], ['#a7542b', 0.3, 0.62], ['#ba6836', 0.62, 0.9], [gold, 0.9, 1]];
  for (const side of sides) for (const [color, lo, hi] of bands) {
    for (const lift of [-0.006, 0.006]) skin.grid(color, 8, 1, (u, t) =>
      bulwark(side, u, lo + (hi - lo) * t).add(v(side * lift, 0, 0)), (side * lift > 0) === (side > 0));
  }
  const panels: [string, number, number, number, number][] = [
    [shadow, 0, 1, 0, 0.12], [lacquer, 0, 1, 0.12, 0.86], [gold, 0, 1, 0.86, 1],
    [gold, 0.06, 0.1, 0.18, 0.8], [gold, 0.9, 0.94, 0.18, 0.8], [gold, 0.1, 0.9, 0.18, 0.22], [gold, 0.1, 0.9, 0.76, 0.8],
  ];
  for (const [i, [color, x0, x1, t0, t1]] of panels.entries()) for (const side of sides) {
    const lift = i > 2 ? 0.012 : 0.006;
    skin.grid(color, x1 - x0 > 0.5 ? 8 : 1, i === 1 ? 2 : 1, (u, t) => {
      const p = stern(0.46 * (2 * (x0 + (x1 - x0) * u) - 1), t0 + (t1 - t0) * t);
      p.z += side * lift;
      return p;
    }, side > 0);
  }
  return skin.finish();
}
const castle = sterncastle();

function window(parent: Object3D, x: number, y: number, z: number, yaw: number) {
  const pane = group(parent, x, y, z);
  pane.rotation.y = yaw;
  box(pane, gold, 0, 0, 0, 0.15, 0.12, 0.02);
  box(pane, glow, 0, 0, 0.008, 0.12, 0.09, 0.012);
  for (const dx of [-0.02, 0.02]) box(pane, teak, dx, 0, 0.016, 0.012, 0.09, 0.012);
  box(pane, teak, 0, 0, 0.016, 0.12, 0.012, 0.012);
}

function poop(boat: Object3D, accent: string) {
  const deck = group(boat);
  deck.name = 'sterncastle';
  shape(deck, castle, painted, 0, 0, 0);
  box(deck, oak, 0, 0.58, -0.64, 1.36, 0.44, 0.04);
  box(deck, lacquer, 0, 0.8, -0.615, 1.42, 0.07, 0.06);
  box(deck, gold, 0, 0.758, -0.59, 1.4, 0.018, 0.02);
  for (const x of [-0.69, 0.69]) {
    spar(deck, lacquer, v(x, 0.8, -0.6), v(x * 1.12, 0.92, -0.55), 0.028);
    ball(deck, gold, x * 1.12, 0.93, -0.55, 0.035);
  }
  box(deck, gold, 0.12, 0.54, -0.615, 0.26, 0.34, 0.02);
  box(deck, accent, 0.12, 0.53, -0.605, 0.2, 0.3, 0.02);
  for (const x of [0.04, 0.2]) box(deck, '#ffd17b', x, 0.62, -0.596, 0.012, 0.18, 0.012);
  window(deck, 0.48, 0.6, -0.615, 0);
  window(deck, -0.22, 0.6, -0.615, 0);
  for (const side of sides) for (const z of [-0.82, -1.08]) window(deck, side * (beam(z) + 0.045), 0.71, z, side * Math.PI / 2);
  for (const x of [-0.22, 0.12, 0.42, 0.66]) {
    spar(deck, teak, v(x, 0.83, -0.65), v(x, 0.99, -0.65), 0.018);
    box(deck, gold, x, 1.0, -0.65, 0.04, 0.03, 0.04);
  }
  spar(deck, lacquer, v(-0.22, 0.97, -0.65), v(0.66, 0.97, -0.65), 0.022);
  spar(deck, gold, v(-0.22, 0.9, -0.65), v(0.66, 0.9, -0.65), 0.01);
  for (let i = 0; i < 4; i++) box(deck, oak, -0.47, 0.44 + i * 0.1, -0.4 - i * 0.07, 0.3, 0.03, 0.08);
  for (const x of [-0.63, -0.31]) spar(deck, teak, v(x, 0.38, -0.35), v(x, 0.8, -0.65), 0.018);
  for (const side of sides) {
    const horn = stern(side * 0.46, 1), arm = horn.clone().add(v(side * 0.16, 0.06, 0.04));
    ball(deck, gold, horn.x, horn.y + 0.02, horn.z, 0.04);
    spar(deck, teak, horn, arm, 0.014);
    spar(deck, hemp, arm, arm.clone().add(v(0, -0.07, 0)), 0.006);
    const lantern = group(deck, arm.x, arm.y - 0.15, arm.z);
    lantern.name = 'lantern';
    ball(lantern, lamp, 0, 0, 0, 0.065, 0.08, 0.065);
    for (const y of [-0.075, 0.075]) box(lantern, gold, 0, y, 0, 0.06, 0.018, 0.06);
    spar(lantern, accent, v(0, -0.08, 0), v(0, -0.16, 0), 0.008);
  }
  const medallion = group(deck, 0, 0.84, -1.598);
  medallion.rotation.x = Math.PI / 2 - 0.29;
  disc(medallion, gold, 0, 0, 0, 0.11, 0.03);
  disc(medallion, accent, 0, -0.012, 0, 0.08, 0.02);
  box(deck, teak, 0, 0.17, -1.52, 0.05, 0.3, 0.26);
  box(deck, gold, 0, 0.17, -1.52, 0.056, 0.03, 0.262);
  spar(deck, oak, v(0, 0.04, -1.63), v(0, 1.1, -1.6), 0.03);
  spar(deck, oak, v(0, 1.09, -1.6), v(0, 1.0, -1.08), 0.022);
  ball(deck, gold, 0, 1.0, -1.07, 0.03);
  spar(deck, teak, v(-0.22, poopY(-1.22), -1.22), v(-0.22, 0.98, -1.22), 0.02);
  box(deck, gold, -0.22, 0.99, -1.22, 0.05, 0.04, 0.05);
}

function hatch(boat: Object3D) {
  const mat = new BoatSurface();
  for (let n = 0; n < 4; n++) for (const [color, r, a, b] of [[n % 2 ? '#d9aa6b' : '#c9955a', 0.27, 0.02, 0.98], [teak, 0.285, 0, 0.06]] as const) {
    mat.grid(color, 8, 1, (u, t) => {
      const angle = Math.PI * u, z = -0.08 - 0.1125 * (n + a + (b - a) * t);
      return v(0.12 + r * Math.cos(angle), 0.4 + 0.8 * r * Math.sin(angle), z);
    });
  }
  for (const z of [-0.08, -0.53]) mat.grid(shadow, 8, 1, (u, t) =>
    v(0.12 + 0.26 * t * Math.cos(Math.PI * u), 0.4 + 0.8 * 0.26 * t * Math.sin(Math.PI * u), z), z < -0.3);
  const cover = shape(boat, mat.finish(), painted, 0, 0, 0);
  cover.name = 'hatch';
  for (const x of [-0.17, 0.41]) box(boat, oak, x, 0.4, -0.305, 0.05, 0.06, 0.5);
}

function eyes(boat: Object3D) {
  for (const side of sides) {
    const eye = group(boat, side * 0.335, 0.37, 1.285);
    eye.name = 'oculus';
    eye.rotation.y = -side * 0.72;
    const face = group(eye);
    face.rotation.z = -side * Math.PI / 2;
    disc(face, '#fff1d6', 0, 0, 0, 0.062, 0.02);
    disc(face, shadow, 0, 0.014, 0.012, 0.028, 0.01);
  }
}

export function junk(boat: Group, accent: string, furled: boolean) {
  const sail = sails[furled ? 1 : 0]!;
  poop(boat, accent);
  hatch(boat);
  eyes(boat);
  spar(boat, oak, heel, tip, 0.05).name = 'mast';
  ball(boat, gold, tip.x, tip.y, tip.z, 0.07);
  for (const y of [0.42, 2.42, 2.5, 3.1]) {
    const p = mast(y);
    disc(boat, y < 1 ? shadow : gold, p.x, p.y, p.z, 0.062, 0.035);
  }
  spar(boat, oak, foreHeel, foreTop, 0.034).name = 'foremast';
  ball(boat, gold, foreTop.x, foreTop.y, foreTop.z, 0.045);
  disc(boat, shadow, foreHeel.x, 0.47, foreHeel.z + 0.004, 0.05, 0.04);
  const rigging = group(boat);
  rigging.name = 'sail';
  shape(rigging, sail.main.cloth, painted, 0, 0, 0);
  shape(rigging, sail.main.mark, accent, 0, 0, 0).name = 'emblem';
  rig(rigging, main, furled, v(-0.22, 0.98, -1.22), [2, 4, 6], mast);
  const jib = group(boat);
  jib.name = 'foresail';
  shape(jib, sail.fore.cloth, painted, 0, 0, 0);
  rig(jib, fore, furled, v(0.34, 0.46, 1.03), [2, 4], foremast);
  box(boat, oak, 0.34, 0.45, 1.03, 0.05, 0.06, 0.05);
  return tip.clone();
}
