import { IdleInstrument } from '../../viz/scene/IdleInstrument';
import { useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import type { SavingsProviderUsageAttributionV1 } from '../../contracts/generated.ts';
import { Stage } from '../../viz/scene/Stage.tsx';
import { dailyCoverageNote, formatUsd, type ProviderLedger } from './attribution.ts';
import { contributions, exactReading, scaleLimit, type Measure, type Pivot } from './contributions.ts';
import { drawGauges } from './gauges.ts';
import './instrument.css';

const axes = { provider: 'Provider', model: 'Model', day: 'UTC day' } as const;
const units = { usd: 'Estimated USD', events: 'Events', tokens: 'Tokens' } as const;

export function SpendInstrument({
  ledger, usage, selected, onSelect,
}: {
  ledger: ProviderLedger;
  usage: SavingsProviderUsageAttributionV1;
  selected: string | null;
  onSelect: (provider: string | null) => void;
}) {
  const [pivot, setPivot] = useState<Pivot>('provider');
  const [measure, setMeasure] = useState<Measure>(ledger.pricedTotalUsd === null ? 'events' : 'usd');
  const [detail, setDetail] = useState<string | null>(null);
  const drag = useRef(0);
  const scope = pivot === 'provider' ? null : selected;
  const rows = useMemo(() => contributions(ledger, usage, pivot, scope), [ledger, usage, pivot, scope]);
  const limit = useMemo(() => scaleLimit(rows, measure), [rows, measure]);
  const id = pivot === 'provider' ? selected : detail;
  const position = id === null ? 0 : rows.findIndex((row) => row.id === id);
  const current = rows[position];
  const pick = (key: string) => {
    if (pivot === 'provider') onSelect(key);
    else setDetail(key);
  };
  const step = (delta: number) => {
    const row = rows[Math.max(0, Math.min(rows.length - 1, position + delta))];
    if (row && row !== current) pick(row.id);
  };
  const back = () => {
    if (detail !== null) setDetail(null);
    else if (pivot !== 'provider') setPivot('provider');
    else onSelect(null);
  };
  const scopeRow = ledger.rows.find((row) => row.provider === scope);
  const population = scope === null ? ledger : scopeRow;
  const undated = population?.undatedEvents;
  const dayNote = pivot === 'day' && population
    ? dailyCoverageNote(population, rows.reduce((sum, row) => sum + row.events, 0))
    : null;
  const name = (row: (typeof rows)[number]) =>
    pivot === 'provider' ? row.provider : `${row.provider} · ${row.name}`;
  if (ledger.usageEvents === 0) {
    return (
      <IdleInstrument station="costs" title="No usage in this range">
        <p role="status">No usage observed in this range. There is no spend estimate.</p>
      </IdleInstrument>
    );
  }

  return (
    <section aria-label="Compare measured usage and estimated spend" className="costs-gauges">
      <div className="costs-controls">
        <div className="costs-total">
          <strong>{ledger.pricedTotalUsd === null ? 'Unpriced' : formatUsd(ledger.pricedTotalUsd)}</strong>
          <span>
            All providers · estimated USD<br />
            {ledger.pricedEvents.toLocaleString()} of {ledger.usageEvents.toLocaleString()} events included
          </span>
        </div>
        <div className="costs-switches">
          <label>
            Compare
            <select
              aria-label="Compare by"
              value={pivot}
              onChange={(event) => {
                setPivot(event.target.value as Pivot);
                setDetail(null);
              }}
            >
              {Object.entries(axes).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </label>
          <label>
            Scale
            <select
              aria-label="Scale unit"
              value={measure}
              onChange={(event) => setMeasure(event.target.value as Measure)}
            >
              {Object.entries(units).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </label>
        </div>
      </div>
      {rows.length > 0 ? (
        <>
          <div className="costs-aperture" onPointerDownCapture={() => { drag.current = 0; }}>
            <Stage
              label={`${units[measure]} by ${axes[pivot]}. Select a gauge to inspect usage.`}
              draw={(frame) => drawGauges(frame, rows, position, measure, limit, pivot)}
              selectedId={current?.id}
              onPick={pick}
              onBack={back}
              onDrag={(dx) => {
                drag.current -= dx;
                const delta = Math.trunc(drag.current / 60);
                if (delta !== 0) {
                  drag.current %= 60;
                  step(delta);
                }
              }}
            />
          </div>
          <div className="costs-focus">
            <div className="costs-stepper">
              <button type="button" aria-label="Previous contribution" disabled={position <= 0} onClick={() => step(-1)}>
                <ChevronLeft size={18} />
              </button>
              <select
                aria-label="Inspect contribution"
                value={current?.id ?? ''}
                onChange={(event) => pick(event.target.value)}
              >
                {!current && <option value="" disabled>Choose a contribution</option>}
                {rows.map((row) => <option key={row.id} value={row.id}>{name(row)}</option>)}
              </select>
              <button type="button" aria-label="Next contribution" disabled={position >= rows.length - 1} onClick={() => step(1)}>
                <ChevronRight size={18} />
              </button>
            </div>
            <div aria-live="polite" aria-atomic="true" className="costs-reading">
              {!current && <strong>Selection outside the current reading</strong>}
              {current && (
                <>
                  <strong>{name(current)}</strong>
                  {exactReading(current)}
                </>
              )}
              {dayNote && <> · {dayNote}</>}
              {pivot === 'day' && !!undated && <> · {undated.toLocaleString()} undated events omitted</>}
            </div>
            {current && selected !== current.provider && (
              <button type="button" onClick={() => onSelect(current.provider)}>
                Scope to {current.provider}
              </button>
            )}
          </div>
        </>
      ) : (
        <div className="costs-quiet" role="status">
          {dayNote ?? (pivot === 'day' ? 'No daily buckets in this scope.' : 'No model rows in this scope.')}
        </div>
      )}
    </section>
  );
}
