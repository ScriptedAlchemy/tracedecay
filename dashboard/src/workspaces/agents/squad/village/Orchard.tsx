import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useScopedState } from '../scopedState.ts';
import type { BoatReport, OpenIssues, ProjectWork, PullRequest, StackGap } from '../model.ts';
import { activitySummary, failedCI, workName, workScope, workStatus, type Destination } from './work.ts';

function useRead<T>(stale: boolean, onStale: 'retain' | 'clear', scope = '') {
  const [busy, setBusy] = useScopedState(scope, () => false);
  const [error, setError] = useScopedState(scope, () => false);
  const [value, setValue] = useScopedState<T | undefined>(scope, () => undefined);
  const active = useRef<AbortController | null>(null);
  useEffect(() => {
    if (stale) {
      if (onStale === 'clear') setValue(undefined);
      setBusy(false);
      setError(false);
    }
    return () => active.current?.abort();
  }, [stale, onStale, scope]);
  async function request(load: (signal: AbortSignal) => Promise<T>, onLoad?: (fresh: T) => void) {
    active.current?.abort();
    const task = (active.current = new AbortController());
    setBusy(true);
    setError(false);
    try {
      const fresh = await load(task.signal);
      if (!task.signal.aborted) {
        setValue(fresh);
        onLoad?.(fresh);
      }
    } catch {
      if (!task.signal.aborted) {
        setError(true);
        setValue(undefined);
      }
    } finally {
      if (!task.signal.aborted) setBusy(false);
    }
  }
  return { value, busy, error, request };
}

export const useOrchard = (stale: boolean, scope: string) => useRead<OpenIssues>(stale, 'retain', scope);

export function Excursions({
  places,
  visit,
  selected,
  source,
  orchard,
  unlinkedCaption,
  unlinkedPullRequest,
  partialLinks,
  omittedLinks,
  stale,
  explore,
  harborState,
}: {
  harborState: string | undefined;
  explore: () => void;
  places: ReadonlyMap<string, Destination>;
  visit: (id: string) => void;
  selected: string | null;
  source: ProjectWork | undefined;
  orchard: ReturnType<typeof useOrchard>;
  unlinkedCaption: string;
  unlinkedPullRequest: string;
  partialLinks: boolean;
  omittedLinks: number | undefined;
  stale: boolean;
}) {
  if (!places.size && !source?.readIssues && !harborState) return null;
  const list = [...places.values()];
  const failed = list.filter((d) => failedCI(d.item));
  const next = failed.length
    ? failed[(failed.findIndex((d) => d.item.id === selected) + 1) % failed.length]
    : undefined;
  const page = orchard.value;
  const open = page?.issues.length ?? 0;
  const linked = page?.issues.filter((i) => places.get(i.id)?.residents.length).length ?? 0;
  const pulls = list.filter((d) => d.item.kind === 'pr');
  const owned = pulls.filter((d) => d.residents.length).length;
  const groups = [
    { title: 'Harbor · pull requests', entries: pulls },
    {
      title: 'Gardens · linked issues',
      entries: list.filter((d) => d.item.kind === 'issue' && d.residents.length),
    },
    { title: 'Orchard · ' + unlinkedCaption, entries: list.filter((d) => d.item.kind === 'issue' && !d.residents.length) },
  ];
  return (
    <nav className="td-town-work-nav" aria-label="Issues and pull requests">
      {next && (
        <button
          className="td-town-failure"
          type="button"
          onClick={() => visit(next.item.id)}
          title={workScope(next.item) + ' · ' + workName(next.item)}
        >
          {stale ? 'Last seen · ' : ''}✕ CI failed · {next.item.key}
          {failed.length > 1 ? ' · ' + failed.length + ' PRs' : ''}
        </button>
      )}
      {list.length > 0 && (
        <select
          aria-label="Visit issue or pull request"
          value={selected ?? ''}
          onChange={(e) => visit(e.target.value)}
        >
          <option disabled value="">
            Visit work · {list.length}
          </option>
          {groups.map(
            ({ title, entries }) =>
              entries.length > 0 && (
                <optgroup key={title} label={title}>
                  {entries.map(({ item, residents }) => (
                    <option key={item.id} value={item.id}>
                      {failedCI(item) ? '✕ ' : ''}
                      {item.kind === 'pr' && !residents.length ? unlinkedPullRequest + ' · ' : ''}
                      {item.key} · {item.title ? item.title + ' · ' : ''}
                      {workScope(item)}
                    </option>
                  ))}
                </optgroup>
              ),
          )}
        </select>
      )}
      <span>{owned} linked {owned === 1 ? 'PR' : 'PRs'} in loaded threads{partialLinks && ' · Some links may be missing'}
        {omittedLinks ? ` · ${omittedLinks} ${omittedLinks === 1 ? 'link' : 'links'} omitted from these threads` : ''}
        {pulls.length > owned && ` · ${pulls.length - owned} more open`}</span>
      {harborState && <span role="status">{harborState}</span>}
      {source?.readIssues && (
        <button type="button" disabled={orchard.busy || stale} onClick={explore}>
          {orchard.busy ? 'Reading issues…' : page ? 'Refresh issues' : 'Explore open issues'}
        </button>
      )}
      <span role="status">
        {orchard.error ? (
          'Open issues unavailable. Linked work is still shown.'
        ) : page ? (
          <>
            {page.partial ? 'More may exist · ' : ''}
            {open} open · {linked} linked here ·{' '}
            <time dateTime={page.observedAt}>{new Date(page.observedAt).toLocaleString()}</time>
          </>
        ) : null}
      </span>
    </nav>
  );
}

