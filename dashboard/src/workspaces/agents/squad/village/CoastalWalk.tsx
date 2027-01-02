import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FocusEvent, type ReactNode, type Ref, type RefObject } from 'react';
import { actorLabel, type Checkout, type FileGate, type ProjectWork, type RepositoryEntry, type RepositorySurvey, type SquadViewProps, type TravelPlace } from '../model.ts';
import { nameParts } from './fileName.ts';
import { useScopedRef, useScopedState } from '../scopedState.ts';
import { locateStreet, roadPosition, type Crossing, type Stance, type Stride } from './threadTravel.ts';
import { townFacts } from './townFacts.ts';
import { landingResidents, tipKind, worktreeDoor, worktreeLanding } from './checkoutLandings.ts';
import { useCheckoutLandings } from './useCheckoutLandings.tsx';
import { repairHint, WorktreeLanding } from './WorktreeLanding.tsx';
import { harborNotice, type HarborList } from './openPullRequests.ts';
import { tipLabel } from './wear.ts';
import { useRegionWalk } from './RegionWalk.tsx';
import { landNeeded, pageRows } from './neighborhood.ts';
import { bandLanes, gateLot, homeParcel, landShape } from './worldPlan.ts';
import { closedReason, memberPlace } from './members.ts';
import { useThreadTravel } from './useThreadTravel.ts';
import { CandidateReview, ReviewToggle } from './CandidateReview.tsx';
import { EntranceCard } from './EntranceCard.tsx';
import { folderFacts } from './quarter.ts';
import { buildingDescription } from './buildingProfile.ts';
import { sameReading, useWorldMap } from './useWorldMap.ts';
import { graphCoverage, roadNames, type WorldRoute } from './worldmap.ts';
import { linkOwners, linkState, type FollowedLink, type LinkState } from './linkLanding.ts';
import type { Loading } from './interiors.ts';
import type { InteriorView } from './program.ts';
import { Symbols, type SymbolTrip } from './Symbols.tsx';
import { changeWitness } from './changeWitness.ts';
import { SourceDirectory, type SourceVisit } from './SourceDirectory.tsx';
import { CivicDoor } from './CivicInterior.tsx';
import { CivicLabels } from './CivicLabels.tsx';
import { civicBuilding, civicPlan, type CivicAction, type CivicSource } from './civicInterior.ts';
import { GuidedWalk, type WalkBookmark } from './Walk.tsx';
import type { coastalScene, PublicCoast, raiseCoast } from './coastalScene.ts';
import { addresses, coastalRoute, type Address } from './coastalRoutes.ts';
import { RegionAgents, RunningWork, squadRoster, useRegionLife } from './RegionLife.tsx';
import { searchSigns, type SearchSign } from './searchSigns.ts';
import { useSymbolBench, type Attendance } from './useSymbolBench.ts';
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
import { districtPlaces, districtRoute, fileAddress, focusedGraphSample, matchesCheckout, openable, standsOn, streetFork, surveySize, withoutGlimpses, type DistrictSite } from './coastalDistrict.ts';

export type CoastalSurvey = Pick<ReturnType<typeof useSurvey>,
  'query' | 'value' | 'projectCheckout' | 'go' | 'busy' | 'error' | 'refresh'> &
  Partial<Pick<ReturnType<typeof useSurvey>, 'nearby' | 'denied' | 'interrupted'>>;

export type CoastalOuting = {
  previousCheckout?: { scope: string; actorId: string; checkout: Pick<Checkout, 'id' | 'branch'> };
  file?: string | undefined;
  follow?: string | undefined;
  thread?: string;
  followDigest?: string | undefined;
};
type DistrictLocation = { directory: string; offset: number };
type Location = DistrictLocation & { bookmark: WalkBookmark; lane?: DistrictSite };
function streetRevision(value: RepositorySurvey) {
  return JSON.stringify([value.checkoutId, value.branch, value.head, value.source,
    ...(value.source === 'indexed' ? [value.projectId] : [])]);
}

const noEntries: readonly RepositoryEntry[] = [];
const noTraffic: readonly Resident[] = [];

const signs: Record<Address, string> = {
  hall: 'Guild hall · High steps', workshop: 'Workshop · Market square',
  observatory: 'Observatory · Stone bridge', glasshouse: 'Glasshouse · Canal bank',
  dock: 'Loading dock · South quay', falls: 'Waterfall · East quay', forge: 'Forge · Upper steps', mill: 'Mill · Upper steps',
  pier: 'Wharf · Harbor steps', library: 'Library · West lane', cottage: 'Cottage · Stone bridge',
};

const pinned = (view?: InteriorView) => !!view && 'file' in view && !!view.board;

type World = ReturnType<typeof mountWorld>;
type Scene = ReturnType<typeof coastalScene>;
const civicRoads = addresses.map(coastalRoute);

/** Resume on the same stretch of road. Its plot is known only by where it lies. */
function onward({ pose, lane, look, free }: Stance): Pick<Location, 'bookmark' | 'lane'> {
  const road = lane ? districtRoute(lane) : civicRoads.find(road => road.path === pose.path);
  return { ...(lane && { lane }), bookmark: { pose, ...(look && { look }), ...(free && { free }),
    ...(road && { route: { path: road.path, near: road.near, far: road.far, length: road.length } }) } };
}

