import * as T from 'three';
import { ball, beam, bevelBox, box, disc, group, shape, v } from './models.ts';
import { archStones, carvedFascia, curvedBracket } from './architecturalProfiles.ts';
import { finishSurface } from './surfaces.ts';

// Hand-cut detail shared by the spring workshop, hall and observatory: pegged
// joints, carved brackets and bargeboards, rough ashlar, and layered foliage.
// Repeated carved profiles and stones share geometry with the other buildings.

type Random = () => number;
const scratch = new T.Color();

/** Shift a colour's lightness (and optionally warmth) for tonal variation. */
export function tone(hex: string, light: number, warm = 0) {
  const hsl = { h: 0, s: 0, l: 0 };
  scratch.set(hex).getHSL(hsl);
  return '#' + scratch.setHSL(hsl.h + warm, hsl.s, T.MathUtils.clamp(hsl.l + light, 0, 1)).getHexString();
}

/** A timber tint picked around `base`, so neighbouring beams read as separate pieces. */
export const grain = (r: Random, base: string) => tone(base, (r() - 0.5) * 0.07, (r() - 0.5) * 0.012);

const facing = (m: T.Mesh) => ((m.rotation.x = Math.PI / 2), m);
const oculusRim = new T.TorusGeometry(1, 0.11, 6, 24);
oculusRim.userData.shared = true;

/** Oak pegs driven through a joint, drawn as small end-grain discs. */
export function pegs(p: T.Object3D, at: readonly (readonly [number, number])[], z: number, size = 0.022) {
  for (const [x, y] of at) {
    facing(disc(p, '#3a2116', x, y, z, size, 0.012));
    facing(disc(p, '#8a5a3a', x - size * 0.2, y + size * 0.2, z + 0.004, size * 0.45, 0.008));
  }
}

/** A stepped, scroll-ended bracket under a beam or eave. `out` points away from the wall. */
export function corbel(p: T.Object3D, c: string, x: number, y: number, z: number, size: number, out = 1) {
  const g = group(p, x, y, z);
  const s = size;
  curvedBracket(g, c, 0, -s * 0.04, 0, s * 0.54, s * 0.76, s * 0.31, out);
  for (const side of [-1, 1])
    curvedBracket(g, tone(c, 0.06), side * s * 0.255, -s * 0.08, out * s * 0.012,
      s * 0.035, s * 0.61, s * 0.27, out);
  bevelBox(g, tone(c, -0.08), 0, -s * 0.02, out * s * 0.17, s * 0.6, s * 0.07, s * 0.36);
  facing(disc(g, '#c09558', 0, -s * 0.61, out * s * 0.08, s * 0.045, s * 0.035));
  finishSurface(g, 'timber');
  return g;
}

/**
 * Carved bargeboard following a roof verge from `a` (eave) to `b` (ridge):
 * a thick board, a darker drip edge and a row of scalloped drops beneath it.
 */
export function bargeboard(p: T.Object3D, c: string, a: T.Vector3, b: T.Vector3, w = 0.05, drops = 0.1) {
  const edge = carvedFascia(p, c, a, b, w * 2.25, w * 1.6, Math.max(drops, w * 3));
  const up = v(0, w * 0.65, 0);
  beam(edge, tone(c, 0.05), a.clone().add(up), b.clone().add(up), w * 0.24);
  const n = Math.max(2, Math.round(a.distanceTo(b) / (drops * 2)));
  for (let i = 0; i < n; i++) {
    const at = a.clone().lerp(b, (i + 0.5) / n);
    facing(disc(edge, '#b68a53', at.x, at.y + w * 0.35, at.z + w * 0.85, w * 0.18, w * 0.12));
  }
  return edge;
}

/** A turned finial on a gable peak. */
export function finial(p: T.Object3D, c: string, x: number, y: number, z: number, h = 0.32) {
  disc(p, tone(c, -0.05), x, y + h * 0.1, z, h * 0.12, h * 0.2);
  ball(p, c, x, y + h * 0.35, z, h * 0.17, h * 0.22, h * 0.17);
  disc(p, tone(c, 0.05), x, y + h * 0.58, z, h * 0.06, h * 0.3);
  ball(p, tone(c, 0.08), x, y + h * 0.82, z, h * 0.09);
}

/**
 * Rough-dressed stone courses over [x0, x1] × [y0, y1] on the plane z, with a
 * darker mortar bed behind so joints read in shadow.
 */
