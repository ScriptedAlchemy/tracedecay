import { Suspense, lazy, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { ExplorerSplit } from '../../ui/archetypes/ExplorerSplit.tsx';
import { CenteredState } from '../../ui/ReadSection.tsx';
import { WorkspaceHeader } from '../../ui/instrument.tsx';
import { SearchField } from '../../ui/search/SearchField.tsx';
import { cn } from '../../ui/cn';
import { displayName } from './hubs.ts';
import { envelopePayload, useEnvelope } from '../../data/query/useEnvelope.ts';
import { usePublishStatusRegisters } from '../../data/shell/statusRegisters.ts';
import { scopeKey, useScope } from '../../data/scope/store.ts';
import { useActivationField } from '../../viz/graph/useActivationField.ts';
import { ProjectMap, useProjectMap } from '../../viz/scene/ProjectMap';
import { useSymbolNeighbors } from './traceNeighborhood';
import { CodeInstrument } from './CodeInstrument.tsx';
import { CodeDiagnostics } from './CodeDiagnostics.tsx';
import { CortexRelief } from './CortexRelief.tsx';
import {
  CODE_VIEW_PANEL_ID,
  CodeViewSwitcher,
  codeViewControlId,
  codeViewNote,
} from './CodeViewSwitcher.tsx';
import { CompareView } from './CompareView.tsx';
import { CortexField } from './CortexField.tsx';
import { CortexInspector } from './CortexInspector.tsx';
import { SymbolMatches, TopConnectedList, type RowHandlers } from './CortexLedger.tsx';
import { CortexRegister } from './CortexRegister.tsx';
import { CORTEX_RENDERERS, CORTEX_RENDERER_DETAILS, readCortexRenderer, writeCortexRenderer } from './cortexRenderers.ts';
import { IndexFreshness, useIndexFreshness } from './IndexFreshness.tsx';
import { SharedCodeView } from './SharedCodeView.tsx';
import { Strata } from './Strata.tsx';
import { SymbolPath } from './SymbolPath.tsx';
import type { TraceFocus } from './TraceView.tsx';
import { TraceChunkFallback } from './TraceChunkFallback.tsx';
import { graphRegister, indexRegister, selectionRegister } from './codeRegisters.ts';
import {
  codeViewBlocker,
  readCodeLocation,
  writeCodeLocation,
  type CodeView,
} from './codeView.ts';
import { readCompareSelection, writeCompareSelection } from './compareLayout.ts';
import {
  type GraphNodeV1,
  GraphOverviewPayloadV1Schema,
  GraphSearchPayloadV1Schema,
  GraphSubgraphPayloadV1Schema,
} from '../../contracts/generated.ts';

// Imports live at the top of a module; a `lazy` dynamic import is the
// documented exception, because the point is that the module is NOT fetched
// until it is needed. The trace drill-in is the whole of `viz/trace` (the
// anatomy plate, its model and readouts), and most visits to this workspace
// never open it, so it is its own chunk rather than dead weight in the spine's. The `TraceFocus` import above stays a normal
// top-level type import: types are erased, so it costs nothing at runtime.
const TraceView = lazy(() =>
  import('./TraceView.tsx').then((m) => ({ default: m.TraceView })),
);

const BASE = '/api/plugins/graph';

/** The subgraph route's own ceilings (`coerce_limit` in graph_api.rs). The
 * field aggregates by directory, so it asks for the most the daemon serves
 * rather than the 80/120 default. */
const SLICE_LIMITS = 'limit_nodes=250&limit_edges=500';

/** What the inspector is previewing, if anything: a row the pointer or focus
 * is on. The row itself rides along when the source had one, so a caller
 * listed in the inspector, a symbol the drawn slice may not contain, can be
 * previewed without another read. */
interface Inspection {
  readonly id: string;
  readonly node: GraphNodeV1 | null;
  readonly scopeKey: string;
}

/** Which reading the ledger under the aperture shows. View-local; not URL. */
type LedgerTab = 'symbols' | 'relief';

/**
 * Code: the indexed graph as one semantic cortex.
 *
 * The register across the top states the whole index; the aperture draws one
 * slice of it, the busiest connected region unseeded, the pinned symbol's
 * neighbourhood when one is pinned; the ledger beneath is the slice's exact
 * keyboard equivalent; the inspector reads the pinned or previewed symbol
 * against every independent authority. Hover inspects, click pins, and the
 * URL is the one selection authority: every pin writes it, so a pasted link
 * or a back navigation can never be retargeted by an older in-memory row.
 */
export function CodePage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const location = readCodeLocation(searchParams);
  const renderer = readCortexRenderer(searchParams);
  const [canvasAvailable] = useState(() => {
    if (typeof document === 'undefined' || typeof ResizeObserver === 'undefined') return false;
    try {
      return !!document.createElement('canvas').getContext('2d');
    } catch {
      return false;
    }
  });
  const instrument = canvasAvailable && !searchParams.has('render');
  const scene = instrument && location.view === 'cortex';
  const [showMatches, setShowMatches] = useState(false);
  const scope = useScope((state) => state.scope);
  const overview = useEnvelope(
    ['graph', 'overview'],
    `${BASE}/overview`,
    GraphOverviewPayloadV1Schema,
  );
  const freshness = useIndexFreshness();
  const [query, setQuery] = useState('');
  const [submitted, setSubmitted] = useState('');
  const search = useEnvelope(
    ['graph', 'search', submitted],
    `${BASE}/search?q=${encodeURIComponent(submitted)}&limit=100`,
    GraphSearchPayloadV1Schema,
    {
      enabled: submitted !== '',
      activity:
        submitted === ''
          ? undefined
          : {
              id: 'code-symbol-search',
              label: 'Searching indexed symbols',
              cancelable: true,
            },
    },
  );
  const [selected, setSelected] = useState<{
    readonly scopeKey: string;
    readonly focus: TraceFocus;
  } | null>(null);
  const [highlight, setHighlight] = useState<string | null>(null);
  const [inspection, setInspection] = useState<Inspection | null>(null);
  const [ledgerTab, setLedgerTab] = useState<LedgerTab>('symbols');
  const focusId = location.focusId;
  const subgraph = useEnvelope(
    ['graph', 'subgraph', focusId ?? ''],
    `${BASE}/subgraph?${SLICE_LIMITS}${focusId ? `&node_id=${encodeURIComponent(focusId)}` : ''}`,
    GraphSubgraphPayloadV1Schema,
  );
  const subgraphPayload = envelopePayload(subgraph.data);
  const scopeToken = scopeKey(scope);
  const totals = envelopePayload(overview.data)?.totals;
  const [mode, setMode] = useState<{ scope: string; files: boolean }>();
  const map = useProjectMap(scene && !focusId);
  const files = mode?.scope === scopeToken ? mode.files : (map?.files.length ?? 0) > 80;
  const showMap = scene && !focusId && files && map && !(showMatches && submitted);
  const neighborhood = useSymbolNeighbors(focusId ?? '', { enabled: scene && !!focusId });
  const links = neighborhood.data?.outcome === 'envelope' ? neighborhood.data.envelope : undefined;
  const slice = subgraph.data?.outcome === 'envelope' ? subgraph.data.envelope : undefined;
  const incident = links && links.payload.node_id === focusId && links.version.graph_version &&
    links.version.graph_version === slice?.version.graph_version && links.scope.project_id === slice.scope.project_id
    ? links.payload.edges : undefined;
  const authoritativeFocus =
    subgraphPayload?.nodes.find((node) => node.id === focusId) ?? null;
  const memberFile = authoritativeFocus?.file_path ?? '';
  const members = useEnvelope(
    ['graph', 'file-symbols', memberFile, 0],
    `${BASE}/search?q=${encodeURIComponent(memberFile)}&limit=200&offset=0`,
    GraphSearchPayloadV1Schema,
    { enabled: Boolean(memberFile && subgraphPayload?.capped.nodes && incident?.some(edge =>
      edge.source === focusId && edge.kind === 'contains')) },
  );
  const extraMembers = useMemo(() => {
    const page = members.data?.outcome === 'envelope' ? members.data.envelope : undefined;
    if (!incident || !slice || !page || page.version.graph_version !== slice.version.graph_version ||
        page.scope.project_id !== slice.scope.project_id) return undefined;
    const ids = new Set(incident.filter(edge => edge.source === focusId && edge.kind === 'contains')
      .map(edge => edge.target));
    for (const node of slice.payload.nodes) ids.delete(node.id);
    return page.payload.results.filter(node => node.file_path === memberFile && ids.has(node.id));
  }, [focusId, incident, memberFile, members.data, slice]);
  // The scoped subgraph row is authoritative. The local pin is only an
  // immediate-click bridge for the same request scope and URL identity; a
  // same-ID switch into another project must never borrow the prior row.
  const pinnedPreview =
    selected !== null && selected.scopeKey === scopeToken && selected.focus.id === focusId
      ? selected.focus
      : null;
  const resolvedFocus = authoritativeFocus ?? pinnedPreview;

  // Once the scoped slice contains the same identity, the authoritative row
  // owns it and the immediate-click bridge can be retired.
  useEffect(() => {
    if (authoritativeFocus !== null && selected?.scopeKey === scopeToken) {
      setSelected(null);
    }
  }, [authoritativeFocus, scopeToken, selected]);

  useEffect(() => {
    setSelected(null);
    setInspection(null);
    setHighlight(null);
  }, [scopeToken]);

  const navigateView = useCallback(
    (view: CodeView, node: TraceFocus | null = resolvedFocus) => {
      const nextFocus = node?.id ?? location.focusId;
      setSearchParams(
        writeCodeLocation(searchParams, {
          view,
          focusId: nextFocus,
        }),
        { replace: true },
      );
    },
    [location.focusId, resolvedFocus, searchParams, setSearchParams],
  );
  const activation = useActivationField(3200);
  // Search results strike their nodes: querying the graph makes it fire.
  useEffect(() => {
    const payload = envelopePayload(search.data);
    if (!payload) return;
    const hits = (payload.results ?? []).map((node) => node.id);
    if (hits.length) activation.strike(hits, 0.9);
  }, [search.data, activation]);

  /** Pin a symbol: the URL identity moves, the in-memory row is kept only as a
   * cache for the same id, and the lens stays where it is unless it needs a
   * different symbol than the one it was reading. */
  const pin = useCallback(
    (node: GraphNodeV1, view: CodeView = location.view) => {
      setSelected({ scopeKey: scopeToken, focus: node });
      setShowMatches(false);
      setInspection(null);
      setSearchParams(writeCodeLocation(searchParams, { view, focusId: node.id }), {
        replace: true,
      });
    },
    [location.view, scopeToken, searchParams, setSearchParams],
  );
  const clearSelection = useCallback(() => {
    setSelected(null);
    setInspection(null);
    setSearchParams(writeCodeLocation(searchParams, { view: 'cortex', focusId: null }), {
      replace: true,
    });
  }, [searchParams, setSearchParams]);
  const selectFromCanvas = useCallback(
    (id: string | null) => {
      if (id == null) {
        clearSelection();
        return;
      }
      const node = envelopePayload(subgraph.data)?.nodes.find((candidate) => candidate.id === id);
      if (node) pin(node, 'cortex');
    },
    [clearSelection, pin, subgraph.data],
  );
  const inspectId = useCallback(
    (id: string | null, node?: GraphNodeV1) =>
      setInspection(
        id === null ? null : { id, node: node ?? null, scopeKey: scopeToken },
      ),
    [scopeToken],
  );
  const rowHandlers = useMemo<RowHandlers>(
    () => ({
      onInspect: (node) => inspectId(node.id, node),
      onPin: (node) => pin(node, 'cortex'),
    }),
    [inspectId, pin],
  );
  // A copy listed in Shared Code is itself a symbol occurrence in the graph, so
  // re-centring on it is the same URL write every other selection makes: the
  // identity moves, the view stays, and the in-memory row is dropped so the
  // subgraph read resolves the new identity rather than an older row.
  const focusOccurrence = useCallback(
    (view: CodeView, symbolOccurrenceId: string) => {
      setSelected(null);
      setSearchParams(
        writeCodeLocation(searchParams, { view, focusId: symbolOccurrenceId }),
        { replace: true },
      );
    },
    [searchParams, setSearchParams],
  );
  const submitSearch = useCallback(() => {
    setSubmitted(query.trim());
    setShowMatches(true);
    setLedgerTab('symbols');
    // Matches are listed in the Cortex ledger, so a search from another lens
    // opens the lens that can show its answer.
    if (location.view !== 'cortex') navigateView('cortex');
  }, [location.view, navigateView, query]);

  const focusState =
    focusId === null
      ? 'absent'
      : resolvedFocus !== null
        ? 'available'
        : subgraph.isPending
          ? 'loading'
          : 'unavailable';
  const viewBlocker = codeViewBlocker(location.view, focusState);
  const compareSelection = readCompareSelection(searchParams);

  // The preview: the row the pointer or focus is on when it is not the pinned
  // symbol, resolved to a full row from whatever payload holds it. The pinned
  // symbol is the URL identity and is passed beside it; the inspector stacks
  // the two rather than swapping one for the other.
  const preview = useMemo<TraceFocus | null>(() => {
    if (
      inspection === null ||
      inspection.scopeKey !== scopeToken ||
      inspection.id === resolvedFocus?.id
    ) {
      return null;
    }
    return (
      subgraphPayload?.nodes.find((candidate) => candidate.id === inspection.id) ??
      envelopePayload(search.data)?.results.find((candidate) => candidate.id === inspection.id) ??
      envelopePayload(overview.data)?.top_connected.find(
        (candidate) => candidate.id === inspection.id,
      ) ??
      inspection.node ??
      null
    );
  }, [inspection, overview.data, resolvedFocus, scopeToken, search.data, subgraphPayload]);

  // Escape drops a hover/focus preview and nothing else: selection is URL
  // state and has its own close control. Bound on the window, because a
  // pointer hover leaves focus on `body`, where a keydown never reaches this
  // page's own subtree. A field that already handled the key (the search box
  // clearing itself) keeps it.
  useEffect(() => {
    if (inspection === null) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      setInspection(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [inspection]);

  usePublishStatusRegisters('code', [
    graphRegister(overview.isPending, overview.data),
    indexRegister(freshness.isPending, freshness.data),
    selectionRegister(resolvedFocus),
  ]);

  const matches = submitted !== '' ? (
    <SymbolMatches
      pending={search.isPending}
      result={search.data}
      submitted={submitted}
      selectedId={resolvedFocus?.id ?? null}
      inspectedId={inspection?.id ?? null}
      handlers={rowHandlers}
    />
  ) : null;

  const inspector =
    resolvedFocus !== null || preview !== null ? (
      <CortexInspector
        pinned={resolvedFocus}
        preview={preview}
        drawnEdges={subgraphPayload?.edges ?? []}
        graphResult={subgraph.data}
        tracing={location.view === 'trace'}
        onHighlight={setHighlight}
        onPin={(node) => pin(node)}
        onTrace={(node) => navigateView('trace', node)}
        onSharedCode={(node) => navigateView('shared-code', node)}
        onClose={clearSelection}
      />
    ) : null;

  return (
    <div className={scene ? 'code-optics-page' : 'flex flex-col lg:h-full lg:min-h-0'}>
      {scene ? <h1 className="sr-only">Code</h1> : <WorkspaceHeader
        path="code"
        title="Code"
        note={`${location.view === 'cortex' ? 'cortex' : location.view} · ${codeViewNote(location.view)}`}
      />}
      <div className="code-view-bar flex flex-wrap items-center gap-2 border-b border-edge-subtle bg-surface-1 pr-2">
        <CodeViewSwitcher
          active={location.view}
          focusAvailable={focusState === 'available'}
          onSelect={navigateView}
        />
        {location.view === 'cortex' ? (
          <label className="flex items-center gap-2 px-2 text-2xs text-text-secondary">
            <span className="sr-only">Canvas</span>
            <select
              aria-label="Cortex canvas view"
              className="min-h-11 border border-edge-subtle bg-surface-0 px-2 text-xs text-text-primary"
              value={instrument ? 'instrument' : renderer}
              onChange={(event) => {
                if (event.target.value === 'instrument') {
                  const next = new URLSearchParams(searchParams);
                  next.delete('render');
                  setSearchParams(next);
                  return;
                }
                const selected = CORTEX_RENDERERS.find((mode) => mode === event.target.value);
                if (selected) setSearchParams(writeCortexRenderer(searchParams, selected));
              }}
            >
              {canvasAvailable && <option value="instrument">Instrument</option>}
              {CORTEX_RENDERERS.map((mode) => (
                <option key={mode} value={mode}>{CORTEX_RENDERER_DETAILS[mode].label}</option>
              ))}
            </select>
          </label>
        ) : null}
        {scene && !focusId && map && <button type="button" className="td-hit px-2 text-xs text-accent"
          onClick={() => { setShowMatches(false); setMode({scope: scopeToken, files: !files}); }}>
          {files ? 'Symbol slice' : 'File map'}
        </button>}
        <div className="ml-auto flex min-w-56 max-w-xl flex-1 items-center py-1">
          <SearchField
            value={query}
            onChange={setQuery}
            onSubmit={submitSearch}
            onClear={() => {
              setQuery('');
              setSubmitted('');
              setShowMatches(false);
            }}
            label="Symbol search"
            placeholder={scene ? 'Search symbols or paths' : 'Search symbols, paths, qualified names'}
            submitted={submitted}
          />
        </div>
      </div>
      <div
        id={CODE_VIEW_PANEL_ID}
        role="region"
        aria-labelledby={codeViewControlId(location.view)}
        className="flex min-h-0 flex-1 flex-col"
      >
        {map && scene && files && <div hidden={!showMap} className={showMap ? 'flex min-h-0 flex-1 flex-col' : undefined}>
          <ProjectMap key={scopeToken} measurement={map} totals={totals} onPin={node => pin(node, 'cortex')} />
        </div>}
        {viewBlocker !== null ? (
          <CenteredState
            title={viewBlocker.title}
            detail={viewBlocker.detail}
            kind={viewBlocker.kind}
          />
        ) : showMap ? null : scene ? (
          <CodeInstrument
            incident={incident}
            key={scopeToken}
            focus={focusId}
            pending={subgraph.isPending}
            result={subgraph.data}
            extraMembers={extraMembers}
            onPin={(node) => pin(node, 'cortex')}
            onBack={(id) => id === null ? clearSelection() : focusOccurrence('cortex', id)}
            inspector={inspector}
            matches={showMatches ? matches : null}
            onDismiss={() => {
              setShowMatches(false);
              setInspection(null);
              setHighlight(null);
            }}
          />
        ) : location.view === 'cortex' ? (
          <CortexLens
            register={<CortexRegister pending={overview.isPending} result={overview.data} renderer={renderer} />}
            field={
              <CortexField
                renderer={renderer}
                pending={subgraph.isPending}
                result={subgraph.data}
                selectedId={resolvedFocus?.id ?? null}
                inspectedId={inspection?.id ?? highlight}
                onSelect={selectFromCanvas}
                onInspect={inspectId}
                activation={activation}
                totalNodes={envelopePayload(overview.data)?.totals.nodes ?? null}
                seedLabel={resolvedFocus ? displayName(resolvedFocus) : null}
              />
            }
            ledgerTab={ledgerTab}
            onLedgerTab={setLedgerTab}
            ledger={
              ledgerTab === 'relief' ? (
                <CortexRelief focusPath={resolvedFocus?.file_path ?? null} />
              ) : submitted === '' ? (
                <TopConnectedList
                  overviewPending={overview.isPending}
                  overviewResult={overview.data}
                  selectedId={resolvedFocus?.id ?? null}
                  inspectedId={inspection?.id ?? null}
                  handlers={rowHandlers}
                />
              ) : (
                matches
              )
            }
            inspector={inspector}
          />
        ) : (
          <ExplorerSplit
            list={
              <div className="flex h-full min-h-0 flex-col">
                {location.view === 'shared-code' && resolvedFocus !== null ? (
                  <SharedCodeView
                    focus={resolvedFocus}
                    onFocusMember={(id) => focusOccurrence('shared-code', id)}
                    onTraceMember={(id) => focusOccurrence('trace', id)}
                  />
                ) : location.view === 'compare' ? (
                  <CompareView
                    selection={compareSelection}
                    onSelectionChange={(selection) =>
                      setSearchParams(writeCompareSelection(searchParams, selection), {
                        replace: true,
                      })
                    }
                  />
                ) : location.view === 'trace' && resolvedFocus !== null ? (
                  <Suspense
                    fallback={
                      <TraceChunkFallback
                        focus={resolvedFocus}
                        onClose={() => navigateView('cortex')}
                      />
                    }
                  >
                    <TraceView
                      focus={resolvedFocus}
                      onClose={() => navigateView('cortex')}
                      onFocusChange={(node) => {
                        setSelected({ scopeKey: scopeToken, focus: node });
                        navigateView('trace', node);
                      }}
                    />
                  </Suspense>
                ) : null}
              </div>
            }
            inspector={inspector ?? undefined}
          />
        )}
      </div>
    </div>
  );
}

/**
 * The Cortex lens's geometry: register over aperture over ledger in the main
 * column, the inspector and the independent authorities in a rail beside it.
 * From `lg` the lens is one fixed instrument that fills the workspace and the
 * rail scrolls; below it the regions stack and the page scrolls.
 */
function CortexLens({
  register,
  field,
  ledger,
  ledgerTab,
  onLedgerTab,
  inspector,
}: {
  register: ReactNode;
  field: ReactNode;
  ledger: ReactNode;
  ledgerTab: LedgerTab;
  onLedgerTab: (tab: LedgerTab) => void;
  inspector: ReactNode;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col lg:flex-row" data-code-lens="cortex">
      <div className="flex min-w-0 flex-1 flex-col lg:min-h-0">
        {register}
        {field}
        {/* The ledger yields height to the aperture first: from `lg` it holds
          * a fixed share of a tall viewport and shrinks toward its floor on a
          * short one, so the field never drops below a readable height. */}
        <section
          aria-label="Symbol ledger"
          className="flex shrink-0 flex-col border-t border-edge-subtle lg:h-56 lg:min-h-32 lg:shrink"
        >
          <div
            role="tablist"
            aria-label="Ledger reading"
            className="flex shrink-0 items-center gap-1 border-b border-edge-subtle bg-surface-1 px-1"
          >
            <LedgerTabButton
              tab="symbols"
              active={ledgerTab}
              onSelect={onLedgerTab}
              label="Symbols"
              note="exact rows for the field"
            />
            <LedgerTabButton
              tab="relief"
              active={ledgerTab}
              onSelect={onLedgerTab}
              label="Module relief"
              note="dependency depth terrain"
            />
          </div>
          <div
            role="tabpanel"
            id={`code-ledger-${ledgerTab}`}
            aria-labelledby={`code-ledger-tab-${ledgerTab}`}
            // Scrollable regions need keyboard operation; an empty or refused
            // ledger renders no focusable rows, so the panel takes the stop.
            tabIndex={0}
            className="min-h-0 flex-1 lg:overflow-auto"
          >
            {ledger}
          </div>
        </section>
      </div>
      <aside
        aria-label="Inspector"
        className="flex w-full shrink-0 flex-col border-t border-edge-subtle bg-surface-1 lg:w-[22rem] lg:min-h-0 lg:overflow-auto lg:border-l lg:border-t-0 xl:w-[24rem]"
      >
        {inspector ?? <NoSelection />}
        <section
          aria-label="Code authorities"
          className="flex flex-col gap-4 border-t border-edge-subtle p-2.5"
        >
          <IndexFreshness />
          <CodeDiagnostics />
          <Strata />
          <SymbolPath />
        </section>
      </aside>
    </div>
  );
}

function LedgerTabButton({
  tab,
  active,
  onSelect,
  label,
  note,
}: {
  tab: LedgerTab;
  active: LedgerTab;
  onSelect: (tab: LedgerTab) => void;
  label: string;
  note: string;
}) {
  const selected = tab === active;
  return (
    <button
      type="button"
      role="tab"
      id={`code-ledger-tab-${tab}`}
      aria-selected={selected}
      aria-controls={selected ? `code-ledger-${tab}` : undefined}
      tabIndex={selected ? 0 : -1}
      onClick={() => onSelect(tab)}
      onKeyDown={(event) => {
        if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
          event.preventDefault();
          const next: LedgerTab = tab === 'symbols' ? 'relief' : 'symbols';
          onSelect(next);
          document.getElementById(`code-ledger-tab-${next}`)?.focus();
        }
      }}
      title={note}
      className={cn(
        'flex min-h-[var(--touch-target-min)] items-center gap-2 border-b-2 px-3 text-2xs uppercase tracking-[0.12em]',
        'focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent',
        selected
          ? 'border-accent text-text-primary'
          : 'border-transparent text-text-muted hover:text-text-secondary',
      )}
    >
      {label}
    </button>
  );
}

function NoSelection() {
  return (
    <div className="flex flex-col gap-2 p-3 text-xs text-text-muted" data-inspector-empty>
      <h2 className="td-title text-text-primary">Selection</h2>
      <p>No symbol is pinned.</p>
      <p>
        Hover or focus a symbol on the field or in the ledger to inspect it here. Click or
        Enter pins it, re-seeds the field on its neighbourhood, and reads its callers and
        callees. Escape drops a preview.
      </p>
    </div>
  );
}
