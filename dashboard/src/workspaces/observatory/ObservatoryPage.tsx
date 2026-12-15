import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useSearchParams } from 'react-router';
import type { DoctorReportEntryV1 } from '../../contracts/generated.ts';
import { useScope } from '../../data/scope/store.ts';
import { DiagnosticScope } from './DiagnosticScope.tsx';
import { EvidenceInspector, type InspectorMode } from './EvidenceInspector.tsx';
import { EvidencePanel, panelRovingKeyDown } from './EvidencePanel.tsx';
import {
  AdoptionBody,
  AnalyticsBody,
  BudgetsBody,
  DoctorBody,
  FindingsBody,
  HooksBody,
  PipelineBody,
  RetrievalBody,
  TelemetryBody,
} from './EvidenceSummaries.tsx';
import { ExactEvidence } from './ExactEvidence.tsx';
import { ObservationTimeline } from './ObservationTimeline.tsx';
import {
  EVIDENCE_SOURCES,
  isEvidenceSourceId,
  type EvidenceSourceId,
} from './evidence.ts';
import { useObservatoryReads, type ObservatoryReads } from './useObservatoryReads.ts';

/** The address of the selection: which authority is open in the inspector,
 * and, for the two Doctor-backed sources, which finding row. Replaced, not
 * pushed, so panning across the panels is not one history entry per panel. */
const OBSERVATORY_INSPECT_PARAM = 'inspect';
const OBSERVATORY_FINDING_PARAM = 'finding';

type View = 'scope' | 'compare' | 'evidence';

function supportsScope() {
  return typeof CanvasRenderingContext2D !== 'undefined' && typeof ResizeObserver !== 'undefined'
    && document.createElement('canvas').getContext('2d') != null;
}

