import * as T from 'three';
import { avenue, type DistrictSite, laneBend, onLane, parcelSpacing, squareGround, type SquareGround, streetClearance, terraceBend } from './coastalDistrict.ts';
import { avenueColumn, avenueHeight, avenueOffset, avenuePitch, bandAt, firstLane, hillProfile, laneSpacing, quay } from './avenue.ts';
import { batch, box, dispose, group, shape, walkableLayer } from './models.ts';
import { brush } from './paint.ts';
import { region } from './region.ts';
import { glowPost } from './springRiver.ts';
import { river } from './springRoutes.ts';
import { flowerFields, streetEnd, streetOrchard } from './streetOrchard.ts';
import { type Front, streetRoad } from './streetRoad.ts';
import { streetPlanting } from './streetPlanting.ts';
import { borderDepth, neighbourhoodBorder } from './neighbourhoodGate.ts';
import { quarterStyle, type Quarter } from './quarter.ts';
import { surface } from './surfaces.ts';
import { bandSpan, crossLane, laneIndex, laneKey as siteKey, type LandShape, type Rise } from './worldPlan.ts';
import { avenueBridge, bridgeHalfSpan, creek, creekCut, creekHalfWidth, creeksBetween, seaFloor, terraceSetback, water } from './streetCreeks.ts';

const span = 2 * laneSpacing;
const laneOrigin = firstLane - quay;
const stepsPerMeter = 2;
const westEdge = avenue - 0.8, eastEdge = avenue + 1.16;
const westernColumn = -60;
const hillsideX = (column: number, z: number) => eastEdge + avenueOffset(z) + column * 2;
const seaColumn = -56, beachColumn = -46;
const seaward = (x: number, z: number) =>
  1 - T.MathUtils.smoothstep(x, hillsideX(seaColumn, z), hillsideX(beachColumn, z));
const margin = 2.75;
const foundationEdge = (left: number) => Math.floor(left - margin);
// Side avenues share a ridge. Their terrain meets on this vertex column, which
// the avenue to the east counts from its own centre.
const seam = 8, repeat = avenuePitch / 2;
const seamX = eastEdge + 2 * seam;
/** Lanes around a wide band that carry its ground on, so no edge of it shows through the haze. */
const landMargin = 5;
/** The canal and harbor keep the first lanes to themselves. */
const harborLanes = 4;
/** How far an avenue swings beside one lane, to the west and to the east. */
const swings = (lane: number) => [-1, -.5, 0, .5, 1].map(side => avenueOffset(lane + side * laneSpacing / 2));
/** Fixed columns stay between the avenue a lane opens from and the one a cross street comes from. */
const lastColumn = (lane: number) => Math.floor(westEdge - .8 + Math.min(...swings(lane)));
const firstColumn = (lane: number) => Math.ceil(eastEdge + .8 + Math.max(...swings(lane))) - avenuePitch;
/**
 * The bend of a terrace vertex. Neighbouring lanes can end their fixed columns at different places
 * beside an avenue. Where they meet, both follow the line of the one that ends first.
 */
function columnBend(x: number, east: number, lane: number, dz: number, through: boolean) {
  const bend = (column: number) => terraceBend(column + east, lane, dz);
  if (Math.abs(dz) !== laneSpacing / 2) return bend(x);
  const other = lane + Math.sign(dz) * laneSpacing, swing = avenueOffset(lane + dz);
  const last = Math.min(lastColumn(lane), lastColumn(other));
  if (x > last) return T.MathUtils.lerp(bend(last), 0, (x - last) / (westEdge + swing - last));
  const first = Math.max(firstColumn(lane), firstColumn(other));
  if (through && x < first) return T.MathUtils.lerp(bend(first), 0, (first - x) / (first - eastEdge - swing + avenuePitch));
  return bend(x);
}

