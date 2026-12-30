import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { ProjectTravel, ProjectWork, RepositorySurvey, TravelPlace } from '../model.ts';
import { fileAddress, gateAddress, openable, regionStreet, surveySize, withoutGlimpses, type DistrictSite } from './coastalDistrict.ts';
import { addresses as landmarks } from './coastalRoutes.ts';
import { useRegionLand } from './regionLand.ts';
import { EntranceCard } from './EntranceCard.tsx';
import { buildingDescription, type BuildingProfile } from './buildingProfile.ts';
import { worldMap } from './worldmap.ts';
import { awaitedRows, discoveryBudget, guessCost, landNeeded, pageBudget, pageRows, reach, retention, rowDistance, rowsNear, streetIndex,
  type PageAddress } from './neighborhood.ts';
import { estateOf, siteKey, terraceLane, type Estate, type Place } from './worldPlan.ts';
import { surveyAuthority, type Course } from './threadTravel.ts';
import { closedReason, memberPlace, ownerOf } from './members.ts';
import type { RouteFailure } from './useThreadTravel.ts';

type Street = {
  project: TravelPlace;
  directory: string;
  offset: number;
  survey: RepositorySurvey;
  occupied: number;
  read: ProjectWork['readPlaces'];
  sites: DistrictSite[];
  /** Census terraces. Absent when the reader supplies no permanent lots. */
  rows?: ReadonlySet<number> | undefined;
  readAt: number;
  structure: 'unread' | 'settled' | 'unavailable';
};

/** Every focused page supplies doors. Only a census can stream the surrounding streets. */
export type HomeStreets = {
  reader: { read: NonNullable<ProjectWork['readMap']> };
  readGraph?: ProjectWork['readGraph'];
  page: RepositorySurvey | undefined;
  streamed: boolean;
  /** The focused survey is already reading this page. */
  pending?: PageAddress | undefined;
};
const root: PageAddress = { directory: '', offset: 0 };
const noStreets: Street[] = [];
const settleDelay = 120, retryDelay = 10_000, freshFor = 120_000;
const unreadNotice = ({ label }: TravelPlace) =>
  'The next streets of ' + (label || 'this project') + ' could not be read. Retrying shortly.';
const civic: ReadonlySet<string> = new Set(landmarks);
const addresses = (page: RepositorySurvey) =>
  JSON.stringify([page.neighbourhood?.row, page.entries.map(({ path, folder, parcel, entrance }) => [path, folder, parcel ?? entrance?.row])]);

function sameCheckout(a: RepositorySurvey, b: RepositorySurvey) {
  return a.checkoutId === b.checkoutId && a.head === b.head && a.branch === b.branch &&
    a.source === b.source && (a.source !== 'indexed' || b.source === 'indexed' && a.generation === b.generation);
}

function sameDirectory(a: RepositorySurvey, b: RepositorySurvey) {
  return a.total === b.total && (a.source === 'indexed' || b.source === 'indexed' || a.directoryRevision === b.directoryRevision);
}

const sameAddress = (a: PageAddress, b: PageAddress | undefined) => a.directory === b?.directory && a.offset === b.offset;

/** Buildings keep their last profile until a new one arrives. A gate has none. */
function decorated(sites: DistrictSite[], profile: (path: string) => BuildingProfile | undefined, before: readonly DistrictSite[] = []) {
  const prior = new Map(before.map(site => [site.key, site.profile]));
  return sites.map(site => {
    const known = site.gateway ? undefined : profile((site.region?.entry ?? site.entry)!.path) ?? prior.get(site.key);
    return known ? { ...site, profile: known } : site;
  });
}

/** A gate seen from another street gives way to the one on its own page. */
function overlapping(all: readonly DistrictSite[]) {
  const sites = all.filter(site => !site.gateway?.glimpse);
  return new Set(sites.map(s => s.key)).size !== sites.length ||
    new Set(sites.map(s => [s.lane, s.x, s.side].join(','))).size !== sites.length;
}

