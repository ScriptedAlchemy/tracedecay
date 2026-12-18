import type { Group } from 'three';
import type { RepositorySurvey } from '../model.ts';
import { districtRoute, matchesCheckout, type DistrictSite } from './coastalDistrict.ts';
import type { Resident } from './residents.ts';
import { observedDestination, walkCourse } from './threadTravel.ts';
import type { WalkPose } from './walkRoad.ts';
import { validPath } from './worldmap.ts';

type Street = ReturnType<typeof districtRoute>;
export type FileVisit = {
  key: string;
  path: string;
  scope: string;
  at: number;
  reason: string;
};
export type ResidentPost = { row: Resident; visit: FileVisit };

// A file visit proves only the last observed location. It says nothing about
// the declaration being executed or the route the agent took to get there.
export function residentPosts(people: readonly Resident[], sites: readonly DistrictSite[],
  survey: RepositorySurvey | undefined, project: string): ResidentPost[] {
  if (!survey || survey.source) return [];
  const scope = JSON.stringify([project, survey.checkoutId, survey.branch, survey.head]);
  const gates = new Map<string, string | undefined>();
  for (const { key, entry } of sites) {
    if (!entry || entry.folder || !validPath(entry.path)) continue;
    gates.set(entry.path, gates.has(entry.path) ? undefined : key);
  }
  const posts: ResidentPost[] = [];
  for (const row of people) {
    const { actor } = row;
    if (row.recorded || !actor.threadId || actor.retained || !matchesCheckout(survey, actor.checkout)) continue;
    const latest = observedDestination(row);
    if (!latest) continue;
    const key = gates.get(latest.path);
    if (!key || actor.files?.some(f => f.revision && f.checkoutId === survey.checkoutId &&
      f.status === 'completed' && Date.parse(f.at) === latest.at && f.revision !== survey.head)) continue;
    posts.push({ row, visit: { ...latest, scope, key } });
  }
  return posts;
}

type Step = NonNullable<ReturnType<typeof walkCourse>>;
type Transit = { start: number; step: Step; from: Street };
type VisitState = { visit: FileVisit; road: Street; pose: WalkPose; transit?: Transit };

function sameGate(a: Street, b: Street) {
  return a.path === b.path && a.site.x === b.site.x && a.site.y === b.site.y &&
    a.site.z === b.site.z && a.site.side === b.site.side && a.site.lane === b.site.lane;
}

function arrival(road: Street): WalkPose {
  // Reserve the center of the apron for the player, as on civic visits.
  return { path: road.path, distance: road.length, side: .84 / 16, facing: 1 };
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
// role changes. A redirected journey starts at its last drawn road position.
export function residentTravel() {
  let state: VisitState | undefined;
  return (visit: FileVisit, streets: ReadonlyMap<string, Street>, now: number, still: boolean) => {
    const road = streets.get(visit.key);
    if (!road || road.site.entry?.path !== visit.path) {
      state = undefined;
      return;
    }
    const before = state;
    if (!before || before.visit.scope !== visit.scope || still) {
      state = { visit, road, pose: arrival(road) };
    } else if (!sameGate(before.road, road)) {
      const end = arrival(road);
      const from = before.pose.path === before.road.path ? before.road : before.transit?.from;
      const current = from && streets.get(from.path);
      // Refuse old or ambiguous evidence. Never trace a line across a tile
      // that has streamed out or been reassigned to a different address.
      const step = current && from && sameGate(from, current) && before.visit.at < visit.at &&
        walkCourse(before.pose, current === road ? [road] : [current, road],
          { to: road.path, arrival: { pose: end, route: road } });
      state = { visit, road, pose: end };
      if (current && step) state.transit = { step, start: now, from: current };
    } else {
      state = before;
      state.visit = visit;
    }
    const trip = state.transit;
    let stride = 0;
    if (trip) {
      const source = streets.get(trip.from.path);
      if (!source || !sameGate(trip.from, source)) {
        delete state.transit;
        state.pose = arrival(road);
      } else {
        const { pose, done, at, lift } = trip.step(now - trip.start);
        state.pose = pose;
        if (done) delete state.transit;
        else if (lift <= 1) stride = Math.sin(at * 170);
      }
    }
    const pose = state.pose;
    const { at, facing } = (streets.get(pose.path) ?? road).position(pose);
    const walking = !!state.transit;
    const angle = walking ? facing + (pose.facing < 0 ? Math.PI : 0) : road.site.side > 0 ? 2.1 : -.9;
    return { at, angle, stride, walking };
  };
}
