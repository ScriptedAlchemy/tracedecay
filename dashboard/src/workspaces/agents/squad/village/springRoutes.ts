import { MathUtils } from 'three';

export const river = { left: 2.25, right: 10.45, crossing: -7.7, width: 2.12, water: -0.65 };
export const stairs = { first: 10.6, depth: 0.34, nosing: 0.0115, height: 0.143, count: 12 };
export const terrace = stairs.height * stairs.count;
export const hallLanding = 3.1;
export const upper = { x: -6.35, first: 17.4, count: 16 };
export const summit = terrace + stairs.height * upper.count;
export const plaza = upper.first + upper.count * stairs.depth;

// Three courses of the east parapet open onto a flush timber apron.
export const landing = { edge: 8.15, center: 3.46, half: 2.16, opening: 0.81 };
export const quay = { slope: 0.108, capWidth: 0.42, capY: 0.058, capHeight: 0.127 };

export function bank(z: number) {
  return river.left - quay.slope * Math.max(0, z + 6.5) + 5.7 * MathUtils.smoothstep(-z, 9, 16);
}

const springZ = -23.3;
export const plunge = { x: (bank(springZ) + river.right) / 2, z: springZ };

// Sixteen risers from either bank, with a level landing over the navigation channel.
export const bridgeSteps = { count: 36, rise: 0.17, flight: 16, depth: (river.right - river.left) / 36 };

export function deck(x: number) {
  const run = Math.min(x - river.left, river.right - x);
  return MathUtils.clamp(Math.ceil(run / bridgeSteps.depth), 0, bridgeSteps.flight) * bridgeSteps.rise;
}

// The handrail and follow camera climb continuously between step centers.
export function parapet(x: number) {
  const run = Math.min(x - river.left, river.right - x);
  return MathUtils.clamp(run / bridgeSteps.depth + 0.5, 0, bridgeSteps.flight) * bridgeSteps.rise;
}

export function stairHeight(z: number, uphill = false) {
  const flight = (first: number, count: number) =>
    MathUtils.clamp(Math.ceil((-z - first + stairs.nosing) / stairs.depth), 0, count) * stairs.height;
  return flight(stairs.first, stairs.count) + (uphill ? flight(upper.first, upper.count) : 0);
}

export type Look = { yaw: number; pitch: number; lift?: number; view?: 'harbor' | 'overlook' };
