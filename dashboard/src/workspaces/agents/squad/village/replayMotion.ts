import { CurvePath, LineCurve, MathUtils, QuadraticBezierCurve, Vector2 } from 'three';
import { ledgerShelf, stationApproach, stations, type RecordedActivity } from './activity.ts';

type Point = { x: number; z: number };
type Yard = { id: string; house: Point; at: Point; direction: number; tasks?: readonly RecordedActivity[] };
type Pose = Point & { turn: number; step: number };
type Box = { min: Vector2; max: Vector2 };
type Walk = { from: Pose; curve: CurvePath<Vector2>; duration: number; start?: number };
type ResidentMotion = { gate: Point; drawn: Pose; target: Pose; working: boolean; walk?: Walk };

const furnitureClearance = 0.38;
const shelfFootprintHalfDepth = 0.42;
const intersectionEpsilon = 1e-8;
const routeSearchRadius = 5;
const cornerPadding = 0.01;
const cornerRadius = 0.19;
const maxCornerFraction = 0.4;

function yardBoxes({ house, direction, tasks }: Yard): Box[] {
  function box(x: number, z: number, halfX: number, halfZ: number) {
    x = house.x + x * direction;
    z += house.z;
    return {
      min: new Vector2(x - halfX - furnitureClearance, z - halfZ - furnitureClearance),
      max: new Vector2(x + halfX + furnitureClearance, z + halfZ + furnitureClearance),
    };
  }
  return [
    box(0, 0, 2.65, 2.25),
    box(ledgerShelf.x, ledgerShelf.z, ledgerShelf.width / 2, shelfFootprintHalfDepth),
    box(2.98, 5.48, 0.93, 0.44),
    ...(tasks ?? []).map((task) => box(stations[task].x, stations[task].z, 0.54, 0.42)),
  ];
}

function crossesFootprint(a: Vector2, b: Vector2, { min, max }: Box) {
  let enter = 0;
  let leave = 1;
  for (const axis of ['x', 'y'] as const) {
    const d = b[axis] - a[axis];
    if (!d) {
      if (a[axis] <= min[axis] || a[axis] >= max[axis]) return false;
      continue;
    }
    const low = (min[axis] - a[axis]) / d;
    const high = (max[axis] - a[axis]) / d;
    enter = Math.max(enter, Math.min(low, high));
    leave = Math.min(leave, Math.max(low, high));
  }
  // A workshop can appear on the previous frame's pose. Allow its first
  // segment to leave the footprint, then steer clear once outside.
  return leave - enter > intersectionEpsilon && enter > intersectionEpsilon && leave < 1 - intersectionEpsilon;
}

function route(from: Point, to: Point, boxes: readonly Box[]) {
  const start = new Vector2(from.x, from.z);
  const end = new Vector2(to.x, to.z);
  const nearby = boxes.filter(({ min, max }) =>
    min.x < Math.max(start.x, end.x) + routeSearchRadius && max.x > Math.min(start.x, end.x) - routeSearchRadius &&
    min.y < Math.max(start.y, end.y) + routeSearchRadius && max.y > Math.min(start.y, end.y) - routeSearchRadius,
  );
  const clearSegment = (a: Vector2, b: Vector2) => !nearby.some((box) => crossesFootprint(a, b, box));
  const curve = new CurvePath<Vector2>();
  if (clearSegment(start, end)) {
    curve.add(new LineCurve(start, end));
    return curve;
  }

  const corners = nearby.flatMap(({ min, max }) => [
    new Vector2(min.x - cornerPadding, min.y - cornerPadding), new Vector2(min.x - cornerPadding, max.y + cornerPadding),
    new Vector2(max.x + cornerPadding, min.y - cornerPadding), new Vector2(max.x + cornerPadding, max.y + cornerPadding),
  ]);
  const points = [start, end, ...corners.filter((p) => !nearby.some(({ min, max }) =>
    p.x > min.x && p.x < max.x && p.y > min.y && p.y < max.y,
  ))];
  const distances = points.map((_, i) => i ? Infinity : 0);
  const previous = new Map<number, number>();
  const remaining = new Set(points.keys());
  while (remaining.size) {
    let i = 1;
    for (const j of remaining) if (distances[j]! < distances[i]!) i = j;
    if (i === 1) break;
    remaining.delete(i);
    const a = points[i]!;
    for (const j of remaining) {
      const b = points[j]!;
      const candidate = distances[i]! + a.distanceTo(b);
      if (candidate >= distances[j]! || !clearSegment(a, b)) continue;
      distances[j] = candidate;
      previous.set(j, i);
    }
  }

  const path = [end];
  for (let i = previous.get(1); i !== undefined && i !== 0; i = previous.get(i)) path.unshift(points[i]!);
  let cursor = start;
  for (let i = 0; i < path.length - 1; i++) {
    const corner = path[i]!;
    const next = path[i + 1]!;
    const before = corner.clone().lerp(cursor, Math.min(maxCornerFraction, cornerRadius / corner.distanceTo(cursor)));
    const after = corner.clone().lerp(next, Math.min(maxCornerFraction, cornerRadius / corner.distanceTo(next)));
    curve.add(new LineCurve(cursor, before));
    curve.add(new QuadraticBezierCurve(before, corner, after));
    cursor = after;
  }
  curve.add(new LineCurve(cursor, end));
  return curve;
}

