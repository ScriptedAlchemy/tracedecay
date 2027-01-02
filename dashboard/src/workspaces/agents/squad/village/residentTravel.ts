import { MathUtils, type Group, type Vector3 } from 'three';
import type { RepositorySurvey } from '../model.ts';
import { addresses } from './coastalRoutes.ts';
import { districtRoute, matchesCheckout, type DistrictSite } from './coastalDistrict.ts';
import type { Resident } from './residents.ts';
import { walkCourse, type Street as Road } from './threadTravel.ts';
import { observedDestination } from './workPlace.ts';
import type { WalkPose } from './walkRoad.ts';
import { validPath } from './worldmap.ts';

type Street = Road & Pick<ReturnType<typeof districtRoute>, 'position'>;
export type FileVisit = {
  key: string;
  /** Absent when the thread went to a colleague's door instead of a file. */
  path?: string;
  scope: string;
  at: number;
  reason: string;
  /** Its place in the line of threads at one file, counted from the door. */
  rank?: number;
  /** The thread's own door. Set only for evidence that arrived while it was at home. */
  home?: string;
};
export type ResidentPost = { row: Resident; visit: FileVisit };

const isAddress = (key: string) => (addresses as readonly string[]).includes(key);

const visitedEntry = ({ entry, region }: Pick<DistrictSite, 'entry' | 'region'>) => entry ?? region?.entry;

// A file visit proves only the last observed location. It says nothing about
// the declaration being executed or the route the agent took to get there.
// Pass the sites of one checkout. The same path in another project is another door.
export function residentPosts(people: readonly Resident[], sites: readonly DistrictSite[],
  survey: RepositorySurvey | undefined, project: string, doors?: ReadonlyMap<string, string>): ResidentPost[] {
  if (!survey || survey.source) return [];
  const scope = JSON.stringify([project, survey.checkoutId, survey.branch, survey.head]);
  const gates = new Map<string, string | undefined>();
  for (const site of sites) {
    const entry = visitedEntry(site);
    if (!entry || entry.folder || !validPath(entry.path)) continue;
    gates.set(entry.path, gates.has(entry.path) ? undefined : site.key);
  }
  const posts: ResidentPost[] = [], messengers: Resident[] = [];
  const present = people.filter(({ recorded, actor }) =>
    !recorded && actor.threadId && !actor.retained && matchesCheckout(survey, actor.checkout));
  for (const row of present) {
    const latest = observedDestination(row, survey.head);
    if (sentLast(row, latest?.at)) {
      messengers.push(row);
      continue;
    }
    if (!latest?.path) continue;
    const key = gates.get(latest.path);
    if (key) posts.push({ row, visit: { ...latest, path: latest.path, scope, key } });
  }
  // A receipt names the recipient, not a place. Use the place in the recipient's own evidence.
  const known = new Set(sites.map(site => site.key));
  const at = new Map(posts.map(({ row, visit }) => [row.actor.id, visit.key]));
  for (const row of messengers) {
    const { to, at: sent } = row.message!;
    if (!present.some(({ actor }) => actor.id === to)) continue;
    const key = at.get(to) ?? doors?.get(to);
    if (key && (known.has(key) || isAddress(key)))
      posts.push({ row, visit: { at: sent, reason: 'Last message', scope, key } });
  }
  return posts;
}

/** Whether a delivered message is newer than every located observation. */
function sentLast({ actor, message, active }: Resident, located = -Infinity) {
  return !!message && !actor.historyIncomplete && message.at > located && !active.some(({ target }) => target);
}

/** When this thread's place last changed, whether or not its street is loaded. */
export function placedAt(row: Resident, head?: string | null) {
  const latest = observedDestination(row, head);
  return sentLast(row, latest?.at) ? row.message!.at : latest?.at;
}

type Step = NonNullable<ReturnType<typeof walkCourse>>;
type Transit = { start: number; step: Step; from: Street; offset?: Vector3 };
/** `offset` is how far from the road the thread was last drawn. */
type VisitState = { visit: FileVisit; road: Street; pose: WalkPose; transit?: Transit; offset?: Vector3 | undefined };

