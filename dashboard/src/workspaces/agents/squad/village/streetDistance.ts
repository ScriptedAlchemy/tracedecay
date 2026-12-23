import { MathUtils } from 'three';
import { squadHash } from '../layout.ts';
import { avenueColumn, avenueHeight, avenueOffset, avenuePeriod, avenuePitch, firstLane, laneSpacing } from './avenue.ts';

export const avenue = -.4;
export function avenueX(z: number) {
  return avenue * MathUtils.smoothstep(z, 0, 4) + avenueOffset(z);
}

/** The centre of the avenue that owns a point, whichever column it stands in. */
export const avenueAt = (x: number, z: number) => avenueX(z) + avenueColumn(x, z) * avenuePitch;

// Parameterize travel by length along the surfaced geometry, including grade.
// Use the same sample spacing as the two paving meshes. Binary search lets
// each step find its segment without scanning every preceding street.
function measure(end: number, step: number, x: (t: number) => number, y?: (t: number) => number) {
  const lengths = new Float64Array(Math.ceil(end / step) + 1);
  let prevX = x(0), prevY = y?.(0) ?? 0;
  for (let i = 1; i < lengths.length; ++i) {
    const t = i * step, px = x(t), py = y?.(t) ?? 0;
    lengths[i] = lengths[i - 1]! + Math.hypot(step, px - prevX, py - prevY);
    prevX = px;
    prevY = py;
  }
  return {
    distance(t: number) {
      const i = MathUtils.clamp(Math.floor(t / step), 0, lengths.length - 2);
      return MathUtils.lerp(lengths[i]!, lengths[i + 1]!, t / step - i);
    },
    parameter(distance: number) {
      let lo = 0, hi = lengths.length - 1;
      while (hi - lo > 1) {
        const mid = (hi + lo) >> 1;
        if (lengths[mid]! <= distance) lo = mid;
        else hi = mid;
      }
      return (lo + (distance - lengths[lo]!) / (lengths[hi]! - lengths[lo]!)) * step;
    },
  };
}

// After the crest only the horizontal contour repeats. A jump to a distant
// repository page should cost no more than a short walk from the quay.
const period = avenuePeriod * laneSpacing;
const crest = firstLane + Math.ceil(106 / period) * period;
const main = measure(crest + period, .5, avenueX, avenueHeight);
const initial = main.distance(crest);
const cycle = main.distance(crest + period) - initial;

export function avenueDistance(z: number) {
  const repeats = Math.max(0, Math.floor((z - crest) / period));
  return repeats * cycle + main.distance(z - repeats * period);
}

export function avenuePosition(distance: number) {
  const repeats = Math.max(0, Math.floor((distance - initial) / cycle));
  return repeats * period + main.parameter(distance - repeats * cycle);
}

export const parcelSpacing = 5.9;
export const firstParcel = -6.4;
// Local +Z at the fitted study's stone step, with paving tucked beneath it.
export const doorstep = { threshold: 1.5516, landing: .4884, underlap: .2, halfWidth: 1.11 };
// The lanes along an avenue wind together, each avenue in its own way. Both banks
// of a creek bend alike, so no house loses the ground behind it. The bend follows
// from where the avenue stands, so a street never changes shape and the map needs
// no data to draw it. Every style turns gently enough for its gardens.
const bends = [
  { swing: 1.48, turn: 13 }, { swing: -2, turn: 17 }, { swing: 2.6, turn: 23 },
  { swing: -1.6, turn: 14 }, { swing: 3, turn: 27 }, { swing: -2.8, turn: 25 },
] as const;
/** The coast avenue keeps the bend its quay was built around. */
const styleOf = (column: number) => column < 1 ? 0 : squadHash(String(column)) % bends.length;
export const bendStyle = (x: number, lane: number) => styleOf(avenueColumn(x, lane));
function bendAt(run: number, style: number) {
  const { swing, turn } = bends[style]!;
  // Straighten past the last garden and before the ridge, where the ground passes to the next avenue.
  return swing * Math.sin(run * Math.PI / turn) * MathUtils.smoothstep(run, 0, 4) * (1 - MathUtils.smoothstep(run, 35, 51));
}
export const laneBend = (x: number, lane: number) =>
  bendAt(Math.max(0, avenueAt(x, lane) - x - 2.5), bendStyle(x, lane));

/** Where the avenue's paving gives way to a lane. */
export const laneMouth = .8;

const along = (length: number, style: number) => measure(length, .1, t => bendAt(Math.max(0, t - 2.5), style));
const lanes = bends.map((_, style) => along(6 * parcelSpacing + 1, style));
/** Distance along a lane from its avenue. */
export const laneLength = (style: number) => lanes[style]!;

// A cross street follows the lane it extends, from one avenue to the next.
const crossings = bends.map((_, style) => {
  const crossing = along(avenuePitch, style);
  return {
    length: crossing.distance(avenuePitch),
    /** Walked from the western avenue, both as an x offset and as a distance. */
    distance: (east: number) => crossing.distance(avenuePitch) - crossing.distance(avenuePitch - east),
    east: (distance: number) => avenuePitch - crossing.parameter(crossing.distance(avenuePitch) - distance),
  };
});
/** The cross street that ends at an avenue. */
export const crossStreet = (column: number) => crossings[styleOf(column)]!;
/** From the coast avenue to a side avenue along one lane. */
export function crossDistance(column: number) {
  let sum = 0;
  for (let i = 1; i <= column; i++) sum += crossStreet(i).length;
  return sum;
}
