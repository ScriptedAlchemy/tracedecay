import * as T from 'three';
import { type DistrictSite, laneBend, laneFloor, parcelSpacing, rampCreases, setback, type SquareGround, streetHeight } from './coastalDistrict.ts';
import { box, shape, walkableLayer } from './models.ts';
import { brush } from './paint.ts';
import { frontGarden } from './streetGarden.ts';
import { squareDetails, squareReach } from './streetSquare.ts';
import { doorstep } from './streetDistance.ts';
import { canopyMass, meadowClump } from './vegetation.ts';

export type Front = Pick<DistrictSite, 'x' | 'side'> & { workbench?: boolean; lift?: number };
/** Directory nesting raises the whole terrace by its deepest front. */
export const frontLift = (fronts: readonly Front[]) => Math.max(0, ...fronts.map(front => front.lift ?? 0));
type Point = { x: number; z: number };

const edging = ['#c7a47f', '#ba9271', '#a18d79', '#ddbd91'];

// Build one surface in terrace-local coordinates. Each path starts at the
// actual sampled edge of the lane, with no buried rectangle or raised seam.
export function streetRoad(parent: T.Group, seed: number, paving: T.Material, start: number,
  lane: number, left: number, right: number, fronts: readonly Front[], square?: SquareGround, through = false) {
  const lift = frontLift(fronts);
  const y = streetHeight(lane) + lift, middle = lane - start;
  const floor = (x: number) => laneFloor(x, lane, lift);
  const stamp = seed ^ Math.imul(lane, 0x45d9f3b);
  const phase = brush(stamp)() * Math.PI * 2;
  const cap = 1.68;
  // A square on the last lot carries the lane out to its own far edge.
  const west = square ? Math.min(left, square.left + cap) : left;
  const center = (x: number) => middle + laneBend(x, lane);
  function bank(x: number, side: number) {
    const wave = Math.sin(x * 1.48 + side * phase) * .091 + Math.sin(x * 4.3 - phase) * .031;
    const end = through ? 0 : Math.max(-1, Math.min(0, x - west) / cap);
    const flare = T.MathUtils.smoothstep(x, right - 1.5, right) + (through ? 1 - T.MathUtils.smoothstep(x, west, west + 1.5) : 0);
    const width = (.99 + wave + .4 * flare)
      * Math.sqrt(Math.max(0, 1 - end * end));
    return center(x) + side * width;
  }

  const positions: number[] = [], uv: number[] = [], faces: number[] = [];
  function vertex({ x, z }: Point, path = false) {
    positions.push(x, floor(x), z);
    // The same painted stones are laid as larger, wider flags on the paths.
    if (path) uv.push(x / 44, -z / 47);
    else uv.push((x + 10) / 20, (6 - start % 32 - z) / 32);
  }
  function row(points: readonly Point[], side: number, path = false) {
    const start = positions.length / 3;
    for (const point of points) vertex(point, path);
    for (let i = 0; i < points.length - 1; i++) {
      const a = start + i, b = a - points.length;
      if (side > 0) {
        // At the rounded western cap the two banks meet in a single point.
        if (i || path) faces.push(b, a, b + 1);
        faces.push(b + 1, a, a + 1);
      } else faces.push(a, b, b + 1, a, b + 1, a + 1);
    }
  }
  function stone(a: Point, b: Point, random: () => number, slim = false) {
    const dx = b.x - a.x, dz = b.z - a.z;
    const length = Math.hypot(dx, dz);
    const tint = edging[Math.floor(random() * edging.length)]!;
    const block = box(parent, tint, a.x + dx / 2, floor(a.x + dx / 2), a.z + dz / 2,
      length - .021, .07 + random() * .05, slim ? .115 : .139 + random() * .044);
    block.rotation.y = -Math.atan2(dz, dx);
  }

  // The lane rounds off before the outermost garden. Keep the fence on
  // the terrace, clear of the rounded stones around the turning space.
  const fenceLine = (x: number, side: number) => bank(Math.max(left, x), side);
  const banks = new Map<number, Point[]>();
  // A through street meets the avenue behind it. Any other rounds off.
  const tip = through ? west : west - cap;
  const steps = Math.ceil((right - tip) * 10);
  const samples = Array.from({ length: steps + 1 }, (_, i) => T.MathUtils.lerp(tip, right, i / steps));
  // Both sides share one sample list, so the creases of a ramp stay on vertices.
  if (lift > 0) for (const crease of rampCreases(lane)) {
    if (crease > tip && crease < right && !samples.includes(crease)) samples.push(crease);
  }
  samples.sort((a, b) => a - b);
  for (const side of [-1, 1]) {
    const random = brush(stamp ^ side);
    const edge = samples.map(x => ({ x, z: bank(x, side) }));
    banks.set(side, edge);
    if (side < 0) for (const point of edge) vertex(point);
    else row(edge, 1);
    const doors = fronts.filter(front => front.side === side);
    const open = (x: number, room = 0) => square?.side === side && x > square.left - room && x < square.right + room;
    let prev = edge[0]!;
    for (const p of edge) {
      if (Math.hypot(p.x - prev.x, p.z - prev.z) < .33) continue;
      // A dropped curb at each opening. No rail or stone crosses the turn.
      if (!doors.some(d => p.x >= d.x - 1 && prev.x <= d.x + 1) && !open((p.x + prev.x) / 2) && random() < .84) stone(prev, p, random);
      prev = p;
    }
    for (let x = right - .84; x > (through ? left + .84 : left - 2.15); x -= .76 + random() * .54) {
      if (open(x, .7) || doors.some(front => Math.abs(front.x - x) < 2.58)) continue;
      // The street lights already occupy the midpoints between parcels.
      if (Math.abs((x - left) % parcelSpacing - parcelSpacing / 2) < .69) continue;
      const z = center(x) + side * (1.55 + random() * .35);
      const shrub = shape(parent, canopyMass, random() < .5 ? '#628739' : '#8ba644',
        x, floor(x), z + side * .24, .35 + random() * .3, .16 + random() * .21, .4);
      shrub.rotation.y = random() * Math.PI;
      const flowers = meadowClump(parent, Math.floor(random() * 0x100000000), random() < .78);
      flowers.scale.setScalar(1.1 + random() * .4);
      flowers.position.set(x, floor(x) - .04, z);
    }
  }

  if (square) {
    // Continue the lane's own bank outward, so the square has no seam or step.
    const { side } = square;
    const join = banks.get(side)!.filter(p => p.x >= square.left && p.x <= square.right);
    for (const point of join) vertex(point, true);
    const steps = 8;
    for (let i = 1; i <= steps; i++) {
      row(join.map(({ x, z }) => ({ x, z: T.MathUtils.lerp(z, center(x) + side * squareReach(square, x), i / steps) })), side, true);
    }
    squareDetails(parent, stamp, square, y, center);
  }

  for (const front of fronts) {
    const { x, side } = front;
    const reach = setback({ ...front, lane });
    const at = center(x);
    const local = stamp ^ Math.imul(Math.round(x * 10), 2654435761) ^ side;
    const random = brush(local);
    const join = banks.get(side)!.filter(p => Math.abs(p.x - x) <= 1);
    const shoulder = Math.max(...join.map(p => side * (p.z - at))) + .33;
    for (const point of join) vertex(point, true);
    let last = join;
    // Narrow between the beds. Flare out again to make a level landing
    // for both the visitor and walker, then meet the building's threshold.
    for (const [depth, width] of [
      [shoulder, .67], [Math.max(shoulder + .16, reach - 1.04), .66],
      [reach - .34, doorstep.halfWidth], [reach + doorstep.landing + doorstep.underlap, doorstep.halfWidth],
    ] as const) {
      const next = join.map((_, i) => ({
        x: x + width * (2 * i / (join.length - 1) - 1), z: at + side * depth,
      }));
      row(next, side, true);
      if (depth < reach) for (const i of [0, next.length - 1]) {
        const a = last[i]!, b = next[i]!;
        const count = Math.ceil(Math.hypot(b.x - a.x, b.z - a.z) / .39);
        let p = a;
        for (let k = 1; k <= count; k++) {
          const to = { x: T.MathUtils.lerp(a.x, b.x, k / count), z: T.MathUtils.lerp(a.z, b.z, k / count) };
          stone(p, to, random, true);
          p = to;
        }
      }
      last = next;
    }
    frontGarden(parent, local, front, y, at + side * reach, fenceLine);
  }
  const road = new T.BufferGeometry();
  road.setAttribute('position', new T.Float32BufferAttribute(positions, 3));
  road.setAttribute('uv', new T.Float32BufferAttribute(uv, 2));
  road.setIndex(faces);
  road.computeVertexNormals();
  const laneSurface = shape(parent, road, paving, 0, 0, 0);
  laneSurface.name = 'garden-lane';
  laneSurface.layers.enable(walkableLayer);
}
