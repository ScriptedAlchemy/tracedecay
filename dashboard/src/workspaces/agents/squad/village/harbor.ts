import type { Group } from 'three';
import { squadHash } from '../layout.ts';
import type { Checkout, PullRequest } from '../model.ts';
import { boatDesign, riverboat } from './crafts.ts';
import { batch, dispose, group } from './models.ts';
import type { Resident } from './residents.ts';
import { river } from './springRoutes.ts';
import { boatScales, boatState, destinations, workName } from './work.ts';

export type Vessel = { id: string; state: ReturnType<typeof boatState>; label: string; scale: number };

const berths = [
  [4.48, -3.38, -1.47],
  [8.26, -4.81, -1.65],
  [6.03, -10.87, -1.21],
] as const;

export function harborFleet(people: readonly Resident[], checkout: Pick<Checkout, 'id' | 'branch'>,
  visiting?: string): Vessel[] {
  const work = destinations([people.filter(({ actor }) => actor.threadId)]);
  const scale = boatScales(work.values());
  return [...work.values()].filter(({ residents }) => residents.some(actor =>
    actor.checkout?.id === checkout.id && actor.checkout.branch === checkout.branch)).map(d => d.item)
    .filter((item): item is PullRequest => item.kind === 'pr')
    .sort((a, b) => Number(b.id === visiting) - Number(a.id === visiting) ||
      Number(b.snapshot?.state === 'open') - Number(a.snapshot?.state === 'open') ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, berths.length)
    .map(item => ({ id: item.id, state: boatState(item), label: workName(item), scale: scale(item.id) }));
}

export function harbor(parent: Group, seed: number) {
  let key: string | undefined;
  let flotilla: Group | undefined;
  return (boats: readonly Vessel[]) => {
    const next = JSON.stringify(boats);
    if (next === key) return false;
    key = next;
    if (flotilla) dispose(flotilla);
    flotilla = group(parent);
    for (let i = 0; i < Math.max(1, Math.min(boats.length, berths.length)); i++) {
      const [x, z, yaw] = berths[i]!;
      const vessel = boats[i];
      const stamp = vessel ? squadHash(vessel.id) : seed;
      const boat = riverboat(flotilla, vessel?.state ?? 'unknown', stamp, vessel?.label, vessel ? boatDesign(stamp) : 'sloop');
      boat.position.set(x, river.water, z);
      boat.rotation.y = yaw;
      boat.scale.setScalar(vessel?.scale ?? 1);
    }
    batch(flotilla);
    return true;
  };
}
