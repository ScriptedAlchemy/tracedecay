import { useLayoutEffect, useMemo, useRef, useState, type MouseEventHandler } from 'react';
import { actorLabel, type ProjectWork, type RepositoryEntry, type SquadViewProps } from '../model.ts';
import { CandidateReview, ReviewToggle } from './CandidateReview.tsx';
import { useWorldMap } from './useWorldMap.ts';
import { graphCoverage, roadNames } from './worldmap.ts';
import { GuidedWalk, type WalkBookmark } from './Walk.tsx';
import { coastalScene, type Frontage } from './coastalScene.ts';
import { addresses, type Address } from './coastalRoutes.ts';
import { doorstepFile, streetResidents } from './coast.ts';
import { harborFleet, type Vessel } from './harbor.ts';
import type { Resident } from './residents.ts';
import type { WalkCharacter } from './walkPeople.ts';
import type { Look } from './springRoutes.ts';
import type { WalkPose } from './walkRoad.ts';
import type { mountWorld } from './world.ts';
import type { Plot, useSurvey } from './Repository.tsx';
import { coastalDistrict, coastalPage, districtAddresses, matchesCheckout, type CoastalDistrict } from './coastalDistrict.ts';

export type CoastalSurvey = Pick<ReturnType<typeof useSurvey>,
  'query' | 'value' | 'projectCheckout' | 'go' | 'reset' | 'busy' | 'error'>;

type DistrictLocation = { directory: string; page: number; overview: boolean };

const signs: Record<Address, string> = {
  hall: 'Guild hall · High steps', workshop: 'Workshop · Market square',
  observatory: 'Observatory · Stone bridge', glasshouse: 'Glasshouse · Canal bank',
  dock: 'Loading dock · South quay', falls: 'Waterfall · East quay', forge: 'Forge · Upper steps', mill: 'Mill · Upper steps',
  pier: 'Wharf · Harbor steps', library: 'Library · West lane', cottage: 'Cottage · Stone bridge',
};

type World = ReturnType<typeof mountWorld>;

function streetGraphics(world: World, front: Frontage) {
  let scene: ReturnType<typeof coastalScene> | undefined;
  let surface: ReturnType<World['streets']> | undefined;
  let ripple: ReturnType<typeof setTimeout> | undefined;
  let dock: (() => void) | undefined;
  let last: [WalkPose, number, Look | undefined] | undefined;
  function position() {
    if (!last || !scene) return;
    surface?.wake();
    return scene.position(...last);
  }
  return {
    start() {
      if (scene) return scene.roads;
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
      scene = coastalScene(surface.renderer, surface.seed, front, surface.wake);
      return scene.roads;
    },
    district(district: CoastalDistrict, warnings: ReadonlyMap<string, unknown>) {
      if (scene?.updateDistrict(district, warnings)) position();
    },
    sail(id: string, onArrival: () => void) {
      if (!scene?.sail(id, performance.now())) return false;
      dock = onArrival;
      surface?.wake();
      return true;
    },
    step(pose: WalkPose, phase: number, look?: Look) {
      last = [pose, phase, look];
      return position();
    },
    cast(people: readonly WalkCharacter[], boats: readonly Vessel[] = []) {
      const changed = scene?.moor(boats);
      if (scene?.cast(people) || changed) position();
    },
    overview() {
      clearTimeout(ripple);
      scene?.close();
      scene = undefined;
      surface?.release();
      surface = undefined;
    },
  };
}