// Sweep the retaining wall, curb and paving along exactly the same sections.
// Vertices stay local to the tile, even for a file millions of addresses away.
function avenueRamp(parent: T.Group, paving: T.Material, start: number, begin: number, end: number, crossings: readonly number[],
  height: (z: number) => number) {
  const length = end - begin;
  if (length <= 0) return;
  const steps = length * stepsPerMeter;
  const tile = new T.PlaneGeometry(1, length, 1, steps);
  const points = tile.getAttribute('position'), uv = tile.getAttribute('uv');
  for (let i = 0; i < points.count; i++) {
    const local = begin - start + length / 2 - points.getY(i), z = start + local;
    const x = (points.getX(i) < 0 ? westEdge : eastEdge) + avenueOffset(z);
    points.setXYZ(i, x, height(z), local);
    uv.setXY(i, (x + 10) / 20, (quay - start % 32 - local) / 32);
  }
  tile.computeVertexNormals();
  shape(parent, tile, paving, 0, 0, 0).layers.enable(walkableLayer);
  // The retaining wall stops at each creek, where a bridge carries the paving.
  function between(gaps: readonly number[], half: number) {
    const runs: [number, number][] = [];
    let from = begin;
    for (const at of [...gaps].sort((a, b) => a - b)) {
      runs.push([from, Math.max(from, Math.min(end, at - half))]);
      from = Math.max(from, Math.min(end, at + half));
    }
    runs.push([from, end]);
    return runs;
  }
  const creeks = creeksBetween(begin, end);
  function wall(runs: readonly [number, number][], left: number, right: number, base: number, top: number, tint: string) {
    for (const [a, b] of runs) {
      const run = b - a;
      if (run <= 0) continue;
      const stone = new T.BoxGeometry(1, 1, run, 1, 1, Math.max(1, Math.ceil(run * stepsPerMeter)));
      const points = stone.getAttribute('position');
      for (let i = 0; i < points.count; i++) {
        const local = a - start + run / 2 + points.getZ(i), z = start + local;
        const x = (points.getX(i) < 0 ? left : right) + avenueOffset(z);
        points.setXYZ(i, x, height(z) + (points.getY(i) < 0 ? base : top), local);
      }
      stone.computeVertexNormals();
      shape(parent, stone, tint, 0, 0, 0);
    }
  }
  wall(between(creeks, bridgeHalfSpan), westEdge, eastEdge, -1.42, -.02, '#907e67');
  // The curb drops where a cross street leaves for the next avenue.
  for (const [a, b] of between(creeks, bridgeHalfSpan))
    wall(between(crossings, 1.7).flatMap(([c, d]): [number, number][] => {
      const from = Math.max(a, c), to = Math.min(b, d);
      return to > from ? [[from, to]] : [];
    }), eastEdge - .14, eastEdge, -.02, .11, '#d9b98b');
}

// Carry the same meadow colour through the outer stones of the parcel.
// Separate draw batches must not turn the bounds of a lane into a lawn grid.
function meadowTint(seed: number) {
  const land = region(seed);
  const shade = new T.Color(land.grass[1]!), light = new T.Color(land.grass[2]!);
  const grass = new T.Color('#65934d');
  const phase = brush(seed)() * Math.PI * 2;
  const color = new T.Color();
  return (x: number, z: number) => {
    const fold = Math.sin(x * .13 + z * .09 + phase) + Math.cos(z * .18 - phase);
    color.lerpColors(shade, light, .5 + fold * .22);
    color.lerp(grass, .52 + .16 * Math.cos(x * .57 + fold) * Math.sin(z * .43));
    return color.multiplyScalar(.9 + .1 * Math.sin(x * 7.3 + z * 2.8));
  };
}

type Street = { left: number; through: boolean };
/** The folder that lives on a lane, and whether its gate stands there. */
type Neighbourhood = Quarter & { gate?: boolean };
type Land = {
  street(column: number, lane: number): Street | undefined;
  /** How many avenues have ground at a lane. */
  columns(lane: number): number;
  /** Whether a lane without a street is about to get one. */
  awaited(column: number, lane: number): boolean;
  rise: LandShape['rise'];
};
/** Terrain is built in the coordinates of the coast avenue, then moved to its own avenue. */
type Tile = { column: number; start: number; seed: number; lanes: ReadonlyMap<number, Street>; land: Land };
/** The height of the avenue that owns a tile. */
const roadHeight = ({ column, land }: Tile) => (z: number) => avenueHeight(z, land.rise(bandAt(z), column)?.height);

/**
 * Past the last garden a terrace falls or rises as a grass bank to meet the next one halfway,
 * so a hill has no walls. Beside a creek it stays level and ends in the retaining wall.
 */
const bankStart = 7.5;
const verge = (lane: number, dz: number) => {
  const edge = lane + Math.sign(dz) * laneSpacing / 2;
  return creeksBetween(edge, edge).length ? 0 : T.MathUtils.smoothstep(Math.abs(dz), bankStart, laneSpacing / 2);
};
const terraceTop = (height: (z: number) => number, lane: number, dz: number) =>
  T.MathUtils.lerp(height(lane), height(lane + Math.sign(dz) * laneSpacing / 2), verge(lane, dz));
