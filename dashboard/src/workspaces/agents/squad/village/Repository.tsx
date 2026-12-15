import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { squadHash } from '../layout.ts';
import type { BranchTip, MapQuery, ProjectWork, RepositoryEntry, RepositorySurvey } from '../model.ts';
import type { Resident } from './residents.ts';
import { harborFleet } from './harbor.ts';
import { workName, workScope } from './work.ts';
import { usePlotZoom } from './usePlotZoom.ts';
import { currentHomes, fileWorkshop, houseNames } from './history.ts';
import { region } from './region.ts';
import { folderLandmark } from './estateLayout.ts';
import { branchWear, tipLabel, wearGuide, wearNames, type Wear } from './wear.ts';
import { Walk, type WalkBookmark } from './Walk.tsx';
import type { WalkControl, WalkPose as FreeRoamPose } from './walking.ts';
import { CandidateReview, ReviewToggle, WarningMark } from './CandidateReview.tsx';
import { useWorldMap } from './useWorldMap.ts';
import { graphCoverage, roadNames } from './worldmap.ts';
import { districtPlaces } from './districtPlaces.ts';
import './Repository.css';

export interface Plot {
  key: string;
  label: string;
  level: Wear;
  entry?: RepositoryEntry;
  tip?: BranchTip;
}
type StreetAnchor = {
  revision: string;
  offset: number;
  plot: Plot;
  slot: number;
};
function revisionOf(scope: string, survey: RepositorySurvey) {
  return JSON.stringify([scope, survey.checkoutId, survey.branch, survey.head]);
}
function walkKey(key: string): WalkControl | undefined {
  switch (key) {
    case 'ArrowUp': return 'forward';
    case 'ArrowDown': return 'back';
    case 'ArrowLeft': return 'turn-left';
    case 'ArrowRight': return 'turn-right';
  }
}
// Keep the native picker small in generated or asset-heavy directories.
export function streetOptions(offset: number, total: number) {
  const last = Math.ceil(total / 4) - 1;
  if (last < 0) return [];
  const center = Math.floor(offset / 4);
  const pages = new Set<number>([0, last]);
  for (let i = Math.max(0, center - 8); i <= Math.min(last, center + 8); i++) pages.add(i);
  for (let i = 0; i <= last; i += Math.max(1, Math.ceil(last / 20))) pages.add(i);
  return [...pages].sort((a, b) => a - b);
}

