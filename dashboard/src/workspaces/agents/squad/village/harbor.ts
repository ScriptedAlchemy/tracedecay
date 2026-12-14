import { Box3, Vector3, type Group } from 'three';
import { squadHash } from '../layout.ts';
import type { Checkout, PullRequest } from '../model.ts';
import { boatDesign, riverboat } from './crafts.ts';
import { batch, dispose, group } from './models.ts';
import type { Resident } from './residents.ts';
import type { GroundFace } from './walking.ts';
import { boatScales, boatState, destinations, workName } from './work.ts';

export type Vessel = { id: string; state: ReturnType<typeof boatState>; label: string; scale: number };

const capacity = 3;
export type Berth = { readonly position: Vector3; readonly yaw: number; readonly scale: number };

/** Moor beyond measured land, at the rendered sea's waterline. This adds no ground or route. */
export function harborPlaces(outlines: readonly (readonly Vector3[])[], ground: readonly GroundFace[],
  water: { readonly height: number; readonly bounds: Box3 }, unit: number) {
  const land = new Box3();
  for (const face of ground) for (const p of face) land.expandByPoint(new Vector3(p.x, p.y, p.z));
  // Use the existing cap outlines; decorative piers/cliff dressing never
  // determine the land extent or classify a bridge deck as another island.
  const shores = outlines.flatMap(points => {
    const shore = points.reduce<typeof points[number] | undefined>((best, p) =>
      !best || p.z > best.z || (p.z === best.z && p.x < best.x) ? p : best, undefined);
    return shore ? [shore.clone()] : [];
  }).sort((a, b) => b.z - a.z || a.x - b.x);
  const berths: Berth[] = [];
  if (!land.isEmpty() && shores.length && unit > 0) {
    for (let i = 0; i < capacity; i++) {
      const position = new Vector3(shores[0]!.x + (i - 1) * 5 * unit, water.height, land.max.z + 3 * unit);
      const margin = 2.5 * unit;
      if (position.x - margin < water.bounds.min.x || position.x + margin > water.bounds.max.x ||
        position.z - margin < water.bounds.min.z || position.z + margin > water.bounds.max.z) continue;
      berths.push({ position, yaw: -Math.PI / 2, scale: unit });
    }
  }
  return { berths, shores };
}

export function harborFleet(people: readonly Resident[], checkout: Pick<Checkout, 'id' | 'branch'>,
  visiting?: string): Vessel[] {
  const work = destinations([people]);
  const scale = boatScales(work.values());
  return [...work.values()].filter(({ residents }) => residents.some(actor =>
    actor.threadId && actor.checkout?.id === checkout.id && actor.checkout.branch === checkout.branch)).map(d => d.item)
    .filter((item): item is PullRequest => item.kind === 'pr')
    .sort((a, b) => Number(b.id === visiting) - Number(a.id === visiting) ||
      Number(b.snapshot?.state === 'open') - Number(a.snapshot?.state === 'open') ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, capacity)
    .map(item => ({ id: item.id, state: boatState(item), label: workName(item), scale: scale(item.id) }));
}

export function assignBerths(moored: readonly (Vessel | undefined)[], boats: readonly Vessel[]) {
  const visible = boats.slice(0, moored.length);
  const placed = moored.map(boat => visible.find(vessel => vessel.id === boat?.id));
  for (const vessel of visible) {
    if (!placed.includes(vessel)) placed[placed.indexOf(undefined)] = vessel;
  }
  return placed;
}

export function harbor(parent: Group, berths: readonly Berth[]) {
  let key: string | undefined;
  let flotilla: Group | undefined;
  let moored = Array<Vessel | undefined>(berths.length).fill(undefined);
  return (boats: readonly Vessel[]) => {
    const placed = assignBerths(moored, boats);
    const next = JSON.stringify(placed);
    if (next === key) return false;
    key = next;
    moored = placed;
    const removed = !!flotilla;
    if (flotilla) dispose(flotilla);
    flotilla = undefined;
    if (!placed.some(Boolean)) return removed;
    flotilla = group(parent);
    for (const [index, vessel] of placed.entries()) {
      if (!vessel) continue;
      const berth = berths[index]!;
      const stamp = squadHash(vessel.id);
      const boat = riverboat(flotilla, vessel.state, stamp, vessel.label, boatDesign(stamp));
      boat.userData.workId = vessel.id;
      boat.position.copy(berth.position);
      boat.rotation.y = berth.yaw;
      boat.scale.setScalar(vessel.scale * berth.scale);
    }
    batch(flotilla);
    return true;
  };
}