export function ashlar(
  p: T.Object3D,
  r: Random,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  z: number,
  palette: readonly string[],
  course = 0.17,
) {
  const g = group(p, 0, 0, z);
  box(g, tone(palette[palette.length - 1]!, -0.12), (x0 + x1) / 2, (y0 + y1) / 2, -0.01, x1 - x0, y1 - y0, 0.02);
  let row = 0;
  for (let y = y0; y < y1 - 0.02; y += course, row++) {
    const h = Math.min(course, y1 - y) - 0.018;
    let x = x0 + (row % 2 ? -course * 0.6 : 0);
    while (x < x1 - 0.03) {
      const len = course * (1.3 + r() * 1.1);
      const a = Math.max(x, x0),
        b = Math.min(x + len, x1);
      if (b - a > 0.05) {
        const c = tone(palette[(r() * palette.length) | 0]!, (r() - 0.5) * 0.06);
        const stone = box(g, c, (a + b) / 2, y + h / 2 + 0.009, 0.012 + r() * 0.012, b - a - 0.02, h, 0.05);
        stone.rotation.z = (r() - 0.5) * 0.03;
      }
      x += len;
    }
  }
  return g;
}

const ivy = ['#2f5f2e', '#3f7536', '#4f8a3f', '#5f9c48', '#79b357'] as const;

/**
 * A layered leaf cluster: dark leaves sit deep and low, lighter ones on top
 * and outward, which gives foliage its tonal depth without extra lights.
 */
export function leafSpray(p: T.Object3D, r: Random, x: number, y: number, z: number, size: number, n = 9) {
  const g = group(p, x, y, z);
  for (let i = 0; i < n; i++) {
    const depth = i / Math.max(1, n - 1);
    const a = r() * Math.PI * 2;
    const reach = size * (0.25 + r() * 0.55);
    const leaf = ball(
      g,
      ivy[Math.min(ivy.length - 1, Math.floor(depth * ivy.length + r() * 0.8))]!,
      Math.cos(a) * reach,
      Math.sin(a) * reach * 0.6 + depth * size * 0.2,
      depth * size * 0.35,
      size * (0.32 - depth * 0.08),
      size * 0.09,
      size * (0.2 - depth * 0.05),
    );
    leaf.rotation.set(0.9 + r() * 0.5, a, (r() - 0.5) * 0.8);
  }
  return g;
}

/** Ivy trailing down from a ledge, with a few white and pink flowers. */
export function trailing(p: T.Object3D, r: Random, x: number, y: number, z: number, w: number, length: number, strands = 3) {
  const g = group(p, x, y, z);
  for (let s = 0; s < strands; s++) {
    const sx = -w / 2 + (w * (s + 0.5)) / strands + (r() - 0.5) * 0.05;
    const drop = length * (0.55 + r() * 0.45);
    beam(g, '#46632c', v(sx, 0, 0), v(sx + (r() - 0.5) * 0.06, -drop, 0.03), 0.006);
    for (let d = 0.03; d < drop; d += 0.055) {
      const leaf = ball(g, ivy[(r() * ivy.length) | 0]!, sx + (r() - 0.5) * 0.06, -d, 0.02 + r() * 0.025, 0.035, 0.012, 0.028);
      leaf.rotation.set(1.2, r() * 3, 0);
      if (r() < 0.18) ball(g, r() < 0.7 ? '#fffaf0' : '#ffc4d6', sx + (r() - 0.5) * 0.07, -d, 0.05, 0.024, 0.024, 0.014);
    }
  }
  return g;
}

/** A round gable window with a heavy turned frame, cross mullions and four pegs. */
export function roundWindow(p: T.Object3D, x: number, y: number, z: number, radius: number, frame = '#5a3322') {
  const g = group(p, x, y, z);
  g.name = 'oculus';
  shape(g, oculusRim, tone(frame, -0.05), 0, 0, 0.006, radius + 0.028, radius + 0.028, 0.6);
  shape(g, oculusRim, tone(frame, 0.06), 0, 0, 0.024, radius + 0.012, radius + 0.012, 0.3);
  facing(disc(g, '!#f8a33e', 0, 0, -0.005, radius, 0.004));
  facing(disc(g, '!#ffdc85', 0, -radius * 0.08, -0.002, radius * 0.72, 0.003));
  box(g, frame, 0, 0, 0.034, radius * 2, 0.026, 0.026);
  box(g, frame, 0, 0, 0.034, 0.026, radius * 2, 0.026);
  pegs(g, [[0, radius + 0.045], [0, -radius - 0.045], [radius + 0.045, 0], [-radius - 0.045, 0]], 0.03, 0.014);
  return g;
}

/** A semicircle of wedge-cut timber or stone blocks framing an arched opening, with a keystone. */
export function archSurround(p: T.Object3D, r: Random, x: number, y: number, z: number, radius: number, c: string, n = 7, depth = 0.07) {
  const colors = Array.from({ length: n }, (_, i) => tone(c, i === Math.floor(n / 2) ? 0.05 : (r() - 0.5) * 0.06));
  return archStones(p, x, y, z - 0.025, radius, depth, 0.05, colors, n);
}