/**
 * How far the open ground rises with a hill. It stays below the foundations on
 * both sides, whichever way the hill slopes, and level between two hills.
 */
const swellAt = (z: number) => Math.min(hillProfile(z - laneSpacing / 2), hillProfile(z), hillProfile(z + laneSpacing / 2));
/** Beside a lane without a street the bank runs on down to the open ground. */
function bankFall({ street, rise }: Land, column: number, lane: number, dz: number) {
  const side = Math.sign(dz), z = lane + side * laneSpacing / 2;
  if (Math.abs(dz) <= bankStart || street(column, lane + side * laneSpacing)) return 0;
  const hill = rise(bandAt(lane), column)?.height ?? 0;
  const ground = avenueHeight(z - laneSpacing / 2) + hill * swellAt(z);
  return verge(lane, dz) * Math.max(0, avenueHeight(z, hill) - ground);
}

function terraces(parent: T.Group, tile: Tile, fronts: ReadonlyMap<string, Front[]>,
  squares: ReadonlyMap<string, SquareGround>, quarters: ReadonlyMap<string, Neighbourhood>, seed: number,
  paving: (tint?: string) => T.Material, begin: number, end: number) {
  const { column, start, seed: planting, lanes, land } = tile, height = roadHeight(tile), east = column * avenuePitch;
  const crossings: number[] = [];
  for (let lane = start + laneOrigin; lane < start + span; lane += laneSpacing)
    if (land.street(column + 1, lane)?.through) crossings.push(lane);
  avenueRamp(parent, paving(), start, begin, end, crossings, height);
  for (const zc of creeksBetween(start, start + span)) {
    if (zc === start + span || land.columns(zc + laneSpacing / 2) <= column) continue;
    const onward = land.columns(zc + laneSpacing / 2) > column + 1;
    creek(parent, start, zc, seed, hillsideX(column ? seam - repeat : seaColumn, zc),
      column ? () => 0 : x => seaward(x, zc), onward ? hillsideX(seam, zc) : undefined, east);
    if (zc <= end && zc >= begin) avenueBridge(parent, start, zc, westEdge, eastEdge);
  }
  const meadow = meadowTint(seed);
  for (const [lane, { left, through }] of lanes) {
    const address = siteKey(column, lane);
    const y = height(lane), rise = land.rise(bandAt(lane), column)?.height ?? 0;
    const junction = westEdge + avenueOffset(lane);
    // Shared world columns make the seam between differently sized terraces
    // agree. Bend only the east rim to meet the swept avenue at every sample.
    const leftEdge = through ? firstColumn(lane) : foundationEdge(left);
    const width = lastColumn(lane) - leftEdge + 1;
    // A terrace beside a creek ends in a retaining wall above the water.
    const low = creeksBetween(lane - laneSpacing / 2, lane - laneSpacing / 2).length ? terraceSetback : 0;
    const high = creeksBetween(lane + laneSpacing / 2, lane + laneSpacing / 2).length ? terraceSetback : 0;
    const depth = laneSpacing - low - high, shift = (low - high) / 2;
    // Beside open ground the last of the bank goes under the soil. A lip there would show its dark side.
    const tuck = (dz: number) => land.street(column, lane + Math.sign(dz) * laneSpacing) ? 0
      : .16 * T.MathUtils.smoothstep(Math.abs(dz), laneSpacing / 2 - 1.5, laneSpacing / 2);
    const top = (dz: number) => terraceTop(height, lane, dz) - bankFall(land, column, lane, dz) - tuck(dz);
    const base = new T.BoxGeometry(width, y + 1.32, depth, width, 1, Math.ceil(depth * stepsPerMeter));
    const points = base.getAttribute('position'), uv = base.getAttribute('uv');
    const colors: number[] = [], earth = new T.Color('#8e8058');
    const grass = new T.Color('#78a445'), light = new T.Color(region(seed).grass[2]!);
    for (let i = 0; i < points.count; i++) {
      const dz = points.getZ(i) + shift;
      const rim = points.getX(i) === width / 2;
      // A cross street's terrace also meets the avenue it comes from.
      const back = through && points.getX(i) === -width / 2;
      const px = rim ? westEdge + avenueOffset(lane + dz) : back ? eastEdge + avenueOffset(lane + dz) - avenuePitch
        : leftEdge + width / 2 + points.getX(i);
      const pz = rim || back ? dz : dz + columnBend(px, east, lane, dz, through);
      if (points.getY(i) > 0) points.setY(i, points.getY(i) + top(dz) - y);
      points.setX(i, px);
      points.setZ(i, pz - shift);
      // Read the face before it slopes. Grass covers the top and any lip above an empty lane.
      const facing = base.getAttribute('normal').getZ(i);
      if (base.getAttribute('normal').getY(i) > .5) {
        earth.lerpColors(grass, light, .4 + .35 * Math.cos(px * .87 + pz * 1.2 + lane));
        const inside = Math.min(px - leftEdge, laneSpacing / 2 - Math.abs(dz));
        earth.lerp(meadow(px + column * avenuePitch, lane + dz), 1 - T.MathUtils.smoothstep(inside, 0, 4));
        uv.setXY(i, px / 4, (lane - start + dz) / 4);
      } else if (facing && !(facing < 0 ? low : high)) {
        earth.copy(meadow(px + column * avenuePitch, lane + dz));
        uv.setXY(i, px / 4, points.getY(i) / 4);
      } else earth.set('#8e8058');
      colors.push(earth.r, earth.g, earth.b);
    }
    base.setAttribute('color', new T.Float32BufferAttribute(colors, 3));
    base.computeVertexNormals();
    shape(parent, base, surface('earth', true), 0, (y - 1.36) / 2, lane - start + shift).layers.enable(walkableLayer);
    const square = squares.get(address), quarter = quarters.get(address), look = quarter && quarterStyle(quarter);
    if (quarter?.gate) neighbourhoodBorder(parent, quarter, planting ^ lane, leftEdge + 1.4, junction - .35,
      x => new T.Vector3(x, top(-borderDepth) - .02, lane - start - borderDepth + terraceBend(x + east, lane, -borderDepth)));
    streetRoad(parent, planting, paving(look?.stone.paving), start, lane, left, junction, fronts.get(address) ?? [], square, through, rise, east, look);
    for (let at = left + parcelSpacing / 2; at < junction - .7; at += parcelSpacing) {
      for (const side of [-1, 1]) {
        // Lamps mark the corners of a square, never its open front.
        if (side === square?.side && at > square.left && at < square.right) continue;
        glowPost(parent, at, y, lane - start + laneBend(at + east, lane) + side * 1.94, 1.14);
        // A pennant on each post carries the district's colour down the lane.
        if (look) {
          const flag = lane - start + laneBend(at + east, lane) + side * 2.24;
          box(parent, '#efb551', at, y + 1.2, flag - side * .04, .035, .035, .46);
          box(parent, look.cloth, at, y + .97, flag, .03, .44, .3);
        }
      }
    }
  }
}