export function turnToward(from: number, to: number, amount: number) {
  return from + Math.atan2(Math.sin(to - from), Math.cos(to - from)) * amount;
}

export function replayMotion() {
  const residents = new Map<string, ResidentMotion>();

  function frame(yards: readonly Yard[], still = false) {
    if (still) residents.clear();
    let boxes: Box[] | undefined;
    for (const { id, house, at, direction, tasks } of yards) {
      const gate = { x: at.x, z: at.z, turn: 0, step: 0 };
      const prior = residents.get(id);
      const task = tasks?.[0];
      if (!task) {
        if (prior && prior.gate.x === gate.x && prior.gate.z === gate.z) prior.working = false;
        else residents.set(id, { gate, drawn: gate, target: gate, working: false });
        continue;
      }
      const target = { ...stationApproach(task, direction, house), step: 0 };
      if (prior?.target.x === target.x && prior.target.z === target.z) {
        prior.gate = gate;
        prior.working = true;
        continue;
      }
      const from = prior?.drawn ?? gate;
      const state: ResidentMotion = { gate, drawn: target, target, working: true };
      if (!still && Math.hypot(from.x - target.x, from.z - target.z) > 1e-6) {
        boxes ??= yards.flatMap(yardBoxes);
        const curve = route(from, target, boxes);
        state.drawn = from;
        state.walk = { from, curve, duration: MathUtils.clamp(0.39 + curve.getLength() * 0.12, 0.64, 0.98) };
      }
      residents.set(id, state);
    }
  }

  function pose(id: string, time: number) {
    const state = residents.get(id)!;
    const walk = state.walk;
    if (walk) {
      walk.start ??= time;
      const u = MathUtils.clamp((time - walk.start) / walk.duration, 0, 1);
      if (u === 1) {
        state.drawn = state.target;
        delete state.walk;
      } else if (u > 0) {
        const distance = MathUtils.smoothstep(u, 0, 1);
        const at = walk.curve.getPoint(distance)!;
        const ahead = walk.curve.getTangent(distance);
        const heading = Math.atan2(ahead.x, ahead.y);
        const stride = Math.sin(u * Math.PI) * Math.sin(u * Math.min(38, 12 + walk.curve.getLength() * 3));
        state.drawn = {
          x: at.x,
          z: at.y,
          turn: turnToward(turnToward(walk.from.turn, heading, MathUtils.smoothstep(u, 0, 0.22)),
            state.target.turn, MathUtils.smoothstep(u, 0.77, 1)),
          step: MathUtils.lerp(walk.from.step, stride, MathUtils.smoothstep(u, 0, 0.18)),
        };
      }
    }
    return { ...state.drawn, busy: state.working && !state.walk };
  }

  return { frame, pose, walking: (id: string) => !!residents.get(id)?.walk, clear: () => residents.clear() };
}
