import * as T from 'three';
import { avenue, type DistrictSite, laneBend, laneSpacing, streetClearance, streetHeight } from './coastalDistrict.ts';
import { batch, box, dispose, group, shape } from './models.ts';
import { brush } from './paint.ts';
import { region } from './region.ts';
import { glowPost } from './springRiver.ts';
import { river } from './springRoutes.ts';
import { flowerFields, streetOrchard } from './streetOrchard.ts';
import { type Front, streetRoad } from './streetRoad.ts';
import { streetTree } from './streetTrees.ts';
import { surface } from './surfaces.ts';
import { foliage } from './town.ts';
import { meadowClump } from './vegetation.ts';

const quay = 6;
const span = 4 * laneSpacing;
const westEdge = avenue - 0.8, eastEdge = avenue + 1.16;
const margin = 2.75;

function terraces(parent: T.Group, lanes: ReadonlyMap<number, number>, fronts: ReadonlyMap<number, Front[]>,
  seed: number, paving: T.Material, start: number, end: number) {
  // Bake adjoining edges in section coordinates. Rotating separately rounded
  // planes can leave a crack at the crest or at a streaming boundary.
  function pave(from: number, to: number) {
    const tile = new T.PlaneGeometry();
    const position = tile.getAttribute('position'), uv = tile.getAttribute('uv');
    for (let i = 0; i < position.count; i++) {
      const x = T.MathUtils.lerp(westEdge, eastEdge, uv.getX(i));
      const z = uv.getY(i) ? from : to;
      const local = z - start;
      position.setXYZ(i, x, streetHeight(z), local);
      uv.setXY(i, (x + 10) / 20, (quay - start % 32 - local) / 32);
    }
    tile.computeVertexNormals();
    shape(parent, tile, paving, 0, 0, 0);
  }
  for (const [lane, left] of lanes) {
    const y = streetHeight(lane);
    const width = westEdge - left + margin;
    const x = westEdge - width / 2;
    const base = new T.BoxGeometry(width, y + 1.32, laneSpacing, Math.ceil(width), 1, laneSpacing);
    const points = base.getAttribute('position'), uv = base.getAttribute('uv');
    const colors: number[] = [], earth = new T.Color('#8e8058');
    const grass = new T.Color('#78a445'), light = new T.Color(region(seed).grass[2]!);
    for (let i = 0; i < points.count; i++) {
      const px = x + points.getX(i), pz = points.getZ(i) + laneBend(px);
      points.setZ(i, pz);
      if (base.getAttribute('normal').getY(i) > 0) {
        earth.lerpColors(grass, light, .4 + .35 * Math.cos(px * .87 + pz * 1.2 + lane));
        uv.setXY(i, px / 3, pz / 3);
      } else earth.set('#8e8058');
      colors.push(earth.r, earth.g, earth.b);
    }
    base.setAttribute('color', new T.Float32BufferAttribute(colors, 3));
    base.computeVertexNormals();
    shape(parent, base, surface('earth', true), x, (y - 1.36) / 2, lane - start);
    streetRoad(parent, seed, paving, start, lane, left, westEdge, fronts.get(lane) ?? []);
    for (let at = left - 2.28; at < westEdge - 0.7; at += 5) {
      for (const side of [-1, 1]) glowPost(parent, at, y, lane - start + laneBend(at) + side * 1.94, 1.14);
    }
  }
  for (const [from, to] of [[start, Math.min(106, end)], [Math.max(106, start), end]] as const) {
    if (to <= from) continue;
    const rise = streetHeight(to) - streetHeight(from);
    const z = (to + from) / 2;
    const length = Math.hypot(to - from, rise);
    const slope = Math.atan2(rise, to - from);
    const ramp = group(parent, avenue + 0.18, streetHeight(z), z - start);
    ramp.rotation.x = -slope;
    pave(from, to);
    box(ramp, '#907e67', 0, -0.72, 0, 1.96, 1.4, length);
    box(ramp, '#d9b98b', 0.91, 0.055, 0, 0.14, 0.11, length);
  }
}

