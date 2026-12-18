import { CatmullRomCurve3, MathUtils, Vector3 } from 'three';

export const river = { left: 2.25, right: 10.45, crossing: -7.7, width: 2.12, water: -0.65 };
export const stairs = { first: 10.6, depth: 0.34, nosing: 0.0115, height: 0.143, count: 12 };
export const terrace = stairs.height * stairs.count;
export const hallLanding = 3.1;
export const upper = { x: -6.35, first: 17.4, count: 16 };
export const summit = terrace + stairs.height * upper.count;
export const plaza = upper.first + upper.count * stairs.depth;

// The same spline sets the walking direction, cobbled ribbon and border stones.
export const millSteps = -11.65;
export const millLane = new CatmullRomCurve3([
  new Vector3(), new Vector3(-.34, 0, 2.6), new Vector3(-2.7, 0, 4.18),
  new Vector3(-6.1, 0, 4.36), new Vector3(-9.2, 0, 3.15),
  new Vector3(-11.85, 0, .48), new Vector3(-12.35, 0, -2.68),
  new Vector3(-11.1, 0, -6.4), new Vector3(millSteps, 0, -stairs.first),
  new Vector3(millSteps, 0, -stairs.first - stairs.depth * stairs.count),
  new Vector3(millSteps, 0, -upper.first), new Vector3(millSteps, 0, -plaza),
  new Vector3(-10.9, 0, -24.5),
]);

// Align the arc-length samples with every knot, including the first riser.
const samplesPerSpan = 32;
millLane.arcLengthDivisions = samplesPerSpan * (millLane.points.length - 1);
const firstRiser = millLane.points.findIndex(point => point.z === -stairs.first);
export const millPavingLength = millLane.getLengths()[firstRiser * samplesPerSpan]!;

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
