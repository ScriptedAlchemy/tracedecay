import type { PublicCoast } from './coastalScene.ts';
import type { WebGLRenderer } from 'three';
import type { StreetKit } from './streetKit.ts';
import { closeGraphics, type WorldGraphics } from './worldGraphics.ts';
import type { FileGate, ProjectWork, RepositorySurvey, VillageViewpoint } from '../model.ts';
import type { Look } from './springRoutes.ts';
import type { WalkPose as FootPosition } from './walking.ts';
import type { Resident } from './residents.ts';
import { restorePose, type WalkPose, type Road } from './walkRoad.ts';
import { departingLane, streetFork, surveySize, type DistrictSite } from './coastalDistrict.ts';
import { validPath } from './worldmap.ts';
import { completed, observations } from './history.ts';
import { bandSpan, placeAt } from './worldPlan.ts';

export type RoomAddress = {
  path: string; checkoutId: string; head: string | null; digest: string; definition: string;
};
type Position = { pose: WalkPose; lane?: DistrictSite };
/** What the walker was doing when a surface closed. It names no project, file or door. */
export type Stride = {
  look?: Look | undefined;
  free?: FootPosition | undefined;
  /** Movement keys still held down. */
  keys?: readonly string[];
  /** The map view, when the walker was not on foot. */
  overview?: VillageViewpoint;
};
/** `seed` keeps every building's trim. */
export type Stance = Position & Stride & { seed?: number };
// A page may retain its public coast alongside the cleared renderer and street kit.
export function crossing() {
  let held: WorldGraphics | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function release() {
    clearTimeout(timer);
    const expired = held;
    held = undefined;
    if (expired) closeGraphics(expired);
  }
  return {
    park(renderer: WebGLRenderer, kit: StreetKit, coast?: PublicCoast) {
      release();
      renderer.renderLists.dispose();
      held = { renderer, kit, coast };
      timer = setTimeout(release, 20000);
    },
    get canvas() { return held?.renderer.domElement; },
    get stance(): Stance | undefined { return held?.coast?.origin; },
    take(canvas: HTMLCanvasElement) {
      if (!held || held.renderer.domElement !== canvas || held.renderer.getContext().isContextLost()) return;
      clearTimeout(timer);
      const transfer = held;
      held = undefined;
      return transfer;
    },
    release,
  };
}
type Crossing = ReturnType<typeof crossing>;

const crossings = new WeakMap<object, Crossing>();
/** The crossing that a host identity names. Such an identity keys a cleared renderer, never data. */
export function crossingFor(identity: object) {
  let named = crossings.get(identity);
  if (!named) crossings.set(identity, named = crossing());
  return named;
}

/**
 * One mount's way onto a crossing. The host can name the shared crossing after the first render,
 * so the mounted scene holds this and never the crossing itself.
 */
export function passage(berth = crossing()) {
  let shared = false;
  return {
    use(next: Crossing) { berth = next; },
    /** From here on the host's panels and pages hand over one scene. */
    share(next: Crossing) { berth = next; shared = true; },
    get shared() { return shared; },
    get canvas() { return berth.canvas; },
    get stance() { return shared ? berth.stance : undefined; },
    park: (...graphics: Parameters<Crossing['park']>) => berth.park(...graphics),
    take: (canvas: HTMLCanvasElement) => berth.take(canvas),
    release: () => berth.release(),
  };
}
export type Passage = Pick<ReturnType<typeof passage>, 'canvas' | 'park' | 'take' | 'release'> &
  Partial<Pick<ReturnType<typeof passage>, 'shared' | 'stance'>>;

export type Journey = {
  bridge?: Passage;
  switched: boolean;
  /** The user took this thread in hand while the world was already mounted. */
  handed?: boolean;
  projectChanged: boolean;
  origin?: Position;
  room?: RoomAddress;
  remember(position: Position): void;
  place(room: RoomAddress | undefined): void;
};

// Scope lifetimes remain independent. Only an anonymous point on the road
// and previously chosen addresses survive, never a reader, scene or actor.
type Session = {
  environment: string; project: string; panel: string; position?: Position;
  rooms: Map<string, RoomAddress>; bridge: Crossing;
};
const visits = new WeakMap<object, Session>();