// Keep the soil below the entire flat foundation, even on the uphill side.
// Outside the reserved street corridor the same contour rises in grassy steps.
function hillside(parent: T.Group, tile: Tile, seed: number) {
  const { column: home, start, seed: planting, lanes, land } = tile, height = roadHeight(tile);
  const positions: number[] = [], colors: number[] = [], uv: number[] = [], faces: number[] = [];
  const tint = meadowTint(seed);
  const promenade = new T.Color('#8a8856');
  const shale = new T.Color('#877867');
  const phase = brush(seed)() * Math.PI * 2;
  // Reach beyond the fog from the outermost house in the west and the last avenue in the east.
  const west = home ? seam - repeat : westernColumn, east = 46;
  const columns = east - west + 1;
  const mouth = 20; // Downstream edge of the canal reflector.
  // The promenade stops at x = -23. Extend the west meadow upstream to
  // the coastal hills, tucking the last column under that backing. This
  // covers the exposed edge of the canal plane without narrowing the river.
  const upstream = !home && start === quay ? 24 : 0;
  const bankEdge = Math.ceil((-23 - eastEdge) / 2);
  const bankColumns = bankEdge - west + 1;
  const index = (row: number, col: number) =>
    upstream * bankColumns + row * (row < 0 ? bankColumns : columns) + col - west;
  const laneOf = (row: number) => start + laneOrigin + Math.floor(row / laneSpacing) * laneSpacing;

  // Blocks of one hill meet at their shared height. Between two hills, or a
  // hill and level ground, the ground falls into a valley.
  const meeting = (a: Rise | undefined, b: Rise | undefined) =>
    a && b ? a.hill === b.hill ? (a.height + b.height) / 2 : Math.min(a.height, b.height) * .3 : 0;

  // Both tiles on a seam ask for the same vertex, counted from the same avenue.
  function contour(row: number) {
    const z = start + row, lane = laneOf(row), dz = z - lane;
    // A ridge divides two avenues, with a level pass for their cross street.
    const order = (z - firstLane) / laneSpacing % bandSpan;
    const pass = Math.min(order, bandSpan - order) * laneSpacing;
    return { row, z, lane, dz, wide: row < 0 ? 1 : land.columns(lane), offset: avenueOffset(z),
      base: avenueHeight(z - laneSpacing / 2) - .12, terrace: terraceTop(avenueHeight, lane, dz) - .15,
      sway: Math.cos(z * 0.18 - phase), crest: T.MathUtils.smoothstep(laneSpacing / 2 - Math.abs(dz), 0, 6),
      divide: T.MathUtils.smoothstep(pass, 10, 17), east: T.MathUtils.smoothstep(z, mouth + 5, mouth + 15),
      creek: creeksBetween(z - creekHalfWidth, z + creekHalfWidth).length > 0,
      streets: [home - 1, home, home + 1].map(column => land.street(column, lane)),
      rises: [-2, -1, 0, 1, 2].map(step => land.rise(bandAt(z), home + step)),
      falls: [home - 1, home, home + 1].map(column => bankFall(land, column, lane, dz)),
      swell: swellAt(z), level: terraceTop(hillProfile, lane, dz) };
  }
  function vertex({ row, z, lane, dz, wide, offset, base, terrace, sway, divide, east, creek, streets, falls, rises, swell, level, ...line }: ReturnType<typeof contour>, col: number) {
    let column = home;
    while (column && (col <= seam - repeat || wide <= column)) {
      column--;
      col += repeat;
    }
    while (wide > column + 1 && col > seam) {
      column++;
      col -= repeat;
    }
    const x = eastEdge + offset + col * 2, shift = column * avenuePitch;
    const street = streets[column - home + 1];
    const left = street?.through ? undefined : street?.left;
    // End the ridge at the shared row. The next lane can grow to a different
    // width, even when it belongs to a tile that hasn't loaded yet.
    const crest = left === undefined ? 0 : line.crest;
    // The uphill terrace needs soil above its cellar roof, including behind
    // the deeper houses. Bring the soil up on the inside of the shared seam.
    const own = rises[column - home + 2], rim = Math.max(T.MathUtils.smoothstep(-col, 21, repeat - seam),
      T.MathUtils.smoothstep(col, 1, wide > column + 1 ? seam : 2 * seam));
    const beyond = col < 0 ? rises[column - home + 1] : wide > column + 1 ? rises[column - home + 3] : undefined;
    const rise = T.MathUtils.lerp(own?.height ?? 0, meeting(own, beyond), rim);
    const ground = base + rise * swell;
    const shelf = street && row % laneSpacing !== 0 ? terrace + rise * level - falls[column - home + 1]! : ground;
    const westBank = col < -1;
    const bend = westBank ? terraceBend(x + shift, lane, dz) : 0;
    const X = x + shift;
    const fold = Math.sin(X * 0.13 + z * 0.09 + phase) + sway;
    const shared = westBank ? column > 0 : wide > column + 1;
    const outer = shared ? 0 : (1 - streetClearance(x, z)) * (3.8 + fold * 1.2 + 2 * Math.sin(X * 0.21 - z * 0.04));
    const end = left === undefined ? 0 : crest * T.MathUtils.smoothstep(foundationEdge(left) - x, 4.8, 16);
    const bank = shared ? (1 - T.MathUtils.smoothstep(2 * Math.min(seam - col, col - seam + repeat), 3, 13)) * divide
      : T.MathUtils.smoothstep(col, 6, 14) * east;
    const ridge = Math.max(end, bank) * (6.4 + fold * 1.3 + Math.sin(X * .34 + z * .28) + rise * .7);
    const climb = Math.max(outer, ridge);
    const step = Math.floor(climb);
    const hill = (westBank ? shelf : ground) + step + T.MathUtils.smoothstep(climb - step, 0.68, 1);
    let y = hill;
    if (row < 0) {
      const slope = T.MathUtils.smoothstep(-x, 23, 28) * T.MathUtils.smoothstep(-row, 0, 5);
      const meadow = T.MathUtils.lerp(base, hill + .46 + fold * .19, slope);
      y = T.MathUtils.lerp(meadow, seaFloor, T.MathUtils.smoothstep(-row, upstream - 6, upstream));
    } else if (col > 0) y = T.MathUtils.lerp(river.water, hill, T.MathUtils.smoothstep(z, mouth, mouth + 6));
    if (creek) {
      const { cut, bed } = creekCut(x, z);
      if (cut > 0) y = T.MathUtils.lerp(y, Math.min(y, bed), cut);
    }
    if (!column) y = T.MathUtils.lerp(y, seaFloor, seaward(x, z));
    const color = tint(X, z);
    if (row < 0) color.lerp(promenade, T.MathUtils.smoothstep(x, -30, -23));
    if (ridge > 0) color.lerp(shale, T.MathUtils.smoothstep(climb - step, .42, .9) * .76);
    return { x: X - home * avenuePitch, y, z: row + bend, color };
  }
  for (let row = -upstream; row <= span; row++) {
    const right = row < 0 ? bankEdge : east, line = contour(row);
    const wide = row > 0 ? land.columns(laneOf(row - 1)) : 1;
    const limit = row <= 0 ? bankEdge : start + row <= mouth ? 0 : wide > home + 1 ? seam : east;
    for (let col = west; col <= right; col++) {
      const { x, y, z, color } = vertex(line, col);
      positions.push(x, y, z);
      uv.push(x / 4, row / 4);
      colors.push(color.r, color.g, color.b);
      if (row === -upstream || col === west || col > limit || row > 0 && wide <= home) continue;
      const i = index(row, col), above = index(row - 1, col);
      faces.push(above - 1, i - 1, i, above - 1, i, above);
    }
  }
  const soil = new T.BufferGeometry();
  soil.setAttribute('position', new T.Float32BufferAttribute(positions, 3));
  soil.setAttribute('color', new T.Float32BufferAttribute(colors, 3));
  soil.setAttribute('uv', new T.Float32BufferAttribute(uv, 2));
  soil.setIndex(faces);
  soil.computeVertexNormals();
  const hills = shape(parent, soil, surface('earth', true), 0, 0, 0);
  hills.name = 'street-hillside';
  hills.layers.enable(walkableLayer);
  if (!home) {
    const shoreline = hillsideX(beachColumn, start), horizon = hillsideX(west - 30, start);
    const sea = shape(parent, new T.PlaneGeometry(shoreline - horizon, span + upstream), water(true),
      (shoreline + horizon) / 2, river.water, (span - upstream) / 2);
    sea.rotation.x = -Math.PI / 2;
    sea.name = 'street-sea';
  }

  return function plant() {
    // Plant at mesh vertices so a sloping or terraced field cannot leave roots in midair.
    const meadow = streetPlanting(parent, planting, start, span,
      (row, column) => new T.Vector3().fromArray(positions, 3 * index(row, column)));
    if (upstream) meadow.upstream(bankEdge);
    const orchards = group(parent);
    orchards.name = 'orchard-terraces';
    for (let offset = 0; offset < span; offset += laneSpacing) {
      const middle = offset + laneOrigin;
      const lane = start + middle;
      if (land.columns(lane) <= home) continue;
      const street = lanes.get(lane);
      const left = street && !street.through ? street.left : undefined;
      const crossing = !!land.street(home + 1, lane)?.through;
      const nearby = (lane: number) => !!land.street(home, lane);
      // Leave the lane bare for a street that is still loading. An orchard there would vanish under it.
      const awaited = !street && land.awaited(home, lane);
      const orchard = !awaited && lane >= mouth + 6 && (!!street || nearby(lane - laneSpacing) || nearby(lane + laneSpacing));
      const fields = !awaited && !orchard && lane >= mouth + laneSpacing;
      if (fields) flowerFields(orchards, planting, lane, start, height, false, crossing);
      if (orchard) streetOrchard(orchards, planting, lane, start, !!street, height, crossing);
      if (left !== undefined) streetEnd(orchards, planting, lane, start, foundationEdge(left), height, home * avenuePitch);
      for (const side of [-1, 1]) {
        if (side > 0 ? crossing || lane < mouth + 6 : street?.through) continue;
        const edge = side < 0 && left !== undefined ? Math.floor((foundationEdge(left) - eastEdge - avenueOffset(lane)) / 2) : 0;
        if (side < 0 ? left !== undefined || fields : lane >= mouth + 12)
          meadow.grove(lane, side, edge, left !== undefined);
      }
    }
    meadow.banks();
    meadow.finish();
    batch(orchards);
  };
}

