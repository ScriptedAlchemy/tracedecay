import { useCallback, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { actorLabel, type Checkout, type FileGate, type ProjectWork, type RepositoryEntry, type RepositorySurvey, type SquadViewProps, type TravelPlace } from '../model.ts';
import { nameParts } from './fileName.ts';
import { useScopedRef, useScopedState } from '../scopedState.ts';
import { locateStreet, roadPosition, type Passage, type Stance, type Stride } from './threadTravel.ts';
import { landingResidents, tipKind, worktreeDoor, worktreeLanding } from './checkoutLandings.ts';
import { useCheckoutLandings } from './useCheckoutLandings.tsx';
import { WorktreeLanding } from './WorktreeLanding.tsx';
import { harborNotice, type HarborList } from './openPullRequests.ts';
import { tipLabel } from './wear.ts';
import { useRegionWalk } from './RegionWalk.tsx';
import { landNeeded, pageRows } from './neighborhood.ts';
import { bandLanes, gateLot, homeParcel, landWidth } from './worldPlan.ts';
import { useThreadTravel } from './useThreadTravel.ts';
import { CandidateReview, ReviewToggle } from './CandidateReview.tsx';
import { FolderScale } from './FolderScale.tsx';
import { buildingDescription } from './buildingProfile.ts';
import { useWorldMap } from './useWorldMap.ts';
import { graphCoverage, roadNames } from './worldmap.ts';
import type { Loading } from './interiors.ts';
import type { InteriorView } from './program.ts';
import { Symbols, type SymbolTrip } from './Symbols.tsx';
import { SourceDirectory, type SourceVisit } from './SourceDirectory.tsx';
import { CivicDoor } from './CivicInterior.tsx';
import { CivicLabels } from './CivicLabels.tsx';
import { civicBuilding, civicPlan, type CivicAction, type CivicSource } from './civicInterior.ts';
import { GuidedWalk, type WalkBookmark } from './Walk.tsx';
import type { coastalScene, PublicCoast, raiseCoast } from './coastalScene.ts';
import { addresses, coastalRoute, type Address } from './coastalRoutes.ts';
import { RegionAgents, RunningWork, useRegionLife } from './RegionLife.tsx';
import { useResidentPosts } from './useResidentPosts.ts';
import { unlinkedWork } from './work.ts';
import { doorstepFile, homeGates, streetResidents } from './coast.ts';
import { harborFleet, type Vessel } from './harbor.ts';
import type { Resident } from './residents.ts';
import type { WalkCharacter } from './walkPeople.ts';
import type { Look } from './springRoutes.ts';
import type { WalkPose } from './walkRoad.ts';
import type { mountWorld, Tag } from './world.ts';
import type { Plot, useSurvey } from './useSurvey.ts';
import './Walk.css';
import { districtPlaces, districtRoute, fileAddress, focusedGraphSample, matchesCheckout, standsOn, streetFork, surveySize, type DistrictSite } from './coastalDistrict.ts';

export type CoastalSurvey = Pick<ReturnType<typeof useSurvey>,
  'query' | 'value' | 'projectCheckout' | 'go' | 'busy' | 'error' | 'refresh'> &
  Partial<Pick<ReturnType<typeof useSurvey>, 'nearby'>>;

export type CoastalOuting = {
  previousCheckout?: { scope: string; actorId: string; checkout: Pick<Checkout, 'id' | 'branch'> };
  file?: string | undefined;
  follow?: string | undefined;
  thread?: string;
  followDigest?: string | undefined;
};
type DistrictLocation = { directory: string; offset: number };
type Location = DistrictLocation & { bookmark: WalkBookmark; lane?: DistrictSite };
type FolderGate = {
  revision: string;
  path: string;
  parcel?: number;
  arrival?: Pick<FileGate, 'pose' | 'route' | 'look'>;
};

function streetRevision(value: RepositorySurvey) {
  return JSON.stringify([value.checkoutId, value.branch, value.head, value.source,
    ...(value.source === 'indexed' ? [value.projectId] : [])]);
}

function restoredTrail(parents: DistrictLocation[], page: RepositorySurvey, directory: string) {
  const revision = streetRevision(page);
  return parents.map((parent, index) => ({
    ...parent, gate: { revision, path: parents[index + 1]?.directory ?? directory },
  }));
}

const noEntries: readonly RepositoryEntry[] = [];
const noTraffic: readonly Resident[] = [];

const signs: Record<Address, string> = {
  hall: 'Guild hall · High steps', workshop: 'Workshop · Market square',
  observatory: 'Observatory · Stone bridge', glasshouse: 'Glasshouse · Canal bank',
  dock: 'Loading dock · South quay', falls: 'Waterfall · East quay', forge: 'Forge · Upper steps', mill: 'Mill · Upper steps',
  pier: 'Wharf · Harbor steps', library: 'Library · West lane', cottage: 'Cottage · Stone bridge',
};

type World = ReturnType<typeof mountWorld>;
type Scene = ReturnType<typeof coastalScene>;
const civicRoads = addresses.map(coastalRoute);

/** Resume on the same stretch of road. Its plot is known only by where it lies. */
function onward({ pose, lane, look, free }: Stance): Pick<Location, 'bookmark' | 'lane'> {
  const road = lane ? districtRoute(lane) : civicRoads.find(road => road.path === pose.path);
  return { ...(lane && { lane }), bookmark: { pose, ...(look && { look }), ...(free && { free }),
    ...(road && { route: { path: road.path, near: road.near, far: road.far, length: road.length } }) } };
}

function streetGraphics(ready: (available: boolean) => void, continuous: boolean,
  leaving: () => { keepCoast: boolean; stride?: Stride | undefined }) {
  let scene: Scene | undefined;
  let surface: ReturnType<World['streets']> | undefined;
  let interior: InteriorView | undefined;
  let feedback: ((value: Loading) => void) | undefined;
  let ripple: ReturnType<typeof setTimeout> | undefined;
  let dock: (() => void) | undefined;
  let last: Parameters<Scene['position']> | undefined;
  let occupants: Parameters<Scene['cast']>[0] = [];
  let vessels: readonly Vessel[] = [];
  let district: Parameters<Scene['updateDistrict']> | undefined;
  function position() {
    if (!last || !scene) return;
    surface?.wake();
    return scene.position(...last);
  }
  return {
    updateDistrict(...next: Parameters<Scene['updateDistrict']>) {
      district = next;
      scene?.updateDistrict(...next);
    },
    mount(world: World, createScene: typeof coastalScene, raised?: PublicCoast) {
      if (!district) return raised?.dispose();
      surface = world.streets(() => {
        if (!scene || !last) return;
        if (scene.resized()) scene.position(...last);
        clearTimeout(ripple);
        if (scene.render()) surface?.wake();
        else if (dock) {
          dock();
          dock = undefined;
        }
        // Limit ambient water frames. The world owns visibility and GPU pacing.
        if (scene.flowing) ripple = setTimeout(() => surface?.wake(), 85);
      });
      // An asynchronously completed room can change the camera without a step.
      scene = createScene(surface, district[2], position, ready, raised);
      scene.updateDistrict(...district);
      scene.moor(vessels);
      scene.cast(occupants);
      position();
      if (interior) {
        scene.room(interior, feedback);
        position();
      }
    },
    room(view?: InteriorView, status?: (value: Loading) => void) {
      interior = view;
      feedback = status;
      scene?.room(view, status);
      position();
    },
    pickDefinition(x: number, y: number) {
      return scene?.pickDefinition(x, y);
    },
    pickStation(x: number, y: number) {
      return scene?.pickStation(x, y);
    },
    pickCivic(x: number, y: number) {
      return scene?.pickCivic(x, y);
    },
    sail(id: string, onArrival: () => void) {
      if (!scene?.sail(id, performance.now())) return false;
      dock = onArrival;
      surface?.wake();
      return true;
    },
    explore(...args: Parameters<Scene['explore']>) {
      return scene?.explore(...args);
    },
    step(pose: WalkPose, phase: number, look: Look | undefined, overview: boolean, free?: WalkBookmark['free']) {
      last = free ? [pose, phase, look, overview, false, free] : [pose, phase, look, overview];
      return position();
    },
    cast(people: readonly WalkCharacter[], boats: readonly Vessel[] = []) {
      occupants = people;
      vessels = boats;
      const changed = scene?.moor(boats);
      if (scene?.cast(people) || changed) position();
    },
    /** A slow renderer keeps its last frame for a while. Take away one that shows a withdrawn project. */
    clear() { surface?.clearSoftwareFrame(); },
    release() {
      clearTimeout(ripple);
      const { keepCoast, stride } = leaving();
      const neutral = !!(continuous && last && scene?.depart?.(last[0], stride));
      const coast = scene?.close(keepCoast && neutral);
      scene = undefined;
      surface?.release(neutral, coast);
      surface = undefined;
    },
  };
}

/** The plate cuts the start of a long name and never its ending. */
function shortName(label: string) {
  const [start, ending] = nameParts(label.split('/').at(-1)!);
  return <><span>{start}</span>{ending && <span className="td-town-gate-ending">{ending}</span>}</>;
}

export default function CoastalWalk({ world, bridge, stance, outing, returnGate, overview, mapTags, resume, pullRequestVisit, replay,
  people, actorsAvailable, partialRoster, ownerId, travellerId, exit, visit, inspect, selectedId, arrive,
  agentsControl, requests, visitBoat, discriminators, openPullRequests, survey, projectWork, projectTravel, scope: owned, unavailable }: {
  world: World | null;
  bridge?: Passage | undefined;
  /** Where the host's last surface left the walker. */
  stance?: Stance | undefined;
  unavailable: () => void;
  outing: CoastalOuting | null;
  agentsControl?: ReactNode;
  overview: boolean;
  mapTags: readonly Tag[];
  resume: () => void;
  pullRequestVisit: { readonly id: string } | null;
  replay: boolean;
  returnGate?: ProjectWork['returnGate'];
  people: readonly Resident[];
  actorsAvailable: boolean;
  partialRoster: boolean;
  ownerId: string | undefined;
  survey?: CoastalSurvey | undefined;
  projectTravel?: SquadViewProps['projectTravel'];
  projectWork: ProjectWork | undefined;
  scope: string;
  selectedId: string | null;
  arrive: (id: string) => void;
  travellerId?: string | undefined;
  exit: () => void;
  visit: (id: string) => void;
  inspect?: SquadViewProps['onInspectFile'];
  requests?: ((trigger: HTMLButtonElement, actorId?: string) => void) | undefined;
  visitBoat: (id: string) => void;
  openPullRequests: HarborList;
  discriminators: ReadonlyMap<string, string>;
}) {
  const { owner, checkout, doors, neighbors } = useMemo(() => streetResidents(people, ownerId), [people, ownerId]);
  const journey = projectWork?.journey;
  // A linked worktree's streets take the place of the project's on the same land. Walking into one is a new
  // stay, so nothing read from the other checkout remains and the walker keeps standing at the landing.
  const worktree = projectWork?.worktree?.id;
  const scope = worktree === undefined ? owned : JSON.stringify([owned, worktree]);
  const held = useRef(new Map<string, Set<string | number>>());
  const underfoot = useRef<readonly DistrictSite[]>([]);
  const [arrival] = useState(() => projectWork?.pageBridge && returnGate && !stance ? world?.departure : undefined);
  const [location, setLocation] = useScopedState<Location>(scope, before => {
    const street = { directory: '', offset: 0 };
    if (before) {
      // The page moved to another project. The walker, the lens and a held key all go on.
      const { pose, look, free } = before.bookmark;
      if (!pose) return { ...street, bookmark: {} };
      const next = onward({ ...roadPosition(pose, underfoot.current.find(site => site.key === pose.path)), look, free });
      return { ...street, ...next, bookmark: { ...next.bookmark, ...((free || held.current.size) && { manual: true }) } };
    }
    if (stance) return { ...street, ...onward(stance) };
    const origin = journey?.switched ? journey.origin : arrival;
    return { ...street, bookmark: origin ? { pose: origin.pose } : {}, ...(origin?.lane && { lane: origin.lane }) };
  });
  const [{ departure, moved }] = useScopedState<{ departure: Stance | undefined; moved: boolean }>(scope, before => {
    const { bookmark: { pose }, lane } = location;
    return before ? { departure: pose && { pose, ...(lane && { lane }) }, moved: true } : { departure: arrival, moved: false };
  });
  // A host lists the next project's neighbors in a layout effect, after the first render that names it.
  // Settle in the update that follows, before anything is painted, so no building is torn down between them.
  const [landed, land] = useScopedState(scope, before => before === undefined);
  useLayoutEffect(() => land(true), [scope]);
  const holding = !landed || !!projectWork?.settling;
  const trail = useScopedRef<(DistrictLocation & { gate?: FolderGate })[]>(scope, () => []);
  const { directory, offset } = location;
  const expected = ownerId === undefined || projectWork?.selectedRepository !== undefined
    ? survey?.projectCheckout : checkout;
  const query = survey?.query;
  const surveyed = survey?.value;
  const previous = outing?.previousCheckout;
  const previousCheckout = projectWork?.selectedRepository === undefined && previous?.scope === scope
    ? previous.checkout : undefined;
  const matching = matchesCheckout(surveyed, expected) &&
    (!previousCheckout || matchesCheckout(surveyed, previousCheckout));
  const value = query?.directory === directory && query?.offset === offset && !query.branches &&
    !query.search && !query.filesOnly && matching ? surveyed : undefined;
  const entries = value?.entries ?? noEntries;
  const workspace = value?.source === 'workspace';
  const [withdrawn, withdraw] = useScopedState<typeof value>(scope, () => undefined);
  const rechecking = withdrawn && withdrawn === value;
  const readGraph = !outing || workspace || rechecking ? undefined : projectWork?.readGraph;
  const graphAddress = JSON.stringify([scope, directory, offset]);
  const graphPage = useMemo(() => Symbol(), [graphAddress, value, readGraph]);
  const [focus, setFocus] = useScopedState<{ page: symbol; path: string } | undefined>(scope, () => undefined);
  const focusedPath = focus?.page === graphPage ? focus.path : undefined;
  const housing = useMemo(() => homeGates(people, !replay && journey && owner ? [owner, ...neighbors] : people, discriminators),
    [replay, journey, owner, people, neighbors, discriminators]);
  const landings = useCheckoutLandings(owned, rechecking || survey?.error ? undefined : value, projectWork?.readMap, housing.homes);
  // The first census settles the estate. Homes on its shores may extend it later.
  const homeRows = useMemo(() => value ? Math.max(landNeeded({ directory, offset }, value, offset),
    ...[...housing.homes, ...landings.gates].map(({ slot }) => (homeParcel(slot).chunk + 1) * bandLanes)) : 0,
    [value, directory, offset, housing, landings.gates]);
  const reader = survey?.nearby?.reader;
  // A failed or foreign survey withdraws every street of this checkout, not just the focused one.
  const admitted = reader && !survey?.error && !(surveyed && !matching) ? reader : undefined;
  const streamed = useMemo(() => !!value && value.source !== 'indexed' && !!pageRows(value)?.size, [value]);
  const region = useRegionWalk(scope, projectTravel, admitted && { reader: admitted, readGraph, page: streamed ? value : undefined,
    pending: value ? undefined : { directory, offset } }, homeRows, holding);
  const sample = useMemo(() => value && focusedPath
    ? focusedGraphSample(value, offset, focusedPath, region.table, projectTravel?.currentId) : entries,
    [value, focusedPath, offset, entries, region.table, projectTravel?.currentId]);
  const { world: map, graph, graphPending, review } = useWorldMap(scope, graphAddress, value, sample,
    replay ? noTraffic : people, readGraph);
  useLayoutEffect(() => {
    if (value && streamed && admitted && !rechecking) region.adopt({ directory, offset }, value, map.profiles);
  }, [value, streamed, admitted, rechecking, map.profiles, region.adopt]);
  const projects = projectTravel?.visit && projectTravel.places;
  const sites = useMemo(() => {
    const linked = new Map<string, number>();
    for (const route of map.routes) {
      for (const path of [route.from, route.to]) linked.set(path, (linked.get(path) ?? 0) + 1);
    }
    const focused = districtPlaces(projects ?? [], value, offset, [...housing.homes, ...landings.gates], region.table,
      projectTravel?.currentId).map(site => {
      if (!site.entry) return site;
      const path = site.entry.path;
      const profile = map.profiles.get(path);
      return { ...site, ...(profile && { profile }), warning: review.plots.has(path), linkedPlots: linked.get(path) ?? 0 };
    });
    const doors = new Set(focused.map(site => site.key));
    return focused.concat(region.sites.filter(site => !doors.has(site.key)));
  }, [projects, projectTravel?.currentId, value, offset, housing, landings.gates, review.plots, map.routes, map.profiles, region.sites, region.table]);
  // File searches and following a thread are mutually exclusive. Leaving the
  // street for a camera overview keeps the current instruction and position.
  type Request = NonNullable<typeof outing> & {
    trip?: { address: SymbolTrip; scope: string; branch: string | null; reader: ProjectWork['readPlaces'] };
  };
  const [request, setRequest] = useScopedState<Request | null>(scope, () => outing);
  const trip = request?.trip;
  const obsolete = trip && (trip.scope !== scope || trip.reader !== projectWork?.readPlaces ||
    (value && (value.source || trip.branch !== value.branch || trip.address.checkoutId !== value.checkoutId ||
      trip.address.head !== value.head)));
  useLayoutEffect(() => {
    if (obsolete) setRequest(null);
  }, [obsolete]);
  const destination = request?.file;
  const following = request?.follow;
  // A walk that goes on from another surface is already where the player wants to be.
  const pendingGate = useScopedRef(scope, () => stance && !moved ? undefined : returnGate);
  const [missedGate, setMissedGate] = useScopedState(scope, () => false);
  const [missedFolder, setMissedFolder] = useScopedState(scope, () => false);
  type Crossing = { bookmark: WalkBookmark; revision: string; parent?: FolderGate; walking?: string };
  const crossing = useScopedRef<Crossing | undefined>(scope, () => undefined);
  const arriving = projectWork?.arriving;
  const authority = useRef({ reader, scope, arriving });
  useLayoutEffect(() => {
    const before = authority.current;
    authority.current = { reader, scope, arriving };
    // Another project has already reset every street, and a first roster only names the reader's checkout.
    if (before.reader === reader || before.scope !== scope || before.arriving) return;
    trail.current = [];
    if (crossing.current?.walking) region.cancel();
    crossing.current = undefined;
    setMissedFolder(false);
    setRequest(null);
    setLocation({ directory: '', offset: 0, bookmark: {} });
  }, [reader, scope, arriving]);
  useLayoutEffect(() => {
    if (overview || !pendingGate.current || !value || !reader || !region.settled) return;
    const { bookmark } = location;
    // Opening a project from its own land changes what its doors do, not where the walker stands.
    // At its gate, a saved file door is still worth walking back to. A kept page leaves everything else to the walker.
    const currentId = projectTravel?.currentId;
    const settled = !!departure?.lane && !!currentId && standsOn(region.table, currentId, departure.lane);
    const inside = settled && gateLot(region.table, currentId)?.lane !== departure.lane!.lane;
    const gate = inside ? undefined : pendingGate.current(value.checkoutId);
    if (!gate || bookmark.manual || (moved && region.course) || destination || following || directory || offset || value.source) {
      pendingGate.current = undefined;
      if (departure && !moved && !settled && !bookmark.manual && !destination && !following) region.go('hall', 'square');
      return;
    }
    function missed() {
      pendingGate.current = undefined;
      if (!bookmark.manual) {
        setMissedGate(true);
        if (departure && !moved && !settled) region.go('hall', 'square');
      }
    }
    const address = fileAddress(value.checkoutId, gate.path);
    if (gate.checkoutId !== value.checkoutId || gate.head !== value.head || gate.branch !== value.branch ||
        gate.pose.path !== address || gate.route.path !== address)
      return missed();
    const controller = new AbortController();
    const { signal } = controller;
    void locateStreet(gate.path, value, reader.read, signal).then(street => {
      if (signal.aborted || bookmark.manual) return;
      if (!street) return missed();
      pendingGate.current = undefined;
      trail.current = restoredTrail(street.parents, street.page, street.query.directory);
      survey?.nearby?.adopt(street.query, street.page);
      const arrival = { pose: gate.pose, route: gate.route, ...(gate.look && { look: gate.look }) };
      if (departure) {
        setLocation({ ...location, directory: street.query.directory, offset: street.query.offset });
        region.go(address, arrival);
      } else {
        setLocation({ directory: street.query.directory, offset: street.query.offset, bookmark: arrival });
      }
    }, () => { if (!signal.aborted) missed(); });
    return () => controller.abort();
  }, [reader, value, location, directory, offset, destination, following, overview, region.settled]);
  const follow = useThreadTravel({
    destination, following, thread: request?.thread, followDigest: request?.followDigest,
    suspended: overview, work: projectWork, neighbors, survey, value,
    // Retained rows can still be inspected, but cannot supply a new destination.
    people: actorsAvailable ? people : [], owner: actorsAvailable ? owner : undefined,
    travel: projectTravel, names: discriminators, homes: housing.doors,
    enter(page, next, parents) {
      trail.current = restoredTrail(parents, page, next.directory);
      survey?.nearby?.adopt(next, page);
      // Keep the current stretch of road when the new address lives on
      // another page. No prior path or label is needed to walk back out.
      const pose = location.bookmark.pose;
      const site = pose && sites.find(s => s.key === pose.path);
      const start = pose && site ? roadPosition(pose, site) : undefined;
      const lane = start?.lane ?? location.lane;
      setLocation({ directory: next.directory, offset: next.offset,
        bookmark: start ? { pose: start.pose } : location.bookmark, ...(lane && { lane }) });
    },
  });
  useLayoutEffect(() => {
    if (!outing) {
      setRequest(null);
      return;
    }
    if (outing === request) return;
    if (!outing.file && !outing.follow) {
      setRequest(null);
      return;
    }
    region.cancel();
    if (outing.file === destination && outing.follow === following && outing.thread === request?.thread &&
      outing.followDigest === request?.followDigest) follow?.resume();
    setRequest(outing);
  }, [outing]);
  const nodePaths = useMemo(() => new Map(graph?.nodes.map(node => [node.id, node.path])), [graph]);
  const [source, setSource] = useScopedState<SourceVisit | undefined>(scope, () => undefined);
  const readSource = workspace ? undefined : projectWork?.readSource;
  const inspectFile = readSource && value?.source === 'indexed' && !rechecking ? (path: string) => setSource({
    scope, survey: value, readSource, path, pinSymbol: projectWork?.pinSymbol,
    invalidate() {
      withdraw(value);
      survey?.refresh();
    },
  }) : undefined;
  const inspectPath = workspace ? undefined : readSource ? inspectFile : projectWork?.inspectPath;
  // Only the refusal message may survive a refresh, and only in the same checkout.
  const visiting = source && source.scope === scope && source.readSource === readSource &&
    (source.survey === value || (source.survey === withdrawn && source.survey.checkoutId === value?.checkoutId));
  useLayoutEffect(() => {
    if (source && !visiting) setSource(undefined);
    if (withdrawn && !rechecking && source?.survey !== withdrawn) withdraw(undefined);
  }, [source, visiting, withdrawn, rechecking]);
  const stops: Plot[] = addresses.map(key => ({
    key,
    label: key === 'hall' && projectTravel ? 'Guild hall · Projects'
      : value && key === 'hall' ? 'Guild hall · ' + (directory || 'Project root') : signs[key],
  }));
  for (const { key, label, entry } of sites) stops.push({ key, label, ...(entry && { entry }) });

  useLayoutEffect(() => {
    const pending = crossing.current;
    if (!pending) return;
    const { bookmark, parent, walking } = pending;
    if (bookmark !== location.bookmark || bookmark.manual || request ||
        (walking && (region.course?.to !== walking || region.course.arrival !== parent?.arrival))) {
      crossing.current = undefined;
      return;
    }
    if (overview || !region.settled || (!value && (!parent || (!survey?.error && !surveyed)))) return;
    function missed() {
      if (crossing.current !== pending || bookmark.manual) return;
      if (parent) {
        if (walking) region.cancel();
        setMissedFolder(true);
      }
      crossing.current = undefined;
    }
    if (!value || streetRevision(value) !== pending.revision ||
        (parent && (parent.revision !== pending.revision || survey?.error || rechecking))) return missed();
    if (!parent) {
      crossing.current = undefined;
      const target = sites.find(site => site.entry?.parcel !== undefined);
      if (target) region.go(target.key);
      return;
    }
    const key = fileAddress(value.checkoutId, parent.path);
    const targets = sites.filter(site => site.key === key);
    const target = targets[0]?.entry;
    // A file restored from source has no saved folder poses. Ask for the
    // containing page only when the parent isn't on the first street.
    if (!parent.arrival && !walking && !offset && reader && value.total > surveySize &&
        !value.entries.some(entry => entry.path === parent.path)) {
      const controller = new AbortController();
      const { signal } = controller;
      void locateStreet(parent.path, value, reader.read, signal, 'folder').then(street => {
        if (signal.aborted || crossing.current !== pending || bookmark.manual) return;
        if (!street || !street.query.offset || street.query.directory !== directory) return missed();
        survey?.nearby?.adopt(street.query, street.page);
        setLocation({ ...location, offset: street.query.offset });
      }, () => { if (!signal.aborted) missed(); });
      return () => controller.abort();
    }
    if (targets.length !== 1 || !target?.folder || target.path !== parent.path) return missed();
    if (target.parcel === undefined && !parent.arrival && !walking) {
      crossing.current = undefined;
      setLocation({ directory, offset, bookmark: {} });
      return;
    }
    if (!Number.isSafeInteger(target.parcel) || target.parcel === undefined || target.parcel < 0 ||
        (parent.parcel !== undefined && target.parcel !== parent.parcel)) return missed();
    if (walking) return;
    parent.parcel = target.parcel;
    pending.walking = key;
    region.go(key, parent.arrival);
  }, [value, surveyed, survey?.error, rechecking, location, request, overview, sites, region.course, region.settled, reader]);
  // The road underfoot survives a project change without its label. Rejoin the
  // same door once the new workspace's own survey admits one at that address.
  useLayoutEffect(() => {
    const { lane, bookmark } = location;
    const { pose, route } = bookmark;
    if (!lane || pose?.path !== lane.key || crossing.current || region.course || follow?.course) return;
    const door = sites.find(site => site.lane === lane.lane && site.x === lane.x && site.side === lane.side && site.y === lane.y);
    if (door) setLocation({ directory, offset, bookmark: { ...bookmark, pose: { ...pose, path: door.key },
      ...(route && { route: { ...route, path: door.key } }) } });
  }, [location, sites, region.course, follow?.course]);
  // Graph, source and evidence belong to one verified page. Move that focus to
  // the street where the player stops. No road, door or scene is replaced.
  function settle(key: string) {
    if (!value || crossing.current || value.entries.some(entry => fileAddress(value.checkoutId, entry.path) === key)) return;
    const street = region.homeStreets.find(street => street.sites.some(site => site.key === key));
    if (!street) return;
    const parts = street.directory ? street.directory.split('/') : [];
    trail.current = restoredTrail(parts.map((_, i) => ({ directory: parts.slice(0, i).join('/'), offset: 0 })),
      street.survey, street.directory);
    survey?.nearby?.adopt({ directory: street.directory, offset: street.offset, branches: false }, street.survey);
    setLocation({ ...location, directory: street.directory, offset: street.offset });
  }
  function travel(next: DistrictLocation, parent?: FolderGate) {
    setMissedGate(false);
    setMissedFolder(false);
    follow?.cancel();
    setRequest(null);
    region.cancel();
    const pose = location.bookmark.pose;
    const site = pose && sites.find(candidate => candidate.key === pose.path);
    const departing = parent ? pose?.path === 'hall' : site && value?.entries.some(entry => entry.parcel !== undefined);
    const start = pose && departing ? roadPosition(pose, site) : undefined;
    const bookmark = start ? { pose: start.pose } : {};
    crossing.current = start && value ? { bookmark, revision: streetRevision(value), ...(parent && { parent }) } : undefined;
    setLocation({ ...next, bookmark, ...(start?.lane && { lane: start.lane }) });
    if (query?.directory === next.directory && query.offset === next.offset) return;
    const address = { directory: next.directory, offset: next.offset, branches: false };
    // Going back up re-reads the parent, because its gate may have moved or gone.
    const loaded = !parent && region.homeStreets.find(street => street.directory === next.directory && street.offset === next.offset);
    if (loaded) survey?.nearby?.adopt(address, loaded.survey);
    else survey?.go(address);
  }
  function parentFolder(trigger: HTMLButtonElement) {
    const parent = directory ? trail.current.pop() : undefined;
    if (!parent) return;
    trigger.closest<HTMLElement>('.td-walk')?.focus({ preventScroll: true });
    const { gate, ...next } = parent;
    travel(next, gate);
  }
  function guide(from: string, to: string) {
    const start = sites.find(site => site.entry?.path === from);
    const end = sites.find(site => site.entry?.path === to);
    if (start && end) return { path: end.key, fork: streetFork(start, end) };
  }
  function visitPlot(plot: Plot) {
    const entry = plot.entry;
    if (!entry) return;
    if (entry.folder) {
      const { pose, route, look } = location.bookmark;
      const gate = value && entry.parcel !== undefined && pose?.path === plot.key && route?.path === plot.key
        ? { revision: streetRevision(value), path: entry.path, parcel: entry.parcel, arrival: { pose, route, ...(look && { look }) } }
        : undefined;
      trail.current.push({ directory, offset, ...(gate && { gate }) });
      travel({ directory: entry.path, offset: 0 });
    } else inspectPath?.(entry.path);
  }
  const operator = replay ? undefined : projectWork?.operator;
  const traveller = [owner, ...neighbors].find(r => r && r.actor.id === (operator?.actorId ?? travellerId));

  const file = !replay && owner ? doorstepFile(owner) : undefined;
  const team = file ? neighbors.filter(row => doorstepFile(row) === file) : [];
  const workshop = file?.split('/').at(-1) || 'Workshop';
  const hall = projectTravel?.title || checkout?.name || 'Bramblewick';
  // A district grows with distinct work in this checkout. Repeated observations
  // of one file do not build out the skyline or move the street addresses.
  const growth = useMemo(() => {
    const files = new Set<string>(), areas = new Set<string>();
    for (const row of replay ? people : [owner, ...neighbors]) {
      if (!row?.home) continue;
      for (const path of row.home.paths) files.add(path);
      for (const area of row.home.areas) areas.add(area);
    }
    return areas.size > 1 ? 3 : files.size > 1 ? 2 : files.size ? 1 : 0;
  }, [replay, people, owner, neighbors]);
  // A plate shows part of a long name. The one with focus also shows its whole path.
  const [namedKey, setNamed] = useScopedState<string | undefined>(scope, () => undefined);
  const [streetReady, setStreetReady] = useState<boolean>();
  const page = !!projectWork?.pageBridge;
  const continuous = !!journey?.bridge || page || !!bridge?.shared;
  const leaving = useRef<Parameters<typeof streetGraphics>[2]>(() => ({ keepCoast: page }));
  useLayoutEffect(() => {
    leaving.current = () => {
      const { look, free } = location.bookmark;
      return { keepCoast: page || !!bridge?.shared, ...(bridge?.shared && { stride: { look, free, keys: [...held.current.keys()],
        ...(overview && world && { overview: world.viewpoint() }) } }) };
    };
  });
  const graphics = useMemo(() => streetGraphics(setStreetReady, continuous, () => leaving.current()), [continuous]);
  // A project that this owner can no longer open must not stay in view until the next frame.
  const shown = useRef(projectTravel?.places);
  useLayoutEffect(() => {
    if (holding) return;
    const before = shown.current;
    const places = shown.current = projectTravel?.places;
    if (moved && before?.some(({ id }) => !places?.some(place => place.id === id))) graphics.clear();
  }, [holding, moved, projectTravel?.places]);
  const [underway, setSailing] = useScopedState<string | undefined>(scope, () => undefined);
  // Between two project lists the road underfoot is still the one last admitted.
  const mapped = holding ? underfoot.current : sites;
  const district = useMemo(() => location.lane ? [...mapped, location.lane] : mapped, [mapped, location.lane]);
  // Pin an inspection to the exact admitted reading. Stale routes cannot
  // light back up if a later census reuses the same pair of addresses.
  const [trace, setTrace] = useScopedState<{ graph: typeof graph; id: string; from: string } | undefined>(scope, () => undefined);
  const pipes = useMemo(() => {
    const link = trace && graph && trace.graph === graph && map.routes.find(r =>
      r.id === trace.id && r.origins?.includes(trace.from));
    return link ? [{ ...link, traceFrom: trace!.from }] : map.routes;
  }, [map.routes, graph, trace]);
  useLayoutEffect(() => {
    if (trace && pipes === map.routes) setTrace(undefined);
  }, [pipes, map.routes, trace]);
  useLayoutEffect(() => { if (!holding) underfoot.current = district; }, [holding, district]);
  const roads = useMemo(() => [...civicRoads, ...district.map(districtRoute)], [district]);
  const breadth = useMemo(() => landWidth(region.table), [region.table]);
  const start = useCallback(() => {
    if (!holding) graphics.updateDistrict(district, pipes, { workshop, hall, growth }, housing.doors, breadth);
    return roads;
  }, [holding, graphics, district, pipes, workshop, hall, growth, housing.doors, breadth, roads]);
  useLayoutEffect(() => {
    if (!world) return;
    let cancelled = false;
    let construction: ReturnType<typeof setTimeout> | undefined;
    let steps: ReturnType<typeof raiseCoast> | undefined;
    void import('./coastalScene.ts').then(({ coastalScene, raiseCoast }) => {
      if (cancelled) return;
      if (!world.raised) steps = raiseCoast(world.seed, world.software, world.wake);
      // Give the committed walk and browser input a task before constructing its coast.
      const build = () => {
        try {
          const step = steps?.next();
          if (step && !step.done) construction = setTimeout(build, 0);
          else graphics.mount(world, coastalScene, step?.value);
        } catch {
          unavailable();
        }
      };
      construction = setTimeout(build, 0);
    }, () => { if (!cancelled) unavailable(); });
    return () => {
      cancelled = true;
      clearTimeout(construction);
      steps?.return(undefined as never);
    };
  }, [graphics, world, unavailable]);
  const [choice, chooseBerth] = useScopedState<string | undefined>(scope, () => undefined);
  const visitOrigin = useScopedRef<string | undefined>(scope, () => undefined);
  const { manifest, boats } = harborFleet(replay ? [] : people, checkout, underway ?? choice,
    replay ? [] : openPullRequests.pullRequests);
  const selectedBoat = boats.find(boat => boat.id === choice);
  const boatButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (underway && !boats.some(boat => boat.id === underway)) setSailing(undefined);
    // A peer-only layer has no local berth, but Back can still reach the original boat.
    if (actorsAvailable && !partialRoster) {
      if (choice && !manifest.some(boat => boat.id === choice)) chooseBerth(undefined);
      if (visitOrigin.current && !manifest.some(boat => boat.id === visitOrigin.current)) visitOrigin.current = undefined;
    }
    if (!overview && visitOrigin.current) {
      visitOrigin.current = undefined;
      boatButton.current?.focus();
    }
  });
  useLayoutEffect(() => {
    if (pullRequestVisit) chooseBerth(pullRequestVisit.id);
  }, [pullRequestVisit]);
  const evidence = actorsAvailable && !replay && !rechecking && !survey?.error ? value : undefined;
  const localSites = useMemo(() => sites.filter(site => !site.region), [sites]);
  const posts = useResidentPosts(people, localSites, evidence, scope, housing.doors);
  const life = useRegionLife(projectTravel?.readRegionSquad, region, actorsAvailable && !replay);
  const everyone = useMemo(() => [...posts, ...life.posts], [posts, life.posts]);
  function residents({ key, entry }: Plot) {
    if (!actorsAvailable || replay || landings.tips.has(key)) return [];
    if (entry && !entry.folder) {
      const present = posts.filter(post => post.visit.key === key).map(post => post.row);
      if (follow?.target && follow.destination === key && present.includes(follow.target)) return [follow.target];
      return present;
    }
    if (follow?.target && follow.destination === key) return [follow.target];
    if (!entry) {
      const dedicated = sites.some(site => site.key === key && site.home);
      const home = people.find(row => housing.doors.get(row.actor.id) === key && (dedicated || !doorstepFile(row)));
      if (home) return [home];
    }
    if (key === 'hall' && (value || directory || projectTravel)) return [];
    if (!entry) return !value || key === 'workshop' ? doors.get(key as Address) ?? [] : [];
    return neighbors.filter(row => {
      const path = doorstepFile(row);
      return entry.folder ? path?.startsWith(entry.path + '/') : path === entry.path;
    });
  }
  function visitProject(id: string, trigger: HTMLElement) {
    // This control goes with its project. Focus, and any held key, belong to the walk.
    trigger.closest<HTMLElement>('.td-walk')?.focus({ preventScroll: true });
    projectTravel?.visit?.(id);
  }
  function crossWorktree(cross: () => void, trigger?: HTMLElement) {
    (trigger ?? document.activeElement)?.closest<HTMLElement>('.td-walk')?.focus({ preventScroll: true });
    follow?.cancel();
    cross();
  }
  function gate(key: string, row: Resident | undefined, guide: (path: string) => void) {
    if (key === 'pier' || key === 'dock') return harbor;
    const site = sites.find(site => site.key === key);
    const agents = (project: TravelPlace) => <RegionAgents life={life} project={project} door={key} walk={region.go}
      open={projectTravel?.visit} openSource={projectTravel?.openSource} openRequest={projectTravel?.openRequest}
      entry={site?.region?.entry} />;
    if (site?.region) {
      const landing = worktreeLanding(landings.tips, region.directories.get(key)?.survey);
      return region.gate(site, <>{agents(site.region.project)}
        {landing && <button type="button" onClick={() => region.go(landing)}>Walk back to worktree landing</button>}</>,
        life.posts.some(({ visit }) => visit.key === key && visit.path === undefined));
    }
    const tip = landings.tips.get(key);
    if (tip && landings.shown) {
      const observed = actorsAvailable && !replay ? landingResidents(tip, people) : [];
      const worktree = worktreeDoor(tip, region.directories);
      return <section className="td-coast-card" aria-label="Checkout landing">
        <strong>{tipKind(tip)} · {tip.name ?? 'Detached'}</strong>
        {tip.checkoutId && <small>{tip.worktree} · {tip.checkoutId}</small>}
        <small>{tipLabel(tip, landings.shown.observedAt, landings.shown.baseline)}</small>
        <small>Footpaths show walking access only. Git history, imports and execution need separate evidence.</small>
        {observed.map(({ actor }) => <button key={actor.id} type="button" onClick={() => visit(actor.id)}>
          Visit resident · {actorLabel(actor, discriminators)}
        </button>)}
        {tip.current && projectWork?.worktree && <button type="button" onClick={event => crossWorktree(projectWork.worktree!.leave, event.currentTarget)}>
          Return to the project’s checkout</button>}
        {!worktree && !tip.current && !tip.prunable && tip.checkoutId && projectWork?.findWorktree &&
          <WorktreeLanding key={tip.checkoutId} tip={tip} find={projectWork.findWorktree} enter={crossWorktree} />}
        {worktree && <button type="button" onClick={() => region.go(worktree.key)}>Walk into worktree · {worktree.project.label}</button>}
      </section>;
    }
    const project = site?.project;
    if (project && projectTravel?.visit) return (
      <section className="td-coast-card td-gate-card" aria-label="Project gate">
        <strong>{project.label}</strong>
        <small>{project.group} · {project.id}</small>
        {project.id !== projectTravel.currentId && projectTravel.readRegion &&
          <button type="button" onClick={() => { follow?.cancel(); void region.enter(project); }}>Walk into {project.label}</button>}
        {agents(project)}
        {region.notice && <small role="status">{region.notice}</small>}
        {project.id === projectTravel.currentId ? <small>Current project</small> :
          <button type="button" onClick={event => visitProject(project.id, event.currentTarget)}>{projectTravel.readRegion && !projectTravel.openSource ? 'Open workspace · ' : 'Visit '}{project.label}</button>}
      </section>
    );
    if (key === 'hall' && (projectTravel || value || directory)) return (
      <section className="td-coast-card" aria-label={projectTravel ? 'Project travel' : 'Current directory'}>
        <strong>{projectTravel?.title ?? (value ? directory || 'Project root' : 'Guild hall')}</strong>
        {projectTravel?.walkPicker?.((place, destination) => {
          follow?.cancel();
          setRequest(null);
          if (place.id !== projectTravel.currentId) return void region.enter(place);
          if (!destination) return region.go(JSON.stringify(['project', place.id]));
          const { gate, query, page, parents } = destination;
          trail.current = parents;
          survey?.nearby?.adopt(query, page);
          setLocation({ ...location, directory: query.directory, offset: query.offset });
          region.go(gate.pose.path, gate);
        }, value, location) ?? projectTravel?.picker}
        {projectTravel && directory && <small>{directory}</small>}
        {missedFolder && <small role="status">The previous folder gate could not be verified.</small>}
        {directory && <div><button type="button" onClick={event => parentFolder(event.currentTarget)}>Parent folder</button></div>}
      </section>
    );
    const plot = stops.find(stop => stop.key === key)?.entry;
    const connections = plot && graph && map.routes.filter(r => r.from === plot.path || r.to === plot.path);
    const unresolved = plot && map.unresolvedByPlot.get(plot.path);
    const showGraph = plot && !workspace && projectWork?.readGraph;
    const outsideSample = plot && !sample.some(entry => entry.path === plot.path);
    const restoreSample = plot && (plot.path === focusedPath ||
      outsideSample && entries.some(entry => entry.path === plot.path));
    if (!row && !showGraph && !plot?.folder) return;
    const atTarget = follow?.target && key === follow.destination;
    const path = atTarget ? follow.path : row && (posts.find(post => post.row === row && post.visit.key === key)?.visit.path ??
      doorstepFile(row));
    const name = row && actorLabel(row.actor, discriminators);
    return (
      <section className="td-coast-card" aria-label="Doorstep">
        {row && <>
          <strong>{path ?? name}</strong>
          <small>{[name, checkout?.branch, row.requests ? row.requests + ' pending' : ''].filter(Boolean).join(' · ')}</small>
          <RunningWork row={row} />
          <div>
            {path && selectedId === row.actor.id && inspect && <button type="button" onClick={() => inspect(row.actor, path, world?.viewpoint())}>Open source</button>}
            {!!row.requests && requests && <button type="button" onClick={event => requests(event.currentTarget, row.actor.id)}>Show requests</button>}
            <button type="button" onClick={() => visit(row.actor.id)}>Visit resident</button>
          </div>
        </>}
        {plot?.folder && <FolderScale entry={plot} partial={value?.partial ?? true} />}
        {site?.profile && <small>{buildingDescription(site.profile)}</small>}
        {plot && <CandidateReview review={review} path={plot.path} inspect={inspectPath} />}
        {showGraph && outsideSample
          ? <small>Outside this street’s graph sample.</small>
          : showGraph && (graphPending ? <small>Checking connections…</small>
          : graph?.coverage.noCode && map.state !== 'stale' ? <small>No supported code on this street, so its doors have no code links.</small>
          : !map.generation || !graph ? <>
              <small>{map.state === 'stale' ? 'Graph changed. Links hidden until refreshed.' : 'Graph unavailable. You can still explore.'}</small>
              {survey && <button type="button" disabled={survey.busy || rechecking} onClick={event => {
                event.currentTarget.closest<HTMLElement>('.td-walk')?.focus({ preventScroll: true });
                survey.refresh();
              }}>Retry connections</button>}
            </>
          : <details>
              <summary>{connections?.length ? 'Graph coverage' : 'No verified link in this view'}</summary>
              {!!connections?.length && <small>Blue lanterns show linked doorsteps in this sample, up to four.</small>}
              {connections?.some(route => route.importers.size) && <small>Gold arrows in the paving point toward the imported code. Imports can include types.</small>}
              {unresolved && <div>
                <strong>Unresolved references here</strong>
                {[...unresolved].map(([file, count]) => <div key={file}>
                  <small>{file} · {count}</small>
                  {inspectPath && <button type="button" onClick={() => inspectPath(file)}>Inspect file {file}</button>}
                </div>)}
              </div>}
              <small>{graphCoverage(graph.coverage)}</small>
              <small>Missing links don’t mean this code is unused.</small>
            </details>)}
        {readGraph && plot && (outsideSample || restoreSample) && <button type="button" onClick={event => {
          event.currentTarget.closest<HTMLElement>('.td-walk')?.focus({ preventScroll: true });
          setFocus(restoreSample ? undefined : { page: graphPage, path: plot.path });
        }}>{restoreSample ? 'Restore street sample' : 'Sample connections here'}</button>}
        {pipes !== map.routes && <div>
          <small role="status">Static pipe trace · {trace?.from} → {pipes[0]?.from === trace?.from
            ? pipes[0]?.to : pipes[0]?.from}. Direction only, no execution implied.</small>
          <button type="button" onClick={() => setTrace(undefined)}>Show all pipes</button>
        </div>}
        {connections?.map(route => {
          const other = route.from === plot?.path ? route.to : route.from;
          const direction = route.importers.size === 2 ? 'Imports both ways' :
            route.importers.has(other) ? 'Imported by' : route.importers.size ? 'Imports from' : undefined;
          const pairs = new Map<string, { source: string; target: string; evidence: Map<string, number> }>();
          for (const edge of route.edges) {
            const source = nodePaths.get(edge.source);
            const target = nodePaths.get(edge.target);
            if (!source || !target) continue;
            const key = JSON.stringify([source, target]);
            const pair = pairs.get(key) ?? { source, target, evidence: new Map<string, number>() };
            const label = edge.kind + ' · ' + edge.authority;
            pair.evidence.set(label, (pair.evidence.get(label) ?? 0) + 1);
            pairs.set(key, pair);
          }
          return <details key={route.id}>
            <summary>
              {direction && <strong className="td-coast-import">{direction} </strong>}
              <span>{other} · Code link</span>
            </summary>
            <small>{roadNames[route.grade]} · Partial graph</small>
            <small>{route.direct} agent journeys · {route.inferred} inferred crossings</small>
            {route.origins?.map(from => {
              const to = from === route.from ? route.to : route.from;
              const label = from === plot?.path ? 'Trace outgoing pipe' : 'Trace incoming pipe';
              return <button type="button" key={from} className="td-trace-pipe" aria-label={label + ' ' + from + ' → ' + to}
                aria-pressed={trace?.id === route.id && trace.from === from}
                onClick={() => setTrace({ graph, id: route.id, from })}>{label}</button>;
            })}
            <button type="button" onClick={() => guide(other)}>Guide me to {other}</button>
            {[...pairs].map(([key, { source, target, evidence }]) => {
              const label = source + ' → ' + target;
              return <div key={key} role="group" aria-label={label}>
                <small>{label}</small>
                {[...evidence].map(([label, count]) => (
                  <small key={label}>{label}{count > 1 ? ' · ' + count + ' edges' : ''}</small>
                ))}
                {inspectPath && <>
                  <button type="button" onClick={() => inspectPath(source)}>Inspect source {source}</button>
                  <button type="button" onClick={() => inspectPath(target)}>Inspect target {target}</button>
                </>}
              </div>;
            })}
          </details>;
        })}
      </section>
    );
  }
  const harborState = replay ? undefined : harborNotice(openPullRequests);
  const berthLabel = (boat: Vessel) => boat.unowned ? boat.label + ' · ' + unlinkedWork(partialRoster || !actorsAvailable) : boat.label;
  const harbor = (boats.length > 0 || harborState) && (
    <section className="td-coast-card td-coast-fleet" aria-label="Harbor pull requests">
      <strong>{[checkout?.name ?? projectTravel?.title, 'Harbor'].filter(Boolean).join(' · ')}</strong>
      {harborState && <small role="status">{harborState}</small>}
      {manifest.length > boats.length && <select aria-label="Bring pull request to berth"
        disabled={!!underway} value={selectedBoat?.id ?? boats[0]?.id}
        onChange={event => chooseBerth(event.currentTarget.value)}
        onKeyDown={event => {
          if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
          const current = manifest.findIndex(boat => boat.id === event.currentTarget.value);
          if (current < 0) return;
          const last = manifest.length - 1;
          const target = event.key === 'Home' ? 0 : event.key === 'End' ? last
            : event.key === 'ArrowDown' ? current + 1 : event.key === 'ArrowUp' ? current - 1 : undefined;
          if (target === undefined) return;
          event.preventDefault();
          const next = Math.max(0, Math.min(target, last));
          if (next !== current) chooseBerth(manifest[next]!.id);
        }}>
        {manifest.map(boat => <option key={boat.id} value={boat.id}>{berthLabel(boat)}</option>)}
      </select>}
      {boats.map(boat => (
        <div key={boat.id}>
          <button type="button" ref={boat === selectedBoat ? boatButton : undefined}
            onClick={() => {
              visitOrigin.current = boat.id;
              chooseBerth(boat.id);
              visitBoat(boat.id);
            }}>{berthLabel(boat)}</button>
          <button type="button" aria-disabled={!!underway} onClick={() => {
            if (!underway && graphics.sail(boat.id, () => setSailing(undefined))) setSailing(boat.id);
          }}>
            {underway === boat.id ? `Sailing ${boat.label} under bridge…` : `Sail ${boat.label} under bridge`}
          </button>
        </div>
      ))}
    </section>
  );
  const search = value && survey?.nearby && !workspace && <details className="td-street-search">
    <summary>Find file</summary>
    <form onKeyDown={event => event.stopPropagation()} onKeyUp={event => event.stopPropagation()}
      onSubmit={event => {
        event.preventDefault();
        const path = String(new FormData(event.currentTarget).get('path'));
        region.cancel();
        if (path === destination) follow?.resume();
        setRequest({ file: path });
        event.currentTarget.closest('details')?.removeAttribute('open');
        event.currentTarget.closest<HTMLElement>('.td-walk')?.focus({ preventScroll: true });
      }}>
      <input required name="path" aria-label="Project file path" placeholder="Path from project root" maxLength={360} />
      <button type="submit">Walk to file</button>
    </form>
  </details>;
  const lastStreetOffset = Math.floor(((value?.total ?? 0) - 1) / surveySize) * surveySize;
  const navigation = value && (
    <nav className="td-coast-pages" aria-label="Repository streets">
      {missedGate && <small role="status">The previous file gate could not be verified.</small>}
      {search}
      <ReviewToggle review={review} />
      {landings.navigation}
      {!streamed && offset > 0 && <button type="button" onClick={() => travel({ directory,
        offset: Math.max(0, Math.min(offset - surveySize, lastStreetOffset)) })}>Previous street</button>}
      {!streamed && offset + surveySize < value.total && <button type="button" onClick={() => travel({ directory, offset: offset + surveySize })}>Next street</button>}
      {!entries.length && <small role="status">{offset ? 'This street is no longer available.' : 'No surveyed doors here.'}</small>}
      {!!entries.length && value.total > surveySize && <small>{offset + 1}–{offset + entries.length} of {value.total}</small>}
      {graphPending && <small>Reading links…</small>}
      {streetReady === false && <small role="alert">Building models unavailable. Gates still work.</small>}
      {workspace ? <small>Workspace · Visible entries only</small> : value.source === 'indexed' ? (
        <details className="td-street-search td-street-coverage">
          <summary>Indexed files · {value.omitted ? value.omitted + ' omitted' : 'Partial directory'}</summary>
          <div>
            <small>Only indexed files appear on these streets.</small>
            {map.state !== 'stale' && graph?.coverage.limitations.map(reason => <small key={reason}>{reason}</small>)}
          </div>
        </details>
      ) : value.partial && <small>Partial directory</small>}
    </nav>
  );
  const directoryStatus = value ? region.settled ? undefined
    : <small>{region.landFailed ? 'This project’s place on the map could not be read. Retrying shortly.' : 'Finding this project’s place on the map…'}</small> : survey?.busy ? <small>Reading directory…</small>
    : surveyed && expected && !matching
      ? <small>{previousCheckout ? 'The survey describes a different checkout or branch.'
        : 'This thread’s checkout has changed. Reopen the thread to refresh its streets.'}</small>
    : survey?.error ? (
      <nav className="td-coast-pages" aria-label="Repository streets">
        {missedGate && <small role="status">The previous file gate could not be verified.</small>}
        <small>Directory unavailable</small>
        <button type="button" onClick={event => {
          event.currentTarget.closest<HTMLElement>('.td-walk')?.focus({ preventScroll: true });
          survey.refresh();
        }}>Retry directory</button>
      </nav>
    ) : undefined;
  function enterRegion(key: string) {
    if (!projectTravel?.readRegion) return;
    const site = sites.find(site => site.key === key);
    if (site?.project && site.project.id !== projectTravel.currentId)
      return { project: site.project, directory: '' };
    if (site?.region?.entry.folder)
      return { project: site.region.project, directory: site.region.entry.path };
  }
  // Every non-file building has an interior. Its plan is rebuilt from the
  // current survey, residents and graph on each render, so a door never
  // outlives the gate that admitted it. Files keep their own source house.
  function civicSource(key: string): CivicSource | undefined {
    const site = sites.find(site => site.key === key);
    const plot = stops.find(stop => stop.key === key);
    if (!plot) return;
    if (site?.entry) {
      if (!site.entry.folder || !value) return;
      const { entry } = site;
      const routes = graph && map.generation ? map.routes.filter(r => r.from === entry.path || r.to === entry.path) : [];
      const doors = new Map(sites.flatMap(other => other.entry ? [[other.entry.path, other.key] as const] : []));
      return { kind: 'folder', key, entry, survey: value, residents: residents(plot), routes, sites: doors,
        warnings: review.plots.get(entry.path)?.length ?? 0, profile: site.profile };
    }
    if (site?.region) {
      if (!site.region.entry.folder) return;
      return { kind: 'region', key, project: site.region.project, entry: site.region.entry,
        survey: region.directories.get(key)?.survey, profile: site.profile };
    }
    if (site?.project) {
      const { project } = site;
      return { kind: 'project', key, project, current: project.id === projectTravel?.currentId,
        streets: region.sites.flatMap(other => other.region?.project.id === project.id
          ? [{ key: other.key, entry: other.region.entry }] : []) };
    }
    if (site?.home) return { kind: 'home', key, home: site.home, residents: residents(plot) };
    if (site || !civicBuilding(key)) return;
    return { kind: 'civic', key, label: plot.label, residents: residents(plot),
      ...(key === 'hall' && value && { survey: value, directory, parent: !!directory }),
      ...(key === 'hall' && projectTravel && { projects: sites.flatMap(other => other.project
        ? [{ key: other.key, place: other.project, current: other.project.id === projectTravel.currentId }] : []) }) };
  }
  // Re-validate every action against the current walk before acting on it.
  function act(action: CivicAction, trigger: HTMLButtonElement) {
    const resident = 'actorId' in action ? people.find(row => row.actor.id === action.actorId) : undefined;
    switch (action.kind) {
      case 'visit-resident':
        if (resident) visit(action.actorId);
        return;
      case 'requests':
        if (resident?.requests && requests) requests(trigger, action.actorId);
        return;
      case 'open-source':
        if (resident && inspect && selectedId === action.actorId && doorstepFile(resident) === action.path)
          inspect(resident.actor, action.path, world?.viewpoint());
        return;
      case 'inspect':
        if (inspectPath && value && value.checkoutId === action.checkoutId) inspectPath(action.path);
        return;
      case 'walk-to':
        if (!stops.some(stop => stop.key === action.key)) return;
        follow?.cancel();
        region.go(action.key);
        return;
      case 'enter-folder': {
        const plot = stops.find(stop => stop.key === action.key);
        if (plot?.entry?.folder) visitPlot(plot);
        return;
      }
      case 'enter-region': {
        const place = projectTravel?.places?.find(place => place.id === action.projectId);
        if (!place || place.id === projectTravel?.currentId) return;
        follow?.cancel();
        void region.enter(place, action.directory);
        return;
      }
      case 'visit-project':
        if (projectTravel?.visit && action.projectId !== projectTravel.currentId &&
            projectTravel.places?.some(place => place.id === action.projectId)) visitProject(action.projectId, trigger);
        return;
      case 'parent-folder':
        parentFolder(trigger);
        return;
    }
  }
  function symbols(path?: string, road?: string, atGate?: boolean) {
    const inner = symbolDirectory(path, road, atGate);
    const away = road && region.directories.get(road);
    if (!atGate || !road || (!away && (visiting || rechecking))) return inner;
    const source = civicSource(road);
    if (!source) return inner;
    const plan = civicPlan(source, {
      inspect: inspectPath && value && !workspace ? value.checkoutId : undefined,
      selectedId, openSource: !!inspect, requests: !!requests, names: discriminators,
      reachable: new Set(stops.map(stop => stop.key)),
      regionTravel: !!projectTravel?.readRegion, opensElsewhere: !!projectTravel?.openSource, projectVisit: !!projectTravel?.visit,
    });
    // Enter keeps travelling where it already did: folders and other projects.
    const travels = source.kind === 'folder' || !!enterRegion(road);
    // A project gate belongs to the registry. Loading the local checkout must not replace its focused door.
    const identity = source.kind === 'project' ? [scope, road, projectTravel?.currentId]
      : [scope, road, value?.checkoutId, value?.branch, value?.head];
    return <CivicDoor key={JSON.stringify(identity)} plan={plan}
      door={!travels} show={graphics.room} pick={graphics.pickCivic} act={act}>{inner}</CivicDoor>;
  }
  function symbolDirectory(path?: string, road?: string, atGate?: boolean) {
    const away = road && region.directories.get(road);
    if (away) {
      const entry = away.site.region!.entry;
      return away.read && <Symbols key={away.site.key} path={atGate && !entry.folder ? entry.path : undefined}
        checkoutId={away.survey.checkoutId} revision={away.survey.head} readPlaces={away.read} pickStation={graphics.pickStation}
        show={graphics.room} pickDefinition={graphics.pickDefinition} />;
    }
    if (visiting) return <SourceDirectory key={source.path} visit={source} close={() => setSource(undefined)}
      show={graphics.room} pickDefinition={graphics.pickDefinition} />;
    if (rechecking) return <small className="td-symbol-open" role="status">Rechecking the directory…</small>;
    if (path && inspectFile) {
      return <button type="button" className="td-symbol-open" data-building-door onClick={() => inspectFile(path)}>Enter building</button>;
    }
    return <Symbols key={JSON.stringify([scope, expected?.id, expected?.branch, value?.head])}
      journey={journey} resume={follow?.room} path={path} workspace={workspace}
      arrival={follow?.phase === 'arrived' && !obsolete ? trip?.address : undefined}
      arrived={() => setRequest(current => current?.trip === trip && current ? { file: current.file } : current)}
      travel={value && !value.source && reader && projectWork?.readPlaces && !replay ? address => {
        region.cancel();
        if (address.path === destination) follow?.resume();
        setRequest({ file: address.path, trip: { address, scope, branch: value.branch, reader: projectWork.readPlaces } });
      } : undefined}
      allowLocalIndex={value?.source === 'indexed'} revision={value?.head} inspect={inspectPath}
      show={graphics.room} pickDefinition={graphics.pickDefinition} pickStation={graphics.pickStation}
      observations={owner?.actor.files} checkoutId={value?.checkoutId}
      readPlaces={workspace ? undefined : projectWork?.readPlaces} />;
  }
  const named = overview ? mapTags.find(tag => tag.key === namedKey) : undefined;
  const namedPlot = named && stops.find(plot => plot.key === named.key.slice(5));
  return <>
    {overview && mapTags.map(tag => {
      if (!tag.key.startsWith('gate:')) return null;
      const plot = stops.find(p => p.key === tag.key.slice(5));
      if (!plot) return null;
      const site = sites.find(site => site.key === plot.key);
      const tip = landings.tips.get(plot.key);
      const label = tip ? <>{tipKind(tip)}<small style={{ maxWidth: '100%' }}>{tip.name ?? tip.worktree ?? 'Detached'}</small></>
        : site?.project ? <span>{plot.label}</span> : shortName(plot.label);
      const rejoin = location.bookmark.free ? 'Back to road, then walk to ' + plot.label : undefined;
      return <button type="button" className="td-town-work td-town-gate" key={tag.key}
        style={{ left: tag.x, top: tag.y }} aria-label={rejoin ?? 'Walk to ' + plot.label} title={rejoin ?? plot.label}
        onFocus={() => setNamed(tag.key)} onBlur={() => setNamed(current => current === tag.key ? undefined : current)}
        onClick={() => {
          location.bookmark.manual = true;
          crossing.current = undefined;
          setMissedFolder(false);
          follow?.cancel();
          region.go(plot.key);
          resume();
        }}>{label}</button>;
    })}
    {namedPlot && <span className="td-town-gate-path" aria-hidden="true"
      style={{ '--gate-x': named!.x + 'px', '--gate-y': named!.y + 'px' } as CSSProperties}>{namedPlot.label}</span>}
    <GuidedWalk unavailable={replay || !!(projectWork?.readMap && !reader)} overview={overview} review={review} plots={stops} graphics={graphics} start={start}
    operator={!journey && operator && operator.actorId === traveller?.actor.id ? operator.state : undefined}
    held={held} carried={stance?.keys} bookmark={location.bookmark} exit={exit} traveller={continuous || !actorsAvailable || replay ? undefined : traveller} boats={boats}
    village={{ posts: everyone, workspace, projects: !!projectTravel, graph: map, journey, follow, region, settle,
      enterRegion,
      rememberGate: value && !value.source && projectWork?.rememberGate
        ? gate => {
          const index = value.entries.findIndex(entry => !entry.folder && entry.path === gate.path);
          const entry = value.entries[index];
          projectWork.rememberGate?.({ ...gate, checkoutId: value.checkoutId, head: value.head, branch: value.branch,
            ...(projectTravel?.walkPicker && entry && { street: {
              ordinal: offset + index, parcel: entry.parcel, directoryRevision: value.directoryRevision,
            } }) });
        } : undefined,
      requests: <>{agentsControl}
        {requests && <button type="button" onClick={event => requests(event.currentTarget)}>Requests</button>}
      </>,
      shop: actorsAvailable && !replay && owner ? [owner, ...team].filter(row => !follow?.destination || row !== follow.target) : [], harbor, gate, arrive, guide, navigation, directoryStatus, search, symbols }}
    residents={residents} visitResident={id => {
      const post = life.posts.find(({ row }) => row.actor.id === id);
      if (post) region.go(post.visit.key);
      else visit(id);
    }} inspectable={!!inspectPath} hasRooms={!!projectWork?.readPlaces && !workspace && !!value} visit={visitPlot} />
    {overview && mapTags.length > 0 && <CivicLabels />}
  </>;
}