export function ObservatoryPage() {
  const reads = useObservatoryReads();
  const scope = useScope((state) => state.scope);
  const [params, setParams] = useSearchParams();
  const requested = params.get(OBSERVATORY_INSPECT_PARAM);
  const selected: EvidenceSourceId | null = isEvidenceSourceId(requested) ? requested : null;
  const findingParam = params.get(OBSERVATORY_FINDING_PARAM);
  const selectedFinding =
    findingParam != null && /^\d+$/.test(findingParam) ? Number(findingParam) : null;
  const [previewed, setPreviewed] = useState<EvidenceSourceId | null>(null);
  const root = useRef<HTMLDivElement>(null);

  const [graphical] = useState(supportsScope);
  const [view, setView] = useState<View>(() => {
    if (!graphical) return 'compare';
    return selected ? 'evidence' : 'scope';
  });
  const previous = useRef(view);
  const active = selected ?? 'observations';
  useLayoutEffect(() => {
    if (previous.current === view) return;
    previous.current = view;
    const target = view === 'scope' ? '[role="listbox"]' : '[data-return-to-scope]';
    root.current?.querySelector<HTMLElement>(target)?.focus({ preventScroll: true });
    root.current?.scrollIntoView?.({ block: 'start' });
  }, [view]);

  const returnToScope = () => {
    setPreviewed(null);
    setView('scope');
  };

  const select = useCallback(
    (id: EvidenceSourceId) => {
      const next = new URLSearchParams(params);
      next.set(OBSERVATORY_INSPECT_PARAM, id);
      if (params.get(OBSERVATORY_INSPECT_PARAM) !== id) next.delete(OBSERVATORY_FINDING_PARAM);
      setParams(next, { replace: true });
    },
    [params, setParams],
  );
  const selectFinding = useCallback(
    (source: EvidenceSourceId, index: number) => {
      const next = new URLSearchParams(params);
      next.set(OBSERVATORY_INSPECT_PARAM, source);
      next.set(OBSERVATORY_FINDING_PARAM, String(index));
      setParams(next, { replace: true });
    },
    [params, setParams],
  );
  const clearFinding = useCallback(() => {
    const next = new URLSearchParams(params);
    next.delete(OBSERVATORY_FINDING_PARAM);
    setParams(next, { replace: true });
  }, [params, setParams]);

  const preview = useCallback((id: EvidenceSourceId) => setPreviewed(id), []);
  const previewEnd = useCallback(() => setPreviewed(null), []);

  // Escape returns to the selection: the preview is dropped and focus lands
  // on the selected panel's control, so the keyboard reader is back where the
  // inspector says they are.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    if (graphical && (view === 'evidence' || !previewed || previewed === selected)) {
      returnToScope();
      return;
    }
    setPreviewed(null);
    if (selected) {
      root.current
        ?.querySelector<HTMLButtonElement>(`[data-evidence-panel-button="${selected}"]`)
        ?.focus();
    }
  };

  // A finding index that no longer exists in the served report is dropped
  // rather than pointing the inspector at a row that is not there.
  const finding = resolveFinding(reads, selected, selectedFinding);
  useEffect(() => {
    if (selectedFinding != null && finding == null && findingSource(selected) != null) {
      const source = findingSource(selected);
      const read = source === 'doctor' ? reads.doctor : reads.findings;
      if (read.result?.outcome === 'envelope') clearFinding();
    }
  }, [selectedFinding, finding, selected, reads.doctor, reads.findings, clearFinding]);

  const shown = previewed ?? selected;
  const mode: InspectorMode = previewed && previewed !== selected ? 'preview' : shown ? 'selected' : 'none';
  const shownSummary = shown ? reads.summaries[shown] : null;

  const inspector = (
    <EvidenceInspector
      className="min-w-0 self-start"
      summary={shownSummary}
      mode={mode}
      finding={mode === 'selected' ? finding : null}
      scope={scope}
      refreshing={shown ? reads.refreshing(shown) : false}
      onRefresh={() => {
        if (shown) reads.refresh(shown);
      }}
      onClearFinding={clearFinding}
    />
  );
  const report = findingSource(selected);
  const focusInspector = useCallback(() => {
    const detail = root.current?.querySelector<HTMLElement>('[data-inspector-mode] [role="region"]');
    detail?.focus({ preventScroll: true });
    detail?.scrollIntoView?.({ block: 'start' });
  }, []);
  const findingIndex = finding?.index;
  useLayoutEffect(() => {
    if (view === 'evidence' && findingIndex != null) focusInspector();
  }, [view, selected, findingIndex, focusInspector]);

  const exact = selected ? <ExactEvidence id={selected} reads={reads} /> : null;

  if (view === 'scope') {
    return (
      <div ref={root} className="h-full min-w-0" data-observatory-selected={active}>
        <DiagnosticScope
          reads={reads}
          active={active}
          onTune={select}
          onCompare={() => setView('compare')}
          onInspect={() => {
            if (!selected) select(active);
            setView('evidence');
          }}
        />
      </div>
    );
  }

  return (
    <div
      ref={root}
      className="flex min-h-full flex-col"
      data-observatory-selected={selected ?? 'none'}
      data-observatory-previewed={previewed ?? 'none'}
      onKeyDown={onKeyDown}
    >
      <header className="sticky top-0 z-10 flex flex-wrap items-center gap-3 border-b border-edge-subtle bg-surface-1 px-3">
        {graphical && (
          <button type="button" data-return-to-scope className="td-hit text-body text-accent" onClick={returnToScope}>
            ← Back to scope
          </button>
        )}
        <h1 className="py-2 text-body font-semibold text-text-primary">
          {view === 'evidence' && selected ? reads.summaries[selected].title : 'Compare diagnostics'}
        </h1>
        {view === 'evidence' && selected && (
          <button type="button" className="td-hit ml-auto text-body text-accent" onClick={focusInspector}>
            Source details
          </button>
        )}
      </header>
      {view === 'evidence' && selected ? (
        <div className="td-diagnostic-evidence grid gap-2 p-2 lg:grid-cols-[minmax(0,1fr)_21rem]">
          <div className="min-w-0">
            {report && (
              <div className="min-w-0 p-2">
                <PanelBody
                  id={report}
                  reads={reads}
                  selectedFinding={selectedFinding}
                  onSelectFinding={(index) => selectFinding(report, index)}
                />
              </div>
            )}
            {exact}
          </div>
          {inspector}
        </div>
      ) : (
        <>
          <ObservationTimeline
            summaries={EVIDENCE_SOURCES.map((id) => reads.summaries[id])}
            observatory={reads.observatory}
            selected={selected}
            previewed={previewed}
            onSelect={select}
            onPreview={preview}
            onPreviewEnd={previewEnd}
          />
          <div className="grid gap-2 p-2 xl:grid-cols-[minmax(0,1fr)_21rem]">
            <div
              role="group"
              aria-label="System evidence panels"
              className="td-stagger grid min-w-0 gap-2 md:grid-cols-2 2xl:grid-cols-3"
              onKeyDown={panelRovingKeyDown}
            >
              {GRID_ORDER.map((id) => (
                <EvidencePanel
                  key={id}
                  summary={reads.summaries[id]}
                  selected={selected === id}
                  previewed={previewed === id}
                  onSelect={select}
                  onPreview={preview}
                  onPreviewEnd={previewEnd}
                  className={id === 'pipeline' ? 'md:col-span-2 2xl:col-span-3' : undefined}
                >
                  <PanelBody
                    id={id}
                    reads={reads}
                    selectedFinding={findingSource(selected) === id ? selectedFinding : null}
                    onSelectFinding={(index) => selectFinding(id, index)}
                  />
                </EvidencePanel>
              ))}
            </div>
            {inspector}
          </div>
          {exact && <div className="px-2 pb-2">{exact}</div>}
        </>
      )}
    </div>
  );
}

