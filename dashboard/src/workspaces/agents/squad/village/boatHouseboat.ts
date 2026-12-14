import type * as T from 'three';
import { sail } from './boatDesign.ts';
import { BoatSurface, gold, hemp, oak, painted, shadow, spar } from './boatTimbers.ts';
import { ball, box, disc, group, point, shape, v } from './models.ts';

const sides = [-1, 1];
const plaster = '#f6dfb1', beam = '#6b3426', glow = '!#ffe48a', dim = '#615256';
const blooms = ['#ff8fb4', '#ffd35c', '#fff4e2', '#ee6a8f'];
const leaf = '#5f9a45';
const eave = 0.68, front = 0.02, back = -1.32, wallTop = 1.16;
const roofY = (s: number) => 1.1 + 0.9 * (0.3 * (1 - s) + 0.7 * (1 - s) ** 1.7);

function roofwork() {
  const roof = new BoatSurface();
  const tiles = ['#c8643a', '#d9774a', '#b85733', '#e08a55'];
  const rows = 7, cols = 8;
  for (const side of sides) {
    const at = (s: number, z: number, lift = 0) => v(side * (s * eave + lift * 0.4), roofY(s) + lift, z);
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      const z = (u: number) => front + (back - front) * (c + u) / cols;
      const s = (t: number) => (r + t) / rows;
      roof.grid(tiles[(r * 3 + c * 5 + side + 2) % 4]!, 1, 1, (u, t) => at(s(t), z(u), 0.03 * t), side > 0);
      roof.grid('#8e3d27', 1, 1, (u, t) => at(s(1), z(u), 0.03 * (1 - t)), side > 0);
    }
    roof.grid('#5a2c22', 1, 10, (u, t) => at(t, front + (back - front) * u, -0.05), side < 0);
    roof.grid(oak, 10, 1, (u, t) => at(1, front + (back - front) * u, 0.035 - 0.11 * t), side > 0);
    for (const [z, dir] of [[front + 0.005, 1], [back - 0.005, -1]] as const) {
      roof.grid(oak, 10, 1, (u, t) => at(u, z, 0.045 - 0.13 * t), dir * side > 0);
      roof.grid(gold, 10, 1, (u, t) => at(u, z + dir * 0.004, -0.07 - 0.025 * t), dir * side > 0);
    }
    for (const [z, flip] of [[-0.098, false], [-1.222, true]] as const) {
      roof.grid(plaster, 6, 1, (u, t) => {
        const x = side * 0.5 * u;
        return v(x, wallTop + t * (roofY(Math.abs(x) / eave) - 0.05 - wallTop), z);
      }, flip !== side < 0);
    }
  }
  return roof.finish();
}
const roofing = roofwork();

function blossom(parent: T.Object3D, i: number, x: number, y: number, z: number) {
  const bud = box(parent, blooms[i % 4]!, x, y, z, 0.05, 0.05, 0.05);
  bud.rotation.set(0.62, 0.79 + i, 0);
}

function planter(parent: T.Object3D, y: number, z: number, length: number) {
  const bed = group(parent, 0, y, z);
  bed.name = 'flower-box';
  box(bed, oak, 0, 0, 0, length, 0.075, 0.09);
  box(bed, gold, 0, 0.033, 0.047, length + 0.01, 0.014, 0.012);
  box(bed, leaf, 0, 0.05, 0, length * 0.92, 0.05, 0.08);
  for (let i = 0; i < 4; i++) blossom(bed, i, ((i - 1.5) / 4) * length, 0.085 + 0.014 * (i % 2), 0.012 * (i % 2 ? 1 : -1));
  box(bed, leaf, length * 0.38, -0.05, 0.05, 0.03, 0.08, 0.02).rotation.z = 0.2;
}

function casement(parent: T.Object3D, x: number, z: number, turn: number, accent: string, lit: string, y = 0.83) {
  const win = group(parent, x, y, z);
  win.name = 'window';
  win.rotation.y = turn;
  box(win, gold, 0, 0, 0, 0.24, 0.28, 0.024);
  box(win, lit, 0, 0, 0.008, 0.19, 0.23, 0.018);
  box(win, beam, 0, 0, 0.02, 0.018, 0.23, 0.012);
  box(win, beam, 0, 0, 0.02, 0.19, 0.018, 0.012);
  box(win, beam, 0, 0.152, 0.012, 0.3, 0.034, 0.05);
  for (const s of sides) {
    box(win, accent, s * 0.18, 0, 0.012, 0.1, 0.27, 0.016);
    box(win, beam, s * 0.18, 0, 0.022, 0.1, 0.018, 0.008);
  }
  planter(win, -0.18, 0.04, 0.28);
}

