// Shared between the walked course, paving, retaining walls and plantings.
// Every turn has a short, level landing where a street can join, even if its
// survey page has yet to arrive. Addressing by z keeps streaming deterministic.
export const quay = 6;
export const laneSpacing = 20;
export const firstLane = quay + laneSpacing / 2;
export const avenuePeriod = 8;
/** Lanes in a band: a shore lane and eight terraces, then a creek. */
export const bandSpan = 9;
/**
 * Side avenues repeat the coast avenue's contour this far apart, eastward.
 * A seam halfway along the ridge between two of them decides which owns a point.
 */
export const avenuePitch = 72;
const avenueSeam = 16;
/** Side avenues begin behind the first band, clear of the harbor and its canal. */
const inland = firstLane + laneSpacing * 8;
export const avenueColumn = (x: number, z: number) =>
  z < inland ? 0 : Math.max(0, Math.ceil((x - avenueSeam - avenueOffset(z)) / avenuePitch - .02));
const landing = 2;

function stretch(z: number) {
  const row = Math.floor((z - firstLane) / laneSpacing);
  const lower = firstLane + row * laneSpacing;
  const from = row < 0 ? quay : lower + landing;
  const to = lower + laneSpacing - landing;
  return { row, lower, t: Math.max(0, Math.min(1, (z - from) / (to - from))) };
}

// Past the coast the avenue also winds from side to side over a whole period.
// Side avenues follow it, so they stay the same distance apart.
function bend(row: number) {
  if (row < 0) return 0;
  const swing = (row % 2 ? 1 : -1) * (1.2 + .3 * Math.sin((row % avenuePeriod) * Math.PI * 2 / avenuePeriod));
  return row < avenuePeriod ? swing : swing * .4 + 4 * Math.sin((row % avenuePeriod) * Math.PI * 2 / avenuePeriod);
}

export function avenueOffset(z: number) {
  if (z <= quay) return 0;
  const { row, t } = stretch(z);
  const from = bend(row);
  return from + (bend(row + 1) - from) * t * t * (3 - 2 * t);
}

/** The band that a point belongs to. Bands meet at the creek between them. */
export const bandAt = (z: number) => Math.floor((z - firstLane + laneSpacing / 2) / (laneSpacing * bandSpan));

// A hill fills the block between two creeks. It climbs four lanes from the shore
// lane and falls four more, and is level again before the next creek, so cross
// streets, creeks and bridges never leave the height of the coast avenue. Its
// last lane is almost down, because only a few steps of road are left there.
const slope = [0, .26, .52, .78, 1, .8, .54, .28, .05, 0];
export function hillProfile(z: number) {
  const { row, t } = stretch(z);
  if (row < 0) return 0;
  const lane = row % bandSpan, from = slope[lane]!;
  return lane === bandSpan - 1 ? from * Math.max(0, 1 - t / .3) : from + (slope[lane + 1]! - from) * t;
}

/** The road's height, on ground that rises this far. */
export function avenueHeight(z: number, rise = 0) {
  if (z <= quay) return 0;
  const { lower, t } = stretch(z);
  const height = (lane: number) => Math.max(0, Math.min(5.5, (lane - quay) * .055));
  const from = height(lower);
  return from + (height(lower + laneSpacing) - from) * t + (rise && rise * hillProfile(z));
}