function sameGate(a: Street, b: Street) {
  const { site: p } = a, { site: q } = b;
  return a.path === b.path && p?.x === q?.x && p?.y === q?.y && p?.z === q?.z && p?.side === q?.side && p?.lane === q?.lane;
}

const linePitch = 1.15 / 16;
function arrival(road: Street, { path, rank = 0 }: FileVisit): WalkPose {
  // Reserve the center of the apron for the player, as on civic visits. A caller takes the other side.
  return { path: road.path, distance: Math.max(0, road.length - rank * linePitch), side: (path === undefined ? -.84 : .84) / 16, facing: 1 };
}

export function stepResident(body: Group, stride: number) {
  for (const part of body.children) {
    if (part.name !== 'left-foot' && part.name !== 'right-foot') continue;
    const step = (part.name === 'left-foot' ? 1 : -1) * stride;
    part.position.z = .103 + .21 * step;
    part.position.y = .167 + .16 * Math.max(0, step);
  }
}

// This controller belongs to a single thread's rig. It survives camera and
// role changes. A redirected journey starts at its last drawn road position,
// and a first one at the spot in its yard where the thread was last drawn.
export function residentTravel() {
  let state: VisitState | undefined;
  return (visit: FileVisit, streets: ReadonlyMap<string, Street>, now: number, still: boolean, yard?: Vector3) => {
    const road = streets.get(visit.key);
    if (!road || (visit.path !== undefined && (!road.site || visitedEntry(road.site)?.path !== visit.path))) {
      state = undefined;
      return;
    }
    const before = state;
    const end = arrival(road, visit);
    const depart = (from: Street, pose: WalkPose, offset?: Vector3): Pick<VisitState, 'transit'> => {
      const step = walkCourse(pose, from === road ? [road] : [from, road],
        { to: road.path, arrival: { pose: end, route: road } });
      return step ? { transit: { step, start: now, from, ...(offset && { offset }) } } : {};
    };
    if (!before || before.visit.scope !== visit.scope || still) {
      state = { visit, road, pose: end };
      const home = before || still || !yard || visit.home === undefined ? undefined : streets.get(visit.home);
      if (home && yard) {
        const pose: WalkPose = { path: home.path, distance: home.length, side: 0, facing: 1 };
        Object.assign(state, depart(home, pose, yard.clone().sub(home.position(pose).at)));
      }
    } else if (!sameGate(before.road, road) || (before.visit.rank ?? 0) !== (visit.rank ?? 0)) {
      const inLine = sameGate(before.road, road);
      const from = before.pose.path === before.road.path ? before.road : before.transit?.from;
      const current = from && streets.get(from.path);
      state = { visit, road, pose: end };
      // Refuse old or ambiguous evidence. Never trace a line across a tile
      // that has streamed out or been reassigned to a different address.
      // A new place in the line at one door needs no newer evidence, and can come while the thread still walks there.
      if (current && sameGate(from, current) && (inLine || before.visit.at < visit.at))
        Object.assign(state, depart(current, before.pose, before.offset));
    } else {
      state = before;
      state.visit = visit;
    }
    const trip = state.transit;
    let stride = 0;
    let offset: Vector3 | undefined;
    if (trip) {
      const source = streets.get(trip.from.path);
      if (!source || !sameGate(trip.from, source)) {
        delete state.transit;
        state.pose = end;
      } else {
        const { pose, done, at, lift } = trip.step(now - trip.start);
        state.pose = pose;
        if (done) delete state.transit;
        else if (lift <= 1) stride = Math.sin(at * 170);
        // Step from the yard onto the road over the first two units of the walk.
        offset = trip.offset?.clone().multiplyScalar(1 - MathUtils.smoothstep(at * 16, 0, 2));
      }
    }
    state.offset = offset;
    const pose = state.pose;
    const { at, facing } = (streets.get(pose.path) ?? road).position(pose);
    if (offset) at.add(offset);
    const walking = !!state.transit;
    // Turn toward the walker at the door on either side, so the work beside the body stays in view.
    const angle = walking || !road.site ? facing + (pose.facing < 0 ? Math.PI : 0) : road.site.side > 0 ? 2.1 : -.1;
    return { at, angle, stride, walking };
  };
}
