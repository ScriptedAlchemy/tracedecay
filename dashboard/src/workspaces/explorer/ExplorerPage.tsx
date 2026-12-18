import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useLocation } from 'react-router';
import { Aperture, ArrowRight, ListFilter } from 'lucide-react';
import { SearchField } from '../../ui/search/SearchField.tsx';
import { useExplorerController, type ExplorerController } from './controller.ts';
import { HitInspector } from './Inspector.tsx';
import { Lane, LaneGrid } from './Lane.tsx';
import { LANE_BY_ID } from './laneChrome.ts';
import { laneHits } from './laneModel.ts';
import { facetCounts, LANES, SOURCE_LANE_IDS, type Hit } from './model.ts';
import { RunRegister } from './panels.tsx';
import { asLaneId, useExplorerAddress } from './address.ts';
import { SearchOptics } from './SearchOptics.tsx';
import './ExplorerPage.css';

export function ExplorerPage() {
  const explorer = useExplorerController();
  const { state } = useLocation();
  const [hasCanvas] = useState(() =>
    typeof CanvasRenderingContext2D !== 'undefined' &&
    !!document.createElement('canvas').getContext('2d'));
  const [list, setList] = useState(!hasCanvas || state?.explorer?.list === true);
  const select = useExplorerAddress(explorer, list);
  const { peek, selected, peeked } = explorer;
  const invoker = useRef<HTMLElement | null>(null);
  const inspector = useRef<HTMLElement | null>(null);
  const surface = useRef<HTMLDivElement | null>(null);
  const restoring = useRef(false);
  const inspect = (hit: Hit) => {
    invoker.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    select(hit);
  };
  const close = useCallback(() => {
    // Back can restore a selection before it has a local invoker.
    const field = surface.current;
    if (!invoker.current || invoker.current === document.body || !invoker.current.isConnected) {
      invoker.current = field?.querySelector<HTMLElement>('[aria-pressed="true"]') ??
        field?.querySelector<HTMLElement>('[tabindex="0"]') ?? null;
    }
    restoring.current = true;
    select(null);
  }, [select]);
  useLayoutEffect(() => {
    // In narrow layouts the inspector covers the field. Let it become
    // visible again before trying to hand focus back to a row.
    if (selected || !restoring.current) return;
    invoker.current?.focus();
    restoring.current = false;
    invoker.current = null;
  }, [selected]);
  useEffect(() => {
    if (!selected) return;
    inspector.current?.querySelector('button')?.focus({ preventScroll: true });
    inspector.current?.scrollIntoView({ block: 'nearest' });
  }, [selected]);
  useEffect(() => {
    if (!selected) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.stopPropagation();
      close();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [close, selected]);

  const inspected = selected ?? peeked;
  const ModeIcon = list ? Aperture : ListFilter;
  const { writability, searching, submitted } = explorer;
  const showList = () => {
    select(null);
    setList(!list);
  };
  const noResults = searching && !explorer.anyPending &&
    explorer.lanes.every((read) => laneHits(read).length === 0);

  return (
    <div className="td-optics" data-view={list ? 'results' : 'optics'}>
      <h1 className="sr-only">Explorer</h1>
      <div className="td-optics-query">
        <SearchField
          value={explorer.query}
          onChange={explorer.setQuery}
          onSubmit={() => {
            if (!explorer.query.trim()) return;
            select(null);
            explorer.submit();
          }}
          onClear={() => { select(null); explorer.reset(); }}
          submitted={submitted}
          label="Query code, sessions, and knowledge"
          placeholder="Search all sources"
        >
          <button type="submit" className="td-optics-submit" aria-label="Search"
            disabled={!explorer.query.trim()}>
            <ArrowRight size={18} aria-hidden />
          </button>
        </SearchField>
        {hasCanvas && (
          <button type="button" className="td-optics-mode" onClick={showList}
            title={list ? 'Search optics' : 'Results, filters and coverage'}
            aria-label={list ? 'Search optics' : 'Results & coverage, filters'}>
            <ModeIcon size={17} aria-hidden />
            <span>{list ? 'Optics' : 'Results & coverage'}</span>
          </button>
        )}
      </div>
      <div className="td-optics-scope">
        <span>{writability.state === 'writable' ? `Code searches ${writability.target} only` : writability.reason}</span>
        {searching && explorer.query !== submitted && <span>Showing “{submitted}”</span>}
        {explorer.laneFilter || explorer.facet ? (
          <button type="button" onClick={() => { select(null); explorer.setLaneFilter(null); }}>
            {explorer.laneFilter ? LANE_BY_ID[explorer.laneFilter].label : null}
            {explorer.facet ? ` ${explorer.facet.value}` : null} ×
          </button>
        ) : null}
        {searching && (
          <RunRegister
            transport={explorer.transport}
            run={explorer.run}
            writability={writability}
            progress={explorer.runProgress}
            cancelling={explorer.cancelling}
            onCancel={explorer.cancel}
          />
        )}
      </div>
      {list && <Filters explorer={explorer} onChange={() => select(null)} />}
      <div className="td-optics-field" data-selected={!!selected}>
        <div className="td-optics-surface" ref={surface}>
          {list ? (
            <LaneGrid>
              {explorer.visibleLanes.map((read) => (
                <Lane key={read.lane} read={read}
                  rows={explorer.laneRows.get(read.lane) ?? []}
                  terms={explorer.terms} searching={searching} query={submitted}
                  selectedKey={selected?.key}
                  onSelect={inspect}
                  onPeek={(hit) => { if (!restoring.current && !selected) peek(hit); }}
                />
              ))}
            </LaneGrid>
          ) : (
            <SearchOptics
              key={JSON.stringify([submitted, explorer.laneFilter, explorer.facet])}
              explorer={explorer} onSelect={inspect} onCoverage={showList} onBack={close}
            />
          )}
        </div>
        {inspected && (
          <aside ref={inspector} aria-label="Inspector" data-lane-inspected={inspected.lane}
            className="td-optics-inspector bg-surface-1">
            <HitInspector key={inspected.key} hit={inspected}
              mode={selected ? 'selected' : 'peek'} terms={explorer.terms} onClose={close} />
          </aside>
        )}
      </div>
      <div className="td-optics-foot">
        <span role="status">
          {explorer.answeredLaneCount} of {explorer.lanes.length} lanes answered
          {explorer.anyPending ? ' · reading' : ''}
          {explorer.unansweredLanes.length > 0 ? ` · ${explorer.unansweredLanes.length} not served` : ''}
          {explorer.laneFilter ? ' · 1 shown' : ''}
        </span>
        {noResults && !explorer.absence.confirmed && <span>{explorer.absence.reason}</span>}
        {!list && !noResults && <span>Drag to browse · Select to inspect</span>}
      </div>
    </div>
  );
}

function Filters({ explorer, onChange }: { explorer: ExplorerController; onChange: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2 p-2" onChangeCapture={onChange} role="group" aria-label="Lane filters">
      <FilterSelect
        label="Lanes"
        value={explorer.laneFilter ?? 'all'}
        onChange={(value) => explorer.setLaneFilter(asLaneId(value))}
        options={[
          { value: 'all', label: `All ${LANES.length}` },
          ...LANES.map((lane) => ({ value: lane.id, label: lane.label })),
        ]}
      />
      {SOURCE_LANE_IDS.map((laneId) => {
        const read = explorer.lanes.find((lane) => lane.lane === laneId);
        if (read === undefined) return null;
        if (explorer.laneFilter !== null && explorer.laneFilter !== laneId) return null;
        const counts = facetCounts(laneHits(read));
        if (counts.length === 0) return null;
        const spec = LANE_BY_ID[laneId];
        return (
          <FilterSelect
            key={laneId}
            label={spec.facetLabel}
            name={`${spec.label} ${spec.facetLabel}`}
            value={explorer.facet?.lane === laneId ? explorer.facet.value : ''}
            onChange={(value) =>
              explorer.setFacet(value === '' ? null : { lane: laneId, value })
            }
            options={[
              { value: '', label: `Any · ${counts.length} loaded` },
              ...counts.map((facet) => ({
                value: facet.id,
                label: `${facet.label} · ${facet.count}`,
              })),
            ]}
          />
        );
      })}
      <button
        type="button"
        onClick={() => {
          onChange();
          explorer.setLaneFilter(null);
          explorer.setFacet(null);
        }}
        disabled={!explorer.laneFilter && !explorer.facet}
        className="td-hit border border-edge-subtle px-3 text-2xs uppercase tracking-[0.1em] text-text-secondary hover:border-accent hover:text-text-primary disabled:opacity-40"
      >
        Clear
      </button>
    </div>
  );
}

/** A native select behind an engraved legend, so every filter is one control
 * with one accessible name and the platform's own keyboard behaviour.
 *
 * `name` widens the accessible name past the visible legend when the legend
 * alone would be ambiguous (three lanes each have a facet); the visible text
 * stays inside the name, so label-in-name holds. The select is capped rather
 * than sized to its widest option, which at 320px pushed the whole register
 * past the aperture's edge. */
function FilterSelect({
  label,
  name,
  value,
  onChange,
  options,
}: {
  label: string;
  name?: string;
  value: string;
  onChange: (value: string) => void;
  options: readonly { value: string; label: ReactNode }[];
}) {
  return (
    <label className="flex min-h-[calc(var(--touch-target-min)+2px)] min-w-0 max-w-full items-center gap-2 border border-edge-subtle bg-surface-0 pl-2 pr-1 focus-within:border-accent">
      <span className="td-legend">{label}</span>
      <select
        value={value}
        aria-label={name}
        onChange={(event) => onChange(event.target.value)}
        className="min-h-[var(--touch-target-min)] min-w-0 max-w-[10rem] bg-transparent pr-1 text-sm text-text-primary outline-none"
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}
