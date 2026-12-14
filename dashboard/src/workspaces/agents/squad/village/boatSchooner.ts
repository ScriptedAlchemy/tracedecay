import type { Group, Vector3 } from 'three';
import { sail } from './boatDesign.ts';
import { BoatSurface, gold, hemp, oak, painted, shadow, spar } from './boatTimbers.ts';
import { ball, beam, box, disc, group, shape, v } from './models.ts';

const navy = '#233755';
const main = v(-0.4, 3.24, -0.01), fore = v(-0.535, 2.38, 0.775);
const bow = v(0, 0.85, 1.636);

function gaffRig(mast: Vector3, peak: Vector3, clew: Vector3, fullness: number) {
  const tack = mast.clone().setY(clew.y - 0.09);
  const throat = mast.clone().setY(peak.y - 0.46);
  const cloth = new BoatSurface();
  const at = (u: number, t: number) => {
    const p = throat.clone().lerp(peak, u).lerp(tack.clone().lerp(clew, u), t);
    const curve = Math.sin(t * Math.PI);
    p.x += fullness * Math.sin(u * Math.PI) * curve;
    p.z += 0.067 * u * curve;
    return p;
  };
  for (const side of [-1, 1]) {
    const face = (u: number, t: number, offset = 0.003) => {
      const p = at(u, t);
      p.x += side * offset;
      return p;
    };
    for (const [i, tint] of ['#ffebc1', '#fff4d5', '#ffe4b8', '#fff0ce'].entries()) {
      cloth.grid(tint, 3, 6, (u, t) => face((i + u) / 4, t * 0.88), side > 0);
      if (i) cloth.grid('#ce9460', 1, 6, (u, t) => face(i / 4 + u * 0.007, t * 0.88, 0.008), side > 0);
    }
    cloth.grid(gold, 12, 1, (u, t) => face(u, 0.88 + t * 0.02), side > 0);
    cloth.grid(navy, 12, 2, (u, t) => face(u, 0.9 + t * 0.1), side > 0);
    if (mast === main) {
      for (let i = 0; i < 8; i++) {
        const angle = i * Math.PI / 4, length = i % 2 ? 0.155 : 0.265;
        for (const half of [-1, 1]) {
          cloth.grid(half > 0 ? navy : gold, 3, 4, (u, t) => {
            const w = u * half * 0.034 * (1 - t);
            const h = t * length + u * 0.082 * (1 - t);
            const x = w * Math.cos(angle) + h * Math.sin(angle);
            return face(0.52 + x, 0.46 + x * 0.14 + w * Math.sin(angle) - h * Math.cos(angle), 0.017);
          }, side === -half);
        }
      }
    }
  }
  return { mast, throat, peak, tack, clew, canvas: cloth.finish() };
}

const mainsail = gaffRig(main, v(0.125, 2.555, -1.095), v(0.391, 1.065, -1.467), 0.26);
const foresail = gaffRig(fore, v(-0.46, 2.31, 0.177), v(-0.502, 1.146, 0.082), -0.127);

export function schooner(boat: Group, accent: string, furled: boolean) {
  for (const { mast, throat, peak, tack, clew, canvas } of [mainsail, foresail]) {
    const rig = group(boat);
    rig.name = mast === main ? 'mainmast' : 'foremast';
    const at = (y: number) => mast.clone().setY(y);
    spar(rig, oak, at(0.346), mast, 0.041);
    ball(rig, gold, mast.x, mast.y, mast.z, 0.061);
    for (const y of [0.45, tack.y, throat.y, mast.y - 0.095])
      disc(rig, y === 0.45 ? navy : gold, mast.x, y, mast.z, 0.056, y === 0.45 ? 0.12 : 0.035);
    const hoist = at(mast === main ? 2.63 : 2.32);
    const head = furled ? tack.clone().add(v(0, 0.16, 0)) : throat;
    const end = furled ? clew.clone().add(v(0, 0.16, 0)) : peak;
    spar(rig, hemp, hoist, head.clone().lerp(end, 0.72), 0.012);
    spar(rig, oak, head, end, 0.027);
    spar(rig, oak, tack, clew, 0.032);
    for (const p of [end, clew]) ball(rig, gold, p.x, p.y, p.z, 0.042);
    if (furled) {
      const roll = (u: number) => tack.clone().lerp(clew, u).add(v(0, 0.08, 0));
      beam(rig, '#ffebc1', roll(0.02), roll(0.98), 0.094);
      for (const u of [0.16, 0.5, 0.84]) beam(rig, accent, roll(u - 0.023), roll(u + 0.023), 0.103);
    } else {
      shape(rig, canvas, painted, 0, 0, 0).name = 'gaff-sail';
    }
  }
  spar(boat, hemp, fore, bow, 0.013);
  spar(boat, hemp, fore, main.clone().setY(2.63), 0.012);
  spar(boat, hemp, mainsail.clew, v(0.46, 0.802, -1.425), 0.013);
  if (!furled) {
    const clew = v(-0.445, 1.222, 0.994);
    sail(boat, fore.clone().setY(2.246), fore.clone().lerp(bow, 0.075),
      clew, fore.clone().lerp(bow, 0.81), v(-0.114, 0.02, 0), navy);
    spar(boat, hemp, clew, v(-0.51, 0.49, 1.04), 0.012);
  }

  const hatch = group(boat, 0, 0.378, -0.86);
  hatch.name = 'skylight';
  box(hatch, oak, 0, 0.081, 0, 0.88, 0.189, 0.53);
  box(hatch, accent, 0, 0.167, 0, 0.897, 0.076, 0.548);
  for (const s of [-1, 1]) {
    const roof = group(hatch, s * 0.23, 0.244, 0);
    roof.rotation.z = -s * 0.22;
    box(roof, navy, 0, 0, 0, 0.475, 0.066, 0.602);
    box(roof, gold, 0, 0.034, 0, 0.37, 0.022, 0.486);
    box(roof, furled ? shadow : '!#ffdf88', 0, 0.052, 0, 0.318, 0.019, 0.43);
    for (const z of [-0.073, 0.073]) box(roof, oak, 0, 0.061, z, 0.34, 0.022, 0.022);
  }
  box(hatch, gold, 0, 0.33, 0, 0.045, 0.038, 0.615);
  const winch = group(boat, 0.395, 0.35, -0.172);
  winch.name = 'capstan';
  disc(winch, oak, 0, 0.047, 0, 0.153, 0.092);
  disc(winch, navy, 0, 0.17, 0, 0.096, 0.22);
  for (const y of [0.126, 0.165, 0.204]) disc(winch, hemp, 0, y, 0, 0.116, 0.033);
  disc(winch, gold, 0, 0.29, 0, 0.13, 0.037);
  box(winch, oak, 0, 0.254, 0, 0.439, 0.038, 0.038).rotation.y = 0.41;
  return main.clone();
}
