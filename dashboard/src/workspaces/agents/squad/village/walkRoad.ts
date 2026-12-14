import type { Plot } from './Repository.tsx';
import type { WorldMap } from './worldmap.ts';

export type WalkPose = { path: string; distance: number; side: number; facing: 1 | -1 };
export type RoadBounds = { path: string; near: number; far: number; length: number };
export type Road = RoadBounds & {
  id?: string;
  constrainSide?: (distance: number, side: number) => number;
  position?: (pose: WalkPose) => { yaw: number } | undefined;
};

export function walkOrigin(world: WorldMap, plots: readonly Plot[], slots: ReadonlyMap<string, number>) {
  const origin = world.order.find(key => (world.land.get(key)?.degree ?? 0) > 0);
  if (!origin || !plots.some(plot => plot.key === origin && plot.entry?.path === origin && plot.entry.files > 0)) return;
  const slot = slots.get(origin);
  if (slot !== undefined && Number.isSafeInteger(slot) && slot >= 0 && slot < 6) return origin;
}

export function roadBearing(road: Road) {
  return road.position?.({ path: road.path, distance: 0, side: 0, facing: 1 })?.yaw;
}

const gateDepth = 0.014;

export function walkZone(road: Road, distance: number) {
  if (!distance) return 'Graph junction';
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
