import { useMemo, useRef, useState } from 'react';
import { ArrowLeft, ChevronLeft, ChevronRight } from 'lucide-react';
import type { MemoryFactRowV1, MemoryHolographicPayloadV1 } from '../../contracts/generated.ts';
import { Stage } from '../../viz/scene/Stage';
import { type ArchiveLayer, archiveCategories, canDrawRead, evidenceLayers } from './archive.ts';
import { drawArchive } from './archiveGlass.ts';
import { useMeasuredBox } from './cameraMarks.tsx';

export function FactArchive({
  data, rows, selection, selectionId, detailState, onSelect, onInspect,
}: {
  data: MemoryHolographicPayloadV1;
  rows: MemoryFactRowV1[];
  selection?: MemoryFactRowV1;
  selectionId: string | null;
  detailState: string;
  onSelect: (id: string | null) => void;
  onInspect: () => void;
}) {
  const graphRead = data.reads.graph;
  const graph = canDrawRead(graphRead) ? data.graph : null;
  const categories = useMemo(() => archiveCategories(rows, graph), [rows, graph]);
  const [category, setCategory] = useState<string>();
  const [position, setPosition] = useState(0);
  const [detail, setDetail] = useState<string>();
  const [returnId, setReturnId] = useState<string>();
  const [history, setHistory] = useState<{ fact: string; layer: string; start: number }[]>([]);
  const [field, box] = useMeasuredBox({ width: 800, height: 400 });
  const drag = useRef(0);
  const group = categories.find(entry => entry.layer.id === category);
  const layers = useMemo<ArchiveLayer[]>(() => {
    if (selection) return evidenceLayers(selection, graph);
    if (selectionId) return [{ id: 'content', title: selectionId, note: detailState, tone: 'glass' }];
    return group?.claims ?? categories.map(entry => entry.layer);
  }, [categories, group, selection, selectionId, graph, detailState]);
  const reading = layers.find(layer => layer.id === detail);
  const depth = selectionId ? 2 : group ? 1 : 0;
  const size = Math.max(1, Math.min(9, Math.floor((box.height-140)/54)));
  const start = Math.floor(Math.min(position, layers.length-1) / size) * size;
  const visible = layers.slice(start, start+size);
  const focus = visible.find(item => item.id === (detail ?? returnId)) ?? visible[0];
  const title = selectionId ? 'Evidence' : group?.layer.title ?? 'Categories';
  const page = (direction: number) => {
    setDetail(undefined);
    setReturnId(undefined);
    setPosition(Math.max(0, Math.min(layers.length-1, start + direction * size)));
  };

  function back() {
    field.current?.querySelector<HTMLElement>('[role=listbox]')?.focus({ preventScroll: true });
    setDetail(undefined);
    if (selectionId) {
      const previous = history.at(-1);
      if (previous) {
        setHistory(history.slice(0, -1));
        onSelect(previous.fact);
        setReturnId(previous.layer);
        setPosition(previous.start);
        return;
      }
      const owner = categories.find(entry => entry.claims.some(claim => claim.target === selectionId));
      setCategory(owner?.layer.id);
      setReturnId(`claim:${selectionId}`);
      setPosition(owner?.claims.findIndex(claim => claim.target === selectionId) ?? 0);
      onSelect(null);
    } else {
      setPosition(Math.max(0, categories.findIndex(entry => entry.layer.id === category)));
      setReturnId(category);
      setCategory(undefined);
    }
  }

  function pick(id: string) {
    const layer = visible.find(item => item.id === id);
    if (!layer) return;
    setReturnId(undefined);
    if (selectionId && !layer.target) {
      if (id === 'source' || id === 'content') onInspect();
      else setDetail(id);
      return;
    }
    setDetail(undefined);
    setPosition(0);
    if (layer.target) {
      if (selectionId) setHistory([...history, { fact: selectionId, start, layer: id }]);
      onSelect(layer.target);
    } else {
      setCategory(id);
    }
  }

  const coverage = data.reads.facts?.state === 'partial' ? 'partial' : data.facts_coverage.completeness;
  const graphState = graphRead?.state === 'ready' ? data.graph.coverage.completeness : graphRead?.state ?? 'unknown';
  return (
    <div className="td-fact-archive">
      <div className="td-archive-nav">
        {depth ? (
          <button type="button" onClick={back} aria-label="Back one layer"><ArrowLeft size={17} /> Back</button>
        ) : null}
        <strong aria-live="polite">{title}</strong>
        {selectionId ? <button type="button" onClick={onInspect}>Inspect fact</button> : null}
        {layers.length > size ? (
          <div className="td-archive-pages">
            <button type="button" aria-label="Previous layers" disabled={!start} onClick={() => page(-1)}>
              <ChevronLeft size={18} />
            </button>
            <span aria-live="polite">{start+1}–{start+visible.length} / {layers.length}</span>
            <button type="button" aria-label="Next layers" disabled={start+size >= layers.length} onClick={() => page(1)}>
              <ChevronRight size={18} />
            </button>
          </div>
        ) : null}
      </div>
      <div ref={field} className="td-archive-field" onPointerDownCapture={() => { drag.current = 0; }}>
        <Stage
          label={`${title} · ${selectionId ? 'inspect evidence or open related facts' : group ? 'select a fact' : 'open a category'}`}
          selectedId={focus?.id}
          draw={frame => drawArchive(frame, visible, depth, start, drag.current)}
          onPick={pick}
          onBack={depth ? back : undefined}
          onDrag={(dx) => {
            drag.current += dx;
            const threshold = Math.min(box.width*.26, 115);
            if (Math.abs(drag.current) >= threshold && layers.length > size) {
              page(drag.current < 0 ? 1 : -1);
              drag.current = 0;
            }
          }}
        />
      </div>
      {reading ? (
        <p className="px-4 py-2 text-body [overflow-wrap:anywhere]" role="status">
          {reading.note} · {reading.title}
        </p>
      ) : null}
      <div className="td-archive-caption">
        {selectionId && detailState ? <span role="status">{detailState}</span> : null}
        <span>{rows.length} {rows.length === 1 ? 'fact' : 'facts'} loaded · {coverage} coverage</span>
        <span>Graph {graphState.replaceAll('_', ' ')}{graphRead?.error ? ` · ${graphRead.error}` : ''}</span>
        {layers.length > size ? <span>Drag sideways for more</span> : null}
      </div>
    </div>
  );
}