// Keep the soil below the entire flat foundation, even on the uphill side.
// Outside the reserved street corridor the same contour rises in grassy steps.
function hillside(parent: T.Group, lanes: ReadonlyMap<number, number>, seed: number, start: number, nearby: (lane: number) => boolean) {
  const land = region(seed);
  const positions: number[] = [], colors: number[] = [], uv: number[] = [], faces: number[] = [];
  const color = new T.Color(), shade = new T.Color(land.grass[1]!), light = new T.Color(land.grass[2]!);
  const grass = new T.Color('#65934d');
  const phase = brush(seed)() * Math.PI * 2;
  // Reach beyond the fog from the outermost house in the west and the avenue in the east.
  const west = -60, east = 46;
  const columns = east - west + 1;
  const mouth = 20; // Downstream edge of the canal reflector.
  for (let row = 0; row <= span; row++) {
    const z = start + row;
    const base = streetHeight(z - laneSpacing / 2) - 0.12;
    for (let col = west; col <= east; col++) {
      const x = eastEdge + col * 2;
      const fold = Math.sin(x * 0.13 + z * 0.09 + phase) + Math.cos(z * 0.18 - phase);
      const rise = (1 - streetClearance(x, z)) * (3.8 + fold * 1.2 + 2 * Math.sin(x * 0.21 - z * 0.04));
      const step = Math.floor(rise);
      const bank = base + step + T.MathUtils.smoothstep(rise - step, 0.68, 1);
      const y = col <= 0 ? bank : T.MathUtils.lerp(river.water, bank, T.MathUtils.smoothstep(z, mouth, mouth + 6));
      positions.push(x, y, row);
      uv.push(x / 4, row / 4);
      color.lerpColors(shade, light, 0.5 + fold * 0.22);
      color.lerp(grass, 0.52 + 0.16 * Math.cos(x * .57 + fold) * Math.sin(z * .43));
      color.multiplyScalar(0.9 + 0.1 * Math.sin(x * 7.3 + z * 2.8));
      colors.push(color.r, color.g, color.b);
      if (!row || col === west || (col > 0 && z <= mouth)) continue;
      const i = row * columns + col - west;
      faces.push(i - columns - 1, i - 1, i, i - columns - 1, i, i - columns);
    }
  }
  const soil = new T.BufferGeometry();
  soil.setAttribute('position', new T.Float32BufferAttribute(positions, 3));
  soil.setAttribute('color', new T.Float32BufferAttribute(colors, 3));
  soil.setAttribute('uv', new T.Float32BufferAttribute(uv, 2));
  soil.setIndex(faces);
  soil.computeVertexNormals();
  shape(parent, soil, surface('earth', true), 0, 0, 0).name = 'street-hillside';

  // Plant at mesh vertices so a sloping or terraced field cannot leave roots in midair.
  const garden = group(parent);
  const orchards = group(parent);
  orchards.name = 'orchard-terraces';
  for (let offset = 0; offset < span; offset += laneSpacing) {
    const middle = offset + Math.ceil(laneSpacing / 2);
    const lane = start + middle;
    const left = lanes.get(lane);
    const orchard = lane >= mouth + 6 && (left !== undefined || nearby(lane - laneSpacing) || nearby(lane + laneSpacing));
    const fields = !orchard && lane >= mouth + laneSpacing;
    if (fields) flowerFields(orchards, seed, lane, start);
    if (orchard) streetOrchard(orchards, seed, lane, start, left !== undefined);
    for (const side of [-1, 1]) {
      if (side > 0 && lane < mouth + 6) continue;
      const plantedSide = left === undefined ? -1 : 1;
      if (orchard && side === plantedSide) continue;
      const random = brush(seed ^ Math.imul(lane * side, 2654435761));
      const edge = side < 0 && left !== undefined ? Math.floor((left - margin - eastEdge) / 2) : 0;
      const row = middle + Math.floor(random() * 5) - 2;
      const col = edge + side * ((fields ? side < 0 ? 9 : 5 : 3) + Math.floor(random() * 4));
      const stamp = Math.floor(random() * 0x100000000);
      const tree = streetTree(garden, land.tree, stamp, foliage[land.crowns[stamp % 4]!]!);
      tree.scale.setScalar(0.8 + random() * 0.65);
      tree.position.fromArray(positions, 3 * (row * columns + col - west));
      tree.position.y -= 0.09;
      if (fields) continue;
      // Low clusters follow the same bank without projecting over the footpath.
      for (const dz of [-3, 3]) {
        const shrub = streetTree(garden, 0, stamp + dz, foliage[dz < 0 ? 0 : 3]!);
        shrub.scale.setScalar(0.45 + random() * 0.35);
        shrub.position.fromArray(positions, 3 * ((row + dz) * columns + edge + side * 2 - west));
        shrub.position.y -= 0.06;
      }
      for (let j = 0; j < 3; j++) {
        const flowers = meadowClump(garden, stamp + j, j !== 1);
        flowers.position.fromArray(positions, 3 * ((row + j - 1) * columns + edge + side - west));
        flowers.position.y -= 0.04;
        flowers.scale.setScalar(1 + random() * 0.6);
      }
    }
  }
  batch(garden);
  batch(orchards);
}

