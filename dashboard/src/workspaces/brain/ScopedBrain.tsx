import { useMemo, useRef, useState } from 'react';
import { ProjectMap, useProjectMap } from '../../viz/scene/ProjectMap';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { writeCodeLocation } from '../code/codeView';
import './brain.css';
import { GitBranch, FolderGit2 } from 'lucide-react';
import { ScopedField } from './BrainField.tsx';
import { BrainFieldViewSwitcher, useBrainFieldView } from './fieldView.tsx';
import {
  CenteredState,
  ReadSection,
  envelopeReadState,
  type ReadState,
} from '../../ui/ReadSection.tsx';
import { FigureRail } from '../../ui/instrument.tsx';
import { elideStart, splitCount } from '../../ui/format.ts';
import { useScrollTabStop } from '../../ui/useScrollTabStop.ts';
import { PROJECT_NOT_FOUND, useProjectEntry } from '../../data/query/projectRegistry.ts';
import { type EnvelopeResult } from '../../data/query/envelope.ts';
import { scopedWorkspacePath, useScope } from '../../data/scope/store.ts';
import { envelopePayload, useEnvelope } from '../../data/query/useEnvelope.ts';
import { useDoctorFindings } from '../../data/query/doctor.ts';
import { relativeAge } from '../../ui/time.ts';
import {
  AnalyticsOverviewPayloadV1Schema,
  GraphOverviewPayloadV1Schema,
  GraphSubgraphPayloadV1Schema,
  MemoryStatusPayloadV1Schema,
  type GraphSubgraphPayloadV1,
  type ProjectContextPayloadV1,
} from '../../contracts/generated.ts';
import { SchemaConvergencePanel } from '../observatory/DoctorInspector.tsx';

/**
 * The Brain, scoped to one project: "what does TraceDecay know about
 * this project?"
 *
 * Selecting a project used to change nothing here, the surface still drew the
 * whole registry, so the one gesture that should have produced the most
 * detailed view produced the least. It is composed from exactly two tiers of
 * real daemon reads, and it never blurs them together:
 *
 *   The registry backbone, `GET /api/projects/{id}`, resolves the canonical
 *   project identity and registered checkout aliases for every project.
 *   Store health is intentionally absent until its production authority can
 *   provide exact revision and generation provenance.
 *
 *   The project-scoped gateway, `/api/projects/{id}/…`, supplies the code graph,
 *   memory store and session analytics when those reads resolve. Their envelope
 *   client preserves typed transport and schema outcomes, so this surface never
 *   guesses that a generic failure means "not mounted".
 */
