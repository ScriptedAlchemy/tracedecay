import { useEffect, useMemo, useRef, useState } from 'react';
import { squadHash } from '../layout.ts';
import type { BranchTip, MapQuery, ProjectWork, RepositoryEntry, RepositorySurvey } from '../model.ts';
import type { Resident } from './residents.ts';
import { harborFleet } from './harbor.ts';
import { workName } from './work.ts';
import { usePlotZoom } from './usePlotZoom.ts';
import { currentHomes, fileWorkshop, houseNames } from './history.ts';
import { region } from './region.ts';
import { folderLandmark } from './estateLayout.ts';
import { branchWear, tipLabel, wearGuide, wearNames, type Wear } from './wear.ts';
import { Walk, type WalkBookmark } from './Walk.tsx';
import type { WalkControl, WalkPose as FreeRoamPose } from './walking.ts';
import './Repository.css';

export interface Plot {
  key: string;
  label: string;
  level: Wear;
  entry?: RepositoryEntry;
  tip?: BranchTip;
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
export function useSurvey(read: ProjectWork['readMap'], stale: boolean, files: string) {
  const [query, go] = useState(root);
  const [revision, refresh] = useState(0);
  const [data, save] = useState<{ query: MapQuery; value: RepositorySurvey }>();
  const [rootData, saveRoot] = useState<RepositorySurvey>();
  const [error, fail] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!read || stale) {
      save(undefined);
      saveRoot(undefined);
      setBusy(false);
      return;
    }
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
          const value = await read!(query, controller.signal);
          if (!controller.signal.aborted) {
            save({ query, value });
            if (!query.branches && !query.search) saveRoot(value);
          }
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
    schedule(300);
    return () => {
      active?.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', show);
    };
  }, [read, stale, query, revision, files]);
  return {
    query,
    go,
    rootData: stale ? undefined : rootData,
    reset: () => go(root),
    refresh: () => refresh((r) => r + 1),
    busy,
    error,
    value: !stale && data?.query === query ? data.value : undefined,
  };
}
export function Repository({
  survey,
  departure,
  travellerId,
  operator,
  snapshot,
  inspect,
  scope,
  people,
  visit,
  stale,
}: {
  survey: ReturnType<typeof useSurvey>;
  departure?: string | undefined;
  travellerId?: string | undefined;
  operator?: ProjectWork['operator'];
  snapshot?: 'saved' | 'historical';
  inspect?: ProjectWork['inspectPath'];
  scope: string;
  people: readonly Resident[];
  visit: (actor: string) => void;
  stale: boolean;
}) {
  const { query, value, go, busy, error } = survey;
  const [first, start] = useState(0);
  const [selected, choose] = useState<string | null>(query.search ?? null);
  const [roads, setRoads] = useState<readonly (readonly [string, string])[]>([]);
  const [ready, setReady] = useState(false);
  const [walking, walk] = useState<{ checkout: string; bookmark: WalkBookmark } | null>(() =>
    departure ? { checkout: departure, bookmark: {} } : null);
  const bridgeTarget = useRef<string | null>(null);
  const [fallback, flat] = useState(false);
  const [draft, setDraft] = useState(query.search ?? '');
  const [streets, list] = useState(false);
  const [roaming, setRoaming] = useState(false);
  const hasAtlas =
    !query.filesOnly && !query.branches && !query.search && !query.offset && (value?.largest.length ?? 0) > 4;
  const overview = hasAtlas && !streets;
  const offset = query.offset + first;
  const trail = useRef<{ query: MapQuery; first: number; streets: boolean; walk: typeof walking; pose: FreeRoamPose | null }[]>([]);
  const pendingPose = useRef<FreeRoamPose | null>(null);
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const currentScope = useRef(scope);
  const checkout = useRef<string | null>(null);
  const pendingFocus = useRef<{ kind: 'first' } | { kind: 'path'; path: string } | null>(null);
  useEffect(() => {
    if (currentScope.current === scope) return;
    currentScope.current = scope;
    trail.current = [];
    pendingPose.current = null;
    pendingFocus.current = null;
    bridgeTarget.current = null;
    choose(null);
    checkout.current = null;
    setRoaming(false);
    walk(null);
  }, [scope]);
  useEffect(() => {
    if (!value) return;
    if (checkout.current !== null && checkout.current !== value.checkoutId) {
      trail.current = [];
      pendingPose.current = null;
      pendingFocus.current = null;
      bridgeTarget.current = null;
      choose(null);
      setRoaming(false);
      walk(null);
    }
    checkout.current = value.checkoutId;
  }, [value]);
  function travel(directory: string, branches = false, at = 0, search = '', filesOnly = false) {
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
  function street(at: number) {
    travel(query.directory, query.branches, at, query.search, query.filesOnly);
    if (onFoot) walk({ checkout: walking.checkout, bookmark: {} });
  }
  const plots = useMemo<Plot[]>(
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
  const map = useRef<HTMLDivElement>(null);
  const roamToggle = useRef<HTMLButtonElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const graphics = useRef<ReturnType<typeof import('./estate.ts').estate> | null>(null);
  const seed = squadHash(scope);
  const habitat = region(seed);
  const spot = plots.find((p) => p.key === selected);
  const canWalk = !fallback && ready && !snapshot && !stale && !query.branches && !!value && plots.length > 0 && plots.length <= 6;
  const onFoot = canWalk && walking?.checkout === value.checkoutId;
  useEffect(() => {
    if (walking && (fallback || error || snapshot || (!stale && ready && value && !onFoot))) walk(null);
  }, [walking, stale, fallback, error, snapshot, value, onFoot, ready]);
  const landmark = spot?.entry?.folder ? folderLandmark(spot.entry) : undefined;
  const neighbors = spot && roads.flatMap(([a, b]) =>
    a === spot.key ? [b] : b === spot.key ? [a] : []);
  const canRoam = ready && !!value && !!plots.length && !stale && !fallback && snapshot !== 'historical';
  const freeRoam = roaming && canRoam && !onFoot;
  const address = JSON.stringify([scope, value?.checkoutId, query.directory, query.branches, query.filesOnly, query.search, offset, overview]);
  const latest = useRef({ plots, overview, address, focus: spot?.key ?? null, roaming: freeRoam });
  useEffect(() => {
    latest.current.plots = plots;
    latest.current.overview = overview;
    latest.current.address = address;
    graphics.current?.paint(plots, overview, address, value ? pendingPose.current : null);
    if (value && graphics.current) pendingPose.current = null;
  }, [plots, overview, address, value]);
  useEffect(() => {
    latest.current.roaming = freeRoam;
    const started = graphics.current?.roam(freeRoam);
    if (freeRoam && started === false) setRoaming(false);
    if (!freeRoam) drag.current = null;
  }, [freeRoam]);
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
    const at = intent.kind === 'first' ? 0 : Math.max(0, plots.findIndex((plot) => plot.key === intent.path));
    map.current?.querySelector<HTMLElement>('button[data-plot="' + at + '"]')?.focus({ preventScroll: true });
  }, [value, plots, onFoot]);
  useEffect(() => {
    const lost = () => {
      graphics.current?.close();
      graphics.current = null;
      setRoaming(false);
      flat(true);
    };
    const surface = canvas.current;
    surface?.addEventListener('webglcontextlost', lost);
    return () => surface?.removeEventListener('webglcontextlost', lost);
  }, []);
  useEffect(() => {
    let closed = false;
    void import('./estate.ts')
      .then(({ estate }) => {
        if (closed || !canvas.current) return;
        graphics.current = estate(canvas.current, seed, setRoads);
        graphics.current.paint(latest.current.plots, latest.current.overview, latest.current.address, pendingPose.current);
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
  }, [seed]);
  function enter(plot: Plot) {
    if (!plot.entry?.folder) {
      choose(plot.key);
      return;
    }
    trail.current.push({ query, first, streets, walk: walking, pose: graphics.current?.save() ?? null });
    if (walking) walk({ checkout: walking.checkout, bookmark: {} });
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
        {snapshot !== 'historical' && (
          <button type="button" aria-pressed={query.branches} onClick={() => travel('', true)}>
            Branches
          </button>
        )}
        {hasAtlas && (
          <button
            type="button"
            onClick={() => {
              if (onFoot) walk({ checkout: walking.checkout, bookmark: {} });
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
          <button type="button" onClick={survey.refresh} disabled={busy || stale}>
            Refresh
          </button>
        )}
      </nav>
      <form
        role="search"
        aria-label="Repository"
        onSubmit={(event) => {
          event.preventDefault();
          travel('', query.branches, 0, draft.trim());
        }}
      >
        <input
          type="search"
          maxLength={360}
          aria-label={query.branches ? 'Branch or worktree name' : 'File path'}
          placeholder={query.branches ? 'Find a branch or worktree' : 'Find a file or its old path'}
          value={draft}
          onChange={(event) => setDraft(event.currentTarget.value)}
        />
        <button type="submit" disabled={stale}>
          Find
        </button>
        {query.search && (
          <button type="button" onClick={() => travel('', query.branches)}>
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
              ? 'Git map unavailable'
              : !value
                ? 'Reading Git…'
                : [
                    value.branch ?? 'Detached HEAD',
                    query.branches
                      ? value.total + ' local entries'
                      : value.count.toLocaleString() + (value.count === 1 ? ' file' : ' files'),
                    value.partial && 'Partial',
                    busy && 'Refreshing',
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
        {canWalk && <button className="td-walk-start" type="button" onClick={() => {
          setRoaming(false);
          walk({ checkout: value.checkoutId, bookmark: {} });
        }}>Walk</button>}
        <span>
          {freeRoam ? 'Up/Down move · Left/Right turn · Drag to look · Esc overview' : spot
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
        data-roaming={freeRoam}
        data-close={!!spot && !fallback && !onFoot && !freeRoam}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) {
            graphics.current?.stop();
            drag.current = null;
          }
        }}
        onKeyDown={(event) => {
          if (onFoot || event.nativeEvent.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
          const movement = walkKey(event.key);
          if (freeRoam && event.key === 'Escape') {
            event.preventDefault();
            setRoaming(false);
            roamToggle.current?.focus({ preventScroll: true });
          } else if (freeRoam && movement) {
            event.preventDefault();
            graphics.current?.control(movement, true);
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
          const movement = walkKey(event.key);
          if (freeRoam && movement) graphics.current?.control(movement, false);
        }}
        onPointerDown={(event) => {
          if (!freeRoam || event.button !== 0 || (event.target as HTMLElement).closest('button')) return;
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
        {onFoot && graphics.current && <Walk graphics={graphics.current} plots={plots}
          operator={operator?.state}
          boats={harborFleet(people, { id: value.checkoutId, branch: value.branch }, operator?.destinationId)}
          traveller={people.find(({ actor }) => actor.id === (operator?.actorId ?? travellerId) &&
            actor.checkout?.id === value.checkoutId && actor.checkout.branch === value.branch)}
          bookmark={walking.bookmark} initial={spot?.key} exit={endWalk}
          back={query.directory ? up : undefined} inspectable={!!inspect} residents={visitorsAt} visitResident={visit}
          visit={(plot) => {
            if (plot.entry?.folder) enter(plot);
            else if (plot.key.trim() === plot.key) inspect?.(plot.key);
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
            onClick={(event) => {
              // The label and Enter are shortcuts to the directory. The building
              // itself brings the visitor down to the gate first.
              if (!freeRoam && !spot && !fallback && event.target === event.currentTarget &&
                event.detail > 0 && event.currentTarget.clientHeight) choose(plot.key);
              else enter(plot);
            }}
          >
            <span>
              <strong>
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
                      ? plot.entry.files.toLocaleString() + (plot.entry.files === 1 ? ' file' : ' files')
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
          <div className="td-estate-roads" role="group" aria-label="Cross a bridge">
            {plots.filter((p) => neighbors.includes(p.key)).map((next) => (
              <button type="button" key={next.key} title={next.key}
                aria-label={'Cross bridge to ' + next.label} onClick={() => crossBridge(next.key)}>
                ↗ {next.label}
              </button>
            ))}
          </div>
        )}
        {walking && stale && <span>Walk paused until the project reconnects</span>}
        {freeRoam && (
          <>
            <div className="td-estate-roam-tools">
              <button type="button" onClick={() => graphics.current?.reset()}>Return to gate</button>
            </div>
            <div className="td-estate-roam-pad" role="group" aria-label="Free roam controls">
              {([
                ['turn-left', 'Turn left', '↶'], ['forward', 'Walk forward', '↑'], ['turn-right', 'Turn right', '↷'],
                ['left', 'Step left', '←'], ['back', 'Walk backward', '↓'], ['right', 'Step right', '→'],
              ] as const).map(([control, label, glyph]) => (
                <button key={control} type="button" aria-label={label}
                  onPointerDown={(event) => {
                    event.preventDefault();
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
                      graphics.current?.control(control, true);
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
                onClick={() => street(offset - 4)}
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
                onClick={() => street(offset + 4)}
              >
                Next ›
              </button>
            </nav>
          )}
          {!onFoot && overview && (
            <div className="td-estate-note">
              {habitat.title} · {plots.length} largest folders by file count.{' '}
              {!fallback && 'More files raise the island and grow the workshop. Bridges show walking routes. '}
              Choose File street for individual buildings or All streets for the full directory.
            </div>
          )}
          {!onFoot && spot && (
            <div className="td-estate-note">
              <strong>
                {spot.entry?.path ??
                  [...new Set([spot.tip?.worktree, spot.label].filter(Boolean))].join(' · ')}
              </strong>
              {landmark && spot.entry && (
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
              {landmark && <small>Folder names and file extensions suggest the role. File count sets the size.</small>}
              {spot.tip && <span>{tipLabel(spot.tip, value.observedAt, value.baseline)}</span>}
              {spot.entry &&
                !spot.entry.folder &&
                !snapshot &&
                !stale &&
                inspect &&
                spot.key.trim() === spot.key && (
                  <button type="button" onClick={() => inspect(spot.key)}>
                    Inspect file
                  </button>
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
                  (actor.work ?? []).map((item) => workName(item) + ' · ' + item.scope)))].join(', ') || 'No work observed'}</span>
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
                <>{!fallback && 'Observatory · current checkout. Mill · other worktree. Cottage · local branch. Bridges are walking routes. '}{wearGuide}</>
              ) : (
                <>
                  {query.filesOnly
                    ? 'One workshop per file, starting with this folder and continuing into subfolders. '
                    : 'Choose a folder to enter it or a workshop to see its file. '}
                  {!snapshot &&
                    'Gold flags mark changes in the last commit or tracked working files. Find searches paths and moves across the working tree and up to 16 first-parent commits.'}
                </>
              )}
            </span>
            <small>
              {snapshot ? 'Saved Git snapshot' : 'Local Git'} · {new Date(value.observedAt).toLocaleString()}
              {value.shallow ? ' · Shallow history' : ''}
              {value.partial ? ' · Some evidence omitted' : ''}
            </small>
          </div>
        </>
      )}
    </section>
  );
}
