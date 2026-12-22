import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ProjectTravel, ProjectWork, RepositorySurvey, TravelPlace } from '../model.ts';
import { gateAddress, regionStreet, surveySize, type DistrictSite } from './coastalDistrict.ts';
import { useRegionLand } from './regionLand.ts';
import { placeNames } from '../placeNames.ts';
import { FolderScale } from './FolderScale.tsx';
import { buildingDescription, type BuildingProfile } from './buildingProfile.ts';
import { worldMap } from './worldmap.ts';
import { discoveryBudget, guessCost, landNeeded, pageBudget, pageRows, reach, retention, rowDistance, rowsNear, streetIndex,
  type PageAddress } from './neighborhood.ts';
import { estateOf, type Estate, type Place } from './worldPlan.ts';
import type { Course } from './threadTravel.ts';
import { routeFailures } from './useThreadTravel.ts';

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
  /** When a project change carried this street over. Absent once the new visit has read it. */
  keptAt?: number;
  /** A structure read has been requested for these buildings. */
  profiled: boolean;
};

/**
 * The active checkout streams from the reader that serves its focused street.
 * An indexed reader serves one directory at a time, so its owner omits the page.
 */
export type HomeStreets = {
  reader: { read: NonNullable<ProjectWork['readMap']> };
  readGraph?: ProjectWork['readGraph'];
  page: RepositorySurvey | undefined;
  /** The focused survey is already reading this page. */
  pending?: PageAddress | undefined;
};
const root: PageAddress = { directory: '', offset: 0 };
const noStreets: Street[] = [];
const settleDelay = 120, retryDelay = 10_000, freshFor = 120_000;
/** A kept street that no read has confirmed by then is taken away, whatever the reads say. */
export const confirmWithin = 30_000;
const confirmRetry = 3_000;
const refused = (error: unknown) => error instanceof Error && error.cause === 'refused';
const addresses = (page: RepositorySurvey) =>
  JSON.stringify(page.entries.map(({ path, folder, parcel }) => [path, folder, parcel]));

function sameCheckout(a: RepositorySurvey, b: RepositorySurvey) {
  return a.checkoutId === b.checkoutId && a.head === b.head && a.branch === b.branch &&
    a.source === b.source && (a.source !== 'indexed' || b.source === 'indexed' && a.generation === b.generation);
}

function sameDirectory(a: RepositorySurvey, b: RepositorySurvey) {
  return a.total === b.total && (a.source === 'indexed' || b.source === 'indexed' || a.directoryRevision === b.directoryRevision);
}

const branchName = ({ branch, source }: RepositorySurvey) => branch ?? (source === 'workspace' ? 'Folder without Git' : 'Detached checkout');
const sameAddress = (a: PageAddress, b: PageAddress | undefined) => a.directory === b?.directory && a.offset === b.offset;

/** Sites follow the order of their page's entries. Buildings keep their last profile until a new one arrives. */
function decorated(sites: DistrictSite[], profile: (path: string, index: number) => BuildingProfile | undefined) {
  return sites.map((site, i) => {
    const known = profile((site.region?.entry ?? site.entry)!.path, i);
    return known ? { ...site, profile: known } : site;
  });
}

function overlapping(sites: readonly DistrictSite[]) {
  return new Set(sites.map(s => s.key)).size !== sites.length ||
    new Set(sites.map(s => [s.lane, s.x, s.side].join(','))).size !== sites.length;
}