function basket(parent: T.Object3D, x: number, z: number) {
  const top = roofY(Math.abs(x) / eave) - 0.06;
  spar(parent, hemp, v(x, top, z), v(x, 0.95, z), 0.008);
  const hang = group(parent, x, 0.9, z);
  hang.name = 'hanging-basket';
  ball(hang, '#9a5f2c', 0, 0, 0, 0.085, 0.06, 0.085);
  ball(hang, leaf, 0, 0.045, 0, 0.08, 0.035, 0.08);
  for (let i = 0; i < 3; i++) {
    const a = i * 2.1 + 0.4;
    blossom(hang, i, 0.05 * Math.cos(a), 0.075, 0.05 * Math.sin(a));
  }
  for (const s of sides) box(hang, leaf, s * 0.06, -0.06, s * 0.02, 0.025, 0.08, 0.02).rotation.z = s * 0.25;
}

export function houseboat(boat: T.Group, accent: string, furled: boolean) {
  const lit = furled ? dim : glow;
  const home = group(boat);
  home.name = 'cottage';
  const zc = -0.66, depth = 1.12;
  box(home, '#7a3c27', 0, 0.4, zc, 1.06, 0.15, depth + 0.06);
  box(home, gold, 0, 0.475, zc, 1.07, 0.02, depth + 0.07);
  box(home, plaster, 0, 0.79, zc, 1, 0.74, depth);
  shape(home, roofing, painted, 0, 0, 0).name = 'roof';
  spar(home, '#a84a2d', v(0, roofY(0) + 0.03, front + 0.02), v(0, roofY(0) + 0.03, back - 0.02), 0.05);
  for (const z of [front + 0.03, back - 0.03]) ball(home, gold, 0, roofY(0) + 0.08, z, 0.05);
  for (const side of sides) {
    const x = side * 0.505;
    for (const z of [-0.11, -0.66, -1.21]) box(home, beam, x, 0.79, z, 0.03, 0.74, 0.06);
    for (const y of [0.5, 1.14]) box(home, beam, x, y, zc, 0.03, 0.045, depth);
    for (const z of [-0.11, -0.66, -1.21]) for (const dir of sides) {
      if ((z === -0.11 && dir > 0) || (z === -1.21 && dir < 0)) continue;
      box(home, beam, x, 1.04, z - dir * 0.08, 0.028, 0.035, 0.2).rotation.x = dir * 0.72;
    }
    for (const z of [-0.385, -0.935]) casement(home, side * 0.52, z, side * Math.PI / 2, accent, lit);
    basket(home, side * 0.6, -0.04);
  }
  for (const [z, turn] of [[-0.095, 0], [-1.225, Math.PI]] as const) {
    const end = group(home, 0, 0, z);
    end.rotation.y = turn;
    for (const x of [-0.5, 0.5]) box(end, beam, x, 0.79, 0, 0.06, 0.74, 0.03);
    for (const y of [0.5, 1.14]) box(end, beam, 0, y, 0, 1.02, 0.045, 0.03);
    box(end, beam, 0, 1.52, 0.004, 0.035, 0.68, 0.02);
    for (const s of sides) box(end, beam, s * 0.2, 1.36, 0.004, 0.03, 0.46, 0.02).rotation.z = s * 0.6;
    const round = group(end, 0, 1.43, 0.012);
    round.rotation.x = Math.PI / 2;
    disc(round, gold, 0, 0, 0, 0.1, 0.03);
    disc(round, lit, 0, 0.012, 0, 0.078, 0.012);
    box(round, beam, 0, 0.02, 0, 0.14, 0.01, 0.016);
    box(round, beam, 0, 0.02, 0, 0.016, 0.01, 0.14);
  }
  const door = group(home, 0.13, 0, -0.085);
  door.name = 'door';
  box(door, beam, 0, 0.66, -0.004, 0.32, 0.46, 0.02);
  const arch = group(door, 0, 0.86, 0);
  arch.rotation.x = Math.PI / 2;
  disc(arch, beam, 0, -0.004, 0, 0.16, 0.02);
  disc(arch, accent, 0, 0.008, 0, 0.125, 0.018);
  box(door, accent, 0, 0.65, 0.008, 0.25, 0.42, 0.018);
  for (const x of [-0.06, 0.06]) box(door, beam, x, 0.72, 0.019, 0.012, 0.52, 0.006);
  for (const y of [0.55, 0.8]) box(door, gold, -0.03, y, 0.02, 0.16, 0.022, 0.008);
  box(door, gold, 0.085, 0.67, 0.028, 0.03, 0.03, 0.02);
  box(door, lit, 0, 0.9, 0.02, 0.1, 0.05, 0.006);
  box(door, '#9d542f', 0, 0.43, 0.06, 0.36, 0.05, 0.12);
  casement(home, -0.27, -0.08, 0, accent, lit);
  const lamp = group(home, 0.4, 0.98, -0.03);
  lamp.name = 'porch-lamp';
  box(lamp, beam, 0, 0.06, -0.03, 0.02, 0.02, 0.07);
  box(lamp, shadow, 0, -0.005, 0, 0.07, 0.016, 0.07);
  box(lamp, lit, 0, -0.06, 0, 0.05, 0.09, 0.05);
  point(lamp, gold, 0, 0.03, 0, 0.055, 0.05);
  const flue = group(home, 0.3, 0, -0.95);
  flue.name = 'chimney';
  box(flue, '#b79a82', 0, 1.8, 0, 0.2, 0.96, 0.2);
  for (const y of [1.62, 1.9, 2.15]) box(flue, '#957968', 0, y, 0, 0.205, 0.03, 0.205);
  box(flue, '#7d6457', 0, 2.29, 0, 0.26, 0.06, 0.26);
  disc(flue, '#a3503a', 0, 2.36, 0, 0.05, 0.1);
  disc(flue, shadow, 0, 2.415, 0, 0.058, 0.02);
  const tip = v(-0.42, 3.22, 0.1);
  spar(boat, oak, v(-0.42, 0.36, 0.1), v(-0.42, 3.2, 0.1), 0.046).name = 'mast';
  ball(boat, gold, -0.42, 3.245, 0.1, 0.058);
  for (const y of [0.45, 2.6]) disc(boat, y < 1 ? shadow : gold, -0.42, y, 0.1, 0.06, 0.035);
  for (const anchor of [v(0, 0.842, 1.63), v(-0.78, 0.45, 0.24)]) spar(boat, hemp, v(-0.42, 2.62, 0.1), anchor, 0.011);
  ball(boat, oak, -0.78, 0.45, 0.24, 0.038);
  const yardY = furled ? 2.16 : 2.5, yz = 0.16;
  spar(boat, oak, v(-0.98, yardY, yz), v(0.14, yardY, yz), 0.024).name = 'yard';
  for (const x of [-0.98, 0.14]) ball(boat, gold, x, yardY, yz, 0.034);
  if (furled) {
    const roll = group(boat, -0.42, yardY - 0.06, yz + 0.02);
    roll.name = 'furled-sail';
    roll.rotation.z = Math.PI / 2;
    disc(roll, '#ffecc2', 0, 0, 0, 0.065, 0.96);
    disc(roll, '#e7bd89', 0.012, 0, 0.022, 0.05, 0.86);
    for (const y of [-0.3, 0, 0.3]) disc(roll, accent, 0, y, 0, 0.074, 0.035);
  } else {
    sail(boat, v(-0.94, 2.47, yz + 0.01), v(0.1, 2.47, yz + 0.01), v(-0.88, 1.8, yz + 0.01),
      v(0.04, 1.8, yz + 0.01), v(0, -0.02, 0.035), accent);
    for (const [a, b] of [[v(-0.88, 1.8, 0.17), v(-0.74, 0.47, 0.3)], [v(0.04, 1.8, 0.17), v(0.6, 0.47, 0.12)]] as const)
      spar(boat, hemp, a, b, 0.009);
  }
  return tip;
}