export default function CoastalWalk({ world, people, ownerId, travellerId, exit, visit, inspect, selectedId, arrive,
  requests, visitBoat, discriminators, survey, projectWork, projectTravel, scope }: {
  world: World;
  people: readonly Resident[];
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
  requests?: MouseEventHandler<HTMLButtonElement> | undefined;
  visitBoat: (id: string) => void;
  discriminators: ReadonlyMap<string, string>;
}) {
  const { owner, checkout, doors, neighbors } = useMemo(() => streetResidents(people, ownerId), [people, ownerId]);
  const [location, setLocation] = useState<DistrictLocation & { bookmark: WalkBookmark }>(
    { directory: '', page: 0, overview: true, bookmark: {} },
  );
  const trail = useRef<DistrictLocation[]>([]);
  const { directory, page, overview } = location;
  const { offset, first } = coastalPage(page);
  const expected = ownerId === undefined ? survey?.projectCheckout : checkout;
  const query = survey?.query;
  const value = query?.directory === directory && query?.offset === offset && !query.branches &&
    !query.search && !query.filesOnly && matchesCheckout(survey?.value, expected) ? survey.value : undefined;
  const showingOverview = overview && !!value?.largest.some(entry => entry.folder);
  const district = useMemo(() => coastalDistrict(value, showingOverview, first), [value, showingOverview, first]);
  const parcels: Readonly<Partial<Record<Address, RepositoryEntry>>> = district;
  const entries = useMemo(() => showingOverview ? Object.values(district) : value?.entries ?? [],
    [showingOverview, district, value]);
  const { world: map, graph, graphPending, review } = useWorldMap(scope, directory, value, entries, people, projectWork?.readGraph);
  const nodePaths = useMemo(() => new Map(graph?.nodes.map(node => [node.id, node.path])), [graph]);
  const inspectPath = projectWork?.inspectPath;
  const stops: Plot[] = addresses.map(key => ({
    key,
    label: key === 'hall' && projectTravel && !directory ? 'Guild hall · Projects' :
      parcels[key]?.path ?? (value && key === 'hall' ? 'Guild hall · ' + (directory || 'Project root') : signs[key]),
    level: 0,
    ...(parcels[key] && { entry: parcels[key] }),
  }));

  function travel(next: DistrictLocation) {
    setLocation({ ...next, bookmark: {} });
    const { offset } = coastalPage(next.page);
    if (query?.directory !== next.directory || query.offset !== offset)
      survey?.go({ directory: next.directory, offset, branches: false });
  }
  function approach(path: string) {
    const visible = stops.find(stop => stop.entry?.path === path);
    if (visible) return visible.key;
    if (!value || showingOverview) return;
    const other = first ? 0 : districtAddresses.length;
    const next = coastalDistrict(value, false, other);
    const key = districtAddresses.find(site => next[site]?.path === path);
    if (key) setLocation({ ...location, page: page + (first ? -1 : 1) });
    return key;
  }
  function visitPlot(plot: Plot) {
    const entry = plot.entry;
    if (!entry) return;
    if (entry.folder) {
      trail.current.push({ directory, page, overview });
      travel({ directory: entry.path, page: 0, overview: false });
    } else inspectPath?.(entry.path);
  }
  const traveller = [owner, ...neighbors].find(r => r && r.actor.id === travellerId) ?? neighbors[0] ?? owner;

  const file = owner && doorstepFile(owner);
  const team = file ? neighbors.filter(row => doorstepFile(row) === file) : [];
  const workshop = file?.split('/').at(-1) || 'Workshop';
  const hall = projectTravel?.title || checkout?.name || 'Bramblewick';
  // A district grows with distinct work in this checkout. Repeated observations
  // of one file do not build out the skyline or move the street addresses.
  const growth = useMemo(() => {
    const files = new Set<string>(), areas = new Set<string>();
    for (const row of [owner, ...neighbors]) {
      if (!row?.home) continue;
      for (const path of row.home.paths) files.add(path);
      for (const area of row.home.areas) areas.add(area);
    }
    return areas.size > 1 ? 3 : files.size > 1 ? 2 : files.size ? 1 : 0;
  }, [owner, neighbors]);
  const nextGraphics = useMemo(() => streetGraphics(world, { workshop, hall, growth }), [world, workshop, hall, growth]);
  const [sailing, setSailing] = useState<{ graphics: typeof nextGraphics; id: string; world: World }>();
  const underway = sailing?.world === world ? sailing.id : undefined;
  // Delay rebuilding the scenery for a frontage refresh until the boat docks.
  const graphics = sailing?.world === world ? sailing.graphics : nextGraphics;
  useLayoutEffect(() => { graphics.district(district, review.plots); }, [graphics, district, review.plots]);
  const boats = checkout ? harborFleet(people, checkout, underway) : [];
  function residents(key: Address) {
    if (key === 'hall' && (value || directory || projectTravel)) return [];
    if (!value || key === 'workshop') return doors.get(key) ?? [];
    const entry = parcels[key];
    if (!entry) return [];
    return neighbors.filter(row => {
      const path = doorstepFile(row);
      return entry.folder ? path?.startsWith(entry.path + '/') : path === entry.path;
    });
  }
  function gate(key: string, row: Resident | undefined, guide: (path: string) => void) {
    if (key === 'pier' || key === 'dock') return harbor;
    if (key === 'hall' && projectTravel && !directory) return (
      <section className="td-coast-card" aria-label="Project travel">
        <strong>{projectTravel.title}</strong>
        {projectTravel.picker}
      </section>
    );
    if (key === 'hall' && (value || directory)) return (
      <section className="td-coast-card" aria-label="Current directory">
        <strong>{value ? directory || 'Project root' : 'Guild hall'}</strong>
        {directory && <div><button type="button" onClick={() => {
          const parent = trail.current.pop();
          if (parent) travel(parent);
        }}>Parent folder</button></div>}
      </section>
    );
    const plot = stops.find(stop => stop.key === key)?.entry;
    const connections = plot && graph && map.routes.filter(r => r.from === plot.path || r.to === plot.path);
    const unresolved = plot && map.unresolvedByPlot.get(plot.path);
    const showGraph = plot && projectWork?.readGraph;
    if (!row && !showGraph) return;
    const path = row && doorstepFile(row);
    const name = row && actorLabel(row.actor, discriminators);
    return (
      <section className="td-coast-card" aria-label="Doorstep">
        {row && <>
          <strong>{path ?? name}</strong>
          <small>{[name, checkout?.branch, row.requests ? row.requests + ' pending' : ''].filter(Boolean).join(' · ')}</small>
          <div>
            {path && selectedId === row.actor.id && inspect && <button type="button" onClick={() => inspect(row.actor, path, world.viewpoint())}>Open source</button>}
            {!!row.requests && requests && <button type="button" onClick={requests}>Show requests</button>}
            <button type="button" onClick={() => visit(row.actor.id)}>Visit resident</button>
          </div>
        </>}
        {plot && <CandidateReview review={review} path={plot.path} inspect={inspectPath} />}
        {showGraph && (graphPending ? <small>Checking connections…</small>
          : map.state === 'stale' ? <small>Graph changed. Links hidden until refreshed.</small>
          : !map.generation || !graph ? <small>Graph unavailable. You can still explore.</small>
          : <details>
              <summary>{connections?.length ? 'Graph coverage' : 'No verified link in this view'}</summary>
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
        {connections?.map(route => {
          const other = route.from === plot?.path ? route.to : route.from;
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
            <summary>{other} · Code link</summary>
            <small>{roadNames[route.grade]} · Partial graph</small>
            <small>{route.direct} observed journeys · {route.inferred} inferred crossings</small>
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
  const harbor = boats.length > 0 && (
    <section className="td-coast-card td-coast-fleet" aria-label="Harbor pull requests">
      <strong>{checkout?.name} · Harbor</strong>
      {boats.map(boat => (
        <div key={boat.id}>
          <button type="button" onClick={() => visitBoat(boat.id)}>{boat.label}</button>
          <button type="button" aria-label={'Sail ' + boat.label + ' under bridge'}
            aria-disabled={!!underway} onClick={() => {
              if (graphics.sail(boat.id, () => setSailing(undefined))) setSailing({ graphics, id: boat.id, world });
            }}>{underway === boat.id ? 'Sailing…' : 'Sail under bridge'}</button>
        </div>
      ))}
    </section>
  );
  const pages = Math.ceil((value?.total ?? 0) / districtAddresses.length);
  const navigation = value ? (
    <nav className="td-coast-pages" aria-label="Repository pages">
      <ReviewToggle review={review} />
      {showingOverview
        ? pages > 0 && <button type="button" onClick={() => travel({ directory, page: 0, overview: false })}>All entries</button>
        : <>
          {!directory && value.largest.some(entry => entry.folder) &&
            <button type="button" onClick={() => travel({ directory, page: 0, overview: true })}>Overview</button>}
          {page > 0 && <button type="button" onClick={() => travel({ directory, page: page - 1, overview: false })}>Previous page</button>}
          {page + 1 < pages && <button type="button" onClick={() => travel({ directory, page: page + 1, overview: false })}>Next page</button>}
          {pages > 1 && <small>Page {page + 1} of {pages}</small>}
        </>}
    </nav>
  ) : expected && survey?.busy ? <small>Reading directory…</small>
    : expected && survey?.error ? <small>Directory unavailable</small> : undefined;
  return <GuidedWalk plots={stops} review={review} graphics={graphics} start={graphics.start}
    bookmark={location.bookmark} exit={exit} traveller={traveller} boats={boats}
    village={{ graph: map, shop: owner ? [owner, ...team] : [], harbor, gate, arrive, approach, navigation }}
    residents={plot => residents(plot.key as Address)} visitResident={visit} inspectable={!!inspectPath} visit={visitPlot} />;
}