export function useRegionWalk(scope: string, travel: ProjectTravel | undefined, home?: HomeStreets, homeRows = 0,
  /** The host has not listed yet what the page's new owner can read. */
  holding = false) {
  const { places, currentId, readRegion, readRegionGraph: readGraph, regionPlaces } = travel ?? {};
  const canRead = !!readRegion;
  const activeId = currentId ?? '';
  const land = useRegionLand(places, activeId, travel?.readLand, homeRows);
  const { table } = land;
  const homeReader = home?.reader;
  const claim = (project: TravelPlace, address: PageAddress, survey: RepositorySurvey, first: number) =>
    land.claim(project.id, landNeeded(address, survey, first));
  const current = places?.find(place => place.id === currentId);
  const names = useMemo(() => placeNames(places ?? []), [places]);
  const nameOf = (project: TravelPlace) => names.get(project.id) ?? project.label;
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
  const [course, walk] = useState<Course>();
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
  const sites = useMemo(() => open.flatMap(street => street.sites), [open]);
  // T3 recreates readRegion on render. Its graph and room readers follow the host read capability.
  const sameAuthority = scopeKey === world.scopeKey && readGraph === world.readGraph && regionPlaces === world.regionPlaces;
  // Travel changes which project's doors open, not what stands in the world. The new owner's own list
  // says which projects it can read. Hosts name generations per visit, so every kept street is confirmed again.
  const travelled = world.waiting && !!current && canRead && world.canRead;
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
        table, street.occupied, active), (_, i) => street.sites[i]?.profile);
      return [{ ...street, project, sites,
        ...(travelled && { keptAt: street.keptAt ?? Date.now(), read: active || street.survey.source === 'workspace' ? undefined : regionPlaces?.(project.id) }) }];
    }) : [];
    setWorld({ scopeKey, registry, readGraph, regionPlaces, canRead, waiting: false, streets: retained });
    // The walk samples geometry per course. Replan if its door still exists.
    walk(course && retained.some(street => street.sites.some(site => site.key === course.to)) ? { ...course } : undefined);
    tell('');
  }
  useLayoutEffect(() => () => {
    active.current?.abort();
    for (const request of pending.current.values()) request.abort();
    pending.current.clear();
    halt();
    stopChecks();
  }, [scopeKey, registry, readGraph, regionPlaces]);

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
  const readable = () => [...(readRegion ? projects.values() : []),
    ...(home && (home.page || held.current.some(street => street.project.id === activeId && street.rows)) ? [activeProject] : [])];
  /** `eager` also counts terraces that no page has explained yet, while this stretch of road may still read more. */
  function spansNear(centre: Place, distance: number, eager: boolean) {
    const estates = new Map<string, Estate>();
    for (const { id } of readable()) {
      const estate = estateFor(id);
      if (estate?.length && resting.current.get(id) !== Infinity) estates.set(id, estate);
    }
    return rowsNear(centre, distance, estates, (id, row) => {
      const index = indexOf(id);
      return index.settled(row) || eager && !index.complete && (spent.current.get(id) ?? 0) < discoveryBudget;
    });
  }
  const estateFor = (id: string) => id === activeId ? estateOf(table, id) : land.latest(id);
  const atGate = (id: string) => walker.current?.path === gateAddress(id);
  // Keep the street underfoot, the one ahead of a course and the first street behind a gate.
  const occupied = (street: Street) => atGate(street.project.id) && sameAddress(street, root) ||
    street.sites.some(site => site.key === walker.current?.path || site.key === destination.current);
  const streetAt = (id: string, address: PageAddress) =>
    held.current.find(street => street.project.id === id && sameAddress(street, address));
  /** The gate to stand at when the street underfoot is taken away. */
  const retreats = useRef<ReadonlyMap<string, string>>(new Map());
  function release(gone: readonly Street[]) {
    if (!gone.length) return;
    for (const street of gone) {
      retireGraph(street);
      indexes.current.delete(street.project.id);
    }
    retreats.current = new Map(gone.flatMap(({ project, sites }) => sites.map(site => [site.key, gateAddress(project.id)] as const)));
    publish(held.current.filter(street => !gone.includes(street)));
  }
  const withdraw = (id: string) => release(held.current.filter(street => street.project.id === id));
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
    const rows = pageRows(survey);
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
    const sites = decorated(regionStreet(project, survey.checkoutId, survey.entries, claim(project, address, survey, 0), 0, active),
      (path, i) => profiles?.get(path) ?? known?.sites[i]?.profile);
    if (!sites.length) return;
    const others = held.current.filter(street => street !== known);
    if (overlapping(others.flatMap(street => street.sites).concat(sites))) {
      resting.current.set(project.id, Infinity);
      tell(nameOf(project) + ' shares a checkout or street with another project.');
      return;
    }
    const street: Street = { project, ...address, survey, occupied: 0, rows, sites, readAt: Date.now(),
      profiled: !!profiles?.size || !!known?.profiled,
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
      return street ? street.keptAt === undefined && street.readAt < stale && !occupied(street) : !full || distance < furthest;
    });
    return missing[0] ?? unread.sort(nearest)[0];
  }
  async function readPage(project: TravelPlace, address: PageAddress, signal: AbortSignal) {
    const query = { ...address, branches: false };
    const survey = await (project.id === activeId && home ? home.reader.read(query, signal) : readRegion!(project.id, query, signal));
    signal.throwIfAborted();
    if (survey.entries.length > surveySize || survey.source === 'indexed' && survey.projectId !== project.id)
      throw new Error('Wrong street', { cause: 'refused' });
    const anchor = project.id === activeId ? home?.page : undefined;
    if (anchor && !sameCheckout(anchor, survey)) throw new Error('Wrong checkout');
    return survey;
  }
  function refuse(project: TravelPlace) {
    withdraw(project.id);
    resting.current.set(project.id, Date.now() + retryDelay);
    tell(nameOf(project) + ' can no longer be read, so its streets were taken away.');
  }
  async function streamPage({ project, address, cost }: Job, signal: AbortSignal) {
    if (cost) spent.current.set(project.id, (spent.current.get(project.id) ?? 0) + cost);
    try {
      const survey = await readPage(project, address, signal);
      if (!pageRows(survey)) {
        resting.current.set(project.id, Infinity);
        return;
      }
      admit(project, address, survey);
    } catch (error) {
      if (signal.aborted) return;
      if (refused(error)) {
        refuse(project);
        return wake(retryDelay);
      }
      // Loaded doors keep their last verified page. Forget the route ahead and find it again.
      indexes.current.delete(project.id);
      resting.current.set(project.id, Date.now() + retryDelay);
      tell('The next streets of ' + (project.label || 'this project') + ' could not be read. Retrying shortly.');
      wake(retryDelay);
    }
  }
  // Streets kept from the last visit are confirmed on their own, wherever the walker is. Each project
  // has one read at a time, so a slow one cannot use up the time of the others.
  const checks = useRef(new Map<string, AbortController>());
  const rechecks = useRef(new Map<string, number>());
  const clock = useRef<ReturnType<typeof setTimeout>>(undefined);
  function stopChecks() {
    clearTimeout(clock.current);
    for (const check of checks.current.values()) check.abort();
    checks.current.clear();
    rechecks.current.clear();
  }
  function stopCheck(id: string) {
    checks.current.get(id)?.abort();
    checks.current.delete(id);
  }
  function confirmKept() {
    clearTimeout(clock.current);
    if (document.hidden) return;
    const now = Date.now();
    const kept = held.current.filter(street => street.keptAt !== undefined);
    const late = kept.filter(street => street.keptAt! + confirmWithin <= now);
    for (const { project } of late) {
      stopCheck(project.id);
      resting.current.set(project.id, now + retryDelay);
      tell('The streets of ' + nameOf(project) + ' could not be checked, so they were taken away.');
    }
    release(late);
    let next = Infinity;
    for (const street of kept) {
      if (late.includes(street)) continue;
      next = Math.min(next, street.keptAt! + confirmWithin);
      const { id } = street.project;
      // The focused survey is already reading its own page.
      const waits = id === activeId ? !home || sameAddress(street, home.pending) : !readRegion;
      if (waits || checks.current.has(id)) continue;
      const again = rechecks.current.get(id) ?? 0;
      if (again > now) next = Math.min(next, again);
      else void confirm(street);
    }
    if (next < Infinity) clock.current = setTimeout(() => confirmation.current(), next - now);
  }
  async function confirm({ project, directory, offset, sites }: Street) {
    const { id } = project, address = { directory, offset };
    const check = new AbortController();
    checks.current.set(id, check);
    try {
      const survey = await readPage(project, address, check.signal);
      if (pageRows(survey)) admit(project, address, survey);
      // The answer has no place for this street any more.
      if (streetAt(id, address)?.keptAt !== undefined) withdraw(id);
      const doors = new Set(held.current.flatMap(street => street.sites.map(site => site.key)));
      if (sites.some(site => !doors.has(site.key))) tell(nameOf(project) + ' has changed. Its old streets were taken away.');
    } catch (error) {
      if (check.signal.aborted) return;
      if (refused(error)) refuse(project);
      else rechecks.current.set(id, Date.now() + confirmRetry);
    }
    if (checks.current.get(id) !== check) return;
    checks.current.delete(id);
    confirmation.current();
  }
  const confirmation = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    confirmation.current = confirmKept;
    confirmKept();
  });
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
    publish(held.current.map(row => row === street ? { ...row, sites, profiled: true } : row));
  }
  async function run() {
    const centre = walker.current?.lane;
    if (centre === undefined || job.current || document.hidden) return;
    trim(centre);
    const next = nextPage(centre);
    const street = next ? undefined : held.current.find(row => row.rows && !row.profiled && row.survey !== home?.page);
    if (!next && !street) return;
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
    const resume = () => {
      if (document.hidden) return stopChecks();
      // Nobody saw the streets while the page was hidden. Their time to be confirmed starts now.
      const now = Date.now();
      if (held.current.some(street => street.keptAt !== undefined))
        publish(held.current.map(street => street.keptAt === undefined ? street : { ...street, keptAt: now }));
      confirmation.current();
      stream.current();
    };
    document.addEventListener('visibilitychange', resume);
    return () => document.removeEventListener('visibilitychange', resume);
  }, []);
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
    stopCheck(activeId);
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
    tell('');
  }
  function go(to: string, arrival?: Course['arrival']) {
    cancel();
    walk({ to, ...(arrival && { arrival }) });
  }
  function retireGraph(street: Street) {
    pending.current.get(street)?.abort();
    pending.current.delete(street);
  }
  async function enter(destination: TravelPlace, directory = '', offset = 0) {
    const project = projects.get(destination.id);
    if (!readRegion || !project) return;
    cancel();
    function invalidate(message: string) {
      withdraw(destination.id);
      tell(message);
    }
    const controller = new AbortController();
    active.current = controller;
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
      const occupied = known?.occupied ?? (last?.directory === directory ? nextLot : Math.ceil(nextLot / surveySize) * surveySize);
      const settled = claim(project, { directory, offset }, survey, occupied);
      if (!settled.land.get(project.id)?.length) return tell(project.label + ' has no place on the map yet. Try again shortly.');
      const next = regionStreet(project, survey.checkoutId, survey.entries, settled, occupied);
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
      const rows = pageRows(survey);
      if (rows) indexOf(project.id).record({ directory, offset }, survey, rows);
      if (rows) resting.current.delete(project.id);
      else resting.current.set(project.id, Infinity);
      const fresh: Street = { project, directory, offset, survey, occupied, sites: next, rows, readAt: Date.now(), profiled: true,
        read: survey.source === 'workspace' ? undefined : regionPlaces?.(project.id) };
      if (known) retireGraph(known);
      publish(known ? held.current.map(row => row === known ? fresh : row) : [...held.current, fresh]);
      go(next[0]!.key);
      if (!readGraph || survey.source === 'workspace') return;
      const request = new AbortController();
      pending.current.set(fresh, request);
      try {
        const graph = await readGraph(project.id, {
          checkoutId: survey.checkoutId, head: survey.head, paths: survey.entries.map(entry => entry.path),
          ...(survey.source === 'indexed' && { projectId: survey.projectId, generation: survey.generation }),
        }, request.signal);
        if (request.signal.aborted) return;
        const { profiles } = worldMap(survey.entries, survey, graph);
        if (!profiles.size) return;
        const sites = decorated(fresh.sites, path => profiles.get(path));
        publish(held.current.map(row => row === fresh ? { ...row, sites } : row));
      } catch {
        if (!request.signal.aborted) tell('Project structure unavailable. You can still explore.');
      } finally {
        pending.current.delete(fresh);
      }
    } catch {
      if (!controller.signal.aborted) invalidate('Project streets unavailable. Try again.');
    }
  }
  /** `called` means a colleague stands on the walker's other side, so the card has no free side. */
  function gate(site: DistrictSite, life?: ReactNode, called = false) {
    if (!site.region) return;
    const { project, entry } = site.region;
    const { street } = directories.get(site.key)!;
    const next = street.offset + street.sites.length;
    return <section className={'td-coast-card td-gate-card' + (called ? ' td-gate-card-low' : '')} aria-label="Project street">
      <strong>{nameOf(project)} · {entry.path}</strong>
      <small>{branchName(street.survey)}
        {!entry.folder && street.survey.partial && ' · Partial survey'}</small>
      {street.keptAt !== undefined && <small role="status">Checking this street for changes since your last visit…</small>}
      {entry.folder && <FolderScale entry={entry} partial={street.survey.partial} />}
      {site.profile && <small>{buildingDescription(site.profile)}</small>}
      <div>
        {entry.folder && <button type="button" onClick={() => void enter(project, entry.path)}>Walk into folder</button>}
        {!street.rows && next < street.survey.total && <button type="button"
          onClick={() => void enter(project, street.directory, next)}>Walk to next street</button>}
        <button type="button" onClick={() => go(JSON.stringify(['project', project.id]))}>Walk back to gate</button>
      </div>
      {life}
      {notice && <small role="status">{notice}</small>}
    </section>;
  }
  const homeStreets = useMemo(() => open.filter(street => street.project.id === activeId), [open, activeId]);
  const directories = useMemo(() => new Map(open.filter(street => street.project.id !== activeId).flatMap(street =>
    street.sites.map(site => [site.key, { site, street, survey: street.survey, read: street.read }] as const))), [open, activeId]);
  return { approach, adopt, nameOf, retreat: (path: string) => retreats.current.get(path), homeStreets, sites, gate, enter, notice, course, cancel, go, directories, table, withdraw, settled: land.settled, landFailed: land.failed,
    finish(success: boolean) {
      walk(undefined);
      if (!success) tell('Route unavailable. ' + routeFailures.road);
    },
  };
}