const observationTime = (at: number | null) => at === null ? 'time unknown' : new Date(at).toLocaleString();

export function CheckDetails({
  source,
  item,
  stale,
}: {
  source: ProjectWork;
  item: PullRequest;
  stale: boolean;
}) {
  const { value, busy, error, request } = useRead<BoatReport>(stale, 'clear');
  const read = source.readChecks;
  if (stale) return null;
  if (!read || !source.linkedHere?.includes(item.id))
    return <small>Open a linked thread’s workspace to inspect individual checks.</small>;
  return (
    <section className="td-town-checks">
      <button type="button" disabled={busy} onClick={() => void request((signal) => read(item, signal))}>
        {busy ? 'Reading checks…' : value ? 'Refresh checks' : 'Inspect checks'}
      </button>
      <div role="status">
        {error ? (
          'Checks unavailable'
        ) : value?.state === 'observed' ? (
          <>
            <strong>
              Provider report · {value.pullRequestState ?? 'PR state unknown'} ·{' '}
              {value.parts.some((part) => part.part === 'checks' && part.state === 'observed')
                ? value.counts.map((c) => c.count + ' ' + c.status).join(' · ') || 'No checks reported'
                : 'Checks unavailable'}
            </strong>
            {value.approvals ? (
              <span>
                {value.approvals} workflow {value.approvals === 1 ? 'approval' : 'approvals'} required
              </span>
            ) : null}
            {value.attention.map((c, i) => (
              <span key={i}>
                {c.name} · {c.status.replaceAll('-', ' ')}
              </span>
            ))}
            <small>
              PR head {value.headSha ?? 'unknown'} · Details observed {observationTime(value.detailObservedAt)}
            </small>
            <small>
              Check target {value.checksCommit ?? 'unknown'}
              {value.checksMatchHead === 'different' && ' · not the current PR head'}
              {value.checksMatchHead === 'same' && ' · matches PR head'}
              {' · '}Checks observed {observationTime(value.observedAt)}
            </small>
            <small>Base at observation {value.checksBase ?? 'unknown'} · CI checkout unverified</small>
            <small>{activitySummary(value)}</small>
            <small>
              {value.parts.map(({ part, state }) => part + ' ' + state).join(' · ')} ·{' '}
              {value.incomplete ? 'Incomplete results' : 'Some results may be missing'}
            </small>
          </>
        ) : value ? (
          'Checks ' + value.state
        ) : null}
      </div>
    </section>
  );
}

const gapNames: Record<StackGap['reason'], string> = {
  dismissed: 'dismissed in this thread', unlinked: 'not linked in this thread', unverified: 'unverified',
  omitted: 'not shown here', trimmed: 'not loaded', mixed: 'unavailable',
};

type StackRow = { first: number; last: number } & ({ id: string; layer: PullRequest | undefined } | { gap: string });

/** Every known position from the bottom up. A position that nothing accounts for is unavailable. */
function stackRows(stack: NonNullable<PullRequest['stack']>, places: ReadonlyMap<string, Destination>) {
  const known: StackRow[] = [
    ...stack.layers.map(({ id, position }) => {
      const layer = places.get(id)?.item;
      return { first: position, last: position, id, layer: layer?.kind === 'pr' ? layer : undefined };
    }),
    ...(stack.gaps ?? []).map(({ first, last, reason }) => ({ first, last, gap: gapNames[reason] })),
  ].sort((a, b) => a.first - b.first);
  const rows: StackRow[] = [];
  for (const row of known) {
    const next = (rows.at(-1)?.last ?? 0) + 1;
    if (next < row.first) rows.push({ first: next, last: row.first - 1, gap: gapNames.mixed });
    rows.push(row);
  }
  return rows;
}

