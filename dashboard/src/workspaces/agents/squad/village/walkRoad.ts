export type WalkPose = { path: string; distance: number; side: number; facing: 1 | -1 };
export type RoadBounds = { path: string; near: number; far: number; length: number };
export type Road = RoadBounds & {
  constrainSide?: (distance: number, side: number) => number;
};

const gateDepth = 0.014;

export const square = 'Market square';

export function walkZone(road: RoadBounds, distance: number) {
  if (!distance) return square;
  if (distance >= road.length - gateDepth) return 'Gate';
  if (distance < road.near) return 'Approach';
  return distance <= road.far ? 'Bridge' : 'Courtyard';
}

export function restorePose(pose: WalkPose, before: RoadBounds, road: Road): WalkPose {
  const at = pose.distance;
  if (!at || (before.length === road.length && before.near === road.near && before.far === road.far)) return pose;
  const zone = walkZone(before, at);
  let distance: number;
  if (zone === 'Gate') {
    distance = road.length <= gateDepth ? road.length : Math.max(road.length - gateDepth, road.length - (before.length - at));
  } else if (zone === 'Approach') {
    distance = road.near * (at / before.near);
  } else if (zone === 'Bridge') {
    const fraction = before.far === before.near ? 0 : (at - before.near) / (before.far - before.near);
    distance = at === before.far ? road.far : road.near + (road.far - road.near) * fraction;
  } else {
    const fraction = (at - before.far) / (before.length - gateDepth - before.far);
    distance = road.far + Math.max(0, road.length - gateDepth - road.far) * fraction;
  }
  return advance(road, { ...pose, distance }, 0, 0, 0);
}

/** A key held on a clear stretch of road breaks into a run, and slows again before the gate. */
export function runPace(heldMs: number, remaining: number) {
  const ramp = Math.min(1, Math.max(0, (heldMs - 2000) / 1500));
  return 1 + 3 * ramp * Math.min(1, Math.max(0, remaining) / 1.5);
}

export function advance(road: Road, pose: WalkPose, forward: number, right: number, dt: number) {
  const stride = (0.235 * Math.min(0.08, Math.max(0, dt))) / Math.max(1, Math.hypot(forward, right));
  const distance = Math.min(road.length, Math.max(0, pose.distance + forward * stride));
  const verge = Math.max(0, road.near - distance - 0.04, distance - road.far - 0.04);
  const limit = Math.min(distance, 0.012 + Math.min(0.008, verge * 0.25));
  const lateral = Math.max(-limit, Math.min(limit, pose.side + right * stride));
  const side = road.constrainSide?.(distance, lateral) ?? lateral;
  if (distance === pose.distance && side === pose.side) return pose;
  const facing = distance === pose.distance ? pose.facing : distance > pose.distance ? 1 : -1;
  return { path: road.path, distance, side, facing } as const;
}