const root: MapQuery = { directory: '', offset: 0, branches: false };
type MapRead = NonNullable<ProjectWork['readMap']>;
type SurveyResult = { read: MapRead; value: RepositorySurvey };
export function useSurvey(read: ProjectWork['readMap'], stale: boolean, files: string) {
  const [query, go] = useState(root);
  const adopted = useRef<MapQuery | null>(null);
  const [revision, refresh] = useState(0);
  const [data, save] = useState<SurveyResult & { query: MapQuery }>();
  const [rootData, saveRoot] = useState<SurveyResult>();
  const [project, saveProject] = useState<{ read: MapRead; id: string; branch: string | null }>();
  const [error, fail] = useState(false);
  const [busy, setBusy] = useState(false);
  function accept(reader: MapRead, next: MapQuery, value: RepositorySurvey) {
    save({ read: reader, query: next, value });
    if (!next.branches && !next.search) {
      saveRoot({ read: reader, value });
      if (!next.directory && !next.offset && !next.filesOnly)
        saveProject({ read: reader, id: value.checkoutId, branch: value.branch });
    }
  }
  useEffect(() => {
    if (!read || stale) {
      save(undefined);
      saveRoot(undefined);
      saveProject(undefined);
      setBusy(false);
      return;
    }
    const reader = read;
    let active: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout>;
    function schedule(delay: number) {
      clearTimeout(timer);
      if (document.hidden) return;
      timer = setTimeout(async () => {
        active?.abort();
        const controller = (active = new AbortController());
        setBusy(true);
        fail(false);
        try {
          const value = await reader(query, controller.signal);
          if (!controller.signal.aborted) accept(reader, query, value);
        } catch {
          if (!controller.signal.aborted) {
            save(undefined);
            saveRoot(undefined);
            fail(true);
          }
        } finally {
          if (!controller.signal.aborted) {
            setBusy(false);
            schedule(120000);
          }
        }
      }, delay);
    }
    const show = () => schedule(0);
    document.addEventListener('visibilitychange', show);
    schedule(adopted.current === query ? 120000 : 300);
    adopted.current = null;
    return () => {
      active?.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', show);
    };
  }, [read, stale, query, revision, files]);
  return {
    query,
    go,
    nearby: read && !stale ? {
      read,
      adopt(next: MapQuery, value: RepositorySurvey) {
        adopted.current = next;
        accept(read, next, value);
        fail(false);
        setBusy(false);
        go(next);
      },
    } : undefined,
    rootData: !stale && rootData?.read === read ? rootData?.value : undefined,
    projectCheckout: !stale && project?.read === read ? project : undefined,
    reset: () => go(root),
    refresh: () => refresh((r) => r + 1),
    busy,
    error,
    value: !stale && data?.read === read && data?.query === query ? data.value : undefined,
  };
}
export function Repository({
  survey,
  source,
  departure,
  travellerId,
  operator,
  snapshot,
  inspect,
  readGraph,
  scope,
  people,
  visit,
  stale,
}: {
  source?: ProjectWork['source'];
  survey: Omit<ReturnType<typeof useSurvey>, 'nearby' | 'projectCheckout'> & { nearby?: ReturnType<typeof useSurvey>['nearby'] };
  departure?: string | undefined;
  travellerId?: string | undefined;
  operator?: ProjectWork['operator'];
  snapshot?: 'saved' | 'historical';
  inspect?: ProjectWork['inspectPath'];
  readGraph?: ProjectWork['readGraph'];
  scope: string;
  people: readonly Resident[];
  visit: (actor: string) => void;
  stale: boolean;
}) {
  const { query, value, go, busy, error } = survey;
  const indexed = source === 'indexed' || value?.source === 'indexed';
  const workspace = (value ?? survey.rootData)?.source === 'workspace';
  const git = !indexed && !workspace;
  const [first, start] = useState(0);
  const [selected, choose] = useState<string | null>(query.search ?? null);
  const [roadLayout, setRoadLayout] = useState<{
    roads: readonly (readonly [string, string])[];
    hasBridges: boolean;
  }>();
  const [ready, setReady] = useState(false);
  const [walking, walk] = useState<{ checkout: string; directory: string; bookmark: WalkBookmark } | null>(() =>
    departure ? { checkout: departure, directory: query.directory, bookmark: {} } : null);
  const bridgeTarget = useRef<string | null>(null);
  const [fallback, flat] = useState(false);
  const [draft, setDraft] = useState(query.search ?? '');
  const [streets, list] = useState(false);
  const [roaming, setRoaming] = useState(false);
  const [anchor, keepAnchor] = useState<StreetAnchor>();
  const [crossing, setCrossing] = useState<'loading' | 'failed'>();
  const crossingRead = useRef<AbortController | null>(null);
  const hasAtlas =
    !query.filesOnly && !query.branches && !query.search && !query.offset && (value?.largest.length ?? 0) > 4;
  const overview = hasAtlas && !streets;
  const offset = query.offset + first;
  const trail = useRef<{
    query: MapQuery; first: number; streets: boolean; walk: typeof walking;
    pose: FreeRoamPose | null; anchor: StreetAnchor | undefined;
  }[]>([]);
  const pendingPose = useRef<FreeRoamPose | null>(null);
  const arrival = useRef<{ revision: string; path?: string; bearing?: number; tilt?: number } | null>(null);
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const currentScope = useRef(scope);
  const checkout = useRef<string | null>(null);
  const pendingFocus = useRef<{ kind: 'first' } | { kind: 'path'; path: string } | null>(null);
  useEffect(() => {
    if (currentScope.current === scope) return;
    currentScope.current = scope;
    trail.current = [];
    arrival.current = null;
    pendingPose.current = null;
    pendingFocus.current = null;
    bridgeTarget.current = null;
    choose(null);
    keepAnchor(undefined);
    checkout.current = null;
    setRoaming(false);
    walk(null);
  }, [scope]);
  useEffect(() => {
    if (!value) return;
    const revision = revisionOf(scope, value);
    if (checkout.current !== null && checkout.current !== revision) {
      trail.current = [];
      arrival.current = null;
      pendingPose.current = null;
      pendingFocus.current = null;
      bridgeTarget.current = null;
      choose(null);
      keepAnchor(undefined);
      setRoaming(false);
      walk(null);
    }
    checkout.current = revision;
  }, [scope, value]);
  function travel(directory: string, branches = false, at = 0, search = '', filesOnly = false) {
    cancelCrossing();
    arrival.current = null;
    keepAnchor(undefined);
    walk(null);
    pendingPose.current = null;
    if (directory !== query.directory || branches !== query.branches || search !== (query.search ?? ''))
      trail.current = [];
    setDraft(search);
    list(
      at > 0 ||
        (directory === query.directory &&
          streets &&
          !query.filesOnly &&
          !query.search &&
          !branches &&
          !query.branches),
    );
    choose(null);
    start(at % 12);
    const offset = at - (at % 12);
    if (
      directory !== query.directory ||
      branches !== query.branches ||
      offset !== query.offset ||
      filesOnly !== !!query.filesOnly ||
      search !== (query.search ?? '')
    )
      go({ directory, branches, offset, ...(search && { search }), ...(filesOnly && { filesOnly }) });
  }
  const streetPlots = useMemo<Plot[]>(
    () =>
      !value
        ? []
        : query.branches
          ? value.tips.slice(first, first + 4).map((tip) => ({
              key: tip.checkoutId ?? 'branch:' + tip.name,
              label: tip.name ?? tip.worktree ?? 'Detached',
              tip,
              level: branchWear(tip, value.observedAt),
            }))
          : (overview ? value.largest : value.entries.slice(first, first + 4)).map((entry) => ({
              key: entry.path,
              label: entry.path.split('/').at(-1)!,
              entry,
              level: 0,
            })),
    [value, query.branches, first, overview],
  );
  const retained = roaming && !snapshot && !stale && !fallback && !overview && anchor && value &&
    anchor.revision === revisionOf(scope, value) && anchor.offset === offset &&
    !value.changes.some(move => move.from === anchor.plot.key && move.before === undefined) ? anchor : undefined;
  const plots = useMemo(() => retained && !streetPlots.some(plot => plot.key === retained.plot.key)
    ? [...streetPlots, retained.plot] : streetPlots, [streetPlots, retained]);
  const entries = useMemo(() => plots.flatMap(plot => plot.entry ? [plot.entry] : []), [plots]);
  const address = JSON.stringify([scope, value?.checkoutId, value?.branch, value?.head, query.directory,
    query.branches, query.filesOnly, query.search, offset, overview]);
  const { graph, world, traffic, readingGraph, graphPending, rechecking, sameReader, review } = useWorldMap(
    scope, address, value, entries, people, query.branches || stale || snapshot || workspace ? undefined : readGraph,
  );
  const provisional = graphPending && !roaming;
  const places = useMemo(() => {
    let cached: ReadonlyMap<string, number> | undefined;
    return () => {
      if (cached) return cached;
      if (!value || query.branches) return new Map<string, number>();
      cached = districtPlaces(scope, value, world, snapshot, provisional, retained);
      return cached;
    };
  }, [scope, value, query.branches, world, snapshot, provisional, retained]);
  const map = useRef<HTMLDivElement>(null);
  const walkStart = useRef<HTMLButtonElement>(null);
  const roamToggle = useRef<HTMLButtonElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const graphics = useRef<ReturnType<typeof import('./estate.ts').estate> | null>(null);
  const seed = squadHash(scope);
  const habitat = region(seed);
  const spot = plots.find((p) => p.key === selected);
  const canWalk = !fallback && ready && !snapshot && !stale && !query.branches && !!value && plots.length > 0 && plots.length <= 6 && world.routes.length > 0;
  const checking = !fallback && rechecking && !!walking?.bookmark.pose;
  const changingFolder = !!walking && walking.directory !== query.directory;
  const onFoot = !!value && !changingFolder && (canWalk || checking) && walking?.checkout === value.checkoutId;
  useEffect(() => {
    if (walking && (fallback || error || snapshot || (!changingFolder && !stale && ready && value && !onFoot && !graphPending))) walk(null);
  }, [walking, changingFolder, stale, fallback, error, snapshot, value, onFoot, ready, graphPending]);
  const landmark = spot?.entry?.folder ? folderLandmark(spot.entry) : undefined;
  const roads = ready && !fallback && !onFoot ? roadLayout?.roads : undefined;
  const verified = roads && world.routes.filter(({ from, to }) => roads.some(([a, b]) =>
    (a === from && b === to) || (a === to && b === from)));
  const unavailable = verified ? world.routes.length - verified.length : 0;
  const neighbors = spot && verified?.flatMap(({ from, to }) =>
    from === spot.key ? [to] : to === spot.key ? [from] : []);
  const canRoam = ready && !!value && !!plots.length && !stale && !fallback && snapshot !== 'historical';
  const freeRoam = roaming && canRoam && !onFoot;
  // The child graph cannot validate a returning parent's saved bridge.
  const checkingRoam = freeRoam && graphPending && !graph && (pendingPose.current !== null ||
    (rechecking && !!roadLayout?.hasBridges && sameReader));
  useLayoutEffect(() => {
    if (!checkingRoam) return;
    graphics.current?.stop();
    drag.current = null;
  }, [checkingRoam]);
  function cancelCrossing() {
    crossingRead.current?.abort();
    crossingRead.current = null;
    setCrossing(undefined);
  }
  useLayoutEffect(() => {
    setCrossing(undefined);
    return () => {
      crossingRead.current?.abort();
      crossingRead.current = null;
    };
  }, [address, value, freeRoam, snapshot, survey.nearby?.read]);

  async function exploreStreet(at: number) {
    if (!value || snapshot || query.branches || at < 0 || at >= value.total) return;
    cancelCrossing();
    const next = { ...query, offset: at - at % 12 };
    const index = at - next.offset;
    const nearby = survey.nearby;
    let page = value;
    if (next.offset !== query.offset) {
      if (!nearby) return setCrossing('failed');
      const controller = new AbortController();
      crossingRead.current = controller;
      setCrossing('loading');
      try {
        page = await nearby.read(next, controller.signal);
      } catch {
        if (!controller.signal.aborted) setCrossing('failed');
        return;
      }
      if (controller.signal.aborted) return;
      crossingRead.current = null;
    }
    const location = graphics.current?.location();
    const plot = plots.find(item => item.key === location?.path);
    const slot = plot && places().get(plot.key);
    if (!location || !plot || slot === undefined || !page.entries[index] ||
      revisionOf(scope, page) !== revisionOf(scope, value) ||
      page.observedAt < value.observedAt ||
      page.changes.some(change => change.from === plot.key && change.before === undefined)) {
      setCrossing('failed');
      return;
    }
    graphics.current?.stop();
    drag.current = null;
    pendingPose.current = location.pose;
    keepAnchor({ revision: revisionOf(scope, page), offset: at, plot, slot });
    setCrossing(undefined);
    choose(null);
    list(true);
    start(index);
    if (next.offset !== query.offset) nearby?.adopt(next, page);
    map.current?.focus({ preventScroll: true });
  }
  function street(at: number, adjacent = false) {
    if (adjacent && freeRoam && !query.branches && !snapshot) {
      void exploreStreet(at);
      return;
    }
    travel(query.directory, query.branches, at, query.search, query.filesOnly);
    if (onFoot) walk({ ...walking, bookmark: {} });
  }
  const latest = useRef({ plots, overview, address, world, places, focus: spot?.key ?? null, roaming: freeRoam });
  useEffect(() => {
    if (checkingRoam) return;
    const restore = pendingPose.current ?? (latest.current.roaming && latest.current.address === address
      ? graphics.current?.save() : null);
    latest.current.plots = plots;
    latest.current.overview = overview;
    latest.current.address = address;
    latest.current.world = world;
    latest.current.places = places;
    graphics.current?.paint(plots, overview, address, value ? restore : null, world, places());
    if (value && graphics.current) pendingPose.current = null;
  }, [plots, overview, address, value, world, places, checkingRoam]);
  useEffect(() => {
    latest.current.roaming = freeRoam;
    const started = graphics.current?.roam(freeRoam);
    const target = arrival.current;
    if (started && value && target && target.revision === revisionOf(scope, value)) {
      graphics.current?.reset(target.path, target.bearing, target.tilt);
      map.current?.focus({ preventScroll: true });
    }
    if (value || stale || snapshot || error) arrival.current = null;
    if (freeRoam && started === false) setRoaming(false);
    if (!freeRoam) {
      drag.current = null;
      if (!roaming) keepAnchor(undefined);
    }
  }, [freeRoam, roaming, value, scope, stale, snapshot, error]);
  useEffect(() => {
    const release = () => { drag.current = null; };
    window.addEventListener('blur', release);
    document.addEventListener('visibilitychange', release);
    return () => {
      window.removeEventListener('blur', release);
      document.removeEventListener('visibilitychange', release);
    };
  }, []);
  useEffect(() => {
    latest.current.focus = spot?.key ?? null;
    graphics.current?.focus(latest.current.focus);
    const target = bridgeTarget.current;
    bridgeTarget.current = null;
    if (!target || target !== spot?.key) return;
    const active = document.activeElement;
    if (active === document.body || map.current?.contains(active))
      map.current?.querySelector<HTMLButtonElement>('button[data-plot][aria-pressed="true"]')?.focus({ preventScroll: true });
  }, [spot?.key]);
  useEffect(() => {
    if (value && selected && !spot) choose(null);
  }, [value, selected, spot]);
  useEffect(() => {
    const intent = pendingFocus.current;
    if (!intent || !value) return;
    if (onFoot) {
      pendingFocus.current = null;
      return;
    }
    pendingFocus.current = null;
    const active = document.activeElement;
    if (active && active !== document.body && !map.current?.contains(active)) return;
    if (freeRoam) {
      map.current?.focus({ preventScroll: true });
      return;
    }
    const at = intent.kind === 'first' ? 0 : Math.max(0, plots.findIndex((plot) => plot.key === intent.path));
    map.current?.querySelector<HTMLElement>('button[data-plot="' + at + '"]')?.focus({ preventScroll: true });
  }, [value, plots, onFoot, freeRoam, fallback]);
  useLayoutEffect(() => {
    if (fallback) return;
    const lost = () => {
      const active = map.current?.ownerDocument.activeElement;
      if (active && (active === walkStart.current || active === roamToggle.current ||
        (map.current?.contains(active) && !active.matches('button[data-plot]')))) {
        const path = walking?.bookmark.pose?.path ?? spot?.key;
        pendingFocus.current = path ? { kind: 'path', path } : { kind: 'first' };
      }
      cancelCrossing();
      drag.current = null;
      arrival.current = null;
      pendingPose.current = null;
      graphics.current?.close();
      graphics.current = null;
      setRoaming(false);
      flat(true);
    };
    const surface = canvas.current;
    surface?.addEventListener('webglcontextlost', lost);
    return () => surface?.removeEventListener('webglcontextlost', lost);
  }, [fallback, walking, spot?.key]);
  useEffect(() => {
    if (fallback) return;
    let closed = false;
    void import('./estate.ts')
      .then(({ estate }) => {
        if (closed || !canvas.current) return;
        graphics.current = estate(canvas.current, seed, (roads, hasBridges) =>
          setRoadLayout({ roads, hasBridges }));
        graphics.current.paint(latest.current.plots, latest.current.overview, latest.current.address, pendingPose.current, latest.current.world, latest.current.places());
        pendingPose.current = null;
        graphics.current.focus(latest.current.focus);
        setReady(true);
        if (!graphics.current.roam(latest.current.roaming) && latest.current.roaming) setRoaming(false);
      })
      .catch(() => {
        if (!closed) flat(true);
      });
    return () => {
      closed = true;
      graphics.current?.close();
      graphics.current = null;
    };
  }, [seed, fallback]);
  function enter(plot: Plot) {
    if (!plot.entry?.folder) {
      choose(plot.key);
      return;
    }
    const pose = graphics.current?.save() ?? null;
    const parent = walking && { ...walking, bookmark: { ...walking.bookmark } };
    trail.current.push({ query, first, streets, walk: parent, pose, anchor: retained });
    if (pose && value && freeRoam)
      arrival.current = { revision: revisionOf(scope, value), bearing: pose.bearing, tilt: pose.tilt };
    keepAnchor(undefined);
    if (walking) {
      const { bearing, look } = walking.bookmark;
      const bookmark: WalkBookmark = {};
      if (bearing !== undefined) bookmark.bearing = bearing;
      if (look) bookmark.look = look;
      walk({ checkout: walking.checkout, directory: plot.key, bookmark });
    }
    pendingFocus.current = { kind: 'first' };
    setDraft('');
    choose(null);
    list(false);
    start(0);
    go({ ...root, directory: plot.key });
  }
  function up() {
    if (query.filesOnly) {
      travel(query.directory);
      return;
    }
    pendingFocus.current = { kind: 'path', path: query.directory };
    const last = trail.current.pop();
    if (!last) travel(query.directory.split('/').slice(0, -1).join('/'));
    else {
      pendingPose.current = last.pose;
      keepAnchor(last.anchor);
      setRoaming(last.pose !== null);
      setDraft(last.query.search ?? '');
      choose(null);
      walk(last.walk);
      list(last.streets);
      start(last.first);
      go(last.query);
    }
  }
  function climb(ancestor: string) {
    const priorPath = query.directory
      .split('/')
      .slice(0, ancestor.split('/').length + 1)
      .join('/');
    pendingFocus.current = { kind: 'path', path: priorPath };
    travel(ancestor);
  }
  function zoomIn(index: number) {
    if (spot) {
      if (!spot.entry?.folder) return false;
      enter(spot);
    } else if (plots[index]) choose(plots[index].key);
    else return false;
    return true;
  }
  function crossBridge(key: string) {
    bridgeTarget.current = key;
    choose(key);
  }
  function zoomOut() {
    if (spot) {
      if (map.current?.contains(document.activeElement))
        map.current.querySelector<HTMLButtonElement>('button[data-plot][aria-pressed="true"]')?.focus({ preventScroll: true });
      choose(null);
    } else if (query.directory || query.filesOnly) up();
    else return false;
    return true;
  }
  function endWalk(path: string) {
    walk(null);
    choose(path);
    pendingFocus.current = { kind: 'path', path };
  }
  usePlotZoom(map, zoomIn, zoomOut, !onFoot && !freeRoam);
  // A filtered survey can recover moves beyond the initial change window.
  const searched = useMemo(
    () =>
      value && query.search && !query.branches
        ? currentHomes(
            people.map((p) => p.actor),
            value,
          )
        : undefined,
    [value, query.search, query.branches, people],
  );
  function visitorsAt(spot: Plot | undefined) {
    return value && spot
      ? people.filter(({ actor, home }) => {
          if (!actor.checkout) return false;
          if (spot.tip)
            return (
              actor.checkout.branch === spot.tip.name &&
              spot.tip.checkoutId !== null && actor.checkout.id === spot.tip.checkoutId
            );
          return (
            actor.checkout.id === value.checkoutId &&
            actor.checkout.branch === value.branch &&
            [...((searched?.get(actor.id) ?? home)?.resolved ?? [])].some(
              ([file, path]) =>
                file.checkoutId === value.checkoutId &&
                (spot.entry?.folder ? path?.startsWith(spot.key + '/') : path === spot.key),
            )
          );
        })
      : [];
  }
  const visitors = visitorsAt(spot);
  const location = query.search
    ? 'Results for “' + query.search + '”'
    : query.branches
      ? 'Local branches and worktrees'
      : query.directory || 'Project root';
  return (
    <section className="td-estate" aria-label="Repository village">
      <nav aria-label="Explore repository">
        <button
          type="button"
          aria-pressed={!query.branches && !query.filesOnly && !query.search}
          onClick={() => travel(query.filesOnly ? query.directory : '')}
        >
          {query.filesOnly ? 'Folders' : 'Project root'}
        </button>
        <button
          type="button"
          aria-pressed={!!query.filesOnly}
          onClick={() => travel(query.directory, false, 0, '', true)}
        >
          File street
        </button>
        {git && snapshot !== 'historical' && (
          <button type="button" aria-pressed={query.branches} onClick={() => travel('', true)}>
            Branches
          </button>
        )}
        {hasAtlas && (
          <button
            type="button"
            onClick={() => {
              if (overview && freeRoam && !snapshot) {
                void exploreStreet(0);
                return;
              }
              if (onFoot) walk({ ...walking, bookmark: {} });
              list(overview);
              start(0);
              choose(null);
            }}
          >
            {overview ? 'All streets' : 'Largest folders'}
          </button>
        )}
        {query.directory && !query.filesOnly && (
          <button type="button" onClick={up}>
            ↑ Up
          </button>
        )}
        {!snapshot && (
          <button type="button" onClick={() => { cancelCrossing(); survey.refresh(); }} disabled={busy || stale}>
            Refresh
          </button>
        )}
        <ReviewToggle review={review} />
      </nav>
      <form
        role="search"
        aria-label="Repository"
        onSubmit={(event) => {
          event.preventDefault();
          travel(workspace ? query.directory : '', query.branches, 0, draft.trim());
        }}
      >
        <input
          type="search"
          maxLength={360}
          aria-label={query.branches ? 'Branch or worktree name' : 'File path'}
          placeholder={query.branches ? 'Find a branch or worktree' : workspace ? 'Find in this folder' : indexed ? 'Find an indexed file' : 'Find a file or its old path'}
          value={draft}
          onChange={(event) => setDraft(event.currentTarget.value)}
        />
        <button type="submit" disabled={stale}>
          Find
        </button>
        {query.search && (
          <button type="button" onClick={() => travel(workspace ? query.directory : '', query.branches)}>
            Clear
          </button>
        )}
      </form>
      <header>
        <strong>{location}</strong>
        <span role="status">
          {stale
            ? 'Project is offline'
            : error
              ? indexed ? 'Code index unavailable' : 'Repository map unavailable'
              : !value
                ? indexed ? 'Reading code index…' : 'Reading repository…'
                : [
                    workspace ? (query.filesOnly ? 'Workspace files' : 'Workspace folders') : indexed ? 'Indexed files' : value.branch ?? 'Detached HEAD',
                    query.branches
                      ? value.total + ' local entries'
                      : workspace ? value.total + (value.total === 1 ? ' visible entry' : ' visible entries')
                      : value.count.toLocaleString() + (value.count === 1 ? ' file' : ' files'),
                    value.partial && 'Partial',
                    fallback && '3D view unavailable. Using flat view.',
                    busy && 'Refreshing',
                    crossing === 'loading' && 'Loading street…',
                    crossing === 'failed' && 'Street unavailable. Refresh to try again.',
                  ]
                    .filter(Boolean)
                    .join(' · ')}
        </span>
      </header>
      {query.directory.includes('/') && !query.branches && !query.search && !query.filesOnly && (
        <nav aria-label="Path" className="td-estate-path">
          <ol>
            {query.directory
              .split('/')
              .slice(0, -1)
              .map((name, i, parts) => {
                const path = parts.slice(0, i + 1).join('/');
                return (
                  <li key={path}>
                    <button type="button" aria-label={'Open ' + path} title={path} onClick={() => climb(path)}>
                      {name}
                    </button>
                  </li>
                );
              })}
          </ol>
        </nav>
      )}
      {!onFoot && <div className="td-estate-zoom">
        {canWalk && <button ref={walkStart} className="td-walk-start" type="button" onClick={() => {
          setRoaming(false);
          walk({ checkout: value.checkoutId, directory: query.directory, bookmark: {} });
        }}>Walk</button>}
        <span>
          {checkingRoam ? 'Checking road…' : freeRoam ? 'Up/Down move · Left/Right turn · Drag to look · Esc overview' : spot
            ? spot.entry?.folder
              ? 'Zoom in again to enter'
              : 'Close view'
            : fallback ? 'Choose a place' : 'Tap a building to visit · Choose its sign to enter'}
        </span>
        {snapshot !== 'historical' && !fallback && (
          <button ref={roamToggle} type="button" className="td-estate-roam-toggle" disabled={!canRoam}
            aria-pressed={freeRoam}
            onClick={() => {
              walk(null);
              setRoaming(!freeRoam);
              if (!freeRoam) map.current?.focus({ preventScroll: true });
            }}>
            {freeRoam ? 'Overview' : 'Free roam'}
          </button>
        )}
        <button
          type="button"
          aria-label="Zoom out"
          disabled={!spot && !query.directory && !query.filesOnly}
          onClick={zoomOut}
        >
          −
        </button>
        <button
          type="button"
          aria-label="Zoom in"
          disabled={!plots.length || (!!spot && !spot.entry?.folder)}
          onClick={() => zoomIn(0)}
        >
          +
        </button>
      </div>}
      <div
        ref={map}
        className="td-estate-map"
        tabIndex={freeRoam ? 0 : -1}
        aria-label={freeRoam ? 'Free roam through the repository. Up and Down move, Left and Right turn, Escape for overview.' : undefined}
        aria-busy={checkingRoam}
        data-roaming={freeRoam}
        data-close={!!spot && !fallback && !onFoot && !freeRoam}
        onClick={(event) => {
          if (onFoot || freeRoam || fallback || spot ||
            (event.target !== canvas.current && event.target !== event.currentTarget)) return;
          const path = graphics.current?.pick(event.clientX, event.clientY);
          if (path) choose(path);
        }}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) {
            graphics.current?.stop();
            drag.current = null;
          }
        }}
        onKeyDown={(event) => {
          if (onFoot || (event.target as HTMLElement).closest('select') ||
            event.nativeEvent.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
          const movement = walkKey(event.key);
          if (freeRoam && event.key === 'Escape') {
            event.preventDefault();
            setRoaming(false);
            roamToggle.current?.focus({ preventScroll: true });
          } else if (freeRoam && movement) {
            event.preventDefault();
            if (!checkingRoam && !event.repeat) graphics.current?.control(movement, true);
          } else if (spot && !fallback && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
            event.preventDefault();
            graphics.current?.turn(event.key === 'ArrowLeft' ? -1 : 1);
          } else if (event.key === 'Escape' || event.key === 'Backspace' || event.key === '-') {
            if (zoomOut()) event.preventDefault();
          } else if (event.key === '+' || event.key === '=') {
            const index = Number((event.target as HTMLElement).closest('button')?.dataset.plot);
            if (zoomIn(index)) event.preventDefault();
          }
        }}
        onKeyUp={(event) => {
          if ((event.target as HTMLElement).closest('select')) return;
          const movement = walkKey(event.key);
          if (freeRoam && movement) graphics.current?.control(movement, false);
        }}
        onPointerDown={(event) => {
          if (!freeRoam || checkingRoam || event.button !== 0 || (event.target as HTMLElement).closest('button, select')) return;
          event.currentTarget.focus({ preventScroll: true });
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
        }}
        onPointerMove={(event) => {
          const before = drag.current;
          if (!freeRoam || !before || before.id !== event.pointerId) return;
          graphics.current?.look(event.clientX - before.x, event.clientY - before.y);
          drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
        }}
        onPointerUp={(event) => { if (drag.current?.id === event.pointerId) drag.current = null; }}
        onPointerCancel={(event) => { if (drag.current?.id === event.pointerId) drag.current = null; }}
        onLostPointerCapture={(event) => { if (drag.current?.id === event.pointerId) drag.current = null; }}
        data-overview={overview}
        data-street={!overview ? plots.length : undefined}
        data-flat={fallback}
        style={{
          background:
            'radial-gradient(ellipse at 35% 20%,' +
            habitat.water[0] +
            ',' +
            habitat.water[2] +
            ' 74%,#173846)',
        }}
      >
        <canvas ref={canvas} aria-hidden="true" />
        {onFoot && graphics.current && <Walk graphics={graphics.current} review={review} inspect={inspect} plots={plots} world={world} places={places} checking={checking}
          explore={(path, bearing) => {
            arrival.current = { revision: revisionOf(scope, value), path, ...(bearing !== undefined && { bearing }) };
            choose(path);
            walk(null);
            setRoaming(true);
          }}
          operator={operator?.state}
          boats={harborFleet(people, { id: value.checkoutId, branch: value.branch }, operator?.destinationId)}
          traveller={people.find(({ actor }) => actor.id === (operator?.actorId ?? travellerId) &&
            actor.checkout?.id === value.checkoutId && actor.checkout.branch === value.branch)}
          bookmark={walking.bookmark} initial={spot?.key} exit={endWalk}
          back={query.directory ? up : undefined} inspectable={!workspace && !!inspect} residents={visitorsAt} visitResident={visit}
          visit={(plot) => {
            if (plot.entry?.folder) enter(plot);
            else if (!workspace && plot.key.trim() === plot.key) inspect?.(plot.key);
          }} />}
        {!onFoot && plots.map((plot, index) => (
          <button
            key={plot.key}
            data-plot={index}
            data-building={plot.entry && !plot.entry.folder ? fileWorkshop(plot.key) : undefined}
            inert={!fallback && !freeRoam && !!spot && spot !== plot}
            aria-hidden={!fallback && !freeRoam && !!spot && spot !== plot}
            type="button"
            aria-pressed={spot === plot}
            title={plot.entry?.path ?? plot.label}
            onClick={() => review.plots.has(plot.key) && spot !== plot ? choose(plot.key) : enter(plot)}
          >
            <span>
              <strong>
                <WarningMark rows={review.plots.get(plot.key)} />
                {plot.label}
                {plot.entry?.folder ? ' ›' : ''}
              </strong>
              {(query.search || query.filesOnly) &&
                plot.entry &&
                plot.key.includes('/') &&
                plot.key.slice(0, plot.key.lastIndexOf('/')) !== query.directory && (
                  <small dir="rtl">
                    <bdi>{plot.key.slice(0, plot.key.lastIndexOf('/'))}</bdi>
                  </small>
                )}
              <small>
                {plot.entry
                  ? (plot.entry.folder
                      ? workspace ? 'Folder' : plot.entry.files.toLocaleString() + (plot.entry.files === 1 ? ' file' : ' files')
                      : houseNames[fileWorkshop(plot.key)]) +
                    (plot.entry.changed
                      ? plot.entry.folder
                        ? ' · ' + plot.entry.changed + ' changed'
                        : ' · Changed'
                      : '')
                  : [
                      wearNames[plot.level],
                      plot.tip?.worktree ? 'Worktree' : 'Branch',
                      plot.tip?.current && 'Here',
                    ]
                      .filter(Boolean)
                      .join(' · ')}
              </small>
            </span>
          </button>
        ))}
        {!onFoot && !freeRoam && spot && !fallback && (
          <div className="td-estate-orbit" role="group" aria-label="Look around the building">
            <button type="button" aria-label="Rotate left" onClick={() => graphics.current?.turn(-1)}>↶</button>
            <button type="button" aria-label="Rotate right" onClick={() => graphics.current?.turn(1)}>↷</button>
          </div>
        )}
        {!onFoot && !freeRoam && spot && !fallback && !!neighbors?.length && (
          <div className="td-estate-roads" role="group" aria-label="Follow a graph connection">
            {plots.filter((p) => neighbors.includes(p.key)).map((next) => (
              <button type="button" key={next.key} title={next.key}
                aria-label={'Follow connection to ' + next.label} onClick={() => crossBridge(next.key)}>
                ↗ {next.label}
              </button>
            ))}
          </div>
        )}
        {walking && stale && <span>Walk paused until the project reconnects</span>}
        {freeRoam && (
          <>
            <div className="td-estate-roam-tools">
              {!query.branches && (
                <select aria-label="Travel to gate" disabled={checkingRoam} value="" onChange={event => {
                  const path = event.target.value;
                  if (!path) return;
                  cancelCrossing();
                  choose(path);
                  graphics.current?.reset(path);
                  map.current?.focus({ preventScroll: true });
                }}>
                  <option value="" disabled>Travel to gate</option>
                  {plots.map(plot => <option key={plot.key} value={plot.key}>{review.plots.has(plot.key) && '⚠ '}{plot.key}</option>)}
                </select>
              )}
              <button type="button" disabled={checkingRoam} onClick={() => graphics.current?.reset()}>Return to gate</button>
            </div>
            <div className="td-estate-roam-pad" role="group" aria-label="Free roam controls">
              {([
                ['turn-left', 'Turn left', '↶'], ['forward', 'Walk forward', '↑'], ['turn-right', 'Turn right', '↷'],
                ['left', 'Step left', '←'], ['back', 'Walk backward', '↓'], ['right', 'Step right', '→'],
              ] as const).map(([control, label, glyph]) => (
                <button key={control} type="button" aria-label={label} disabled={checkingRoam}
                  onPointerDown={(event) => {
                    event.preventDefault();
                    if (checkingRoam) return;
                    event.currentTarget.setPointerCapture(event.pointerId);
                    graphics.current?.control(control, true);
                  }}
                  onPointerUp={() => graphics.current?.control(control, false)}
                  onPointerCancel={() => graphics.current?.control(control, false)}
                  onLostPointerCapture={() => graphics.current?.control(control, false)}
                  onClick={(event) => { if (event.detail === 0) graphics.current?.nudge(control); }}
                  onKeyDown={(event) => {
                    if (event.key === ' ' || event.key === 'Enter') {
                      event.preventDefault();
                      if (!checkingRoam && !event.repeat) graphics.current?.control(control, true);
                    }
                  }}
                  onKeyUp={(event) => {
                    if (event.key === ' ' || event.key === 'Enter') {
                      event.preventDefault();
                      graphics.current?.control(control, false);
                    }
                  }}
                  onBlur={() => graphics.current?.control(control, false)}>{glyph}</button>
              ))}
            </div>
          </>
        )}
        {value && !plots.length && <span>No entries at this address</span>}
      </div>
      {value && (
        <>
          {!overview && (offset > 0 || value.total > 0) && (
            <nav aria-label="Repository streets">
              <button
                type="button"
                disabled={!offset}
                onClick={() => street(offset - 4, true)}
              >
                ‹ Previous
              </button>
              <select
                aria-label="Repository street"
                value={offset}
                onChange={(e) => street(Number(e.target.value))}
              >
                {streetOptions(offset, value.total).map((i) => (
                  <option key={i} value={i * 4}>
                    {i * 4 + 1}–{Math.min(value.total, i * 4 + 4)} of {value.total}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={offset + 4 >= value.total}
                onClick={() => street(offset + 4, true)}
              >
                Next ›
              </button>
            </nav>
          )}
          {freeRoam && !overview && !query.branches && !snapshot && value.total > 4 && (
            <div className="td-estate-note">
              Previous and Next load nearby streets around you. Use Travel to gate to reach a place without a road.
            </div>
          )}
          {!onFoot && overview && (
            <div className="td-estate-note">
              {habitat.title} · {plots.length} largest folders by file count.{' '}
              {!fallback && 'File count grows the land and buildings. Directory depth raises the terrain. Roads follow TraceDecay relationships. '}
              Choose File street for individual buildings or All streets for the full directory.
            </div>
          )}
          {!query.branches && (
            <details className="td-estate-evidence">
              <summary>World key · {readingGraph ? 'Reading TraceDecay graph…' : world.state === 'partial'
                ? world.routes.length + ' graph connections' : world.state === 'stale' ? 'Graph changed' : 'Graph unavailable'}</summary>
              {workspace ? <p>Workspace doors show names in this folder only. Hidden entries, links and node_modules are omitted.
                Large folders may be incomplete. File contents and Git history are unavailable.</p>
                : <p>District area and building size follow file count. Higher ground represents deeper directories.
                  Folder names and extensions suggest the architecture. Connections come from the TraceDecay graph.</p>}
              <p>{world.generation && graph ? `Partial graph · ${graphCoverage(graph.coverage)}. ` :
                'No current graph connections are available for this view. '}
                Only visible, verified relationships become roads. Empty space does not prove that no relationship exists.
                {world.omissions > 0 && ` ${world.omissions} graph records were withheld.`}</p>
              {unavailable > 0 && <p>
                {unavailable} {unavailable === 1 ? 'connection has' : 'connections have'} no verified gate-to-gate road in this layout.
              </p>}
              <p>{traffic.observations} file observations in retained activity · {traffic.actions.search} searches · {traffic.actions.read} reads · {traffic.actions.edit} edits.
                {traffic.coverage === 'unknown' ? ' Journey history is unknown.' : ' Journey history is partial; these counts are lower bounds.'}
                {' '}Refreshing the view or walking through it does not add traffic.
                {people.some(person => person.actor.historyIncomplete) && ' Journeys are withheld for agents with gaps in the retained timeline.'}
                {traffic.unplaced > 0 && ` ${traffic.unplaced} targets are outside this view.`}
                {traffic.ambiguous > 0 && ` ${traffic.ambiguous} observations have no unambiguous target order.`}</p>
              <ul className="td-estate-road-key">
                <li data-grade="rural">Rural path · 0–2 routed journeys</li>
                <li data-grade="track">Worn track · 3–7</li>
                <li data-grade="cobbled">Cobbled road · 8–23</li>
                <li data-grade="avenue">Busy avenue · 24+</li>
              </ul>
              <p>Journeys between adjacent places count directly. A unique shortest graph route can carry an inferred journey;
                equally short alternatives and disconnected places receive no inferred traffic.
                {world.unassigned > 0 && ` ${world.unassigned} journeys could not be assigned to one route.`}</p>
              {world.routes.length > 0 && <ul className="td-estate-connections">
                {world.routes.map(route => <li key={route.id} data-grade={route.grade}>
                  <details>
                    <summary>{route.from} ↔ {route.to} · {verified && !verified.includes(route)
                      ? 'No verified gate-to-gate road' : roadNames[route.grade]}</summary>
                    <p>{route.direct} direct journeys · {route.inferred} inferred crossings · {route.edges.length} graph relations</p>
                    <button type="button" onClick={() => choose(route.from)}>View {route.from}</button>
                    <button type="button" onClick={() => choose(route.to)}>View {route.to}</button>
                    <ul>{route.edges.map(edge => <li key={edge.id}>
                      <strong>{edge.kind}</strong> · {edge.authority}
                      <code>{edge.source} → {edge.target}</code>
                    </li>)}</ul>
                  </details>
                </li>)}
              </ul>}
              {!!graph?.coverage.limitations.length && <ul>{graph.coverage.limitations.map(reason => <li key={reason}>{reason}</li>)}</ul>}
            </details>
          )}
          {!onFoot && spot && <CandidateReview review={review} path={spot.key} inspect={inspect} />}
          {!onFoot && spot && (
            <div className="td-estate-note">
              <strong>
                {spot.entry?.path ??
                  [...new Set([spot.tip?.worktree, spot.label].filter(Boolean))].join(' · ')}
              </strong>
              {!workspace && landmark && spot.entry && (
                <span>
                  {landmark.role} · {landmark.plan.tier} · {spot.entry.files.toLocaleString()} {spot.entry.files === 1 ? 'file' : 'files'}
                  {landmark.plan.floors.length > 0 && ' · tallest tower ' + landmark.plan.floors[0] + ' floors'}
                </span>
              )}
              {spot.entry?.folder && (
                <button type="button" onClick={() => enter(spot)}>
                  Enter folder
                </button>
              )}
              {!workspace && landmark && <small>Folder names and file extensions suggest the role. File count sets the size.</small>}
              {spot.tip && <span>{tipLabel(spot.tip, value.observedAt, value.baseline)}</span>}
              {spot.entry && !spot.entry.folder && !snapshot && !stale && spot.key.trim() === spot.key && (
                workspace ? <small>Workspace file · No Git source view</small> : inspect ? (
                  <button type="button" onClick={() => inspect(spot.key)}>Inspect file</button>
                ) : (
                  <small>Open this checkout in a thread workspace to inspect the file.</small>
                )
              )}
              {(query.search || query.filesOnly) && spot.entry && (
                <button
                  type="button"
                  onClick={() => {
                    pendingFocus.current = { kind: 'path', path: spot.key };
                    travel(spot.key.split('/').slice(0, -1).join('/'));
                  }}
                >
                  Open folder
                </button>
              )}
              {spot.tip && visitors.length > 0 && (
                <span>Linked by threads in this checkout · {[...new Set(visitors.flatMap(({ actor }) =>
                  (actor.work ?? []).map((item) => workName(item) + ' · ' + workScope(item))))].join(', ') || 'No work observed'}</span>
              )}
              {visitors.map((r) => (
                <button key={r.actor.id} type="button" onClick={() => visit(r.actor.id)}>
                  Visit {r.actor.name}
                </button>
              ))}
              {!snapshot && !spot.entry?.folder && !visitors.length && (
                <span>No matching resident in this view</span>
              )}
            </div>
          )}
          <div className="td-estate-note">
            {!query.branches && value.changes.length > 0 && (
              <details key={query.search ?? ''} open={!!query.search && value.total === 0}>
                <summary>Recent moves and removals · {value.changes.length}</summary>
                {value.changes.map((c, i) => (
                  <p key={i}>
                    <code>{c.from}</code> →{' '}
                    {c.to ? (
                      <button type="button" onClick={() => travel('', false, 0, c.to!)}>
                        {c.to}
                      </button>
                    ) : (
                      'Removed'
                    )}
                    {c.before !== undefined &&
                      (c.before === null
                        ? ' · Name reused'
                        : ' · Name reused, moved by ' + new Date(c.before).toLocaleString())}
                  </p>
                ))}
              </details>
            )}
            <span>
              {query.branches ? (
                <>{!fallback && 'Observatory · current checkout. Mill · other worktree. Cottage · local branch. '}{wearGuide}</>
              ) : (
                <>
                  {query.filesOnly
                    ? workspace ? 'Files directly in this folder. ' : 'One workshop per file, starting with this folder and continuing into subfolders. '
                    : 'Choose a folder to enter it or a workshop to see its file. '}
                  {git && !snapshot &&
                    'Gold flags mark changes in the last commit or tracked working files. Find searches paths and moves across the working tree and up to 16 first-parent commits.'}
                </>
              )}
            </span>
            <small>
              {workspace ? 'Visible workspace entries' : indexed ? 'TraceDecay code index' : snapshot ? 'Saved Git snapshot' : 'Local Git'} · {new Date(value.observedAt).toLocaleString()}
              {value.shallow ? ' · Shallow history' : ''}
              {value.partial ? ' · Some evidence omitted' : ''}
            </small>
          </div>
        </>
      )}
    </section>
  );
}