// A native stack is ordered by the provider. Shared thread links are a separate
// relation and can legitimately point at another repository.
export function WorkRoutes({ destination, places, visit }: {
  destination: Destination;
  places: ReadonlyMap<string, Destination>;
  visit: (id: string) => void;
}) {
  const { item, residents } = destination;
  type Stop = { id: string; via: 'stack' | 'thread' };
  const [route, setRoute] = useState<{ id: string; history: Stop[]; restore?: Stop } | null>(null);
  const routes = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const origin = useRef<HTMLButtonElement>(null);
  const history = route?.id === item.id ? route.history.filter(stop => places.has(stop.id)) : [];
  const last = history.at(-1);
  const previous = last && places.get(last.id)?.item;

  useLayoutEffect(() => {
    if (!route) return;
    if (route.id !== item.id) {
      setRoute(null);
      return;
    }
    const target = origin.current ?? back.current ??
      routes.current?.querySelector<HTMLButtonElement>('[aria-current="step"]') ?? routes.current;
    const details = target?.closest('details');
    if (details) details.open = true;
    target?.focus();
  }, [item.id, route]);

  function follow(id: string, via: Stop['via']) {
    if (id === item.id) return;
    setRoute({ id, history: [...history, { id: item.id, via }] });
    visit(id);
  }

  function goBack() {
    if (!last || !previous) return;
    setRoute({ id: previous.id, history: history.slice(0, -1), restore: { id: item.id, via: last.via } });
    visit(previous.id);
  }

  const stack = item.kind === 'pr' && item.stack;
  const layers = stack ? stackRows(stack, places) : [];
  const partial = stack && (stack.partial || layers.some(row => 'gap' in row || !row.layer));
  const snapshot = item.kind === 'pr' && item.snapshot;
  const linked = new Map<string, Destination['item']>();
  for (const actor of residents) {
    for (const work of actor.work ?? []) {
      const related = places.get(work.id)?.item;
      if (!related || related.id === item.id || layers.some(row => 'id' in row && row.id === related.id)) continue;
      if (item.kind === 'pr' || related.kind === 'pr') linked.set(related.id, related);
    }
  }
  const branches = [...new Set(residents.map((actor) => actor.checkout?.branch).filter(Boolean))];
  const host = item.kind === 'pr' && item.linkKey?.host;
  const refs = snapshot && (snapshot.headBranch || snapshot.baseBranch);
  if (!previous && !host && !refs && !stack && !linked.size && !branches.length) return null;
  return (
    <div className="td-town-routes" ref={routes} tabIndex={-1} onKeyDown={event => {
      if (event.key === 'Escape' && previous) {
        event.stopPropagation();
        goBack();
      }
    }}>
      {previous && <button type="button" ref={back} onClick={goBack}>
        Back to {workName(previous)} · {workScope(previous)}
      </button>}
      {host && <span>Host · <bdi>{host}</bdi></span>}
      {snapshot && refs && <span>
        PR branch <bdi>{snapshot.headBranch ?? 'Head unavailable'}</bdi> → <bdi>{snapshot.baseBranch ?? 'Base unavailable'}</bdi>
      </span>}
      {stack && (
        <>
          <span>Native stack · from <bdi>{stack.base}</bdi> · bottom to top{partial && ' · partial · some layers unavailable'}</span>
          <div role="group" aria-label="Stack layers">
            {layers.map(row => {
              if ('gap' in row) return <span key={'gap ' + row.first}>
                {row.first === row.last ? `Layer ${row.first}` : `Layers ${row.first}–${row.last}`} {row.gap}
              </span>;
              const { id, first: position, layer } = row;
              return layer ? (
                <button key={id} type="button" aria-current={id === item.id ? 'step' : undefined}
                  title={[layer.title, workStatus(layer)].filter(Boolean).join(' · ')}
                  ref={route?.restore?.via === 'stack' && route.restore.id === id ? origin : undefined}
                  onClick={() => follow(id, 'stack')}>
                  {position} · {workName(layer)}{failedCI(layer) && ' · CI failed'}
                </button>
              ) : <span key={id}>Layer {position} unavailable</span>;
            })}
          </div>
        </>
      )}
      {branches.length > 0 && <span>Thread {branches.length === 1 ? 'branch' : 'branches'} · {branches.join(', ')}</span>}
      {linked.size > 0 && (
        <details>
          <summary>Also linked in these threads · {linked.size}</summary>
          {[...linked.values()].map((work) => (
            <button key={work.id} type="button" title={work.title ?? workScope(work)}
              ref={route?.restore?.via === 'thread' && route.restore.id === work.id ? origin : undefined}
              onClick={() => follow(work.id, 'thread')}>
              {workName(work)} · {workScope(work)}
            </button>
          ))}
        </details>
      )}
    </div>
  );
}