/** `handed` says that a mounted world takes this thread, which begins a journey even where no thread was in hand before. */
export function beginVisit(token: object, environment: string, project: string, panel: string, bridge = passage(), handed = false) {
  const old = visits.get(token);
  const from = old?.environment === environment ? old : undefined;
  const session: Session = { environment, project, panel, bridge: from?.bridge ?? crossing(), rooms: from?.rooms ?? new Map(),
    ...(from?.position && { position: from.position }) };
  if (!bridge.shared) bridge.use(session.bridge);
  const room = session.rooms.get(panel);
  const journey: Journey = {
    bridge,
    switched: handed || (!!from && from.panel !== panel),
    handed,
    projectChanged: !!from && from.project !== project,
    ...(from?.position && { origin: from.position }),
    ...(room && { room }),
    remember(position) { session.position = position; },
    place(address) {
      if (visits.get(token) !== session) return;
      session.rooms.delete(panel);
      if (address) session.rooms.set(panel, address);
      if (session.rooms.size > 32) session.rooms.delete(session.rooms.keys().next().value!);
    },
  };
  return { journey, activate: () => { visits.set(token, session); } };
}

// Keep enough geography to walk back along a street that has just gone
// out of scope. Its old name, file, project and plot are no longer needed.
export function roadPosition(pose: WalkPose, site?: DistrictSite): Position {
  if (!site) return { pose: { ...pose } };
  const lane = departingLane(site);
  return { pose: { ...pose, path: lane.key }, lane };
}

type LocationResident = Pick<Resident, 'actor' | 'active' | 'home'>;
type Observation = { at: number; reason: string; path: string | null | undefined; revision?: string };

function locationEvidence(resident: LocationResident) {
  const actor = resident.actor;
  if (!actor.checkout) return;
  const checkoutId = actor.checkout.id;
  // A call still running at a file outranks finished work, even when older history has holes.
  const running: Observation[] = resident.active.flatMap(({ kind, target }) =>
    target?.checkoutId === checkoutId && Number.isFinite(Date.parse(target.at)) ? [{
      at: Date.parse(target.at), reason: kind === 'file_change' ? 'Editing now' : 'Reading now', path: target.path,
    }] : []);
  if (actor.historyIncomplete) return { running, finished: [] };
  const edits: Observation[] = observations(actor).filter(file => completed(file) && file.checkoutId === checkoutId)
    .map(file => ({
      at: Date.parse(file.at), reason: 'Last edit',
      path: file.action === 'delete' ? null : resident.home?.resolved?.has(file)
        ? resident.home.resolved.get(file) : file.path,
      ...(file.revision !== undefined && { revision: file.revision }),
    }));
  const reads: Observation[] = (actor.tools ?? []).flatMap(tool => {
    // A search names a place only when every match is in one file.
    const access = tool.fileAccess;
    if (tool.status !== 'completed' || tool.checkoutId !== checkoutId || !access ||
      (access.kind === 'search' && access.paths.length !== 1) || (tool.exitCode !== undefined && tool.exitCode !== 0) || !Number.isFinite(Date.parse(tool.at))) return [];
    return [{ at: Date.parse(tool.at), reason: access.kind === 'read' ? 'Last read' : 'Last search match',
      path: access.paths.length === 1 ? access.paths[0] : null }];
  });
  return { running, finished: [...edits, ...reads] };
}

function destination(events: readonly Observation[], head?: string | null) {
  const latest = events[0];
  if (!latest) return;
  const tied = events.filter(event => event.at === latest.at);
  if (!latest.path || !validPath(latest.path) || tied.some(event => event.path !== latest.path))
    return { at: latest.at, path: null, reason: 'Work location is missing or ambiguous' };
  if (head !== undefined && tied.some(event => event.revision !== undefined && event.revision !== head))
    return { at: latest.at, path: null, reason: 'Work was observed at a different revision' };
  return { at: latest.at, path: latest.path, reason: latest.reason };
}

export function observedDestination(resident: LocationResident, head?: string | null) {
  const evidence = locationEvidence(resident);
  if (!evidence) return;
  return destination((evidence.running.length ? evidence.running : evidence.finished).sort((a, b) => b.at - a.at), head);
}