export function ScopedBrain({ projectId, label }: { projectId: string; label: string }) {
  const [fieldView, setFieldView] = useBrainFieldView();
  const [inspectedId, setInspectedId] = useState<string | null>(null);
  const [params, setParams] = useSearchParams();
  const pinned = params.get('brainSymbol');
  function setPinned(id: string | null) {
    const next = new URLSearchParams(params);
    if (id) next.set('brainSymbol', id);
    else next.delete('brainSymbol');
    setParams(next, { replace: true, preventScrollReset: true });
  }
  const scope = useScope((s) => s.scope);
  const selectAllProjects = useScope((s) => s.selectAllProjects);

  const holdingsRef = useRef<HTMLElement>(null);
  const holdingsTabStop = useScrollTabStop(holdingsRef);

  // The registry backbone. Read by absolute id rather than through the scoped
  // gateway, `/api/projects` is deliberately never rewritten by scope (see
  // `scopedUrl`), and this read must resolve for a project whose graph is not
  // mounted, which is exactly when the rest of this surface cannot.
  // The shared per-project registry read: the same key and route the scope bar
  // reconciles from, so the two cannot disagree about what this project is
  // called, it is fetched once, and a registry change invalidates both.
  const context = useProjectEntry(projectId);

  const subgraph = useEnvelope(
    ['brain', 'subgraph'],
    '/api/plugins/graph/subgraph',
    GraphSubgraphPayloadV1Schema,
  );
  const overview = useEnvelope(
    ['brain', 'graph-overview'],
    '/api/plugins/graph/overview',
    GraphOverviewPayloadV1Schema,
  );
  const memoryStatus = useEnvelope(
    ['brain', 'memory-status'],
    '/api/plugins/holographic/status',
    MemoryStatusPayloadV1Schema,
  );
  const analytics = useEnvelope(
    ['brain', 'analytics'],
    '/api/plugins/analytics/overview',
    AnalyticsOverviewPayloadV1Schema,
  );
  const doctor = useDoctorFindings({ refetchInterval: false, staleTime: 60_000 });

  const graphEnvelope = subgraph.data?.outcome === 'envelope' ? subgraph.data.envelope : undefined;
  const graphStale = graphEnvelope?.freshness.state === 'stale' || graphEnvelope?.domain_state === 'stale';
  const graph = graphStale ? undefined : graphEnvelope?.payload;
  const nodes = useMemo(
    () =>
      (graph?.nodes ?? []).map((node) => ({
        id: node.id,
        label: node.name ?? node.qualified_name ?? node.id,
        kind: node.kind,
        degree: node.degree ?? undefined,
        file: node.file_path,
        line: node.start_line == null ? null : node.start_line + 1,
      })),
    [graph],
  );
  const edges = useMemo(
    () =>
      (graph?.edges ?? []).map((edge) => ({
        source: edge.source,
        target: edge.target,
        kind: edge.kind,
      })),
    [graph],
  );

  // Graph totals as measured. `graph_api.rs` answers 500 `read_failed` when a
  // count query fails, so a 200 carries counts that were really taken and a
  // zero among them is an empty graph. The rule here used to blank all three
  // whenever any one was zero, on the stated grounds that the response "cannot
  // distinguish zero data from a query failure", it can, by status code, and
  // the rule cost a project with an indexed graph and no edges its node count
  // as well.
  const overviewRead = envelopePayload(overview.data);
  const totals = overviewRead?.totals ?? null;

  const navigate = useNavigate();
  const map = useProjectMap(typeof ResizeObserver !== 'undefined' && (totals?.files ?? 0) > 0);
  const showMap = map && !pinned && (params.get('field') === 'files' ||
    (!params.has('field') && (totals?.files ?? 0) > 80));
  const memoryStatusRead = envelopePayload(memoryStatus.data);
  const memory = memoryStatusRead?.exists === true ? memoryStatusRead.memory : null;

  const analyticsRead = envelopePayload(analytics.data);
  const usage =
    analyticsRead?.available === true && analyticsRead.usage.available ? analyticsRead.usage : null;

  // Named per source, so a dash in the readout is accounted for rather than
  // being left to read as zero. Of the HUD's sources only the subgraph has its
  // own boundary; the overview, memory and analytics reads report here, a
  // read still in flight, a failed read and a source that declared itself
  // unavailable are three different sentences, not one shared dash.
  const readAbsence = (
    name: string,
    read: { isPending: boolean; data: EnvelopeResult<unknown> | undefined },
  ): string | null =>
    read.isPending
      ? `${name}: still reading.`
      : read.data?.outcome === 'transport'
        ? `${name}: the read failed${read.data.detail ? ` (${read.data.detail})` : ''}.`
        : null;
  const unmeasured = [
    readAbsence('Symbol slice', subgraph),
    graphStale ? 'The symbol slice is stale. Refresh the graph before selecting a symbol.' : null,
    readAbsence('Graph totals and symbol kinds', overview),
    readAbsence('Memory', memoryStatus),
    readAbsence('Analytics', analytics),
    memoryStatusRead?.exists === false
      ? `Memory: ${memoryStatusRead.error || 'this project has no memory store.'}`
      : null,
    analyticsRead !== undefined && analyticsRead.available !== true
      ? 'Analytics: no session or event source is available, so activity could not be counted.'
      : null,
    analyticsRead?.available === true && !analyticsRead.usage.available
      ? 'Analytics: the store is present but reported no usage summary.'
      : null,
  ].filter((line): line is string => line !== null);

  const selection = graph?.nodes.find((node) => node.id === pinned);
  const [path, query] = scopedWorkspacePath(scope, 'code').split('?');
  const destination = writeCodeLocation(new URLSearchParams(query), {
    view: 'cortex', focusId: selection?.id ?? null,
  });

  return (
    <div className="brain-atlas td-night" onKeyDown={(event) => {
      if (event.key !== 'Escape') return;
      const panel = event.currentTarget.querySelector('details[open]');
      if (panel instanceof HTMLDetailsElement) {
        panel.open = false;
        panel.querySelector('summary')?.focus();
      } else setPinned(null);
    }}>
      <h1 className="sr-only">Brain scoped to {label}</h1>
      {showMap ? <ProjectMap key={projectId} measurement={map} totals={totals}
        onPin={node => navigate(path+'?'+writeCodeLocation(new URLSearchParams(query), {
          view: 'cortex', focusId: node.id,
        }))}/> : <ReadSection
        title={`${label} graph`}
        chrome="centered"
        state={envelopeReadState(subgraph.isPending, subgraph.data, {
          loading: `reading ${label} code graph`,
          transport: 'the read failed',
        })}
      >
        {(envelope) => {
          const slice = envelope.payload;
          if (graphStale) return <CenteredState title="The symbol slice is stale" kind="stale" />;
          return nodes.length > 0 ? (
            <ScopedField
              variant={fieldView}
              nodes={nodes}
              edges={edges}
              inspectedId={inspectedId}
              onInspect={setInspectedId}
              pinned={selection?.id ?? null}
              onSelect={setPinned}
              label={label}
              caption={
                <>
                  {nodes.length} returned symbols · {edges.length} returned relations
                  {graph?.capped.nodes || graph?.capped.edges
                    ? ` · daemon capped ${[
                        graph.capped.nodes ? 'symbols' : null,
                        graph.capped.edges ? 'relations' : null,
                      ]
                        .filter(Boolean)
                        .join(' and ')}`
                    : ''}
                </>
              }
            />
          ) : (
            <EmptySlice slice={slice} label={label} />
          );
        }}
      </ReadSection>}
      <div className="brain-bar">
        <button type="button" className="td-hit" onClick={selectAllProjects}>← all projects</button>
        <details name="brain-panels">
          <summary>Evidence{unmeasured.length ? ' · partial' : ''}</summary>
          <aside ref={holdingsRef} aria-label={`What TraceDecay holds for ${label}`}
            tabIndex={holdingsTabStop} className="brain-drawer">
            <ScopedReadout
              items={[
                { label: 'nodes', ...splitCount(totals?.nodes ?? null) },
                { label: 'edges', ...splitCount(totals?.edges ?? null) },
                { label: 'files', ...splitCount(totals?.files ?? null) },
                { label: 'facts', ...splitCount(memory?.fact_count ?? null) },
                { label: 'entities', ...splitCount(memory?.entity_count ?? null) },
                { label: 'events', ...splitCount(usage?.event_count ?? null) },
              ]}
            />
            {unmeasured.length > 0 ? (
              <ul className="max-w-sm bg-surface-0/75 px-2 py-1 text-3xs leading-relaxed text-text-muted backdrop-blur-sm">
                {unmeasured.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            ) : null}
            <SchemaConvergencePanel
              findings={envelopePayload(doctor.data)?.schema_convergences ?? []}
            />
            <ReadSection
              title="Project"
              chrome="centered"
              state={projectContextReadState(context.isPending, context.data)}
            >
              {(data) => <ProjectHoldings data={data} />}
            </ReadSection>
            {overviewRead && overviewRead.totals.nodes > 0 ? (
              <SymbolsByKind kinds={overviewRead.nodes_by_kind} total={overviewRead.totals.nodes} />
            ) : null}
            {usage && usage.by_category.length > 0 ? (
              <ActivityByCategory categories={usage.by_category} total={usage.event_count} />
            ) : null}
            {nodes.length > 0 ? <section aria-label="Returned symbols" className="text-xs">
              <h2 className="font-semibold">Returned symbols ({nodes.length})</h2>
              <ul className="mt-2 space-y-1">
                {nodes.map((node) => <li key={node.id}>
                  <button type="button" className="td-hit w-full break-all border border-edge-subtle p-2 text-left" aria-pressed={selection?.id === node.id} onFocus={() => setInspectedId(node.id)} onClick={() => { setInspectedId(node.id); setPinned(node.id); }} onKeyDown={(event) => { if (event.key === 'Escape') setInspectedId(null); }}>
                    {node.label} · {node.kind}
                  </button>
                  {inspectedId === node.id ? <dl className="space-y-1 p-2 text-2xs [&>dd]:break-all">
                    <dt>Exact symbol ID</dt><dd>{node.id}</dd>
                  {node.file ? <><dt>Source</dt><dd>{node.file}{node.line != null ? ` · L${node.line}` : null}</dd></> : null}
                    <dt>Connectedness</dt><dd>{node.degree ?? 'not measured'}</dd>
                    <dt>Returned relationships</dt><dd>{edges.filter((edge) => edge.source === node.id || edge.target === node.id).map((edge) => `${edge.source} → ${edge.target} (${edge.kind})`).join('; ') || 'none in this slice'}</dd>
                  </dl> : null}
                </li>)}
              </ul>
            </section> : null}
          </aside>
        </details>
        {map && <button type="button" onClick={() => {
          const next = new URLSearchParams(params);
          next.set('field', showMap ? 'neural' : 'files');
          next.delete('brainSymbol');
          setParams(next, { replace: true, preventScrollReset: true });
        }}>{showMap ? 'Symbol slice' : 'File map'}</button>}
        <details name="brain-panels">
          <summary>View</summary>
          <div className="brain-drawer">
            <BrainFieldViewSwitcher active={fieldView} onSelect={setFieldView} />
            <p>Size shows connectedness. Prisms mark types and violet crystals mark usages. Wires show returned relationships. Select a symbol to open it in Code.</p>
          </div>
        </details>
        <Link className="ml-auto text-accent" to={`${path}?${destination}`}>
          {selection ? 'Open symbol in Code ↗' : 'Open Code ↗'}
        </Link>
      </div>
      {selection ? <div className="brain-pin">
        <div className="min-w-0">
          <h2 className="break-all text-sm">{selection.name ?? selection.qualified_name ?? selection.id}</h2>
          <p className="break-all font-mono text-xs text-text-secondary">{selection.file_path}
            {selection.file_path && selection.start_line != null ? ` · L${selection.start_line + 1}` : null}
          </p>
        </div>
        <button type="button" className="td-hit shrink-0" aria-label="Clear symbol focus" onClick={() => setPinned(null)}>×</button>
      </div> : null}
    </div>
  );
}

function projectContextReadState(
  pending: boolean,
  result: ReturnType<typeof useProjectEntry>['data'],
): ReadState<ProjectContextPayloadV1> {
  if (pending) return { kind: 'blocked', state: 'loading', detail: 'reading project registry' };
  if (!result) return { kind: 'blocked', state: 'unknown', detail: 'no response recorded' };
  if (result.outcome === 'transport') {
    return {
      kind: 'blocked',
      state: result.state,
      detail: result.detail ?? 'the project registry could not be read',
    };
  }
  const payload = result.envelope.payload;
  if (payload.status === 'ok') return { kind: 'ready', value: payload };
  if (payload.status === PROJECT_NOT_FOUND) {
    return {
      kind: 'blocked',
      state: 'complete_zero_findings',
      detail: payload.error ?? 'this project is not in the registry',
    };
  }
  if (payload.status === 'missing_registry' || payload.status === 'registry_unavailable') {
    return {
      kind: 'blocked',
      state: 'unavailable',
      detail: payload.error ?? 'the project registry could not be read',
    };
  }
  return {
    kind: 'blocked',
    state: 'unknown',
    detail: `the project registry reported an unrecognised status: ${payload.status}`,
  };
}

/**
 * A slice that came back with nothing in it, read through the payload's own
 * account of what it went looking for.
 *
 * The route (`graph_service.rs::subgraph_payload`) fails with 500
 * `read_failed`, so an empty 200 is always an answered read, but *what* it
 * answers depends on the mode it ran in, and the two are not the same claim.
 * An unseeded slice draws from the whole graph, so empty means the graph holds
 * nothing. A seeded slice that found no seed means the search matched nothing,
 * which says nothing at all about whether the project is indexed. This surface
 * only ever requests the default slice, but reading `mode` rather than
 * assuming it keeps the sentence true if that ever changes, and the previous
 * text ("cannot distinguish empty data from query failure") was false either
 * way, since the status code distinguishes them.
 */
function EmptySlice({ slice, label }: { slice: GraphSubgraphPayloadV1; label: string }) {
  if (slice.mode === 'default') {
    return (
      <CenteredState title={`No symbols are indexed for ${label}`} kind="complete_zero_findings" />
    );
  }
  if (slice.seed_id === null) {
    return <CenteredState title="No symbol matched this slice request" kind="complete_zero_findings" />;
  }
  return (
    <CenteredState
      title={`Nothing is connected to ${slice.seed_id} in this graph`}
      kind="complete_zero_findings"
    />
  );
}

/** The readouts on the scoped HUD. Every cell renders an em dash when its read
 * did not resolve, which is the point: a project whose graph is not mounted has
 * no node count, and showing nothing there is the true report. */
function ScopedReadout({
  items,
}: {
  items: ReadonlyArray<{ label: string; value: string; unit?: string }>;
}) {
  return (
    <div className="flex max-w-full select-none items-stretch">
      <span aria-hidden className="w-2 border-y border-l border-accent/40" />
      {/* Term before description in the DOM; `flex-col-reverse` keeps the figure
        * above its name on screen, so the reading order is fixed without moving
        * a pixel. */}
      <dl className="flex min-w-0 flex-wrap items-end gap-x-5 gap-y-2 bg-surface-0/75 px-3.5 py-2 backdrop-blur-sm">
        {items.map((item) => (
          <div key={item.label} className="flex flex-col-reverse gap-1">
            <dt className="td-legend">{item.label}</dt>
            <dd className="td-display text-lg text-text-primary" data-cell="numeric">
              {item.value}
              {item.unit ? <span className="td-unit ml-0.5">{item.unit}</span> : null}
            </dd>
          </div>
        ))}
      </dl>
      <span aria-hidden className="w-2 border-y border-r border-accent/40" />
    </div>
  );
}

/** The registry backbone, rendered as canonical project identity and checkout
 * aliases. Available for every registered project, mounted or not. */
function ProjectHoldings({ data }: { data: ProjectContextPayloadV1 }) {
  // The route's own discriminant, honoured before its arrays are read. A
  // non-`ok` body sends `project: null` with empty `aliases`, which
  // rendered as a project that holds nothing, the same picture a real
  // empty project draws, for a response that measured nothing at all.
  if (data.status !== 'ok') {
    return (
      <CenteredState
        title={`Project registry reported: ${data.status}`}
        kind="unavailable"
        detail={data.error ?? undefined}
      />
    );
  }
  const project = data.project;
  // `aliases` is a required array in the generated contract, so it is read as
  // an array. A `?? []` here would absorb a contract change into an empty rail
  // rather than surfacing it.
  const aliases = [...data.aliases].sort((a, b) => b.last_seen_at - a.last_seen_at);
  return (
    <>
      {project ? (
        <section className="rounded-[var(--radius-panel)] border border-edge-subtle bg-surface-1">
          <header className="flex items-center gap-2 border-b border-edge-subtle px-3 py-2">
            <FolderGit2 aria-hidden size={14} className="text-text-muted" />
            <h2 className="min-w-0 truncate text-xs font-semibold">{project.label}</h2>
            {data.is_active ? (
              <span className="td-legend ml-auto shrink-0 bg-accent/15 px-1.5 py-1 text-text-primary">
                active
              </span>
            ) : null}
          </header>
          <div className="flex flex-col gap-1 px-3 py-2">
            <span
              className="td-value block truncate text-2xs text-text-muted"
              title={project.canonical_root}
            >
              {project.project_root}
            </span>
            <span className="flex items-baseline gap-2">
              {project.head_branch ? (
                <span className="inline-flex min-w-0 items-center gap-1 text-2xs text-text-secondary">
                  <GitBranch aria-hidden size={11} className="shrink-0" />
                  <span className="truncate">{project.head_branch}</span>
                </span>
              ) : null}
              <span aria-hidden className="td-rule" />
              <span className="td-legend shrink-0 text-text-muted" data-cell="numeric">
                seen {relativeAge(project.last_seen_at, Date.now() / 1000)}
              </span>
            </span>
          </div>
        </section>
      ) : null}
      {aliases.length > 0 ? (
        <section className="rounded-[var(--radius-panel)] border border-edge-subtle bg-surface-1">
          <header className="flex items-center gap-2 border-b border-edge-subtle px-3 py-2">
            <h2 className="text-xs font-semibold">registered paths</h2>
            <span aria-hidden className="td-rule" />
            <span className="td-legend shrink-0 text-text-muted" data-cell="numeric">
              {aliases.length}
            </span>
          </header>
          <ul className="flex flex-col">
            {aliases.slice(0, 12).map((alias) => (
              <li
                key={alias.alias_path}
                className="flex items-baseline gap-2 border-b border-edge-subtle px-3 py-1.5 last:border-b-0"
              >
                <span
                  className="td-value min-w-0 flex-1 truncate text-2xs text-text-secondary"
                  title={alias.alias_path}
                >
                  {elideStart(alias.alias_path, 30)}
                </span>
                <span
                  className="td-legend shrink-0 text-text-muted"
                  data-cell="numeric"
                >
                  {relativeAge(alias.last_seen_at, Date.now() / 1000)}
                </span>
              </li>
            ))}
          </ul>
          {aliases.length > 12 ? (
            <p className="td-legend border-t border-edge-subtle px-3 py-1.5 text-text-muted">
              {aliases.length - 12} more not shown
            </p>
          ) : null}
        </section>
      ) : null}
    </>
  );
}

/** The project's indexed symbols by kind, as the code index counted them for
 * the overview. `graph_service.rs` tallies a kind only for symbols carrying
 * metadata while `totals.nodes` counts every symbol, so the difference is
 * stated rather than left to read as a rounding gap. */
function SymbolsByKind({
  kinds,
  total,
}: {
  kinds: ReadonlyArray<{ kind: string; count: number }>;
  total: number;
}) {
  const ranked = [...kinds].sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind));
  const ceiling = ranked.reduce((max, row) => Math.max(max, row.count), 0);
  const unkinded = total - ranked.reduce((sum, row) => sum + row.count, 0);
  return (
    <section
      aria-label="Symbols by kind"
      className="rounded-[var(--radius-panel)] border border-edge-subtle bg-surface-1"
    >
      <header className="flex items-center gap-2 border-b border-edge-subtle px-3 py-2">
        <h2 className="text-xs font-semibold">symbols by kind</h2>
        <span aria-hidden className="td-rule" />
        <span className="td-legend shrink-0 text-text-muted" data-cell="numeric">
          {ranked.length} kinds
        </span>
      </header>
      <ul className="flex flex-col">
        {ranked.map((row) => (
          <li
            key={row.kind}
            className="flex items-center gap-2 border-b border-edge-subtle px-3 py-1.5 last:border-b-0"
          >
            <span className="td-value min-w-0 flex-1 truncate text-2xs text-text-secondary">
              {row.kind}
            </span>
            <FigureRail
              value={row.count.toLocaleString()}
              fraction={ceiling > 0 ? row.count / ceiling : null}
            />
          </li>
        ))}
      </ul>
      {unkinded > 0 ? (
        <p className="td-legend border-t border-edge-subtle px-3 py-1.5 text-text-muted">
          {unkinded.toLocaleString()} of {total.toLocaleString()} symbols carry no kind metadata
          and are not counted by kind
        </p>
      ) : null}
    </section>
  );
}