export function useRegionWalk(scope: string, travel: ProjectTravel | undefined, home?: HomeStreets, homeRows = 0,
  /** The host has not listed yet what the page's new owner can read. */
  holding = false, town?: RefObject<HTMLElement | null>) {
  const { places, currentId, readRegion, readRegionGraph: readGraph, regionPlaces } = travel ?? {};
  const canRead = !!readRegion;
  const activeId = currentId ?? '';
  const land = useRegionLand(places, activeId, travel?.readLand, homeRows);
  const { table } = land;
  const homeReader = home?.reader;
  const claim = (project: TravelPlace, address: PageAddress, survey: RepositorySurvey, first: number) =>
    land.claim(project.id, landNeeded(address, survey, first));
  const current = places?.find(place => place.id === currentId);
  const { projects, registry, scopeKey, activeProject } = useMemo(() => {
    const ordered = (places ?? []).filter(place => place.id !== currentId)
      .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    return {
      projects: new Map(ordered.map(project => [project.id, project])),
      registry: JSON.stringify([ordered, land.stamp]),
      scopeKey: JSON.stringify([scope, currentId, current?.generation, canRead]),
      activeProject: current ?? { id: activeId, label: '', group: '' },
    };
  }, [places, currentId, activeId, scope, canRead, land.stamp]);
  const active = useRef<AbortController | undefined>(undefined);
  const pending = useRef(new Map<Street, AbortController>());
  const [world, setWorld] = useState<{
    scopeKey: string; registry: string; readGraph: typeof readGraph; regionPlaces: typeof regionPlaces; streets: Street[];
    canRead: boolean; waiting: boolean;
  }>({ scopeKey, registry, readGraph, regionPlaces, canRead, waiting: holding, streets: [] });
  const [course, walk] = useState<Course & { focus?: { scope: string; activeId: string; revision: string } }>();
  const [failure, fail] = useState<RouteFailure>();
  const [notice, tell] = useState('');
  const streets = world.streets;
  // Reads overlap renders. Admission always checks the streets already admitted.
  const held = useRef(streets);
  useLayoutEffect(() => { held.current = streets; }, [streets]);
  function publish(next: Street[]) {
    held.current = next;
    setWorld(previous => ({ ...previous, streets: next }));
  }
  const open = holding ? noStreets : streets;
  const sites = useMemo(() => withoutGlimpses(open.flatMap(street => street.sites)), [open]);
  // T3 recreates readRegion on render. Its graph and room readers follow the host read capability.
  const sameAuthority = scopeKey === world.scopeKey && readGraph === world.readGraph && regionPlaces === world.regionPlaces;
  // Travel changes which project's doors open, not what stands in the world. The new owner's own list
  // says which projects it can read. Hosts name generations per visit, so every kept street is read again.
  const travelled = world.waiting && !!current && canRead && world.canRead;
  const page = home?.page;
  const focused = (to: string) => page?.entries.some(entry => fileAddress(page.checkoutId, entry.path) === to);
  // A replacement reader starts at the root. Keep only the intended address and revision
  // until it proves the same door again. Its predecessor's streets are withdrawn below.
  const revision = page && surveyAuthority(page);
  const lost: RouteFailure | undefined = !course?.focus ? undefined
    : scope !== course.focus.scope || activeId !== course.focus.activeId ? 'changed'
    : land.failed || land.unplaced ? 'road' : !home ? 'unverified' : home.pending ? undefined
    : revision !== course.focus.revision ? 'changed' : !focused(course.to) ? 'unverified' : undefined;
  const waiting = !!course?.focus && !lost && (!!home?.pending || !land.settled);
  if (holding) {
    if (!world.waiting) setWorld({ ...world, waiting: true });
  } else if (world.waiting || !sameAuthority || registry !== world.registry) {
    const retained = sameAuthority || travelled ? streets.flatMap(street => {
      const active = street.project.id === activeId;
      const project = active ? activeProject : projects.get(street.project.id);
      if (!project || (travelled ? project.label !== street.project.label
        : !active && !project.generation || project.generation !== street.project.generation)) return [];
      // Only a census fixes a door for good. Streets without one belong to the visit that read them.
      if (travelled && !street.rows) return [];
      const sites = decorated(regionStreet(project, street.survey.checkoutId, street.survey.entries,
        table, street.occupied, active, street.survey, street.offset), () => undefined, street.sites);
      return [{ ...street, project, sites,
        ...(travelled && { readAt: 0, structure: street.structure === 'unavailable' ? 'unread' : street.structure,
          read: active || street.survey.source === 'workspace' ? undefined : regionPlaces?.(project.id) }) }];
    }) : [];
    setWorld({ scopeKey, registry, readGraph, regionPlaces, canRead, waiting: false, streets: retained });
    // The walk samples geometry per course. Replan if its destination still stands. The square's own
    // landmarks always do, and a project's gate does while the project is listed. The focused page
    // is already read when a walk to one of its doors starts, but its street is only admitted afterwards.
    const stands = (to: string) => civic.has(to) || [...projects.keys()].some(id => gateAddress(id) === to) ||
      retained.some(street => street.sites.some(site => site.key === to)) ||
      focused(to) || waiting;
    const next = course && !lost && stands(course.to) ? { ...course } : undefined;
    walk(next);
    if (course && !next) fail(lost ?? 'road');
    tell('');
  } else if (lost) {
    walk(undefined);
    fail(lost);
  }
  useLayoutEffect(() => () => {
    for (const request of pending.current.values()) request.abort();
    pending.current.clear();
    halt();
  }, [scopeKey, registry, readGraph, regionPlaces]);
  useLayoutEffect(() => () => active.current?.abort(), [scopeKey, readGraph, regionPlaces]);
  // Places and claims keep arriving while someone walks in. Only a change to the place they enter ends that visit.
  const entering = useRef<TravelPlace | undefined>(undefined);
  useLayoutEffect(() => {
    const place = entering.current;
    if (place && (!place.generation || projects.get(place.id)?.generation !== place.generation)) active.current?.abort();
  }, [projects]);

  // Streaming follows the walker, never the player's choice of page.
  const walker = useRef<{ lane: Place; path: string } | undefined>(undefined);
  const indexes = useRef(new Map<string, ReturnType<typeof streetIndex>>());
  const spent = useRef(new Map<string, number>());
  const resting = useRef(new Map<string, number>());
  const job = useRef<{ controller: AbortController; graph: boolean } | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const destination = useRef<string | undefined>(undefined);
  useLayoutEffect(() => { destination.current = course?.to; });
  function halt() {
    clearTimeout(timer.current);
    job.current?.controller.abort();
    job.current = undefined;
    indexes.current.clear();
    spent.current.clear();
    resting.current.clear();
  }
  function wake(delay: number) {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => stream.current(), delay);
  }
  function indexOf(id: string) {
    let index = indexes.current.get(id);
    if (!index) {
      indexes.current.set(id, index = streetIndex());
      for (const { project, directory, offset, survey, rows } of held.current)
        if (project.id === id && rows) index.record({ directory, offset }, survey, rows);
    }
    return index;
  }
  // The focused page can be between reads. The streets it already admitted keep the checkout readable.
  const readable = () => [...(readRegion ? [...projects.values()].filter(place => !place.closed) : []),
    ...(home && (home.streamed || held.current.some(street => street.project.id === activeId && street.rows)) ? [activeProject] : [])];
  /** `eager` also counts terraces that no page has explained yet, while this stretch of road may still read more. */
  function spansNear(centre: Place, distance: number, eager: boolean) {
    const estates = new Map<string, Estate>();
    for (const { id } of readable()) {
      const estate = estateFor(id);
      if (estate?.length && resting.current.get(id) !== Infinity) estates.set(id, estate);
    }
    return rowsNear(centre, distance, estates, (id, row) => {
      const index = indexOf(id);
      return index.inhabited(row) || eager && !index.complete && (spent.current.get(id) ?? 0) < discoveryBudget;
    });
  }
  const estateFor = (id: string) => id === activeId ? estateOf(table, id) : land.latest(id);
  const atGate = (id: string) => walker.current?.path === gateAddress(id);
  // Keep the street underfoot, the one ahead of a course and the first street behind a gate.
  // A gate seen from another street keeps that street only until its own page is here.
  const occupied = (street: Street) => atGate(street.project.id) && sameAddress(street, root) ||
    [walker.current?.path, destination.current].some(key => {
      const site = key && street.sites.find(site => site.key === key);
      return !!site && !(site.gateway?.glimpse && held.current.some(other => other.sites.some(own => own.key === key && !own.gateway?.glimpse)));
    });
  const streetAt = (id: string, address: PageAddress) =>
    held.current.find(street => street.project.id === id && sameAddress(street, address));
  function withdraw(id: string) {
    for (const street of held.current) if (street.project.id === id) retireGraph(street);
    indexes.current.delete(id);
    publish(held.current.filter(street => street.project.id !== id));
  }
  function distanceTo(street: Street, centre: Place) {
    const estate = estateFor(street.project.id);
    return !estate || !street.rows ? 0 : rowDistance(estate, street.rows, centre);
  }
  function trim(centre: Place) {
    const spans = spansNear(centre, retention, false);
    // Streets without a census have no address to return to, so only an explicit visit replaces them.
    const streamed = held.current.filter(street => street.rows && !occupied(street));
    const nearby = streamed.filter(({ project, rows }) => {
      const span = spans.get(project.id);
      return span && [...rows!].some(row => row >= span.low && row <= span.high);
    });
    const kept = new Set(nearby.sort((a, b) => distanceTo(a, centre) - distanceTo(b, centre))
      .slice(0, Math.max(0, pageBudget - (held.current.length - streamed.length))));
    if (kept.size === streamed.length) return;
    for (const street of streamed) if (!kept.has(street)) retireGraph(street);
    publish(held.current.filter(street => !street.rows || occupied(street) || kept.has(street)));
  }
  function admit(project: TravelPlace, address: PageAddress, survey: RepositorySurvey, profiles?: ReadonlyMap<string, BuildingProfile>) {
    const rows = pageRows(survey, address.offset);
    if (!rows) return;
    let prior = held.current.filter(street => street.project.id === project.id);
    const same = streetAt(project.id, address);
    if (prior.some(street => !sameCheckout(street.survey, survey) ||
        street.directory === address.directory && !sameDirectory(street.survey, survey)) ||
        same && addresses(same.survey) !== addresses(survey)) {
      withdraw(project.id);
      prior = [];
    }
    indexOf(project.id).record(address, survey, rows);
    const known = prior.length ? same : undefined;
    const active = project.id === activeId;
    const sites = decorated(regionStreet(project, survey.checkoutId, survey.entries, claim(project, address, survey, 0), 0, active,
      survey, address.offset),
      path => profiles?.get(path), known?.sites);
    if (!sites.length) return;
    const others = held.current.filter(street => street !== known);
    if (overlapping(others.flatMap(street => street.sites).concat(sites))) {
      resting.current.set(project.id, Infinity);
      tell(project.label + ' shares a checkout or street with another project.');
      return;
    }
    const street: Street = { project, ...address, survey, occupied: 0, rows, sites, readAt: Date.now(),
      structure: profiles?.size ? 'settled' : known?.structure ?? 'unread',
      read: active || survey.source === 'workspace' ? undefined : known?.read ?? regionPlaces?.(project.id) };
    publish(known ? held.current.map(row => row === known ? street : row) : [...held.current, street]);
  }

  type Job = { project: TravelPlace; address: PageAddress; distance: number; cost?: number };
  function nextPage(centre: Place): Job | undefined {
    const spans = spansNear(centre, reach, true);
    const wanted: Job[] = [], unread: Job[] = [];
    for (const project of readable()) {
      if ((resting.current.get(project.id) ?? 0) > Date.now()) continue;
      const estate = estateFor(project.id), span = spans.get(project.id);
      if (atGate(project.id) && !streetAt(project.id, root)) wanted.push({ project, address: root, distance: 0 });
      if (!span || !estate) continue;
      const index = indexOf(project.id);
      const pending = (page: PageAddress) => project.id === activeId && sameAddress(page, home?.pending);
      for (const { directory, offset, rows } of index.near(span)) if (!pending({ directory, offset }))
        wanted.push({ project, address: { directory, offset }, distance: rowDistance(estate, rows, centre) });
      const next = (spent.current.get(project.id) ?? 0) < discoveryBudget ? index.unread(span) : undefined;
      if (next && !pending(next)) unread.push({ project, address: { directory: next.directory, offset: next.offset }, cost: next.guess ? guessCost : 1,
        distance: rowDistance(estate, [span.low, span.high], centre) });
    }
    const nearest = (a: Job, b: Job) => a.distance - b.distance;
    const stale = Date.now() - freshFor;
    // A page that would be the first one released again must not be read.
    const full = held.current.length >= pageBudget;
    const furthest = Math.max(-1, ...held.current.filter(street => street.rows && !occupied(street))
      .map(street => distanceTo(street, centre)));
    const missing = wanted.sort(nearest).filter(({ project, address, distance }) => {
      const street = streetAt(project.id, address);
      return street ? street.readAt < stale && !occupied(street) : !full || distance < furthest;
    });
    return missing[0] ?? unread.sort(nearest)[0];
  }
  async function streamPage({ project, address, cost }: Job, signal: AbortSignal) {
    if (cost) spent.current.set(project.id, (spent.current.get(project.id) ?? 0) + cost);
    const query = { ...address, branches: false };
    try {
      const survey = await (project.id === activeId && home ? home.reader.read(query, signal) : readRegion!(project.id, query, signal));
      if (signal.aborted) return;
      const anchor = project.id === activeId ? home?.page : undefined;
      if (survey.entries.length > surveySize || survey.source === 'indexed' && survey.projectId !== project.id ||
          anchor && !sameCheckout(anchor, survey)) throw new Error('Wrong street');
      if (!pageRows(survey, address.offset)) {
        resting.current.set(project.id, Infinity);
        return;
      }
      admit(project, address, survey);
      tell(before => before === unreadNotice(project) ? '' : before);
    } catch {
      if (signal.aborted) return;
      // Loaded doors keep their last verified page. Forget the route ahead and find it again.
      indexes.current.delete(project.id);
      resting.current.set(project.id, Date.now() + retryDelay);
      tell(unreadNotice(project));
    }
  }
  async function streamProfiles(street: Street, signal: AbortSignal) {
    const read = street.project.id === activeId ? home?.readGraph
      : readGraph && ((query: Parameters<typeof readGraph>[1], signal: AbortSignal) => readGraph(street.project.id, query, signal));
    let sites = street.sites;
    if (read) {
      const { survey } = street;
      try {
        const graph = await read({ checkoutId: survey.checkoutId, head: survey.head, paths: survey.entries.map(entry => entry.path),
          ...(survey.source === 'indexed' && { projectId: survey.projectId, generation: survey.generation }) }, signal);
        const { profiles } = worldMap(survey.entries, survey, graph);
        sites = decorated(sites, path => profiles.get(path));
      } catch {
        // Undecorated buildings are still doors. Only their structure is unavailable.
      }
      if (signal.aborted) return;
    }
    publish(held.current.map(row => row === street ? { ...row, sites, structure: 'settled' } : row));
  }
  async function run() {
    const centre = walker.current?.lane;
    if (centre === undefined || job.current || (town?.current?.ownerDocument ?? document).hidden) return;
    trim(centre);
    const next = nextPage(centre);
    const street = next ? undefined : held.current.find(row => row.rows && row.structure === 'unread' &&
      !pending.current.has(row) && row.survey !== home?.page);
    if (!next && !street) {
      // Every step replaces the timer, so the end of a rest is set again here.
      const rests = readable().map(({ id }) => resting.current.get(id) ?? 0).filter(until => until > Date.now() && until < Infinity);
      if (rests.length) wake(Math.min(...rests) - Date.now());
      return;
    }
    const current = job.current = { controller: new AbortController(), graph: !next };
    if (next) await streamPage(next, current.controller.signal);
    else await streamProfiles(street!, current.controller.signal);
    if (job.current !== current) return;
    job.current = undefined;
    stream.current();
  }
  const stream = useRef<() => void>(() => {});
  useLayoutEffect(() => { stream.current = () => { void run(); }; });
  // A changed registry stops pending reads. Resume from the walker's place.
  useLayoutEffect(() => { if (walker.current) wake(settleDelay); }, [scopeKey, registry, readGraph, regionPlaces, homeReader]);
  /** Report where the walker stands. Nearby streets load ahead and distant ones are released behind. */
  const approach = useCallback((lane: Place | undefined, path: string) => {
    const before = walker.current;
    // Back on the quay the loaded streets stay, but nothing more is read.
    if (lane === undefined) {
      if (!before) return;
      walker.current = undefined;
      clearTimeout(timer.current);
      job.current?.controller.abort();
      job.current = undefined;
      return;
    }
    walker.current = { lane, path };
    const moved = before?.lane.index !== lane.index || before.lane.column !== lane.column;
    if (!moved && before.path === path) return;
    if (moved) spent.current.clear();
    if (job.current?.graph) {
      job.current.controller.abort();
      job.current = undefined;
    }
    // An express walk crosses many lanes. Read only where it slows down.
    wake(settleDelay);
  }, []);
  useEffect(() => {
    const doc = town?.current?.ownerDocument ?? document;
    const resume = () => { if (!doc.hidden) stream.current(); };
    doc.addEventListener('visibilitychange', resume);
    return () => doc.removeEventListener('visibilitychange', resume);
  }, [town]);
  // The focused page is already verified. Losing focus must not take its doors away.
  const adopt = useCallback((address: PageAddress, survey: RepositorySurvey, profiles?: ReadonlyMap<string, BuildingProfile>) => {
    latestAdmit.current(address, survey, profiles);
  }, []);
  const latestAdmit = useRef<typeof adopt>(() => {});
  useLayoutEffect(() => {
    latestAdmit.current = (address, survey, profiles) => {
      if (!homeReader) return;
      resting.current.delete(activeId);
      admit(activeProject, address, survey, profiles);
      stream.current();
    };
  });
  const authority = useRef({ homeReader, activeId });
  useLayoutEffect(() => {
    const before = authority.current;
    authority.current = { homeReader, activeId };
    // Travel has already kept the streets that its new owner can read.
    if (before.homeReader === homeReader || before.activeId !== activeId) return;
    job.current?.controller.abort();
    job.current = undefined;
    resting.current.delete(activeId);
    indexes.current.delete(activeId);
    // A scope change has already replaced the streets. Filter those, never the copy this effect closed over.
    const others = (rows: Street[]) => rows.some(row => row.project.id === activeId)
      ? rows.filter(row => row.project.id !== activeId) : rows;
    held.current = others(held.current);
    setWorld(previous => {
      const streets = others(previous.streets);
      return streets === previous.streets ? previous : { ...previous, streets };
    });
  }, [homeReader]);

  function cancel() {
    active.current?.abort();
    active.current = undefined;
    walk(undefined);
    fail(undefined);
    tell('');
  }
  function go(to: string, arrival?: Course['arrival']) {
    cancel();
    walk({ to, ...(arrival && { arrival }), ...(revision && focused(to) && { focus: { scope, activeId, revision } }) });
  }
  function retireGraph(street: Street) {
    pending.current.get(street)?.abort();
    pending.current.delete(street);
  }
  /** Load the street that holds a file of another checkout. The caller walks to the door it returns. */
  async function find(destination: TravelPlace, path: string, signal: AbortSignal) {
    const project = projects.get(destination.id);
    if (!readRegion || !project || destination.closed) return;
    const directory = path.split('/').slice(0, -1).join('/');
    const survey = await readRegion(project.id, { directory, locate: path, offset: 0, branches: false }, signal);
    signal.throwIfAborted();
    const index = survey.entries.findIndex(entry => entry.path === path && !entry.folder);
    const ordinal = survey.entries[index]?.ordinal;
    if (ordinal === undefined || survey.entries.length > surveySize) return;
    resting.current.delete(project.id);
    admit(project, { directory, offset: ordinal - index }, survey);
    const key = fileAddress(survey.checkoutId, path);
    return held.current.some(street => street.sites.some(site => site.key === key)) ? key : undefined;
  }
  async function enter(destination: TravelPlace, directory = '', offset = 0) {
    const inner = directory ? ownerOf(places, destination.id, directory + '/') : undefined;
    if (inner) return enter(inner.place, inner.path.replace(/\/$/, ''));
    const project = projects.get(destination.id);
    if (!readRegion || !project || project.closed) return;
    cancel();
    function invalidate(message: string) {
      withdraw(destination.id);
      tell(message);
    }
    const controller = new AbortController();
    active.current = controller;
    entering.current = project;
    tell('Reading ' + project.label + '…');
    try {
      const survey = await readRegion(project.id, { directory, offset, branches: false }, controller.signal);
      if (controller.signal.aborted) return;
      const prior = held.current.filter(street => street.project.id === project.id);
      if (survey.source === 'indexed' && survey.projectId !== project.id) throw new Error('Wrong project');
      if (prior.some(street => !sameCheckout(street.survey, survey))) {
        invalidate('Checkout changed. Re-enter the project to refresh its streets.');
        return;
      }
      const known = prior.find(street => street.directory === directory && street.offset === offset);
      // The same HEAD and total can still have different doors on an earlier page.
      if (prior.some(street => street.directory === directory && !sameDirectory(street.survey, survey)) || (known && addresses(known.survey) !== addresses(survey))) {
        invalidate('Directory changed. Re-enter the project to refresh its streets.');
        return;
      }
      if (survey.entries.length > surveySize) throw new Error('Street exceeds the survey limit');
      const last = prior.at(-1);
      const nextLot = last ? last.occupied + last.sites.length : 0;
      const rows = pageRows(survey, offset);
      const occupied = rows ? 0 : known?.occupied ?? (last?.directory === directory ? nextLot : Math.ceil(nextLot / surveySize) * surveySize);
      const settled = claim(project, { directory, offset }, survey, occupied);
      if (!settled.land.get(project.id)?.length) return tell(project.label + ' has no place on the map yet. Try again shortly.');
      const next = regionStreet(project, survey.checkoutId, survey.entries, settled, occupied, false, survey, offset);
      if (!next.length) return tell(survey.partial ? 'No surveyed doors in this partial survey.' : 'No surveyed doors here.');
      const others = held.current.filter(street => street !== known).flatMap(street => street.sites);
      if (others.some(site => site.region?.project.id !== project.id && next.some(door => door.key === site.key))) {
        tell(project.label + ' shares a checkout with another project.');
        return;
      }
      if (overlapping(others.concat(next))) {
        invalidate('Directory changed. Re-enter the project to refresh its streets.');
        return;
      }
      // A visit admits doors immediately. A slow or refused graph read must
      // neither stall the walk nor reuse the previous visit's evidence.
      if (rows) indexOf(project.id).record({ directory, offset }, survey, rows);
      if (rows) resting.current.delete(project.id);
      else resting.current.set(project.id, Infinity);
      const canProfile = readGraph && survey.source !== 'workspace';
      const fresh: Street = { project, directory, offset, survey, occupied, sites: next, rows, readAt: Date.now(),
        structure: canProfile ? 'unread' : 'settled',
        read: survey.source === 'workspace' ? undefined : regionPlaces?.(project.id) };
      if (known) retireGraph(known);
      publish(known ? held.current.map(row => row === known ? fresh : row) : [...held.current, fresh]);
      const gate = survey.entrance && fileAddress(survey.checkoutId, survey.entrance.path);
      go((next.find(site => site.key === gate) ?? next[0]!).key);
      if (!canProfile) return;
      const request = new AbortController();
      pending.current.set(fresh, request);
      let sites = fresh.sites;
      let structure: Street['structure'] = 'settled';
      try {
        const graph = await readGraph(project.id, {
          checkoutId: survey.checkoutId, head: survey.head, paths: survey.entries.map(entry => entry.path),
          ...(survey.source === 'indexed' && { projectId: survey.projectId, generation: survey.generation }),
        }, request.signal);
        if (request.signal.aborted) return;
        const { profiles } = worldMap(survey.entries, survey, graph);
        if (profiles.size) sites = decorated(sites, path => profiles.get(path));
      } catch {
        structure = 'unavailable';
      } finally {
        pending.current.delete(fresh);
        if (!request.signal.aborted)
          publish(held.current.map(row => row === fresh ? { ...row, sites, structure } : row));
      }
    } catch {
      if (!controller.signal.aborted) invalidate('Project streets unavailable. Try again.');
    }
  }
  function gate(site: DistrictSite, life?: ReactNode) {
    if (!site.region) return;
    const { project, entry } = site.region;
    const { street } = directories.get(site.key)!;
    const status = notice || (street.structure === 'unavailable' ? 'Project structure unavailable. You can still explore.' : '');
    const next = street.offset + street.sites.length;
    const inner = memberPlace(places, project.id, entry), closed = closedReason(places, project.id, entry);
    return <section className="td-coast-card td-gate-card" aria-label="Project street">
      <strong>{site.label}</strong>
      <small>{project.id} · {street.survey.branch ?? street.survey.checkoutId}
        {!entry.folder && street.survey.partial && ' · Partial survey'}</small>
      <EntranceCard site={site} partial={street.survey.partial} listed={street.survey.source === 'workspace'} closed={closed}
        reachable={key => directories.has(key)} go={go} />
      {site.profile && <small>{buildingDescription(site.profile)}</small>}
      <div>
        {inner ? <button type="button" onClick={() => void enter(inner)}>Walk into {inner.label}</button>
          : openable(site, entry) && <button type="button" onClick={() => void enter(project, entry.path)}>Walk into folder</button>}
        {!street.rows && next < street.survey.total && <button type="button"
          onClick={() => void enter(project, street.directory, next)}>Walk to next street</button>}
        <button type="button" onClick={() => go(JSON.stringify(['project', project.id]))}>Walk back to gate</button>
      </div>
      {life}
      {status && <small role="status">{status}</small>}
    </section>;
  }
  // Each page repeats its project's hills. The latest reading holds every earlier one.
  const hills = useMemo(() => new Map(open.flatMap(({ project, survey }) => survey.hills ? [[project.id, survey.hills] as const] : [])), [open]);
  // Pages arrive often. The ground only changes when a different lane is waiting.
  const awaiting = JSON.stringify([...new Set(open.flatMap(({ project, survey, offset, rows }) =>
    rows ? awaitedRows(survey, offset, rows).flatMap(row => {
      const site = terraceLane(estateOf(table, project.id), row);
      return site ? [siteKey(site.column, site.lane)] : [];
    }) : []))].sort());
  const awaited = useMemo(() => new Set<string>(JSON.parse(awaiting)), [awaiting]);
  const homeStreets = useMemo(() => open.filter(street => street.project.id === activeId), [open, activeId]);
  // A gate's own page comes last, so it replaces a glimpse of the same gate.
  const directories = useMemo(() => new Map([true, false].flatMap(glimpse => open.filter(street => street.project.id !== activeId)
    .flatMap(street => street.sites.filter(site => !!site.gateway?.glimpse === glimpse)
      .map(site => [site.key, { site, street, survey: street.survey, read: street.read }] as const)))), [open, activeId]);
  return { approach, adopt, homeStreets, sites, hills, awaited, gate, enter, find, notice, course, waiting, failure, cancel, go, directories, table, withdraw, settled: land.settled, landFailed: land.failed,
    finish(success: boolean) {
      walk(undefined);
      if (!success) fail('road');
    },
  };
}
