import { useRef } from 'react';
import { ArrowRight, Rows3 } from 'lucide-react';
import { envelopePayload } from '../../data/query/useEnvelope.ts';
import { formatMicrosUtc } from '../../ui/format.ts';
import { Stage } from '../../viz/scene/Stage.tsx';
import {
  EVIDENCE_SOURCES, coverageSentence, evidenceStateLabel, isEvidenceSourceId, scopeCoverage,
  type EvidenceSourceId,
} from './evidence.ts';
import { drawScope } from './drawScope.ts';
import type { ObservatoryReads } from './useObservatoryReads.ts';
import './diagnosticScope.css';

export function DiagnosticScope({ reads, active, onTune, onInspect, onCompare }: {
  reads: ObservatoryReads;
  active: EvidenceSourceId;
  onTune(id: EvidenceSourceId): void;
  onInspect(): void;
  onCompare(): void;
}) {
  const drag = useRef({ offset: 0, index: 0 });
  const source = reads.summaries[active];
  const canonical = envelopePayload(reads.observatory.result);
  const authorized = source.authorization === 'authorized';
  const horizon = authorized && source.route === reads.summaries.observations.route
    ? canonical?.horizon : null;
  const detail = source.stateDetail ?? (authorized ? source.affected : null);
  const stamp = (micros: number) => formatMicrosUtc(micros, { zeroAs: 'unbounded' });

  return (
    <section className="td-diagnostic-scope" aria-label="Observatory">
      <div className="td-diagnostic-field" onPointerDownCapture={() => {
        drag.current = { offset: 0, index: EVIDENCE_SOURCES.indexOf(active) };
      }}>
        <Stage
          key={reads.scopeKey}
          label="Diagnostic sources. Drag horizontally to tune, or use arrows and Enter."
          selectedId={active}
          draw={(frame) => drawScope(frame, reads.summaries, active)}
          onPick={(id) => {
            if (id === 'inspect') onInspect();
            else if (isEvidenceSourceId(id)) onTune(id);
          }}
          onDrag={(dx) => {
            drag.current.offset += dx;
            const steps = Math.trunc(drag.current.offset / 38);
            if (!steps) return;
            drag.current.offset -= steps * 38;
            const count = EVIDENCE_SOURCES.length;
            drag.current.index = (drag.current.index + (steps % count) + count) % count;
            onTune(EVIDENCE_SOURCES[drag.current.index]!);
          }}
        />
      </div>
      <footer>
        <div aria-live="polite" aria-atomic="true" className="min-w-0 flex-1">
          <h1>{source.title} <span>· {evidenceStateLabel(source.state)}</span></h1>
          {detail && <p>{detail}</p>}
          {scopeCoverage(source) != null && <p className="td-diagnostic-time">Coverage · {coverageSentence(source.coverage)}</p>}
          <p className="td-diagnostic-time">
            {source.observedAtMicros == null ? 'No observation time' : `Observed ${formatMicrosUtc(source.observedAtMicros)}`}
            {source.freshness && ` · ${source.freshness.state}`}
            {horizon && ` · Window ${stamp(horizon.since_micros)} → ${stamp(horizon.until_micros)}`}
            {horizon && canonical && !canonical.current && ' · not current'}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={onCompare}><Rows3 size={15} aria-hidden />Compare</button>
          <button type="button" onClick={onInspect}>Inspect evidence <ArrowRight size={15} aria-hidden /></button>
        </div>
      </footer>
    </section>
  );
}
