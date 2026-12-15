import { useId, useLayoutEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import { GraphSearchPayloadV1Schema, type GraphNodeV1 } from '../../contracts/generated.ts';
import { useEnvelope } from '../../data/query/useEnvelope.ts';
import { scopeKey, useScope } from '../../data/scope/store.ts';
import { envelopeReadState } from '../../ui/ReadSection.tsx';
import { displayName } from './hubs.ts';
import type { Findings } from '../../viz/scene/reachability';
import './FileSymbols.css';

type Props = {
  path: string;
  evidence?: Findings | undefined;
  onPin: (node: GraphNodeV1) => void;
  onClose: () => void;
};

export function FileSymbols(props: Props) {
  const scope = useScope(s => scopeKey(s.scope));
  return <SymbolDialog key={JSON.stringify([scope, props.path])} {...props} />;
}

const PAGE = 200;

function SymbolDialog({ path, onPin, onClose, evidence }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const [offset, setOffset] = useState(0);
  const search = useEnvelope(
    ['graph', 'file-symbols', path, offset],
    `/api/plugins/graph/search?q=${encodeURIComponent(path)}&limit=${PAGE}&offset=${offset}`,
    GraphSearchPayloadV1Schema,
  );
  const result = envelopeReadState(search.isPending, search.data, {
    loading: 'Looking up indexed symbols…',
    transport: 'Could not reach the index.',
  });
  const envelope = result.kind === 'ready' ? result.value : null;
  const page = envelope?.payload;
  const status = envelope && [
    envelope.freshness.state !== 'fresh' && envelope.freshness.state,
    envelope.domain_state !== 'ready' && envelope.domain_state !== 'complete_zero_findings' && envelope.domain_state,
    envelope.authorization.outcome !== 'authorized' && envelope.authorization.outcome,
  ].filter(Boolean);
  // A qualified-name search can also match a longer path or a different file.
  // Page over raw hits even if none of this page belongs to the selected file.
  const rows = page?.results.filter(node => node.file_path === path) ?? [];
  const peak = Math.max(1, ...rows.map(node => node.degree ?? 0));

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  return (
    <dialog className="file-symbols" ref={dialog} aria-labelledby={heading}
      onCancel={event => { event.preventDefault(); onClose(); }}>
      <header>
        <h2 id={heading}>{path}</h2>
        <button type="button" aria-label="Close file symbols" onClick={onClose}><X size={19} /></button>
      </header>
      {evidence && (evidence.candidates.length > 0 || evidence.unmounted.length > 0) &&
        <div className="file-findings">
          {evidence.unmounted.map((row, i) => <p key={i}>▲ No static path from a declared {row.ecosystem} entry · {row.package} · {row.manifest}</p>)}
          {evidence.candidates.length > 0 && <>
            <p>● No indexed incoming references · Check external and dynamic calls</p>
            {evidence.candidates.map(row => <p key={row.id}>L{row.line} · {row.name}</p>)}
          </>}
        </div>}
      <p role="status">
        {result.kind === 'blocked' ? [result.state, result.detail].filter(Boolean).join(' · ') : (
          <>
            {rows.length
              ? `${rows.length} exact path ${rows.length === 1 ? 'match' : 'matches'} on this page`
              : 'No exact path matches on this page of symbol search.'}
            {status?.length ? ` · ${status.join(' · ')}` : null}
          </>
        )}
      </p>
      {rows.length > 0 && <div className="file-symbols-list" key={offset}>
        {rows.map(node => {
          const line = node.start_line ?? node.span?.start_line;
          return (
            <button key={node.id} type="button" onClick={() => onPin(node)}>
              <span>{line == null ? '—' : `L${line + 1}`}</span>
              <strong>{displayName(node)} <small>{node.kind}</small></strong>
              {node.degree != null && <span className="file-symbols-degree">
                {node.degree} {node.degree === 1 ? 'link' : 'links'}
                <i style={{ width: `${100 * node.degree / peak}%` }} />
              </span>}
            </button>
          );
        })}
      </div>}
      {(offset > 0 || page?.has_more) && <footer>
        <button type="button" disabled={!offset} onClick={() => setOffset(offset - PAGE)}>
          <ChevronLeft size={16} />Previous
        </button>
        <span>Page {1 + offset / PAGE}</span>
        <button type="button" disabled={!page?.has_more} onClick={() => setOffset(offset + PAGE)}>
          Next<ChevronRight size={16} />
        </button>
      </footer>}
    </dialog>
  );
}