export type MapBounds = { center: T.Vector3; radius: number };
const flat: LandShape = { width: () => 1, rise: () => undefined };

export function streetTerrain(scene: T.Scene, seed: number, paving: T.Material) {
  let streets = new Map<string, Map<number, Street>>();
  let fronts = new Map<string, Front[]>();
  let squares = new Map<string, SquareGround>();
  let quarters = new Map<string, Neighbourhood>();
  // Neighbourhoods tint the same painted stones. The few tints share one texture.
  const tinted = new Map<string, T.Material>();
  function pavers(tint?: string) {
    if (!tint || tint === '#ffffff' || !('color' in paving)) return paving;
    let material = tinted.get(tint);
    if (!material) {
      material = paving.clone();
      (material as T.MeshLambertMaterial).color.set(tint);
      material.userData.shared = 'world';
      tinted.set(tint, material);
    }
    return material;
  }
  // The paved stretch of each avenue. A side avenue starts at its first loaded cross street.
  let avenues = new Map<number, { begin: number; end: number }>();
  let widths = new Map<number, number>();
  let planned = flat;
  type Mounted = { ground: T.Group; column: number; index: number; stamp: string };
  const mounted = new Map<string, Mounted>();
  // Render the ground during fast travel. Defer planting vacant sections
  // until the walker slows down or stops.
  const unplanted = new Map<string, () => void>();
  const section = (z: number) => Math.floor((z - quay) / span);
  const land: Land = {
    street: (column, lane) => streets.get(siteKey(column, section(lane)))?.get(lane),
    columns(lane) {
      const order = laneIndex(lane);
      if (order < harborLanes) return 1;
      let width = 1;
      for (const at of [order - landMargin, order + landMargin]) {
        const band = Math.floor(Math.max(0, at) / bandSpan);
        width = Math.max(width, widths.get(band) ?? 1, planned.width(band));
      }
      return width;
    },
    awaited: (column, lane) => !!planned.awaited?.has(siteKey(column, lane)),
    rise: (band, column) => column < 1 ? undefined : planned.rise(band, column),
  };
  let current: string | undefined, walker: { index: number; column: number } | undefined;
  function clear() {
    for (const { ground } of mounted.values()) dispose(ground);
    mounted.clear();
    unplanted.clear();
    walker = undefined;
    streets.clear();
    fronts.clear();
    squares.clear();
    quarters.clear();
    avenues.clear();
    widths.clear();
    current = undefined;
  }
  // Everything a tile draws from the plan. Renames and reordering need not
  // replant the valley. Only the footprint affects a neighbor across a seam.
  function stamp(column: number, index: number) {
    const start = quay + index * span, first = start + laneOrigin;
    const extent = (z = 0) => T.MathUtils.clamp(z - start, 0, span);
    const paved = avenues.get(column);
    const parts: unknown[] = [extent(paved?.begin), extent(paved?.end)];
    for (let lane = first - laneSpacing; lane <= first + span; lane += laneSpacing) {
      const own = section(lane) === index && siteKey(column, lane);
      parts.push(land.street(column, lane), land.street(column + 1, lane)?.through, Math.min(land.columns(lane), column + 2),
        [-1, 0, 1].map(step => land.rise(bandAt(lane), column + step)),
        own && fronts.get(own), own && squares.get(own), own && quarters.get(own), own && land.awaited(column, lane));
    }
    return JSON.stringify(parts);
  }
  return {
    clear,
    release() {
      clear();
      for (const material of tinted.values()) material.dispose();
      tinted.clear();
    },
    get settling() {
      return unplanted.size > 0;
    },
    update(sites: Iterable<DistrictSite>, shape = flat) {
      const rows = [...sites];
      if (!rows.length) return clear();
      planned = shape;
      streets = new Map();
      fronts = new Map();
      squares = new Map();
      quarters = new Map();
      avenues = new Map([[0, { begin: quay, end: quay }]]);
      widths = new Map();
      function pave(column: number, from: number, to: number) {
        const run = avenues.get(column);
        avenues.set(column, { begin: Math.min(run?.begin ?? from, from), end: Math.max(run?.end ?? to, to) });
      }
      function open(column: number, lane: number, left: number, through = false) {
        const key = siteKey(column, section(lane));
        const lanes = streets.get(key) ?? new Map<number, Street>();
        const street = lanes.get(lane);
        lanes.set(lane, { left: Math.min(street?.left ?? 0, left), through: through || !!street?.through });
        streets.set(key, lanes);
      }
      for (const site of rows) {
        const { lane, side, home } = site;
        const column = avenueColumn(site.x, lane), x = site.x - column * avenuePitch;
        const key = siteKey(column, lane);
        // A gate can be known before its street. Leave room for the first garden.
        let left = onLane(site) ? x - 6 : x;
        if (site.square && !squares.has(key)) {
          // The terrace reaches the far side of the square before any door there loads.
          const square = squareGround(lane, site.square);
          squares.set(key, square);
          left = Math.min(left, square.outer);
        }
        open(column, lane, left);
        const gate = site.gateway?.kind === 'gate' && !site.gateway.glimpse;
        if (site.quarter) quarters.set(key, { ...site.quarter, ...((gate || quarters.get(key)?.gate) && { gate: true }) });
        const row = fronts.get(key) ?? [];
        // A gate is part of the lane and a fingerpost of its verge. Neither has a garden.
        if (!onLane(site)) row.push({ x, side, ...(home && { workbench: true }) });
        fronts.set(key, row);
        const cross = column ? crossLane(lane) : lane;
        pave(0, quay, cross + 1.5);
        if (!column) continue;
        const band = Math.floor(laneIndex(cross) / bandSpan);
        for (let i = widths.get(band) ?? 1; i <= column; i++)
          open(i, cross, eastEdge + avenueOffset(cross) - avenuePitch, true);
        widths.set(band, Math.max(widths.get(band) ?? 1, column + 1));
        pave(column, cross - 1.2, Math.max(cross, lane) + 1.5);
        // A cross street passes over each avenue between its ends.
        for (let i = 1; i < column; i++) pave(i, cross - 1.2, cross + 1.5);
      }
      for (const row of fronts.values()) row.sort((a, b) => a.x - b.x || a.side - b.side);
      for (const [key, tile] of mounted) {
        if (tile.stamp === stamp(tile.column, tile.index)) continue;
        dispose(tile.ground);
        mounted.delete(key);
        unplanted.delete(key);
        current = undefined;
      }
    },
    focus(at: { x: number; z: number }, overview?: MapBounds) {
      const index = section(at.z), column = avenueColumn(at.x, at.z);
      // Mount the avenues whose ground could show through the haze.
      const reach = (x: number, radius: number) => [
        Math.max(0, Math.floor((x - radius - seamX) / avenuePitch) + 1),
        Math.max(0, Math.floor((x + radius - seamX) / avenuePitch) + 1)] as const;
      const [west, east] = reach(at.x, 58);
      // Keep the two neighborhoods separate when the camera pans far away.
      // No intermediate tiles need to be generated to return to the walker.
      const first = overview ? section(overview.center.z - overview.radius) : index;
      const end = overview ? section(overview.center.z + overview.radius) : index;
      const [mapWest, mapEast] = overview ? reach(overview.center.x, overview.radius) : [west, east];
      const key = [index, west, east, first, end, mapWest, mapEast].join(',');
      if (!streets.size || current === key && !unplanted.size) return false;
      const fast = walker !== undefined && (Math.abs(index - walker.index) > 1 || Math.abs(column - walker.column) > 1);
      walker = { index, column };
      current = key;
      const wanted = new Map<string, { column: number; index: number }>();
      function want(column: number, index: number) {
        const lane = quay + index * span + laneOrigin;
        if (column >= Math.max(land.columns(lane), land.columns(lane + laneSpacing))) return;
        wanted.set(siteKey(column, index), { column, index });
      }
      for (let i = Math.max(0, index - 2); i <= index + 2; i++) for (let c = west; c <= east; c++) want(c, i);
      for (let i = Math.max(0, first); i <= end; i++) for (let c = mapWest; c <= mapEast; c++) want(c, i);
      for (const [key, { ground }] of mounted) {
        if (wanted.has(key)) continue;
        dispose(ground);
        mounted.delete(key);
        unplanted.delete(key);
      }
      for (const [key, { column, index }] of wanted) {
        if (mounted.has(key)) continue;
        const start = quay + index * span;
        const ground = group(scene, column * avenuePitch, 0, start);
        const lanes = streets.get(key) ?? new Map<number, Street>();
        const tile: Tile = { column, start, seed: seed ^ Math.imul(column, 0x2f6b43), lanes, land };
        const paved = avenues.get(column) ?? { begin: start, end: start };
        terraces(ground, tile, fronts, squares, quarters, seed, pavers, Math.max(start, Math.min(paved.begin, start + span)),
          Math.min(paved.end, start + span));
        batch(ground);
        const plant = hillside(ground, tile, seed);
        if (fast && !lanes.size) unplanted.set(key, plant);
        else plant();
        mounted.set(key, { ground, column, index, stamp: stamp(column, index) });
      }
      if (!fast) {
        for (const plant of unplanted.values()) plant();
        unplanted.clear();
      }
      return true;
    },
  };
}