/** The canonical observation source lives on the timeline above the comparison. */
const GRID_ORDER: readonly Exclude<EvidenceSourceId, 'observations'>[] = [
  'doctor',
  'adoption',
  'retrieval',
  'pipeline',
  'hooks',
  'budgets',
  'analytics',
  'telemetry',
  'findings',
];

function findingSource(selected: EvidenceSourceId | null): 'doctor' | 'findings' | null {
  return selected === 'doctor' || selected === 'findings' ? selected : null;
}

function resolveFinding(
  reads: ObservatoryReads,
  selected: EvidenceSourceId | null,
  index: number | null,
): { index: number; entry: DoctorReportEntryV1 } | null {
  const source = findingSource(selected);
  if (source == null || index == null) return null;
  const read = source === 'doctor' ? reads.doctor : reads.findings;
  if (read.result?.outcome !== 'envelope') return null;
  const entry = read.result.envelope.payload.entries[index];
  return entry ? { index, entry } : null;
}

/** Exhaustive over the grid's sources, so a source added to the grid cannot
 * be left without a body. */
function PanelBody({
  id,
  reads,
  selectedFinding,
  onSelectFinding,
}: {
  id: Exclude<EvidenceSourceId, 'observations'>;
  reads: ObservatoryReads;
  selectedFinding: number | null;
  onSelectFinding: (index: number) => void;
}) {
  const summary = reads.summaries[id];
  switch (id) {
    case 'doctor':
      return (
        <DoctorBody
          summary={summary}
          doctor={reads.doctor}
          selectedFinding={selectedFinding}
          onSelectFinding={onSelectFinding}
        />
      );
    case 'adoption':
      return (
        <AdoptionBody summary={summary} observatory={reads.observatory} diagnostics={reads.diagnostics} />
      );
    case 'retrieval':
      return (
        <RetrievalBody summary={summary} observatory={reads.observatory} diagnostics={reads.diagnostics} />
      );
    case 'pipeline':
      return <PipelineBody summary={summary} freshness={reads.freshness} />;
    case 'hooks':
      return <HooksBody summary={summary} hints={reads.hints} observatory={reads.observatory} />;
    case 'budgets':
      return <BudgetsBody summary={summary} observatory={reads.observatory} />;
    case 'analytics':
      return <AnalyticsBody summary={summary} observatory={reads.observatory} findings={reads.findings} />;
    case 'telemetry':
      return <TelemetryBody summary={summary} telemetry={reads.telemetry} />;
    case 'findings':
      return (
        <FindingsBody
          summary={summary}
          findings={reads.findings}
          selectedFinding={selectedFinding}
          onSelectFinding={onSelectFinding}
        />
      );
    default: {
      const unhandled: never = id;
      return unhandled;
    }
  }
}
