import { MathUtils } from 'three';
import { maximumLift, nestingRise, rampRun, terraceLift } from './worldPlan.ts';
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
export function laneBend(x: number, lane: number) {
  const run = Math.max(0, avenueAt(x, lane) - x - 2.5);
  // Straighten past the last garden, so a cross street meets the next avenue squarely.
  return 1.48 * Math.sin(run * Math.PI / 13) * MathUtils.smoothstep(run, 0, 4) * (1 - MathUtils.smoothstep(run, 40, 49));
}

export const rampLip = .8;
export const rampHeight = (run: number, lift: number) => lift * MathUtils.clamp((run - rampLip) / rampRun, 0, 1);

const contours = Array.from({ length: 1 + Math.ceil(maximumLift / nestingRise) }, (_, depth) =>
  measure(6 * parcelSpacing + 1, .1, t => laneBend(avenueX(firstLane) - t, firstLane),
    t => rampHeight(t, terraceLift(depth))));

// A cross street follows the lane it extends, from one avenue to the next.
const crossing = measure(avenuePitch, .1, t => laneBend(avenueX(firstLane) - t, firstLane));
export const crossStreet = {
  length: crossing.distance(avenuePitch),
  /** Walked from the western avenue, both as an x offset and as a distance. */
  distance: (east: number) => crossing.distance(avenuePitch) - crossing.distance(avenuePitch - east),
  east: (distance: number) => avenuePitch - crossing.parameter(crossing.distance(avenuePitch) - distance),
};

export const terrace = (lift: number) => contours[Math.round(Math.min(maximumLift, lift) / nestingRise)]!;
