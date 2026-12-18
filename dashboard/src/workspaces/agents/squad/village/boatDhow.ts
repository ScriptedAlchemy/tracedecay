import type { Group } from 'three';
import { BoatSurface, gold, hemp, oak, painted, shadow, spar } from './boatTimbers.ts';
import { ball, box, disc, group, shape, v } from './models.ts';

const sapphire = '#234482', ochre = '#e5a036';
const tack = v(-0.82, 1.12, 1.43), peak = v(-0.18, 2.44, -1.52), clew = v(0.75, 0.97, -1.23);

function lateen() {
  const cloth = new BoatSurface();
  for (const side of [-1, 1]) {
    const face = (u: number, t: number, lift = 0) => {
      const wind = Math.sin(Math.PI * t);
      const p = tack.clone().lerp(peak, u).lerp(clew, t);
      p.x += side * (0.003 + lift) - wind * (0.51 - 0.33 * u);
      p.y += wind * 0.085;
      p.z -= wind * 0.18;
      return p;
    };
    const panels = [ochre, sapphire, '#ffedba', '#fff6d6', '#ffeec1', '#fff4cf', '#ffedba', sapphire, ochre];
    const seams = [0, 0.014, 0.052, 0.23, 0.41, 0.59, 0.77, 0.948, 0.986, 1];
    panels.forEach((color, i) => {
      const a = seams[i]!, b = seams[i + 1]!;
      cloth.grid(color, 1, 16, (u, t) => face(a + u * (b - a), t), side > 0);
      if (i > 2 && i < 7)
        cloth.grid('#e7bf81', 1, 16, (u, t) => face(a + u * 0.007, t, 0.004), side > 0);
    });
    for (let i = 0; i < 8; i++) {
      const angle = i * Math.PI / 4, length = i % 2 ? 0.215 : 0.34;
      const ray = (radius: number, width: number, lift: number) => {
        const x = Math.cos(angle) * radius - Math.sin(angle) * width;
        const y = Math.sin(angle) * radius + Math.cos(angle) * width;
        return face(0.565 + 0.32 * x + 0.47 * y, 0.37 + 0.32 * x - 0.63 * y, lift);
      };
      cloth.grid(i % 2 ? ochre : sapphire, 2, 8, (u, t) => {
        const edge = Math.abs(2 * u - 1);
        return ray(t * (length + (0.102 - length) * edge), t * (2 * u - 1) * 0.04225, 0.015);
      }, side > 0);
      cloth.grid('#ffd471', 1, 2, (u, t) => ray(t * 0.05, t * (2 * u - 1) * 0.02071, 0.022), side > 0);
    }
  }
  return cloth.finish();
}
const canvas = lateen();

function tradeGoods(boat: Group, accent: string) {
  const hold = group(boat, 0, 0.355, -0.98);
  hold.name = 'cargo';
  box(hold, oak, 0, 0.17, 0, 1.01, 0.34, 0.49);
  box(hold, sapphire, 0, 0.34, 0, 1.04, 0.14, 0.52);
  for (const y of [0.09, 0.28, 0.41])
    box(hold, gold, 0, y, 0, 1.055, 0.026, 0.536);
  for (const x of [-0.36, 0.36]) box(hold, shadow, x, 0.22, 0, 0.064, 0.432, 0.55);
  box(hold, gold, 0, 0.26, 0.28, 0.14, 0.14, 0.03).rotation.z = Math.PI / 4;
  box(hold, accent, 0, 0.26, 0.3, 0.086, 0.086, 0.02).rotation.z = Math.PI / 4;
  for (const side of [-1, 1]) {
    const bale = group(hold, side * 0.355, 0.13, 0.568);
    bale.rotation.y = side * 0.13;
    box(bale, '#ca7435', 0, 0, 0, 0.41, 0.27, 0.49);
    for (const z of [-0.155, 0.155]) box(bale, hemp, 0, 0, z, 0.427, 0.29, 0.033);
    box(bale, shadow, 0, 0, 0, 0.032, 0.29, 0.502);
    const roll = group(hold, 0, 0.535, side * 0.116);
    roll.rotation.z = Math.PI / 2;
    disc(roll, side > 0 ? accent : ochre, 0, 0, 0, 0.116, 0.89);
    for (const end of [-1, 1]) {
      disc(roll, gold, 0, end * 0.305, 0, 0.125, 0.045);
      disc(roll, hemp, 0, end * 0.45, 0, 0.077, 0.015);
      disc(roll, shadow, 0, end * 0.46, 0, 0.038, 0.012);
    }
  }
}

export function dhow(boat: Group, accent: string, furled: boolean) {
  tradeGoods(boat, accent);
  const mast = (y: number) => v(-0.43, y, 0.1);
  const head = mast(3.23);
  spar(boat, oak, mast(0.34), head, 0.052).name = 'mast';
  ball(boat, gold, head.x, head.y, head.z, 0.074);
  for (const y of [0.42, 0.53, 2.59, 3.16]) disc(boat, gold, head.x, y, head.z, 0.069, 0.042);
  const end = furled ? v(peak.x, 1.59, peak.z) : peak;
  const yard = (u: number) => tack.clone().lerp(end, u);
  spar(boat, oak, yard(-0.024), yard(1.024), 0.041).name = 'lateen-yard';
  for (const u of [-0.024, 1.024]) {
    const p = yard(u);
    ball(boat, gold, p.x, p.y, p.z, 0.058);
  }
  for (const u of [0.03, 0.45, 0.48, 0.97]) spar(boat, gold, yard(u - 0.008), yard(u + 0.008), 0.053);
  for (const u of [0.28, 0.69]) spar(boat, hemp, mast(2.59), yard(u), 0.013);
  spar(boat, hemp, mast(yard(0.46).y), yard(0.46), 0.038);
  spar(boat, hemp, tack, v(-0.31, 0.64, 1.31), 0.016);
  if (furled) {
    const fold = (u: number) => yard(u).add(v(0, -0.1, 0));
    spar(boat, '#fff0cc', fold(0.03), fold(0.97), 0.105).name = 'furled-sail';
    for (const u of [0.03, 0.97]) {
      const p = fold(u);
      ball(boat, hemp, p.x, p.y, p.z, 0.103);
    }
    for (const u of [0.04, 0.27, 0.5, 0.73, 0.96])
      spar(boat, accent, fold(u - 0.012), fold(u + 0.012), 0.117);
  } else {
    shape(boat, canvas, painted, 0, 0, 0).name = 'sail';
    spar(boat, hemp, clew, v(0.46, 0.8, -1.425), 0.016);
    ball(boat, gold, clew.x, clew.y, clew.z, 0.052);
  }
  return head;
}
