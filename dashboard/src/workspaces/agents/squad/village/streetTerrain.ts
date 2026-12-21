import * as T from 'three';
import { avenue, type DistrictSite, laneBend, laneFloor, laneLift, parcelSpacing, rampCreases, streetClearance } from './coastalDistrict.ts';
import { avenueHeight, avenueOffset, firstLane, laneSpacing, quay } from './avenue.ts';
import { batch, dispose, group, shape, walkableLayer } from './models.ts';
import { brush } from './paint.ts';
import { region } from './region.ts';
import { glowPost } from './springRiver.ts';
import { river } from './springRoutes.ts';
import { flowerFields, streetEnd, streetOrchard } from './streetOrchard.ts';
import { type Front, frontLift, streetRoad } from './streetRoad.ts';
import { streetTree } from './streetTrees.ts';
import { surface } from './surfaces.ts';
import { avenueBridge, bridgeHalfSpan, creek, creekCut, creeksBetween, terraceSetback, water } from './streetCreeks.ts';
import { terraceBend } from './streetDistance.ts';
import { foliage } from './town.ts';
import { meadowClump } from './vegetation.ts';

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
const lastColumn = -4; // Keep the last fixed column west of the tightest bend.
const outcrop = new T.IcosahedronGeometry(1);
outcrop.userData.shared = true;