/** `leaving` is there only for a world whose scene can come back to another mount. */
function streetGraphics(ready: (available: boolean) => void, leaving: (() => Stride) | undefined, town: RefObject<HTMLElement | null>) {
  let scene: Scene | undefined;
  let surface: ReturnType<World['streets']> | undefined;
  let interior: InteriorView | undefined;
  let feedback: ((value: Loading) => void) | undefined;
  let ripple: ReturnType<typeof setTimeout> | undefined;
  let dock: (() => void) | undefined;
  let last: Parameters<Scene['position']> | undefined;
  let occupants: Parameters<Scene['cast']>[0] = [];
  let vessels: readonly Vessel[] = [];
  let signs: readonly SearchSign[] = [];
  let attending: readonly Attendance[] = [];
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
    mount(world: World, createScene: typeof coastalScene, raised?: PublicCoast, presented?: () => void) {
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
      scene = createScene(surface, district[2], position, ready, raised, presented);
      scene.updateDistrict(...district);
      scene.moor(vessels);
      scene.cast(occupants);
      scene.signs(signs);
      scene.attend(attending);
      position();
      if (interior) {
        scene.room(interior, feedback);
        position();
      }
    },
    room(view?: InteriorView, status?: (value: Loading) => void) {
      // A board taken down on a hidden page may show lines that this reader can no longer read.
      if (town.current?.ownerDocument.hidden && pinned(interior) && !pinned(view)) surface?.conceal();
      interior = view;
      feedback = status;
      scene?.room(view, status);
      position();
    },
    relabel() { scene?.relabel(); },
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
    attend(next: readonly Attendance[]) {
      attending = next;
      if (scene?.attend(next)) position();
    },
    signs(next: readonly SearchSign[]) {
      signs = next;
      if (scene?.signs(next)) position();
    },
    /** A slow renderer keeps its last frame for a while. Take away one that shows a withdrawn project. */
    clear() { surface?.clearSoftwareFrame(); },
    release() {
      clearTimeout(ripple);
      const neutral = !!(leaving && last && scene?.depart?.(last[0], leaving()));
      const coast = scene?.close(neutral);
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

/**
 * Where a path is typed. It offers the files of the streets read so far that contain what was typed, so a person
 * need not know a path by heart. Choosing one walks there. Any other path is still looked up as typed.
 */
function PathField({ known }: { known: readonly string[] }) {
  const [text, setText] = useState('');
  const term = text.trim().toLowerCase();
  const matches = term.length < 2 ? [] : known.filter(path => path !== text && path.toLowerCase().includes(term)).slice(0, 6);
  return <>
    <input required name="path" aria-label="Project file path" placeholder="Path from project root" maxLength={360}
      autoComplete="off" value={text} onChange={event => setText(event.currentTarget.value)} />
    {matches.length > 0 && <ul className="td-file-suggestions" aria-label="Files that match">
      {matches.map(path => <li key={path}><button type="button" onClick={event => {
        const form = event.currentTarget.form;
        const field = form?.elements.namedItem('path');
        if (!form || !(field instanceof form.ownerDocument.defaultView!.HTMLInputElement)) return;
        // The form reads its field, so the choice goes there before it is sent.
        field.value = path;
        setText(path);
        form.requestSubmit();
      }}>{path}</button></li>)}
    </ul>}
  </>;
}

export default function CoastalWalk({ leg = 0, town, world, bridge, stance, outing, returnGate, overview, mapTags, resume, pullRequestVisit, replay,
  people, actorsAvailable, partialRoster, partialLinks, requestCount, partialRequests, ownerId, travellerId, exit, visit, inspect, selectedId, arrive,
  agentsControl, requests, requestsControl, visitBoat, discriminators, openPullRequests, survey, projectWork, projectTravel, scope: owned, unavailable }: {
  /** Counts the threads handed to this world. */
  leg?: number;
  town: RefObject<HTMLDivElement | null>;
  world: World | null;
  bridge?: Crossing | undefined;
  /** Where the last mount left the walker. */
  stance?: Stance | undefined;
  unavailable: () => void;
  outing: CoastalOuting | null;
  agentsControl?: ReactNode;
  requestsControl?: Ref<HTMLButtonElement> | undefined;
  overview: boolean;
  mapTags: readonly Tag[];
  resume: () => void;
  pullRequestVisit: { readonly id: string } | null;
  replay: boolean;
  returnGate?: ProjectWork['returnGate'];
  people: readonly Resident[];
  actorsAvailable: boolean;
  partialRoster: boolean;
  partialLinks: boolean;
  requestCount: number | undefined;
  partialRequests: boolean;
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
  // In another repository the thread has no door to lead to. Its visit goes on, and the walk is the player's.
  const journey = projectWork?.selectedRepository === undefined ? projectWork?.journey : undefined;
  // A linked worktree's streets take the place of the project's on the same land. Walking into one is a new
  // stay, so nothing read from the other checkout remains and the walker keeps standing at the landing.
  const worktree = projectWork?.worktree?.id;
  const place = worktree === undefined ? owned : JSON.stringify([owned, worktree]);
  // Another thread of this project is a new stay too, because each thread reads its own checkout.
  const scope = leg ? JSON.stringify([place, leg]) : place;
  const held = useRef(new Map<string, Set<string | number>>());
  const underfoot = useRef<readonly DistrictSite[]>([]);
  const [location, setLocation] = useScopedState<Location>(scope, before => {
    const street = { directory: '', offset: 0 };
    if (before) {
      // The world moved to another project or thread. The walker, the lens and a held key all go on.
      const { pose, look, free } = before.bookmark;
      if (!pose) return { ...street, bookmark: {} };
      const next = onward({ ...roadPosition(pose, underfoot.current.find(site => site.key === pose.path)), look, free });
      return { ...street, ...next, bookmark: { ...next.bookmark, ...((free || held.current.size) && { manual: true }) } };
    }
    if (stance) return { ...street, ...onward(stance) };
    return { ...street, bookmark: {} };
  });
  const [{ departure, moved }] = useScopedState<{ departure: Stance | undefined; moved: boolean }>(scope, before => {
    const { bookmark: { pose }, lane } = location;
    return { departure: before && pose && { pose, ...(lane && { lane }) }, moved: !!before };
  });
  // T3 empties the project list of a page it is about to replace. The gates go at once. The walker keeps
  // standing on the road to one, and the next page starts from there.
  const listed = !!projectTravel;
  const [wasListed, setListed] = useState(listed);
  if (listed !== wasListed) {
    setListed(listed);
    const { pose, look, free } = location.bookmark;
    const site = underfoot.current.find(site => site.key === pose?.path);
    if (!listed && pose && (site?.project || site?.region))
      setLocation({ ...location, ...onward({ ...roadPosition(pose, site), look, free }) });
  }
  // A host lists the next project's neighbors in a layout effect, after the first render that names it.
  // Settle in the update that follows, before anything is painted, so no building is torn down between them.
  const [landed, land] = useScopedState(place, before => before === undefined);
  useLayoutEffect(() => land(true), [place]);
  const holding = !landed || !!projectTravel?.settling;
  // Pages left through a gate that a reader without a census had to open.
  const trail = useScopedRef<DistrictLocation[]>(scope, () => []);
  const { directory, offset } = location;
  const expected = ownerId === undefined || projectWork?.selectedRepository !== undefined
    ? survey?.projectCheckout : checkout;
  const query = survey?.query;
  const surveyed = survey?.value;
  const previous = outing?.previousCheckout;
  const previousCheckout = projectWork?.selectedRepository === undefined && previous?.scope === owned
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
  // Homes keep off the lots the landings hold. The landings are planned from the homes, so their lots come
  // back one render later. They share the landings' scope, which is where those lots are remembered.
  const [shore, hold] = useScopedState<string>(owned, () => '[]');
  const housing = useMemo(() => homeGates(people, !replay && journey && owner ? [owner, ...neighbors] : people, discriminators,
    new Set<number>(JSON.parse(shore))), [replay, journey, owner, people, neighbors, discriminators, shore]);
  const landings = useCheckoutLandings(owned, rechecking || survey?.error ? undefined : value, projectWork?.readMap,
    projectWork?.readWorktrees, housing.homes);
  const landingLots = JSON.stringify(landings.gates.map(({ slot }) => slot).sort((a, b) => a - b));
  useLayoutEffect(() => hold(landingLots), [hold, landingLots]);
  // The first census settles the estate. Homes on its shores may extend it later.
  const homeRows = useMemo(() => value ? Math.max(landNeeded({ directory, offset }, value, offset),
    ...[...housing.homes, ...landings.gates].map(({ slot }) => (homeParcel(slot).chunk + 1) * bandLanes)) : 0,
    [value, directory, offset, housing, landings.gates]);
  const reader = survey?.nearby?.reader;
  // A failed or foreign survey withdraws every street of this checkout, not just the focused one.
  const admitted = reader && !survey?.error && !(surveyed && !matching) ? reader : undefined;
  const census = useMemo(() => value ? pageRows(value, offset) : undefined, [value, offset]);
  const streamed = !!value && value.source !== 'indexed' && !!census && !!value.entries.length;
  const folderRead = useRef<AbortController>(undefined);
  const streets = useRegionWalk(place, projectTravel, admitted && { reader: admitted, readGraph, page: value, streamed,
    pending: value ? undefined : { directory, offset } }, homeRows, holding, town);
  // Any newer destination, and stopping, gives up a folder's gate that is still being looked up.
  const elsewhere = <A extends unknown[], R>(choose: (...args: A) => R) => (...args: A) => {
    folderRead.current?.abort();
    return choose(...args);
  };
  const region = { ...streets, go: elsewhere(streets.go), enter: elsewhere(streets.enter), cancel: elsewhere(streets.cancel) };
  const sample = useMemo(() => value && focusedPath
    ? focusedGraphSample(value, offset, focusedPath, region.table, projectTravel?.currentId) : entries,
    [value, focusedPath, offset, entries, region.table, projectTravel?.currentId]);
  const { world: map, graph, graphPending, rechecking: rereading, review } = useWorldMap(scope, graphAddress, value, sample,
    replay ? noTraffic : people, readGraph);
  // A gate's links are the whole folder's, so they need their own sample: the folder and what stands beside it.
  const [standing, stand] = useScopedState<string | undefined>(scope, () => undefined);
  const gateSample = useMemo(() => {
    const site = value && !value.source && region.homeStreets.flatMap(street => street.sites)
      .find(site => site.key === standing && site.gateway?.kind === 'gate' && !site.gateway.glimpse);
    return site ? [site.entry!, ...site.gateway!.beside.map(near => ({ ...near, files: 0, changed: 0, extension: '' }))] : noEntries;
  }, [value, region.homeStreets, standing]);
  const beyond = useWorldMap(scope, graphAddress + '>', value, gateSample, noTraffic, gateSample.length ? readGraph : undefined);
  const routes = useMemo(() => beyond.world.routes.length ? [...map.routes, ...beyond.world.routes] : map.routes,
    [map.routes, beyond.world.routes]);
  useLayoutEffect(() => {
    if (value && streamed && admitted && !rechecking) region.adopt({ directory, offset }, value, map.profiles);
  }, [value, streamed, admitted, rechecking, map.profiles, region.adopt]);
  const projects = projectTravel?.visit && projectTravel.places;
  const sites = useMemo(() => {
    const linked = new Map<string, number>();
    for (const route of routes) {
      for (const path of [route.from, route.to]) linked.set(path, (linked.get(path) ?? 0) + 1);
    }
    const focused = districtPlaces(projects ?? [], value, offset, [...housing.homes, ...landings.gates], region.table,
      projectTravel?.currentId).map(site => {
      if (!site.entry) return site;
      const path = site.entry.path;
      const profile = map.profiles.get(path);
      return { ...site, ...(profile && { profile }), warning: review.plots.has(path), linkedPlots: linked.get(path) ?? 0 };
    });
    return withoutGlimpses(focused.concat(region.sites));
  }, [projects, projectTravel?.currentId, value, offset, housing, landings.gates, review.plots, routes, map.profiles, region.sites, region.table]);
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
  // A project can mount in overview. The first outing decides whether to restore a gate.
  const pendingGate = useScopedRef(scope, () => !stance || moved);
  const [missedGate, setMissedGate] = useScopedState(scope, () => false);
  const [missedFolder, setMissedFolder] = useScopedState(scope, () => false);
  const crossing = useScopedRef<{ bookmark: WalkBookmark; revision: string } | undefined>(scope, () => undefined);
  const arriving = projectWork?.arriving;
  const focusedCheckout = value && { id: value.checkoutId, branch: value.branch };
  const unnamed = !!journey && !checkout;
  const authority = useRef({ reader, scope, arriving, unnamed, waiting: region.waiting, checkout: focusedCheckout });
  const pose = location.bookmark.pose;
  useLayoutEffect(() => {
    const before = authority.current;
    authority.current = { reader, scope, arriving, unnamed, waiting: region.waiting,
      checkout: region.waiting ? before.checkout : focusedCheckout };
    // A different checkout opens at its own root, with no stance inherited from the old checkout.
    if (before.waiting && !region.waiting && value && !matchesCheckout(value, before.checkout))
      return setLocation({ directory: '', offset: 0, bookmark: {} });
    // Another project or thread has already reset every street, and the first roster that lists a thread only
    // names the reader's checkout.
    const reset = before.reader !== reader && before.scope === scope && !before.arriving && !before.unnamed;
    if (reset) {
      trail.current = [];
      folderRead.current?.abort();
      crossing.current = undefined;
      setMissedFolder(false);
      setRequest(null);
    }
    if (!reset && (!region.waiting || before.waiting)) return;
    const start = pose && region.waiting && roadPosition(pose, underfoot.current.find(site => site.key === pose.path));
    setLocation({ directory: reset ? '' : directory, offset: reset ? 0 : offset, ...(start ? onward(start) : { bookmark: {} }) });
  }, [reader, scope, arriving, unnamed, region.waiting, value?.checkoutId, value?.branch]);
  useLayoutEffect(() => {
    if (overview || !pendingGate.current) return;
    if (!returnGate) {
      pendingGate.current = false;
      return;
    }
    if (!value || !reader || !region.settled) return;
    const { bookmark } = location;
    // Opening a project from its own land changes what its doors do, not where the walker stands.
    // At its gate, a saved file door is still worth walking back to. A kept page leaves everything else to the walker.
    const currentId = projectTravel?.currentId;
    const settled = !!departure?.lane && !!currentId && standsOn(region.table, currentId, departure.lane);
    const inside = settled && gateLot(region.table, currentId)?.lane !== departure.lane!.lane;
    const gate = inside ? undefined : returnGate(value.checkoutId);
    if (!gate || bookmark.manual || (moved && region.course) || destination || following || directory || offset || value.source) {
      pendingGate.current = false;
      return;
    }
    function missed() {
      pendingGate.current = false;
      if (!bookmark.manual) setMissedGate(true);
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
      pendingGate.current = false;
      trail.current = [];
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
  }, [reader, value, location, directory, offset, destination, following, overview, region.settled, returnGate]);
  const guided = useThreadTravel({
    leg, journey,
    destination, following, thread: request?.thread, followDigest: request?.followDigest,
    // No footpath reaches a door until its project has a place on the map.
    suspended: overview || !region.settled, standing: () => location.bookmark.pose?.path, work: projectWork, neighbors, survey, value,
    // Retained rows can still be inspected, but cannot supply a new destination.
    people: actorsAvailable ? people : [], owner: actorsAvailable ? owner : undefined,
    travel: projectTravel, names: discriminators, homes: housing.doors, find: region.find,
    enter: relocate,
  });
  const follow = guided && { ...guided, resume: elsewhere(guided.resume) };
  // A walk chosen for the last thread ends with it.
  const ledBy = useRef(leg);
  useLayoutEffect(() => {
    if (ledBy.current === leg) return;
    ledBy.current = leg;
    region.cancel();
  }, [leg]);
  const shownSurvey = useRef(value);
  useLayoutEffect(() => { shownSurvey.current = value; });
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
  const nodePaths = useMemo(() => new Map([...graph?.nodes ?? [], ...beyond.graph?.nodes ?? []].map(node => [node.id, node.path])),
    [graph, beyond.graph]);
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
  for (const { key, label, entry, gateway } of sites) stops.push({ key, label, ...(entry && { entry }), ...(gateway && { gateway }) });

  useLayoutEffect(() => {
    const pending = crossing.current;
    if (!pending) return;
    if (pending.bookmark !== location.bookmark || pending.bookmark.manual || request) {
      crossing.current = undefined;
      return;
    }
    if (overview || !region.settled || !value) return;
    crossing.current = undefined;
    const target = streetRevision(value) === pending.revision && sites.find(site => site.entry?.parcel !== undefined);
    if (target) region.go(target.key);
  }, [value, location, request, overview, sites, region.settled]);
  // The road underfoot survives a project change without its label. Rejoin the
  // same door once the new workspace's own survey admits one at that address.
  useLayoutEffect(() => {
    const { lane, bookmark } = location;
    const { pose, route } = bookmark;
    if (!lane || pose?.path !== lane.key || crossing.current || region.course || follow?.course) return;
    const door = sites.find(site => site.lane === lane.lane && site.x === lane.x && site.side === lane.side && site.y === lane.y);
    // A checkout reset in this commit has already left the anonymous lane.
    if (door) setLocation(current => current !== location ? current : { directory, offset,
      bookmark: { ...bookmark, pose: { ...pose, path: door.key }, ...(route && { route: { ...route, path: door.key } }) } });
  }, [location, sites, region.course, follow?.course]);
  /** Focus another page. The walker keeps the stretch of road underfoot, even when its door is not on that page. */
  function relocate(page: RepositorySurvey, next: DistrictLocation) {
    trail.current = [];
    survey?.nearby?.adopt({ directory: next.directory, offset: next.offset, branches: false }, page);
    const { pose, look, free } = location.bookmark;
    const site = pose && sites.find(s => s.key === pose.path);
    // The lens and a held key stay with the player until a course takes the walk over.
    setLocation({ ...location, ...(pose && site && onward({ ...roadPosition(pose, site), look, free })),
      directory: next.directory, offset: next.offset });
  }
  // Graph, source and evidence belong to one verified page. Move that focus to
  // the street where the player stops. No road, door or scene is replaced.
  function settle(key: string) {
    if (!value || crossing.current) return;
    stand(key);
    if (value.entries.some(entry => !entry.entrance && fileAddress(value.checkoutId, entry.path) === key)) return;
    if (value.neighbourhood && !offset && value.entrance && fileAddress(value.checkoutId, value.entrance.path) === key) return;
    const street = region.homeStreets.find(street => street.sites.some(site => site.key === key && !site.gateway?.glimpse));
    if (street) {
      trail.current = [];
      survey?.nearby?.adopt({ directory: street.directory, offset: street.offset, branches: false }, street.survey);
      setLocation({ ...location, directory: street.directory, offset: street.offset });
      return;
    }
    // Streets that do not stream are read when the walker reaches their gate.
    const gate = !streamed && sites.find(site => site.key === key && site.entry && site.gateway?.glimpse);
    if (gate) void walkToFolder(gate.entry!.path);
  }
  /** Walk to a folder's gate, which is another folder's when it holds no files of its own. */
  async function walkToFolder(path: string) {
    if (!value || !reader) return;
    folderRead.current?.abort();
    const { signal } = folderRead.current = new AbortController();
    // Moving by hand while the gate is looked up keeps the walker where they choose to be.
    const { bookmark } = location;
    bookmark.manual = false;
    const read = async (directory: string) => {
      const page = await reader.read({ directory, offset: 0, branches: false }, signal);
      signal.throwIfAborted();
      // The survey can move on during the read. An older page must not replace it.
      const { current } = shownSurvey;
      if (!page.entrance || !current || streetRevision(page) !== streetRevision(current)) throw new Error('No verified gate');
      return { page, gate: page.entrance };
    };
    setMissedFolder(false);
    try {
      let found = await read(path);
      if (found.gate.path !== path) found = await read(found.gate.path);
      if (bookmark.manual) return;
      relocate(found.page, { directory: found.gate.path, offset: 0 });
      region.go(fileAddress(value.checkoutId, found.gate.path));
    } catch {
      if (!signal.aborted && !bookmark.manual) setMissedFolder(true);
    }
  }
  // A gate looked up in one project never moves the walker in the next.
  useLayoutEffect(() => () => folderRead.current?.abort(), [scope]);
  function travel(next: DistrictLocation) {
    setMissedGate(false);
    setMissedFolder(false);
    follow?.cancel();
    setRequest(null);
    region.cancel();
    const pose = location.bookmark.pose;
    const site = pose && sites.find(candidate => candidate.key === pose.path);
    const start = pose && site && census ? roadPosition(pose, site) : undefined;
    const bookmark = start ? { pose: start.pose } : {};
    crossing.current = start && value ? { bookmark, revision: streetRevision(value) } : undefined;
    setLocation({ ...next, bookmark, ...(start?.lane && { lane: start.lane }) });
    if (query?.directory === next.directory && query.offset === next.offset) return;
    survey?.go({ directory: next.directory, offset: next.offset, branches: false });
  }
  function parentFolder(trigger: HTMLButtonElement) {
    if (!directory) return;
    trigger.closest<HTMLElement>('.td-walk')?.focus({ preventScroll: true });
    const parent = directory.slice(0, Math.max(0, directory.lastIndexOf('/')));
    if (census) void walkToFolder(parent);
    else travel(trail.current.pop() ?? { directory: parent, offset: 0 });
  }
  /** The door of a file, or the gate where a folder begins. */
  function siteOf(path: string) {
    return sites.find(site => site.entry?.path === path) ?? sites.find(site => site.entry && site.gateway?.begins.includes(path));
  }
  function guide(from: string, to: string) {
    const start = siteOf(from), end = siteOf(to);
    if (start && end) return { path: end.key, fork: streetFork(start, end) };
  }
  function visitPlot(plot: Plot) {
    const entry = plot.entry;
    if (!entry) return;
    if (entry.repository) {
      const inner = memberPlace(projectTravel?.places, projectTravel?.currentId, entry);
      if (inner) void region.enter(inner);
      return;
    }
    if (entry.folder) {
      trail.current.push({ directory, offset });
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
  const leaving = useRef<() => Stride>(() => ({}));
  useLayoutEffect(() => {
    leaving.current = () => {
      const { look, free } = location.bookmark;
      return { look, free, keys: [...held.current.keys()], ...(overview && world && { overview: world.viewpoint() }) };
    };
  });
  const graphics = useMemo(() => streetGraphics(setStreetReady, bridge && (() => leaving.current()), town), [bridge, town]);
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
  const life = useRegionLife(projectTravel?.readRegionSquad, region, actorsAvailable && !replay, town);
  // Each gate reports only what this walk has read about its own project.
  const towns = useMemo(() => {
    if (holding) return mapped;
    const roster = !replay && actorsAvailable ? { people, partial: partialRoster, requests: requestCount, partialRequests } : undefined;
    return mapped.map(site => {
      if (!site.project) return site;
      const { id } = site.project, near = life.projects.get(id);
      const read = near?.roster === 'unavailable' ? undefined : near?.roster;
      const town = id === projectTravel?.currentId ? townFacts(rechecking ? undefined : value, roster)
        : townFacts(near?.survey, read?.live ? squadRoster(read) : undefined);
      return town ? { ...site, town } : site;
    });
  }, [holding, mapped, people, partialRoster, requestCount, partialRequests, replay, actorsAvailable, life, projectTravel?.currentId, rechecking, value]);
  const district = useMemo(() => location.lane ? [...towns, location.lane] : towns, [towns, location.lane]);
  // Pin an inspection to the exact admitted reading. Stale routes cannot
  // light back up if a later census reuses the same pair of addresses.
  const [trace, setTrace] = useScopedState<{ graph: typeof graph; id: string; from: string } | undefined>(scope, () => undefined);
  const pipes = useMemo(() => {
    const link = trace && graph && (sameReading(trace.graph, graph) || sameReading(trace.graph, beyond.graph)) && routes.find(r =>
      r.id === trace.id && r.origins?.includes(trace.from));
    return link ? [{ ...link, traceFrom: trace!.from }] : routes;
  }, [routes, graph, beyond.graph, trace]);
  // A refresh reads the same place again. Wait for its answer before the inspection ends.
  useLayoutEffect(() => {
    if (trace && pipes === routes && !rereading) setTrace(undefined);
  }, [pipes, routes, trace, rereading]);
  useLayoutEffect(() => { if (!holding) underfoot.current = district; }, [holding, district]);
  const roads = useMemo(() => [...civicRoads, ...district.map(districtRoute)], [district]);
  const activeId = projectTravel?.currentId ?? '';
  // Pages arrive often and hills never change, so compare what they say.
  const relief = JSON.stringify([...region.hills, ...(value?.hills ? [[activeId, value.hills]] : [])]);
  const ground = useMemo(() => ({ ...landShape(region.table, new Map(JSON.parse(relief))), awaited: region.awaited }),
    [region.table, relief, region.awaited]);
  const start = useCallback(() => {
    if (!holding) graphics.updateDistrict(district, pipes, { workshop, hall, growth }, housing.doors, ground);
    return roads;
  }, [holding, graphics, district, pipes, workshop, hall, growth, housing.doors, ground, roads]);
  const [built, setBuilt] = useState<{ graphics: typeof graphics; world: World }>();
  const opening = !world || built?.graphics !== graphics || built.world !== world;
  // Software rendering can take seconds to show the first frame of a finished coast.
  const [painted, setPainted] = useState<typeof built>();
  const blank = opening || painted !== built;
  useEffect(() => { if (!blank) projectWork?.drawn?.(); }, [blank]);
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
          else {
            // Every frame reports the same object, so only the first one renders the page again.
            const coast = { graphics, world };
            graphics.mount(world, coastalScene, step?.value, () => { if (!cancelled) setPainted(coast); });
            setBuilt(coast);
          }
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
  const partialOwnership = !actorsAvailable || partialRoster || partialLinks;
  const selectedBoat = boats.find(boat => boat.id === choice);
  const boatButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (underway && !boats.some(boat => boat.id === underway)) setSailing(undefined);
    // A peer-only layer has no local berth, but Back can still reach the original boat.
    if (!partialOwnership) {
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
  const posts = useResidentPosts(people, localSites, evidence, place, housing.doors);
  const everyone = useMemo(() => [...posts, ...life.posts], [posts, life.posts]);
  const matched = useMemo(() => [
    ...searchSigns(people, localSites, evidence),
    ...[...life.projects.values()].flatMap(({ roster, sites, survey }) =>
      roster && roster !== 'unavailable' && roster.live ? searchSigns(roster.people, sites, survey) : []),
  ], [people, localSites, evidence, life.projects]);
  useLayoutEffect(() => { graphics.signs(matched); }, [graphics, matched]);
  const [doorstep, setDoorstep] = useScopedState<string | undefined>(scope, () => undefined);
  const { benches, attending, show: showRoom, readPlaces } = useSymbolBench(posts, doorstep, projectWork?.readBench,
    graphics.room, projectWork?.readPlaces);
  useLayoutEffect(() => { graphics.attend(attending); }, [graphics, attending]);
  // Where the walker stood when they last followed a link. The link can go away; the way back stays.
  // `state` is the last conclusion about it, so a reread or another street never hides a withdrawal.
  const [followed, setFollowed] = useScopedState<FollowedLink & {
    key: string; reader: typeof reader; checkoutId: string; sample: readonly RepositoryEntry[]; state?: LinkState;
    arrival: Pick<FileGate, 'pose' | 'route' | 'look'>;
  } | undefined>(scope, () => undefined);
  const link = followed && followed.reader === reader && (!value || followed.checkoutId === value.checkoutId) ? followed : undefined;
  useLayoutEffect(() => {
    if (followed && !link) setFollowed(undefined);
  }, [followed, link]);
  // Once this street's samples leave the link out, read the sample it was followed in again.
  const covered = link && [sample, gateSample].some(paths => linkOwners(link.from, link.to, paths) === link.owners);
  const linkSample = link && !covered && !replay ? link.sample : noEntries;
  const reread = useWorldMap(scope, scope + '<', value, linkSample, noTraffic, linkSample.length ? readGraph : undefined);
  const linkRead = !link || !outing || replay || rechecking ? undefined
    : survey?.error ? 'unverified' : value && linkState(link, [
      { world: map, sample, pending: graphPending, truncated: !!graph?.coverage.truncated },
      { world: beyond.world, sample: gateSample, pending: beyond.graphPending, truncated: !!beyond.graph?.coverage.truncated },
      { world: reread.world, sample: linkSample, pending: reread.graphPending, truncated: !!reread.graph?.coverage.truncated },
    ]);
  const linkNow = link && (linkRead ?? link.state);
  useLayoutEffect(() => {
    if (link && linkNow && linkNow !== link.state) setFollowed({ ...link, state: linkNow });
  }, [link, linkNow]);
  function followLink(key: string, route: WorldRoute, from: string, reading: { generation: string | null; sample: readonly RepositoryEntry[] },
    origin?: string) {
    const { pose, route: road, look } = location.bookmark;
    if (!value || !pose || !road || pose.path !== key) return;
    const to = from === route.from ? route.to : route.from;
    setFollowed({ id: route.id, from, to, ...(origin !== undefined && { origin }), generation: reading.generation,
      owners: linkOwners(from, to, reading.sample), sample: reading.sample, key, reader, checkoutId: value.checkoutId,
      arrival: { pose, route: road, ...(look && { look }) } });
  }
  // A withdrawn link takes its controls with it. Keep the keyboard on the walk, but never take it from elsewhere.
  const linkFocus = useRef<{ control: Element; walk: HTMLElement } | undefined>(undefined);
  const linkControls = {
    onFocus({ target }: FocusEvent) {
      const walk = target.closest<HTMLElement>('.td-walk');
      linkFocus.current = walk ? { control: target, walk } : undefined;
    },
    onBlur({ target }: FocusEvent) {
      // Leaving the window keeps the focused control.
      if (target.ownerDocument.activeElement !== target) linkFocus.current = undefined;
    },
  };
  useLayoutEffect(() => {
    const lost = linkFocus.current;
    if (!lost || lost.control.isConnected) return;
    linkFocus.current = undefined;
    const { activeElement, body } = lost.walk.ownerDocument;
    if (activeElement === body) lost.walk.focus({ preventScroll: true });
  });
  const landing = followed && !replay && (linkNow === 'withdrawn' || linkNow === 'unverified') && <div className="td-coast-pages" {...linkControls}>
    <small>{(followed.origin === undefined ? `Link between ${followed.from} and ${followed.to}`
      : `Link ${followed.origin} → ${followed.origin === followed.from ? followed.to : followed.from}`) +
      (linkNow === 'withdrawn' ? ' is no longer in the verified graph.' : ' can’t be verified now.')}</small>
    {doorstep !== followed.key && !region.course && (sites.some(site => site.key === followed.key)
      ? <button type="button" onClick={() => {
        location.bookmark.manual = true;
        crossing.current = undefined;
        follow?.cancel();
        setRequest(null);
        region.go(followed.key, followed.arrival);
      }}>Return to {followed.from}</button>
      : <small>The door you left is not on a loaded street.</small>)}
    <button type="button" onClick={() => setFollowed(undefined)}>Dismiss</button>
  </div>;
  // Only the walk that Return started completes the return. Stopping or going elsewhere leaves the notice.
  const walked = { ...region, failure: region.failure && survey?.denied ? 'denied' as const : region.failure, finish(success: boolean) {
    if (success && followed && region.course?.arrival === followed.arrival) setFollowed(undefined);
    region.finish(success);
  } };
  /** Agents whose latest file stands somewhere inside a folder. */
  const within = (path: string) => !actorsAvailable || replay ? []
    : [owner, ...neighbors].filter(row => row && doorstepFile(row)?.startsWith(path + '/')) as Resident[];
  function residents({ key, entry, gateway }: Plot) {
    // Agents stand at files. Nobody works at a gate.
    if (!actorsAvailable || replay || gateway || landings.tips.has(key)) return [];
    if (entry) {
      const present = posts.filter(post => post.visit.key === key).map(post => post.row);
      if (follow?.target && follow.destination === key && present.includes(follow.target)) return [follow.target];
      return present;
    }
    if (follow?.target && follow.destination === key) return [follow.target];
    const dedicated = sites.some(site => site.key === key && site.home);
    const home = people.find(row => housing.doors.get(row.actor.id) === key && (dedicated || !doorstepFile(row)));
    if (home) return [home];
    if (key === 'hall' && (value || directory || projectTravel)) return [];
    return !value || key === 'workshop' ? doors.get(key as Address) ?? [] : [];
  }
  const street = { map, graph, graphPending, sample };
  function visitProject(id: string, trigger: HTMLElement) {
    // This control goes with its project. Focus, and any held key, belong to the walk.
    trigger.closest<HTMLElement>('.td-walk')?.focus({ preventScroll: true });
    projectTravel?.visit?.(id);
  }
  function walkFrom(trigger: HTMLElement, key: string) {
    // This control goes with its gate. The keyboard stays with the walk.
    trigger.closest<HTMLElement>('.td-walk')?.focus({ preventScroll: true });
    region.go(key);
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
        {landing && <button type="button" onClick={event => walkFrom(event.currentTarget, landing)}>Walk back to worktree landing</button>}</>);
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
        {tip.prunable && projectWork?.findWorktree && <small>Git cannot find this worktree. {repairHint}</small>}
        {tip.current && projectWork?.worktree && <button type="button" onClick={event => crossWorktree(projectWork.worktree!.leave, event.currentTarget)}>
          Return to the project’s checkout</button>}
        {!worktree && !tip.current && !tip.prunable && tip.checkoutId && projectWork?.findWorktree &&
          <WorktreeLanding key={tip.checkoutId} tip={tip} find={projectWork.findWorktree} enter={crossWorktree} />}
        {worktree && <button type="button" onClick={event => walkFrom(event.currentTarget, worktree.key)}>Walk into worktree · {worktree.project.label}</button>}
      </section>;
    }
    const project = site?.project;
    if (project && projectTravel?.visit) return (
      <section className="td-coast-card td-gate-card td-gate-card-low td-town-card" aria-label="Project gate">
        <strong>{project.label}</strong>
        <small>{project.group} · {project.id}</small>
        {project.id !== projectTravel.currentId && projectTravel.readRegion &&
          <button type="button" onClick={() => { follow?.cancel(); void region.enter(project); }}>Walk into {project.label}</button>}
        {agents(project)}
        {region.notice && <small role="status">{region.notice}</small>}
        {project.id === projectTravel.currentId ? <small>Current project</small> : project.project !== undefined ? <small>{project.path ?? 'Outside the project’s folder'}</small> :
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
          const { gate, query, page } = destination;
          trail.current = [];
          survey?.nearby?.adopt(query, page);
          setLocation({ ...location, directory: query.directory, offset: query.offset });
          region.go(gate.pose.path, gate);
        }, value, location) ?? projectTravel?.picker}
        {projectTravel && directory && <small>{directory}</small>}
        {missedFolder && <small role="status">That folder’s gate could not be verified.</small>}
        {directory && <div><button type="button" onClick={event => parentFolder(event.currentTarget)}>Parent folder</button></div>}
      </section>
    );
    const plot = stops.find(stop => stop.key === key)?.entry;
    const gateway = site?.gateway;
    // A gate on its own lane reads links for its whole folder. Every other door shares its street's sample.
    const own = !!gateway && gateway.kind !== 'wayside';
    const { map, graph, graphPending, sample } = own
      ? { map: beyond.world, graph: beyond.graph, graphPending: beyond.graphPending, sample: gateSample } : street;
    const connections = plot && graph && map.routes.filter(r => r.from === plot.path || r.to === plot.path);
    const unresolved = plot && map.unresolvedByPlot.get(plot.path);
    const showGraph = plot && !workspace && projectWork?.readGraph && (!own || gateSample[0]?.path === plot.path);
    const outsideSample = plot && !own && !sample.some(entry => entry.path === plot.path);
    const restoreSample = plot && (plot.path === focusedPath ||
      outsideSample && entries.some(entry => entry.path === plot.path));
    if (!row && !showGraph && !gateway) return;
    const inside = gateway && plot?.path ? within(plot.path) : [];
    const atTarget = follow?.target && key === follow.destination;
    const path = atTarget ? follow.path : row && (posts.find(post => post.row === row && post.visit.key === key)?.visit.path ??
      doorstepFile(row));
    const name = row && actorLabel(row.actor, discriminators);
    return (
      <section className={'td-coast-card' + (gateway ? ' td-gate-card' : '') + (row ? ' td-gate-card-low' : '')} aria-label={gateway ? 'Neighbourhood entrance' : 'Doorstep'}>
        {row && <>
          <strong>{path ?? name}</strong>
          <small>{[name, checkout?.branch, row.requests ? row.requests + ' pending' : ''].filter(Boolean).join(' · ')}</small>
          <RunningWork row={row} />
          <div data-subject={row.actor.id}>
            {path && selectedId === row.actor.id && inspect && <button type="button" onClick={() => inspect(row.actor, path)}>Open source</button>}
            {!!row.requests && requests && <button type="button" onClick={event => requests(event.currentTarget, row.actor.id)}>Show requests</button>}
            <button type="button" onClick={() => visit(row.actor.id)}>Visit resident</button>
          </div>
        </>}
        {gateway && <>
          <strong>{site!.label}</strong>
          <EntranceCard site={site!} partial={value?.partial ?? true} listed={workspace}
            closed={plot && closedReason(projectTravel?.places, projectTravel?.currentId, plot)}
            reachable={key => sites.some(site => site.key === key)} go={key => { follow?.cancel(); region.go(key); }} />
          {inside.length > 0 && <details>
            <summary>{inside.length} {inside.length === 1 ? 'agent' : 'agents'} last worked here</summary>
            <div>{inside.map(row => <button key={row.actor.id} type="button" onClick={() => visit(row.actor.id)}>
              Visit {actorLabel(row.actor, discriminators)} · {doorstepFile(row)}</button>)}</div>
          </details>}
        </>}
        {site?.profile && <small>{buildingDescription(site.profile)}</small>}
        {plot && <CandidateReview review={review} path={plot.path} inspect={inspectPath} />}
        {showGraph && outsideSample
          ? <small>Outside this street’s graph sample.</small>
          : showGraph && (graphPending ? <small>Reading links…</small>
          : graph?.coverage.noCode && map.state !== 'stale' ? <small>{own ? 'No supported code here, so this folder has no code links.' : 'No supported code on this street, so its doors have no code links.'}</small>
          : !map.generation || !graph ? <>
              <small>{map.state === 'stale' ? 'The code changed. Links are hidden until they are read again.' : 'Links between files can’t be read right now. You can still walk.'}</small>
              {survey && <button type="button" disabled={survey.busy || rechecking} onClick={event => {
                event.currentTarget.closest<HTMLElement>('.td-walk')?.focus({ preventScroll: true });
                survey.refresh();
              }}>Read links again</button>}
            </>
          : <details>
              <summary>{connections?.length ? 'About these links' : own ? 'No imports found between this folder and its neighbours' : 'No imports found here'}</summary>
              {!!connections?.length && <small>Blue lanterns show linked doorsteps in this sample, up to four.</small>}
              {connections?.some(route => route.importers.size) && <small>Gold arrows in the paving point toward the imported code. Imports can include types.</small>}
              {unresolved && <div>
                <strong>Names used here that could not be traced</strong>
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
        {pipes !== routes && <div {...linkControls}>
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
          const remember = (origin?: string) => plot && followLink(key, route, plot.path, { generation: map.generation, sample }, origin);
          return <details key={route.id} {...linkControls}>
            {/* A row that names both ends of a link, as tall as its words. */}
            <summary data-look="row">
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
                onClick={() => {
                  remember(from);
                  setTrace({ graph, id: route.id, from });
                }}>{label}</button>;
            })}
            <button type="button" onClick={() => {
              remember();
              guide(other);
            }}>Guide me to {other}</button>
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
  const berthLabel = (boat: Vessel) => boat.unowned ? boat.label + ' · ' + unlinkedWork(partialOwnership) : boat.label;
  // An empty harbor proves nothing while links are missing.
  const harbor = (boats.length > 0 || harborState || (partialLinks && !replay)) && (
    <section className="td-coast-card td-coast-fleet" aria-label="Harbor pull requests">
      <strong>{[checkout?.name ?? projectTravel?.title, 'Harbor'].filter(Boolean).join(' · ')}</strong>
      {harborState && <small role="status">{harborState}</small>}
      {partialLinks && !replay && <small>Some linked pull requests may be missing</small>}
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
  const knownFiles = [...new Set(stops.flatMap(stop => stop.entry && !stop.entry.folder ? [stop.entry.path] : []))].slice(0, 400);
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
      <PathField known={knownFiles} />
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
      {!entries.length && <small role="status">{offset ? 'This street is no longer available.' : 'No files here.'}</small>}
      {!!entries.length && value.total > surveySize && <small>{offset + 1}–{offset + entries.length} of {value.total}</small>}
      {graphPending && <small>Reading links…</small>}
      {streetReady === false && <small role="alert">The buildings could not be drawn. You can still walk to each file.</small>}
      {workspace ? <small>{value.source === 'workspace' && value.fileLimit ? `Workspace · First ${value.fileLimit.toLocaleString('en-US')} files only` : 'Workspace · Visible entries only'}</small> : value.source === 'indexed' ? (
        <details className="td-street-search td-street-coverage">
          <summary>{value.omitted ? value.omitted + ' files not shown' : 'Some files not shown'}</summary>
          <div>
            <small>Only files that TraceDecay has read appear on these streets.</small>
            {map.state !== 'stale' && graph?.coverage.limitations.map(reason => <small key={reason}>{reason}</small>)}
          </div>
        </details>
      ) : value.partial && <small>Some files not shown</small>}
    </nav>
  );
  const interrupted = survey?.interrupted;
  const retryPage = value ?? (query?.directory === directory && query.offset === offset && !query.branches &&
    !query.search && !query.filesOnly && matchesCheckout(interrupted, expected) &&
    (!previousCheckout || matchesCheckout(interrupted, previousCheckout)) ? interrupted : undefined);
  const directoryRead = reader && retryPage && {
    reader: reader.read,
    address: JSON.stringify([retryPage.checkoutId, retryPage.branch, retryPage.source,
      retryPage.source === 'indexed' ? retryPage.projectId : undefined, directory, offset]),
    verified: !!value,
  };
  const directoryStatus = value ? region.settled ? undefined
    : <small>{region.landFailed ? 'This project’s place on the map could not be read. Retrying shortly.' : 'Finding this project’s place on the map…'}</small> : survey?.busy ? <small>Reading directory…</small>
    : surveyed && expected && !matching
      ? <small>{previousCheckout ? 'These streets were read from another checkout or branch.'
        : 'This thread’s checkout has changed. Reopen the thread to refresh its streets.'}</small>
    : survey?.error ? (
      <nav className="td-coast-pages" aria-label="Repository streets">
        {missedGate && <small role="status">The previous file gate could not be verified.</small>}
        <small>This folder can’t be read right now.</small>
        {survey.denied ? <small>T3 does not allow this view to read project files. Check this connection’s file access, then retry.</small>
          : projectWork?.findWorktree && (
            <details className="td-street-search td-street-coverage">
              <summary>Checkout help</summary>
              <div><small>T3 could not read this checkout. {repairHint}</small></div>
            </details>
          )}
        <button type="button" onClick={event => {
          event.currentTarget.closest<HTMLElement>('.td-walk')?.focus({ preventScroll: true });
          survey.refresh();
        }}>Try again</button>
      </nav>
    ) : undefined;
  function enterRegion(key: string) {
    if (!projectTravel?.readRegion) return;
    const site = sites.find(site => site.key === key);
    if (site?.project && site.project.id !== projectTravel.currentId)
      return { project: site.project, directory: '' };
    if (site?.region && openable(site, site.region.entry))
      return { project: site.region.project, directory: site.region.entry.path };
  }
  // Every civic building has an interior. Its plan is rebuilt from the
  // current survey, residents and graph on each render, so a door never
  // outlives the gate that admitted it. Files keep their own source house.
  function civicSource(key: string): CivicSource | undefined {
    const site = sites.find(site => site.key === key);
    const plot = stops.find(stop => stop.key === key);
    if (!plot) return;
    // A file keeps its own source house, and a folder has no building.
    if (site?.entry || site?.region) return;
    if (site?.project) {
      const { project } = site;
      return { kind: 'project', key, project, current: project.id === projectTravel?.currentId,
        streets: region.sites.flatMap(other => other.region?.project.id === project.id
          && !other.gateway?.glimpse ? [{ key: other.key, entry: other.region.entry }] : []) };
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
          inspect(resident.actor, action.path);
        return;
      case 'inspect':
        if (inspectPath && value && value.checkoutId === action.checkoutId) inspectPath(action.path);
        return;
      case 'walk-to':
        if (!stops.some(stop => stop.key === action.key)) return;
        follow?.cancel();
        region.go(action.key);
        return;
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
    // Enter keeps travelling to other projects.
    const travels = !!enterRegion(road);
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
      show={showRoom} pickDefinition={graphics.pickDefinition} pickStation={graphics.pickStation}
      observations={owner?.actor.files} checkoutId={value?.checkoutId}
      witness={value && (file => changeWitness(people, discriminators, value.checkoutId, file, projectWork))}
      readPlaces={workspace ? undefined : readPlaces} />;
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
      const facts = plot.gateway && plot.entry ? folderFacts(plot.entry) : [];
      const name = [plot.label, ...facts].join(' · ');
      const label = tip ? <>{tipKind(tip)}<small style={{ maxWidth: '100%' }}>{tip.name ?? tip.worktree ?? 'Detached'}</small></>
        : site?.project ? <span>{plot.label}</span>
        : <>{shortName(plot.label)}{facts.length > 0 && <small>{facts.join(' · ')}</small>}</>;
      const rejoin = location.bookmark.free ? 'Back to road, then walk to ' + name : undefined;
      return <button type="button" className="td-town-work td-town-gate" data-look="pin" key={tag.key}
        style={{ left: tag.x, top: tag.y }} aria-label={rejoin ?? 'Walk to ' + name} title={rejoin ?? name}
        data-file={plot.entry && !plot.gateway ? '' : undefined}
        data-folder={plot.gateway ? '' : undefined}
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
    {!overview && world && blank && !stance && <span className="td-town-loading" role="status">Opening streets…</span>}
    <GuidedWalk opening={opening} unavailable={replay || !!(projectWork?.readMap && !reader)} overview={overview} review={review} plots={stops} graphics={graphics} start={start}
    operator={!journey && operator && operator.actorId === traveller?.actor.id ? operator.state : undefined}
    held={held} carried={stance?.keys} bookmark={location.bookmark} exit={exit} traveller={bridge || !actorsAvailable || replay ? undefined : traveller} boats={boats}
    village={{ posts: everyone, matched, benches, attending, stand: setDoorstep, workspace, projects: !!projectTravel, graph: gateSample.length ? beyond.world : map, journey, follow, region: walked, settle,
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
      agents: agentsControl,
      requests: requests && <button type="button" ref={requestsControl} aria-label="Requests" onClick={event => requests(event.currentTarget)}
        data-attention={!!requestCount}
        aria-description={requestCount === undefined ? undefined
          : `${requestCount}${partialRequests ? '+' : ''} pending ${requestCount === 1 && !partialRequests ? 'request' : 'requests'}`}>
        Requests{!!requestCount && <b aria-hidden="true">{requestCount}{partialRequests && '+'}</b>}
      </button>,
      inner: site => site.entry && memberPlace(projectTravel?.places, projectTravel?.currentId, site.entry)?.label,
      shop: actorsAvailable && !replay && owner ? [owner, ...team].filter(row => !follow?.destination || row !== follow.target) : [], harbor, gate, arrive, guide, navigation, landing, directoryStatus, directoryRead, search, symbols }}
    residents={residents} visitResident={id => {
      const post = life.posts.find(({ row }) => row.actor.id === id);
      if (post) region.go(post.visit.key);
      else visit(id);
    }} inspectable={!!inspectPath} hasRooms={!!projectWork?.readPlaces && !workspace && !!value} visit={visitPlot} />
    {overview && mapTags.length > 0 && <CivicLabels />}
  </>;
}
