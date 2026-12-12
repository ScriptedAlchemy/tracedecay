import { useEffect, useMemo, useRef, useState } from 'react';
import { squadHash } from '../layout.ts';
import type { BranchTip, MapQuery, ProjectWork, RepositoryEntry, RepositorySurvey } from '../model.ts';
import type { Resident } from './residents.ts';
import { region } from './region.ts';
import { branchWear, tipLabel, wearGuide, wearNames, type Wear } from './wear.ts';
import './Repository.css';

export interface Plot {
  key: string;
  label: string;
  level: Wear;
  entry?: RepositoryEntry;
  tip?: BranchTip;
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
            if (!query.branches) saveRoot(value);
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
  scope,
  people,
  visit,
  stale,
}: {
  survey: ReturnType<typeof useSurvey>;
  scope: string;
  people: readonly Resident[];
  visit: (actor: string) => void;
  stale: boolean;
}) {
  const { query, value, go, busy, error } = survey;
  const [first, start] = useState(0);
  const [selected, choose] = useState<string | null>(null);
  const [fallback, flat] = useState(false);
  const offset = query.offset + first;
  function travel(directory: string, branches = false, at = 0) {
    choose(null);
    start(at % 12);
    if (directory !== query.directory || branches !== query.branches || at - (at % 12) !== query.offset)
      go({ directory, branches, offset: at - (at % 12) });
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
          : value.entries
              .slice(first, first + 4)
              .map((entry) => ({ key: entry.path, label: entry.path.split('/').at(-1)!, entry, level: 0 })),
    [value, query.branches, first],
  );
  const canvas = useRef<HTMLCanvasElement>(null);
  const graphics = useRef<ReturnType<typeof import('./estate.ts').estate> | null>(null);
  const seed = squadHash(scope);
  const habitat = region(seed);
  const latest = useRef(plots);
  useEffect(() => {
    latest.current = plots;
    graphics.current?.paint(plots);
  }, [plots]);
  useEffect(() => {
    let closed = false;
    void import('./estate.ts')
      .then(({ estate }) => {
        if (closed || !canvas.current) return;
        graphics.current = estate(canvas.current, seed);
        graphics.current.paint(latest.current);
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
  const spot = plots.find((p) => p.key === selected);
  const visitors =
    value && spot
      ? people.filter(({ actor, home }) => {
          if (!actor.checkout) return false;
          if (spot.tip)
            return (
              actor.checkout.branch === spot.tip.name &&
              (spot.tip.checkoutId === null || actor.checkout.id === spot.tip.checkoutId)
            );
          return (
            actor.checkout.id === value.checkoutId &&
            actor.checkout.branch === value.branch &&
            [...(home?.resolved ?? [])].some(
              ([file, path]) => file.checkoutId === value.checkoutId && path === spot.key,
            )
          );
        })
      : [];
  const folder = query.directory.split('/');
  const location = query.branches ? 'Local branches and worktrees' : query.directory || 'Project root';
  return (
    <section className="td-estate" aria-label="Repository village">
      <nav aria-label="Explore repository">
        <button type="button" aria-pressed={!query.branches} onClick={() => travel('')}>
          Files
        </button>
        <button type="button" aria-pressed={query.branches} onClick={() => travel('', true)}>
          Branches
        </button>
        {query.directory && (
          <button type="button" onClick={() => travel(folder.slice(0, -1).join('/'))}>
            ↑ Up
          </button>
        )}
        <button type="button" onClick={survey.refresh} disabled={busy || stale}>
          Refresh
        </button>
      </nav>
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
                      : value.count + (value.count === 1 ? ' file' : ' files'),
                    value.partial && 'Partial',
                    busy && 'Refreshing',
                  ]
                    .filter(Boolean)
                    .join(' · ')}
        </span>
      </header>
      <div
        className="td-estate-map"
        data-flat={fallback}
        style={{
          background:
            'radial-gradient(ellipse at 35% 20%,' + habitat.water[0] + ',' + habitat.water[2] + ' 74%,#173846)',
        }}
      >
        <canvas ref={canvas} aria-hidden="true" />
        {plots.map((plot) => (
          <button
            key={plot.key}
            type="button"
            aria-pressed={spot === plot}
            title={plot.key}
            onClick={() => (plot.entry?.folder ? travel(plot.key) : choose(plot.key))}
          >
            <span>
              <strong>
                {plot.label}
                {plot.entry?.folder ? ' ›' : ''}
              </strong>
              <small>
                {plot.entry
                  ? (plot.entry.folder
                      ? plot.entry.files + (plot.entry.files === 1 ? ' file' : ' files')
                      : 'File') + (plot.entry.changed ? ' · ' + plot.entry.changed + ' changed' : '')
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
        {value && !plots.length && <span>No entries at this address</span>}
      </div>
      {value && (
        <>
          <nav aria-label="Repository streets">
            <button
              type="button"
              disabled={!offset}
              onClick={() => travel(query.directory, query.branches, offset - 4)}
            >
              ‹ Previous
            </button>
            <select
              aria-label="Repository street"
              value={offset}
              onChange={(e) => travel(query.directory, query.branches, Number(e.target.value))}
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
              onClick={() => travel(query.directory, query.branches, offset + 4)}
            >
              Next ›
            </button>
          </nav>
          {spot && (
            <div className="td-estate-note">
              <strong>
                {spot.entry?.path ?? [...new Set([spot.tip?.worktree, spot.label].filter(Boolean))].join(' · ')}
              </strong>
              {spot.tip && <span>{tipLabel(spot.tip, value.observedAt, value.baseline)}</span>}
              {visitors.map((r) => (
                <button key={r.actor.id} type="button" onClick={() => visit(r.actor.id)}>
                  Visit {r.actor.name}
                </button>
              ))}
              {!visitors.length && <span>No matching resident in this view</span>}
            </div>
          )}
          <div className="td-estate-note">
            {!query.branches && value.changes.length > 0 && (
              <details>
                <summary>Recent moves and removals · {value.changes.length}</summary>
                {value.changes.map((c) => (
                  <p key={c.from}>
                    <code>{c.from}</code> → {c.to ? <code>{c.to}</code> : 'Removed'}
                  </p>
                ))}
              </details>
            )}
            <span>
              {query.branches
                ? wearGuide
                : 'Each block is a folder. Open it to see its streets and file ledgers. Gold flags mark changes in the last commit or tracked working files. Moves cover the working tree and up to 16 first-parent commits.'}
            </span>
            <small>
              Local Git · {new Date(value.observedAt).toLocaleString()}
              {value.shallow ? ' · Shallow history' : ''}
              {value.partial ? ' · Some evidence omitted' : ''}
            </small>
          </div>
        </>
      )}
    </section>
  );
}
