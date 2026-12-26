import type { Vector3, Group } from 'three';
import { squadHash } from '../layout.ts';
import type { Checkout, PullRequest } from '../model.ts';
import { boatDesign, riverboat } from './crafts.ts';
import { batch, box, dispose, group } from './models.ts';
import { weather } from './overgrowth.ts';
import { boatWear, type Wear } from './wear.ts';
import type { Resident } from './residents.ts';
import { boatScales, boatState, destinations, workName, workScope } from './work.ts';

export type Vessel = {
  id: string; state: ReturnType<typeof boatState>; label: string; scale: number;
  wear?: Wear; layer?: number | undefined; berth: number;
  /** No loaded thread links this pull request. */
  unowned?: true;
};

export const capacity = 3;
export type Berth = { readonly position: Vector3; readonly yaw: number; readonly scale: number };

const pullNumber = ({ key }: PullRequest) => Number(/\d+$/.exec(key)?.[0] ?? NaN);

// An unsynced PR counts as open, so its first sync cannot swap the boats at a pier.
const finished = ({ snapshot }: PullRequest) => !!snapshot && snapshot.state !== 'open';

/**
 * A PR's pier comes from its repository and number alone. No other PR, list
 * order or earlier mount can move it. Consecutive PRs take neighboring piers.
 */
export function pierOf(item: PullRequest) {
  const number = pullNumber(item);
  return (Number.isSafeInteger(number) ? squadHash(item.scope.toLowerCase()) + number : squadHash(item.id)) % capacity;
}

/** Boats of this checkout's threads, and every open pull request the project lists. */
export function harborManifest(people: readonly Resident[], checkout: Pick<Checkout, 'id' | 'branch'> | undefined,
  open: readonly PullRequest[] = []): Vessel[] {
  const work = destinations([people], [], open);
  const scale = boatScales(work.values());
  const listed = new Set(open.map(item => item.id));
  const unowned = new Set([...work.values()].filter(({ residents }) => !residents.some(actor => actor.threadId)).map(d => d.item.id));
  // The first PR listed for a pier holds it. Newer PRs have higher numbers and stay off the pier until it is free.
  const items = [...work.values()].filter(({ item, residents }) => listed.has(item.id) || residents.some(actor =>
    actor.threadId && (!checkout || actor.checkout?.id === checkout.id && actor.checkout.branch === checkout.branch))).map(d => d.item)
    .filter((item): item is PullRequest => item.kind === 'pr')
    .sort((a, b) => Number(finished(a)) - Number(finished(b)) || Number(unowned.has(a.id)) - Number(unowned.has(b.id)) ||
      (pullNumber(a) - pullNumber(b) || 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const names = new Map<string, number>();
  for (const item of items) names.set(item.key, (names.get(item.key) ?? 0) + 1);
  return items.map(item => ({ id: item.id, state: boatState(item), wear: boatWear(item).level, berth: pierOf(item),
    layer: item.stack?.layers.find(l => l.id === item.id)?.position,
    label: names.get(item.key)! > 1 ? workName(item) + ' · ' + workScope(item) : workName(item),
    scale: scale(item.id), ...(unowned.has(item.id) && { unowned: true as const }) }));
}

/** One boat per pier. PRs that share a pier stay in the manifest, and visiting one brings it in. */
export function harborFleet(people: readonly Resident[], checkout: Pick<Checkout, 'id' | 'branch'> | undefined,
  visiting?: string, open: readonly PullRequest[] = []) {
  const manifest = harborManifest(people, checkout, open);
  const requested = manifest.find(boat => boat.id === visiting);
  const boats = Array.from({ length: capacity }, (_, pier) =>
    requested?.berth === pier ? requested : manifest.find(boat => boat.berth === pier)).filter(boat => boat !== undefined);
  return { manifest, boats };
}

/** Builds the hull tied up at each given berth. */
export function harbor(parent: Group, berths: readonly Berth[]) {
  let key: string | undefined;
  let flotilla: Group | undefined;
  return (moored: readonly (Vessel | undefined)[]) => {
    const placed = berths.map((_, index) => moored[index]);
    const next = JSON.stringify(placed);
    if (next === key) return false;
    key = next;
    const removed = !!flotilla;
    if (flotilla) dispose(flotilla);
    flotilla = undefined;
    if (!placed.some(Boolean)) return removed;
    flotilla = group(parent);
    for (const [index, vessel] of placed.entries()) {
      if (!vessel) continue;
      const berth = berths[index]!;
      const stamp = squadHash(vessel.id);
      const boat = riverboat(flotilla, vessel.state, stamp, vessel.label, boatDesign(stamp), vessel.unowned);
      boat.userData.workId = vessel.id;
      weather(boat, vessel.wear ?? 0, 'boat');
      // Mark verified stack layers beneath the pennant, within the measured
      // rigging envelope. Another mast above it would hit the bridge.
      if (vessel.layer) {
        const mast = boat.getObjectByName('pennant')!;
        const ribbons = group(mast, 0, -.34, 0);
        ribbons.name = 'stack-ribbons';
        for (let i = 0; i < Math.min(vessel.layer, 4); i++)
          box(ribbons, '!#9582ff', .18, -.085 * i, 0, .36, .055, .024);
      }
      boat.position.copy(berth.position);
      boat.rotation.y = berth.yaw;
      boat.scale.setScalar(vessel.scale * berth.scale);
    }
    batch(flotilla);
    return true;
  };
}