/** The current door and one distinct departure door to verify together, even across directories. */
export function recentDestinationPaths(resident: LocationResident) {
  const evidence = locationEvidence(resident);
  if (!evidence) return [];
  const finished = evidence.finished.sort((a, b) => b.at - a.at);
  const current = destination(evidence.running.length ? evidence.running.sort((a, b) => b.at - a.at) : finished);
  if (!current?.path) return [];
  const priorAt = finished.find(event => event.at <= current.at && event.path !== current.path)?.at;
  const prior = priorAt === undefined ? undefined : destination(finished.filter(event => event.at === priorAt));
  return prior?.path ? [current.path, prior.path] : [current.path];
}

// A path must identify one gate regardless of survey or road order.
function uniquePathIndex(rows: readonly { path: string }[], path: string) {
  let index = -1;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i]!.path !== path) continue;
    if (index !== -1) return -1;
    index = i;
  }
  return index;
}

export function surveyAuthority(value: RepositorySurvey) {
  return JSON.stringify([value.checkoutId, value.branch, value.head, value.source,
    ...(value.source === 'indexed' ? [value.projectId, value.generation] : [])]);
}

export async function locateStreet(
  path: string, root: RepositorySurvey, read: NonNullable<ProjectWork['readMap']>, signal: AbortSignal,
) {
  if (path.length > 360 || !validPath(path)) return;
  const directory = path.slice(0, Math.max(0, path.lastIndexOf('/')));
  const page = await read({ directory, locate: path, branches: false, offset: 0 }, signal);
  signal.throwIfAborted();
  if (surveyAuthority(page) !== surveyAuthority(root)) return;
  const index = uniquePathIndex(page.entries, path);
  const entry = page.entries[index];
  // A nested repository has a gate on this street, so it is found like a file.
  if (!entry || entry.folder && !entry.repository) return;
  const ordinal = entry.ordinal;
  if (ordinal === undefined || !Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal >= page.total ||
      ordinal % surveySize !== index) return;
  const offset = ordinal - index;
  if (!Number.isSafeInteger(page.total) || page.entries.length !== Math.min(surveySize, page.total - offset)) return;
  if (page.largest.some(item => item.path === path && (item.folder !== entry.folder || item.ordinal !== ordinal || item.parcel !== entry.parcel))) return;
  return { page, query: { directory, offset, branches: false } };
}

export type Course = { via?: string; to: string; arrival?: 'square' | Pick<FileGate, 'pose' | 'route' | 'look'> };
type Leg = { path: string; from: number; to: number; start: number; end: number };
export type Street = Road & { site?: DistrictSite; ground?: (distance: number) => { x: number; z: number } };

// From the avenue, visit both sides of each pair before continuing inland.
// The last door of a lane leads along the avenue to the next lane, so the
// movement keys alone reach every street. A departing shell can occupy the
// same footprint without becoming a second destination.
export function streetDoors(roads: readonly Street[]) {
  const seen = new Set<string>(), ambiguous = new Set<string>();
  const ordered: DistrictSite[] = [];
  for (const { path, site } of roads) {
    if (seen.has(path)) ambiguous.add(path);
    seen.add(path);
    // The street in front of a glimpsed gate is still loading. Walking on must not skip it.
    if (site && site.key === path && !site.facade && !site.gateway?.glimpse && path !== 'departure') ordered.push(site);
  }
  // Each avenue of a band is walked to its last lane before the next begins.
  const order = new Map(ordered.map(site => {
    const { index, column } = placeAt(site.x, site.lane);
    return [site, [Math.floor(index / bandSpan), column, index] as const];
  }));
  ordered.sort((a, b) => {
    const p = order.get(a)!, q = order.get(b)!;
    return p[0] - q[0] || p[1] - q[1] || p[2] - q[2] || b.x - a.x || a.side - b.side;
  });
  for (const [i, site] of ordered.entries()) {
    const other = ordered[i + 1];
    if (other?.lane === site.lane && other.x === site.x && other.side === site.side) {
      ambiguous.add(site.key);
      ambiguous.add(other.key);
    }
  }
  const doors = new Map<string, { previous?: string; next?: string }>();
  let last: DistrictSite | undefined;
  for (const site of ordered) {
    if (ambiguous.has(site.key)) continue;
    if (last) {
      doors.get(last.key)!.next = site.key;
      doors.set(site.key, { previous: last.key });
    } else doors.set(site.key, {});
    last = site;
  }
  return doors;
}