// Sweep the retaining wall, curb and paving along exactly the same sections.
// Vertices stay local to the tile, even for a file millions of addresses away.
function avenueRamp(parent: T.Group, paving: T.Material, start: number, end: number) {
  const length = end - start;
  if (length <= 0) return;
  const steps = length * stepsPerMeter;
  const tile = new T.PlaneGeometry(1, length, 1, steps);
  const points = tile.getAttribute('position'), uv = tile.getAttribute('uv');
  for (let i = 0; i < points.count; i++) {
    const local = length / 2 - points.getY(i), z = start + local;
    const x = (points.getX(i) < 0 ? westEdge : eastEdge) + avenueOffset(z);
    points.setXYZ(i, x, avenueHeight(z), local);
    uv.setXY(i, (x + 10) / 20, (quay - start % 32 - local) / 32);
  }
  tile.computeVertexNormals();
  shape(parent, tile, paving, 0, 0, 0).layers.enable(walkableLayer);
  // The retaining wall stops at each creek, where a bridge carries the paving.
  const gaps = creeksBetween(start, end);
  const runs: [number, number][] = [];
  let from = start;
  for (const zc of gaps) {
    runs.push([from, Math.max(from, zc - bridgeHalfSpan)]);
    from = Math.min(end, zc + bridgeHalfSpan);
  }
  runs.push([from, end]);
  function wall(left: number, right: number, base: number, top: number, tint: string) {
    for (const [a, b] of runs) {
      const run = b - a;
      if (run <= 0) continue;
      const stone = new T.BoxGeometry(1, 1, run, 1, 1, Math.max(1, Math.ceil(run * stepsPerMeter)));
      const points = stone.getAttribute('position');
      for (let i = 0; i < points.count; i++) {
        const local = a - start + run / 2 + points.getZ(i), z = start + local;
        const x = (points.getX(i) < 0 ? left : right) + avenueOffset(z);
        points.setXYZ(i, x, avenueHeight(z) + (points.getY(i) < 0 ? base : top), local);
      }
      stone.computeVertexNormals();
      shape(parent, stone, tint, 0, 0, 0);
    }
  }
  wall(westEdge, eastEdge, -1.42, -.02, '#907e67');
  wall(eastEdge - .14, eastEdge, -.02, .11, '#d9b98b');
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

function terraces(parent: T.Group, lanes: ReadonlyMap<number, number>, fronts: ReadonlyMap<number, Front[]>,
  seed: number, paving: T.Material, start: number, end: number) {
  avenueRamp(parent, paving, start, end);
  for (const zc of creeksBetween(start, start + span)) {
    if (zc === start + span) continue;
    creek(parent, start, zc, seed, hillsideX(seaColumn, zc), x => seaward(x, zc));
    if (zc <= end) avenueBridge(parent, start, zc, westEdge, eastEdge);
  }
  const meadow = meadowTint(seed);
  for (const [lane, left] of lanes) {
    const y = avenueHeight(lane);
    const lift = frontLift(fronts.get(lane) ?? []);
    const junction = westEdge + avenueOffset(lane);
    // Shared world columns make the seam between differently sized terraces
    // agree. Bend only the east rim to meet the swept avenue at every sample.
    const leftEdge = foundationEdge(left);
    const width = lastColumn - leftEdge + 1;
    // A terrace beside a creek ends in a retaining wall above the water.
    const low = creeksBetween(lane - laneSpacing / 2, lane - laneSpacing / 2).length ? terraceSetback : 0;
    const high = creeksBetween(lane + laneSpacing / 2, lane + laneSpacing / 2).length ? terraceSetback : 0;
    const depth = laneSpacing - low - high, shift = (low - high) / 2;
    const base = new T.BoxGeometry(width, y + 1.32, depth, width, 1, Math.ceil(depth * stepsPerMeter));
    const points = base.getAttribute('position'), uv = base.getAttribute('uv');
    const colors: number[] = [], earth = new T.Color('#8e8058');
    const grass = new T.Color('#78a445'), light = new T.Color(region(seed).grass[2]!);
    // On a raised terrace the column nearest each crease of the ramp moves
    // onto it, so the soil never rises through the paving between columns.
    const creases = lift > 0 ? rampCreases(lane) : [];
    const column = (x: number) => creases.find(crease => Math.abs(crease - x) < .5) ?? x;
    for (let i = 0; i < points.count; i++) {
      const dz = points.getZ(i) + shift;
      const rim = points.getX(i) === width / 2;
      const px = rim ? westEdge + avenueOffset(lane + dz) : column(leftEdge + width / 2 + points.getX(i));
      const pz = rim ? dz : dz + terraceBend(px, lane, dz);
      // The soil follows the ramp up to a terrace raised by nesting.
      const top = points.getY(i) > 0 ? laneFloor(px, lane, lift) - y : 0;
      points.setXYZ(i, px, points.getY(i) + top, pz - shift);
      if (base.getAttribute('normal').getY(i) > 0) {
        earth.lerpColors(grass, light, .4 + .35 * Math.cos(px * .87 + pz * 1.2 + lane));
        const inside = Math.min(px - leftEdge, laneSpacing / 2 - Math.abs(dz));
        earth.lerp(meadow(px, lane + dz), 1 - T.MathUtils.smoothstep(inside, 0, 4));
        uv.setXY(i, px / 4, (lane - start + dz) / 4);
      } else earth.set('#8e8058');
      colors.push(earth.r, earth.g, earth.b);
    }
    base.setAttribute('color', new T.Float32BufferAttribute(colors, 3));
    base.computeVertexNormals();
    shape(parent, base, surface('earth', true), 0, (y - 1.36) / 2, lane - start + shift).layers.enable(walkableLayer);
    streetRoad(parent, seed, paving, start, lane, left, junction, fronts.get(lane) ?? []);
    for (let at = left + parcelSpacing / 2; at < junction - .7; at += parcelSpacing) {
      for (const side of [-1, 1]) glowPost(parent, at, laneFloor(at, lane, lift), lane - start + laneBend(at, lane) + side * 1.94, 1.14);
    }
  }
}

// Keep the soil below the entire flat foundation, even on the uphill side.
// Outside the reserved street corridor the same contour rises in grassy steps.
function hillside(parent: T.Group, lanes: ReadonlyMap<number, number>, seed: number, start: number, nearby: (lane: number) => boolean,
  lift: (lane: number) => number) {
  const land = region(seed);
  const positions: number[] = [], colors: number[] = [], uv: number[] = [], faces: number[] = [];
  const tint = meadowTint(seed);
  const promenade = new T.Color('#8a8856');
  const shale = new T.Color('#877867');
  const phase = brush(seed)() * Math.PI * 2;
  // Reach beyond the fog from the outermost house in the west and the avenue in the east.
  const west = westernColumn, east = 46;
  const columns = east - west + 1;
  const mouth = 20; // Downstream edge of the canal reflector.
  // The promenade stops at x = -23. Extend the west meadow upstream to
  // the coastal hills, tucking the last column under that backing. This
  // covers the exposed edge of the canal plane without narrowing the river.
  const upstream = start === quay ? 24 : 0;
  const bankEdge = Math.ceil((-23 - eastEdge) / 2);
  const bankColumns = bankEdge - west + 1;
  const index = (row: number, col: number) =>
    upstream * bankColumns + row * (row < 0 ? bankColumns : columns) + col - west;
  for (let row = -upstream; row <= span; row++) {
    const z = start + row;
    const lane = start + laneOrigin + Math.floor(row / laneSpacing) * laneSpacing;
    const dz = z - lane;
    const left = lanes.get(lane);
    // End the ridge at the shared row. The next lane can grow to a different
    // width, even when it belongs to a tile that hasn't loaded yet.
    const crest = left === undefined ? 0 : T.MathUtils.smoothstep(laneSpacing / 2 - Math.abs(dz), 0, 6);
    const base = avenueHeight(z - laneSpacing / 2) - .12;
    // The uphill terrace needs soil above its cellar roof, including behind
    // the deeper houses. Bring the soil up on the inside of the shared seam.
    const shelf = lanes.has(lane) && row % laneSpacing !== 0 ? avenueHeight(lane) - .15 : base;
    const right = row < 0 ? bankEdge : east;
    for (let col = west; col <= right; col++) {
      const x = hillsideX(col, z);
      const westBank = col < -1;
      const bend = westBank ? terraceBend(x, lane, dz) : 0;
      const fold = Math.sin(x * 0.13 + z * 0.09 + phase) + Math.cos(z * 0.18 - phase);
      const outer = (1 - streetClearance(x, z)) * (3.8 + fold * 1.2 + 2 * Math.sin(x * 0.21 - z * 0.04));
      const end = left === undefined ? 0 : crest * T.MathUtils.smoothstep(foundationEdge(left) - x, 4.8, 16);
      const eastBank = T.MathUtils.smoothstep(col, 6, 14) * T.MathUtils.smoothstep(z, mouth + 5, mouth + 15);
      const ridge = Math.max(end, eastBank) * (6.4 + fold * 1.3 + Math.sin(x * .34 + z * .28));
      const rise = Math.max(outer, ridge);
      const step = Math.floor(rise);
      const bank = (westBank ? shelf : base) + step + T.MathUtils.smoothstep(rise - step, 0.68, 1);
      let y = bank;
      if (row < 0) {
        const slope = T.MathUtils.smoothstep(-x, 23, 28) * T.MathUtils.smoothstep(-row, 0, 5);
        const meadow = T.MathUtils.lerp(base, bank + .46 + fold * .19, slope);
        y = T.MathUtils.lerp(meadow, river.water - 2, T.MathUtils.smoothstep(-row, upstream - 6, upstream));
      } else if (col > 0) y = T.MathUtils.lerp(river.water, bank, T.MathUtils.smoothstep(z, mouth, mouth + 6));
      const { cut, bed } = creekCut(x, z);
      if (cut > 0) y = T.MathUtils.lerp(y, Math.min(y, bed), cut);
      y = T.MathUtils.lerp(y, river.water - 2, seaward(x, z));
      positions.push(x, y, row + bend);
      uv.push(x / 4, row / 4);
      const color = tint(x, z);
      if (row < 0) color.lerp(promenade, T.MathUtils.smoothstep(x, -30, -23));
      if (ridge > 0) color.lerp(shale, T.MathUtils.smoothstep(rise - step, .42, .9) * .76);
      colors.push(color.r, color.g, color.b);
      if (row === -upstream || col === west || (row <= 0 ? col > bankEdge : col > 0 && z <= mouth)) continue;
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
  const ground = shape(parent, soil, surface('earth', true), 0, 0, 0);
  ground.name = 'street-hillside';
  ground.layers.enable(walkableLayer);
  const shoreline = hillsideX(beachColumn, start), horizon = hillsideX(west - 30, start);
  const sea = shape(parent, new T.PlaneGeometry(shoreline - horizon, span + upstream), water(true),
    (shoreline + horizon) / 2, river.water, (span - upstream) / 2);
  sea.rotation.x = -Math.PI / 2;
  sea.name = 'street-sea';

  return function plant() {
    // Plant at mesh vertices so a sloping or terraced field cannot leave roots in midair.
    const garden = group(parent);
    garden.name = 'street-meadow';
    if (upstream) {
      const random = brush(seed ^ 0x7ae2);
      for (let col = bankEdge - 2; col >= bankEdge - 12; col -= 2) {
        const row = -3 - Math.floor(random() * 5);
        const tree = streetTree(garden, land.tree, seed ^ col, foliage[land.crowns[-col % 4]!]!);
        tree.position.fromArray(positions, 3 * index(row, col));
        tree.position.y -= .09;
        tree.scale.setScalar(.85 + random() * .45);
      }
    }
    const orchards = group(parent);
    orchards.name = 'orchard-terraces';
    for (let offset = 0; offset < span; offset += laneSpacing) {
      const middle = offset + laneOrigin;
      const lane = start + middle;
      const left = lanes.get(lane);
      const orchard = lane >= mouth + 6 && (left !== undefined || nearby(lane - laneSpacing) || nearby(lane + laneSpacing));
      const fields = !orchard && lane >= mouth + laneSpacing;
      if (fields) flowerFields(orchards, seed, lane, start);
      if (orchard) streetOrchard(orchards, seed, lane, start, left !== undefined);
      if (left !== undefined) streetEnd(orchards, seed, lane, start, foundationEdge(left), lift(lane));
      for (const side of [-1, 1]) {
        if (side > 0 && lane < mouth + 6) continue;
        const edge = side < 0 && left !== undefined ? Math.floor((foundationEdge(left) - eastEdge - avenueOffset(lane)) / 2) : 0;
        // Scatter stone and stands of trees along the two slopes. Both use the
        // *drawn* vertex coordinates, including the bend of this street.
        if (side < 0 ? left !== undefined : lane >= mouth + 12) {
          const random = brush(seed ^ Math.imul(lane * side, 0x92d783));
          for (let i = 0; i < 14; i++) {
            const row = middle + i - 7;
            const col = edge + side * ((side < 0 ? 3 : 7) + Math.floor(random() * 3));
            const at = 3 * index(row, col);
            const rock = shape(garden, outcrop, surface('stone'), 0, 0, 0,
              .94 + random(), 1.16 + random() * 1.45, 1 + random() * .72);
            rock.userData.tint = i % 3 ? '#a08d78' : '#887968';
            rock.position.fromArray(positions, at);
            rock.position.y -= .53;
            rock.rotation.set(random() * .45, random() * Math.PI, side * .24);
            if (i % 3 !== 1) continue;
            const stamp = Math.floor(random() * 0x100000000);
            const tree = streetTree(garden, i % 2 ? 1 : land.tree, stamp, foliage[land.crowns[stamp % 4]!]!);
            tree.position.fromArray(positions, 3 * index(row, col + side * 3));
            tree.position.y -= .09;
            tree.scale.setScalar(1.06 + random() * .92);
          }
        }
        const plantedSide = left === undefined ? -1 : 1;
        if (orchard && side === plantedSide) continue;
        const random = brush(seed ^ Math.imul(lane * side, 2654435761));
        const row = middle + Math.floor(random() * 5) - 2;
        const col = edge + side * ((fields ? side < 0 ? 9 : 5 : 3) + Math.floor(random() * 4));
        const stamp = Math.floor(random() * 0x100000000);
        const tree = streetTree(garden, land.tree, stamp, foliage[land.crowns[stamp % 4]!]!);
        tree.scale.setScalar(0.8 + random() * 0.65);
        tree.position.fromArray(positions, 3 * index(row, col));
        tree.position.y -= 0.09;
        if (fields) continue;
        // Low clusters follow the same bank without projecting over the footpath.
        for (const dz of [-3, 3]) {
          const shrub = streetTree(garden, 0, stamp + dz, foliage[dz < 0 ? 0 : 3]!);
          shrub.scale.setScalar(0.45 + random() * 0.35);
          shrub.position.fromArray(positions, 3 * index(row + dz, edge + side * 2));
          shrub.position.y -= 0.06;
        }
        for (let j = 0; j < 3; j++) {
          const flowers = meadowClump(garden, stamp + j, j !== 1);
          flowers.position.fromArray(positions, 3 * index(row + j - 1, edge + side));
          flowers.position.y -= 0.04;
          flowers.scale.setScalar(1 + random() * 0.6);
        }
      }
    }
    batch(garden);
    batch(orchards);
  };
}

export type MapBounds = { center: T.Vector3; radius: number };

export function streetTerrain(scene: T.Scene, seed: number, paving: T.Material) {
  let streets = new Map<number, Map<number, number>>();
  let fronts = new Map<number, Front[]>();
  const mounted = new Map<number, T.Group>();
  // Render the ground during fast travel. Defer planting vacant sections
  // until the walker slows down or stops.
  const unplanted = new Map<number, () => void>();
  const section = (z: number) => Math.floor((z - quay) / span);
  let last = quay, current: string | undefined, walker: number | undefined;
  function clear() {
    for (const ground of mounted.values()) dispose(ground);
    mounted.clear();
    unplanted.clear();
    walker = undefined;
    streets.clear();
    fronts.clear();
    current = undefined;
    last = quay;
  }
  return {
    clear,
    get settling() {
      return unplanted.size > 0;
    },
    update(lanes: ReadonlyMap<number, number>, sites: Iterable<DistrictSite>) {
      if (!lanes.size) return clear();
      const previous = streets;
      const oldFronts = fronts;
      fronts = new Map();
      for (const site of sites) {
        const { lane, x, side, home } = site;
        const row = fronts.get(lane) ?? [];
        const lift = laneLift(site);
        row.push({ x, side, ...(home && { workbench: true }), ...(lift > 0 && { lift }) });
        fronts.set(lane, row);
      }
      for (const row of fronts.values()) row.sort((a, b) => a.x - b.x || a.side - b.side);
      const oldEnd = last;
      streets = new Map();
      last = quay;
      for (const [lane, left] of lanes) {
        const index = section(lane);
        const rows = streets.get(index) ?? new Map<number, number>();
        rows.set(lane, left);
        streets.set(index, rows);
        last = Math.max(last, lane + 1.5);
      }
      // An opposite door can change the paving without extending the lane.
      // Renames and reordering need not replant the valley. Only the street
      // footprint affects the neighboring orchards across a tile seam.
      for (const [index, ground] of mounted) {
        const start = quay + index * span;
        const extent = (z: number) => T.MathUtils.clamp(z - start, 0, span);
        let changed = extent(oldEnd) !== extent(last);
        const first = start + laneOrigin;
        for (let lane = first - laneSpacing; lane <= first + span; lane += laneSpacing) {
          if (previous.get(section(lane))?.get(lane) !== lanes.get(lane)) changed = true;
          if (section(lane) === index && JSON.stringify(oldFronts.get(lane)) !== JSON.stringify(fronts.get(lane)))
            changed = true;
        }
        if (changed) {
          dispose(ground);
          mounted.delete(index);
          unplanted.delete(index);
          current = undefined;
        }
      }
    },
    focus(z: number, overview?: MapBounds) {
      const index = section(z);
      // Keep the two neighborhoods separate when the camera pans far away.
      // No intermediate tiles need to be generated to return to the walker.
      const first = overview ? section(overview.center.z - overview.radius) : index;
      const end = overview ? section(overview.center.z + overview.radius) : index;
      const key = [index, first, end].join(',');
      if (!streets.size || current === key && !unplanted.size) return false;
      const fast = walker !== undefined && Math.abs(index - walker) > 1;
      walker = index;
      current = key;
      const wanted = new Set<number>();
      for (let i = Math.max(0, index - 2); i <= index + 2; i++) wanted.add(i);
      for (let i = Math.max(0, first); i <= end; i++) wanted.add(i);
      for (const [i, ground] of mounted) {
        if (wanted.has(i)) continue;
        dispose(ground);
        mounted.delete(i);
        unplanted.delete(i);
      }
      for (const i of wanted) {
        if (mounted.has(i)) continue;
        const start = quay + i * span;
        const ground = group(scene, 0, 0, start);
        const lanes = streets.get(i) ?? new Map<number, number>();
        terraces(ground, lanes, fronts, seed, paving, start, Math.min(last, start + span));
        batch(ground);
        const plant = hillside(ground, lanes, seed, start, lane => streets.get(section(lane))?.has(lane) ?? false,
          lane => frontLift(fronts.get(lane) ?? []));
        if (fast && !lanes.size) unplanted.set(i, plant);
        else plant();
        mounted.set(i, ground);
      }
      if (!fast) {
        for (const plant of unplanted.values()) plant();
        unplanted.clear();
      }
      return true;
    },
  };
}