/** What agents have been doing in this project, by tool family. Real
 * counts from the project's own analytics store; ranked against the busiest
 * family so the column reads as a distribution. */
function ActivityByCategory({
  categories,
  total,
}: {
  categories: ReadonlyArray<{ category: string; events: number }>;
  total: number | null;
}) {
  const ranked = [...categories].sort((a, b) => b.events - a.events).slice(0, 8);
  const ceiling = ranked.reduce((max, row) => Math.max(max, row.events), 0);
  return (
    <section className="rounded-[var(--radius-panel)] border border-edge-subtle bg-surface-1">
      <header className="flex items-center gap-2 border-b border-edge-subtle px-3 py-2">
        <h2 className="text-xs font-semibold">recorded activity</h2>
        <span aria-hidden className="td-rule" />
        {total != null ? (
          <span className="td-legend shrink-0 text-text-muted" data-cell="numeric">
            {total.toLocaleString()} events
          </span>
        ) : null}
      </header>
      <ul className="flex flex-col">
        {ranked.map((row) => (
          <li
            key={row.category}
            className="flex items-center gap-2 border-b border-edge-subtle px-3 py-1.5 last:border-b-0"
          >
            <span className="td-value min-w-0 flex-1 truncate text-2xs text-text-secondary">
              {row.category}
            </span>
            <FigureRail
              value={row.events.toLocaleString()}
              fraction={ceiling > 0 ? row.events / ceiling : null}
            />
          </li>
        ))}
      </ul>
    </section>
  );
}