// Follow the same curves, branch junctions and grades as the arrow keys.
// Reaching a registered project gate is a waypoint, never a second host visit.
/** Fastest unexpressed walking pace, in world units per millisecond. */
export const walkPeak = .03;

export function walkCourse(here: WalkPose, roads: Street[], course: Course) {
  const legs: Leg[] = [];
  let road = roads[uniquePathIndex(roads, here.path)];
  const civicStart = !road?.site;
  let distance = here.distance, total = 0;
  function leg(path: string, to: number) {
    const start = total;
    total += Math.abs(distance - to);
    if (total > start) legs.push({ path, from: distance, to, start, end: total });
    distance = to;
  }
  const target = roads[uniquePathIndex(roads, course.to)];
  if (!target) return;
  const arrival = course.arrival;
  if (arrival && arrival !== 'square' && (arrival.pose.path !== target.path || arrival.route.path !== target.path)) return;
  const end: WalkPose = arrival && arrival !== 'square' ? restorePose(arrival.pose, arrival.route, target)
    : { path: target.path, distance: arrival === 'square' ? 0 : target.length, facing: 1, side: 0 };
  for (const path of [course.via, course.to]) {
    if (!path) continue;
    const next = roads[uniquePathIndex(roads, path)];
    if (!road || !next) return;
    if (next !== road) {
      const fork = road.site && next.site ? streetFork(road.site, next.site) : 0;
      leg(road.path, Math.min(distance, fork));
    }
    road = next;
    leg(next.path, next === target ? end.distance : next.length);
  }
  if (!road) return;
  // Keep short visits readable and long journeys bounded, even with many
  // projects. A smoothstep peaks at 1.5x its mean pace; a walk that would
  // exceed the walking pace within the time bound compresses its middle.
  const paced = total * 16 * 1.5 / walkPeak;
  const express = paced > 10500;
  const duration = express ? 10500
    : Math.max(paced, Math.min(10500, 1150 + Math.sqrt(total) * 1750 + (course.via ? 1100 : 0)));
  // A repository can occupy thousands of terraces. Move the first and last
  // few metres at the same pace on every long trip. Only compress distance
  // while fully over the road, never at either doorstep or during a key step.
  function ease(t: number) {
    return t * t * (3 - 2 * t);
  }
  return (elapsed: number) => {
    const t = Math.min(1, Math.max(0, elapsed / duration));
    const edge = Math.min(t, 1 - t);
    const middle = Math.max(0, Math.min(1, (t - .25) * 2));
    const at = express ? 4 * ease(t) + (total - 4) * ease(ease(middle)) : total * ease(t);
    const leg = legs.find(step => step.end > at);
    if (!leg) return { pose: end, lift: 0, at: total, done: true, express: false };
    const facing = leg.to > leg.from ? 1 : -1;
    // Leave one side and take the other near the ends. A few steps along one doorstep have no middle to walk in.
    const side = total < .1 ? here.side + (end.side - here.side) * at / total
      : here.side * Math.max(0, 1 - at * 10) + end.side * Math.max(0, 1 - (total - at) * 10);
    const pose: WalkPose = { path: leg.path, distance: leg.from + facing * (at - leg.start), facing, side };
    // At a civic door the canopy overhangs the first turn. Limit the
    // departure and arrival lift by actual distance along the path, not
    // just elapsed time. One road unit is sixteen world units.
    const clearance = Math.min(1, civicStart ? at : 1, target.site ? 1 : total - at);
    const lift = express ? 2 * ease(Math.min(clearance, Math.max(0, (edge - .05) * 5)))
      : ease(Math.min(1, edge * 4)) * (course.via ? 1 : .78);
    return { pose, at, done: false, lift, express };
  };
}