export type MapBounds = { center: T.Vector3; radius: number };

export function streetTerrain(scene: T.Scene, seed: number, paving: T.Material) {
  let streets = new Map<number, Map<number, number>>();
  let fronts = new Map<number, Front[]>();
  const mounted = new Map<number, T.Group>();
  const section = (z: number) => Math.floor((z - quay) / span);
  let last = quay, current: string | undefined;
  function clear() {
    for (const ground of mounted.values()) dispose(ground);
    mounted.clear();
    streets.clear();
    fronts.clear();
    current = undefined;
    last = quay;
  }
  return {
    clear,
    update(lanes: ReadonlyMap<number, number>, sites: Iterable<DistrictSite>) {
      if (!lanes.size) return clear();
      const previous = streets;
      const oldFronts = fronts;
      fronts = new Map();
      for (const { lane, x, side } of sites) {
        const row = fronts.get(lane) ?? [];
        row.push({ x, side });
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
        const first = start + Math.ceil(laneSpacing / 2);
        for (let lane = first - laneSpacing; lane <= first + span; lane += laneSpacing) {
          if (previous.get(section(lane))?.get(lane) !== lanes.get(lane)) changed = true;
          if (section(lane) === index && JSON.stringify(oldFronts.get(lane)) !== JSON.stringify(fronts.get(lane)))
            changed = true;
        }
        if (changed) {
          dispose(ground);
          mounted.delete(index);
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
      if (!streets.size || current === key) return false;
      current = key;
      const wanted = new Set<number>();
      for (let i = Math.max(0, index - 2); i <= index + 2; i++) wanted.add(i);
      for (let i = Math.max(0, first); i <= end; i++) wanted.add(i);
      for (const [i, ground] of mounted) {
        if (wanted.has(i)) continue;
        dispose(ground);
        mounted.delete(i);
      }
      for (const i of wanted) {
        if (mounted.has(i)) continue;
        const start = quay + i * span;
        const ground = group(scene, 0, 0, start);
        const lanes = streets.get(i) ?? new Map<number, number>();
        terraces(ground, lanes, fronts, seed, paving, start, Math.min(last, start + span));
        batch(ground);
        hillside(ground, lanes, seed, start, lane => streets.get(section(lane))?.has(lane) ?? false);
        mounted.set(i, ground);
      }
      return true;
    },
  };
}
