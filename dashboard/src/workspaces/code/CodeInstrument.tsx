import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, ChevronLeft, ChevronRight, Minus, Plus, Scan } from 'lucide-react';
import type { GraphEdgeV1, GraphNodeV1, GraphSubgraphPayloadV1 } from '../../contracts/generated';
import type { EnvelopeResult } from '../../data/query/envelope';
import { CenteredState, envelopeReadState } from '../../ui/ReadSection';
import { Stage } from '../../viz/scene/Stage';
import { displayName } from './hubs';
import { editorLocation, instrumentGraph, shortAddress } from './instrumentGraph';
import { clamp, drawInstrument, home, type Camera } from './instrumentScene';
import { denseGraph } from './denseGraph';
import { callJunctions, callPages } from './callFlow';
import { callScene } from './callScene';
import { denseScene } from './denseScene';
import './CodeInstrument.css';

type Stop = { focus: string | null; camera: Camera; page: number; paged?: boolean; calls?: string[]; callPage?: number };
type Reader = 'Members' | 'Symbols' | 'Source' | 'Relations' | 'Inspector' | 'Matches';
interface Props {
  focus: string | null;
  pending: boolean;
  incident?: GraphEdgeV1[];
  extraMembers?: GraphNodeV1[];
  result?: EnvelopeResult<GraphSubgraphPayloadV1>;
  onPin(node: GraphNodeV1): void;
  onBack(id: string | null): void;
  inspector: ReactNode;
  matches: ReactNode;
  onDismiss(): void;
}

export function CodeInstrument({ focus, pending, incident, extraMembers, result, onPin, onBack, inspector, matches, onDismiss }: Props) {
  const [reader, setReader] = useState<Reader | null>(null);
  const [route, setRoute] = useState<string>();
  const [trail, setTrail] = useState<Stop[]>([{ focus, camera: home, page: 0 }]);
  const field = useRef<HTMLDivElement>(null);
  const stop = trail.at(-1)!;
  const { camera } = stop;

  // Only store camera stops and identities. Back resolves fresh rows through
  // the URL just like a pasted link. A project change remounts the instrument.
  if (stop.focus !== focus) {
    const previous = trail.at(-2);
    setTrail(previous?.focus === focus ? trail.slice(0, -1)
      : [...(focus === null ? [] : trail), { focus, camera: home, page: 0 }]);
    setRoute(undefined);
    setReader(null);
  }

  const state = envelopeReadState(pending, result, {
    loading: 'Reading the code graph',
    transport: 'Could not read the graph',
  });
  const envelope = state.kind === 'ready' ? state.value : null;
  const data = useMemo(() => {
    const payload = envelope?.payload;
    if (!payload || !extraMembers?.length) return payload;
    return { ...payload, nodes: [...payload.nodes, ...extraMembers] };
  }, [envelope, extraMembers]);
  const pin = data?.nodes.find(node => node.id === focus);
  const neighborhood = useMemo(() =>
    pin && data && (data.nodes.length > 10 || (incident?.length ?? 0) > 10)
      ? denseGraph(data, pin.id, incident) : null, [pin, data, incident]);
  // The paged layout and both readers must use the same reconciled sites as the overview.
  const edges = neighborhood?.edges ?? data?.edges;
  const model = useMemo(() => data && edges && instrumentGraph({ nodes: data.nodes, edges }, focus),
    [data, edges, focus]);
  const page = Math.min(stop.page, Math.max(0, (model?.boards.length ?? 0) - 1));
  const board = focus !== null && !pin ? undefined : model?.boards[page];
  const dense = stop.paged ? null : neighborhood;
  const calls = useMemo(() => dense && callJunctions(dense), [dense]);
  const flow = calls?.byId.get(stop.calls?.at(-1) ?? '');
  const current = flow ?? calls?.order[0];
  const pages = useMemo(() => flow && callPages(flow), [flow]);
  const callPage = Math.min(stop.callPage ?? 0, (pages?.length ?? 1) - 1);
  const fiber = dense ? dense.fibers.get(route ?? '') : board?.fibers.find(candidate => candidate.id === route);
  const members = useMemo(() => {
    if (!pin || !model) return [];
    const ids = new Set((edges ?? [])
      .filter(e => e.source === pin.id && e.kind === 'contains').map(e => e.target));
    return [...ids].map(id => ({ id, row: model.nodes.get(id) })).sort((a,b) =>
      (a.row?.start_line ?? Infinity) - (b.row?.start_line ?? Infinity));
  }, [pin, model, edges]);
  const maxZoom = dense ? 5 : 2.5;
  const panel = matches ? 'Matches' : reader;
  const showingLink = panel === 'Relations' && !!route;
  const capped = data?.capped.nodes || data?.capped.edges;
  const alerts = envelope ? [
    envelope.domain_state !== 'ready' && envelope.domain_state,
    envelope.coverage.completeness !== 'complete' && envelope.coverage.completeness + ' coverage',
    envelope.freshness.state !== 'fresh' && 'freshness ' + envelope.freshness.state,
    envelope.authorization.outcome !== 'authorized' && envelope.authorization.outcome,
    capped && 'subgraph capped',
  ].filter(Boolean).join(' · ') : '';

  function close() {
    setReader(null);
    setRoute(undefined);
    onDismiss();
  }
  function select(node: GraphNodeV1) {
    close();
    if (node.id === focus) setReader('Source');
    else onPin(node);
  }
  function back() {
    if (flow && stop.calls) {
      move({ calls: stop.calls.length > 1 ? stop.calls.slice(0, -1) : undefined, callPage: 0 });
      return;
    }
    if (focus !== null) onBack(trail.at(-2)?.focus ?? null);
  }
  function move(change: Partial<Stop>) {
    setTrail(current => [...current.slice(0, -1), { ...current.at(-1)!, ...change }]);
  }
  function zoom(delta: number) {
    const next = Math.max(1, Math.min(maxZoom, camera.zoom + delta));
    move({ camera: { ...camera, zoom: next, x: 0, y: 0 } });
  }
  function drag(dx: number, dy: number) {
    const rect = field.current?.getBoundingClientRect();
    if (!rect?.width || !rect.height) return;
    setTrail(current => {
      const last = current.at(-1)!;
      const c = last.camera;
      const offset = (c.zoom - 1) * .5;
      const adjusted = c.zoom > 1 ? {
        ...c, x: clamp(c.x + dx / rect.width, offset), y: clamp(c.y + dy / rect.height, offset),
      } : {
        ...c, roll: dense ? c.roll + dx / rect.width * 3 : clamp(c.roll + dx / rect.width * .66, .22),
        tilt: Math.max(.58, Math.min(.94, c.tilt - dy / rect.height * .56)),
      };
      return [...current.slice(0, -1), { ...last, camera: adjusted }];
    });
  }
  function visit(id: string) {
    const node = model?.nodes.get(id);
    if (node) select(node);
    else if (neighborhood?.nodes.has(id)) {
      close();
      onBack(id);
    }
  }
  function pick(id: string) {
    if (id.startsWith('trace:')) {
      const key = id.slice(6);
      if (calls?.byId.has(key)) move({ calls: [key], callPage: 0 });
    } else if (id.startsWith('in:') || id.startsWith('out:')) {
      const key = id.slice(id.indexOf(':') + 1);
      if (key === flow?.node.id) visit(key);
      else if (calls?.byId.has(key)) move({ calls: [...(stop.calls ?? []), key], callPage: 0 });
    } else if (id.startsWith('link:')) {
      if (dense ? !dense.fibers.has(id) : !board?.fibers.some(candidate => candidate.id === id)) return;
      setRoute(id);
      setReader('Relations');
    } else {
      visit(id.slice(5));
    }
  }
  return (
    <div className="code-optics" data-code-lens="cortex">
      <div className="code-optics-strip">
        {focus !== null && <button type="button" onClick={back}><ArrowLeft size={15} />Back</button>}
        {pin ? (
          <>
            <strong title={editorLocation(pin) ?? pin.id}>{displayName(pin)}</strong>
            <button type="button" onClick={() => setReader('Source')}>Source</button>
            <button type="button" onClick={() => setReader('Inspector')}>Inspect</button>
          </>
        ) : <span>{board ? 'Select a lens to pin a symbol' : 'Code graph'}</span>}
        {members.length > 0 && <button type="button" onClick={() => setReader('Members')}>
          {members.length} members
        </button>}
        {data && <button type="button" onClick={() => setReader('Symbols')}>
          {neighborhood?.nodes.size ?? data.nodes.length} symbols
        </button>}
        {data && <button type="button" onClick={() => setReader('Relations')}>
          {edges?.length} links
        </button>}
        {alerts && <span className="code-optics-alert">{alerts}</span>}
      </div>
      <div className="code-optics-field" ref={field}>
        <Stage label={flow ? 'Calls among neighbors. Follow a symbol, open the center, or inspect an arrow.' : board ? 'Code graph. Select a lens to pin, or a link to read its source.' : 'Code graph'}
          style={!board && !pending ? { visibility: 'hidden' } : undefined}
          selectedId={pin ? 'lens:' + (flow?.node.id ?? pin.id) : null}
          draw={frame => flow && pages ? callScene(frame, flow, pages[callPage]!, callPage, pages.length)
            : dense ? denseScene(frame, dense, camera, current) : drawInstrument(frame, board, camera, focus, showingLink ? fiber?.id : undefined)}
          onPick={pick} onBack={back} onDrag={board && !flow ? drag : undefined}
          touchAction={board ? 'none' : 'pan-y'} />
        {!board && <div className="code-optics-state">
          {state.kind !== 'ready' ? (
            <CenteredState title="Code graph" kind={state.state} detail={state.detail} />
          ) : (
            <CenteredState title={focus ? 'No neighbourhood is indexed for this symbol' : 'No symbols in the graph slice'}
              kind={state.value.domain_state === 'ready' ? 'complete_zero_findings' : state.value.domain_state}
              detail={state.value.coverage.omission_reasons.join(' ')} />
          )}
        </div>}
      </div>
      {board && model && (
        <div className="code-optics-strip code-optics-controls">
          {current && <button type="button" className="code-flow-lever" onClick={() => move({ calls: flow ? undefined : [current.node.id], callPage: 0 })}>
            {flow ? 'All links' : 'Follow calls'}
          </button>}
          {neighborhood && !flow && <button type="button" onClick={() => move({ paged: !!dense, camera: home })}>
            {dense ? 'Pages' : 'Overview'}
          </button>}
          {dense && <div className="code-density">
            <b>{dense.direct} direct · {dense.edges.length - dense.direct} peer
              {pin?.degree != null && pin.degree !== dense.direct && <> · degree {pin.degree}</>}
            </b>
            {dense.legend.map(({ kind, count, color }) =>
              <span key={kind} style={{ color }}>{count} {kind}</span>)}
          </div>}
          {!dense && model.boards.length > 1 && <>
            <button type="button" aria-label="Previous symbols" disabled={page === 0}
              onClick={() => move({ page: page - 1, camera: home })}><ChevronLeft size={18} /></button>
            <output>{page + 1} / {model.boards.length}</output>
            <button type="button" aria-label="Next symbols" disabled={page >= model.boards.length - 1}
              onClick={() => move({ page: page + 1, camera: home })}><ChevronRight size={18} /></button>
          </>}
          {flow && calls ? <>
            <button type="button" aria-label="Previous connected symbol" onClick={() => move({
              calls: [calls.order[(calls.order.indexOf(flow) + calls.order.length - 1) % calls.order.length]!.node.id],
              callPage: 0,
            })}><ChevronLeft size={16} /></button>
            <output>{calls.order.indexOf(flow) + 1} / {calls.order.length}</output>
            <button type="button" aria-label="Next connected symbol" onClick={() => move({
              calls: [calls.order[(calls.order.indexOf(flow) + 1) % calls.order.length]!.node.id],
              callPage: 0,
            })}><ChevronRight size={16} /></button>
            {pages && pages.length > 1 && <button type="button" onClick={() => move({ callPage: (callPage + 1) % pages.length })}>
              More calls
            </button>}
          </> : <>
          <span>{!dense && board.fibers.length === 0 ? 'No links on this page' : camera.zoom > 1 ? 'Drag to pan' : 'Drag to tilt'}</span>
          <button type="button" aria-label="Zoom out" disabled={camera.zoom <= 1} onClick={() => zoom(-.5)}><Minus size={16} /></button>
          <button type="button" aria-label="Reset camera" onClick={() => move({ camera: home })}><Scan size={17} /></button>
          <button type="button" aria-label="Zoom in" disabled={camera.zoom >= maxZoom} onClick={() => zoom(.5)}><Plus size={16} /></button>
          </>}
        </div>
      )}
      {panel && <ReaderDialog key={panel} title={panel} onClose={close}>
        {panel === 'Matches' ? matches : panel === 'Inspector' ? inspector : (
          <div className="code-optics-evidence">
            <p>{envelope?.scope.project_id} {alerts && ' · ' + alerts}</p>
            {envelope?.coverage.omission_reasons.map((reason, i) => <p key={i}>{reason}</p>)}
            {panel === 'Members' && members.map(({ id, row }) =>
              <button key={id} type="button" onClick={() => visit(id)}>
                {row ? <><b>{displayName(row)}</b> · {row.kind} · L{row.start_line == null ? '—' : row.start_line + 1}
                  <code>{row.signature ?? row.file_path}</code></> : <code>{id}</code>}
              </button>)}
            {panel === 'Source' && pin && <Declaration node={pin} />}
            {panel === 'Symbols' && data && <>
              <p>{pin ? 'Pinned symbol and direct neighbours' : 'Ranked by degree'} · {neighborhood?.nodes.size ?? data.nodes.length} symbols</p>
              {neighborhood && <p>{neighborhood.members} outgoing contains links · {neighborhood.nodes.size - data.nodes.length} additional endpoints without declaration details{dense && ' (square sockets)'}</p>}
              {neighborhood && [...neighborhood.nodes.values()].filter(n => !model?.nodes.has(n.id)).map(n =>
                <button key={n.id} type="button" onClick={() => visit(n.id)}>{displayName(n)} · {n.kind}<code>{n.id}</code></button>)}
              {data.nodes.map(node => <button key={node.id} type="button" onClick={() => select(node)}>
                <b>{displayName(node)}</b> {node.kind} <code>{editorLocation(node) ?? node.id}</code>
              </button>)}
            </>}
            {panel === 'Relations' && edges && model && (
              route && !fiber ? <p>This link is no longer on the board.</p> :
                <Relations edges={fiber?.sites ?? edges} nodes={model.nodes} select={select} visit={neighborhood ? visit : undefined} expanded={!!fiber} />
            )}
            {envelope?.version.graph_version && <p>Graph version {envelope.version.graph_version}</p>}
          </div>
        )}
      </ReaderDialog>}
    </div>
  );
}

function ReaderDialog({ title, onClose, children }: { title: Reader; onClose(): void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return <dialog className="code-optics-reader" ref={dialog} aria-label={title}
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <div className="code-optics-strip">
      <strong>{title}</strong>
      <button type="button" onClick={onClose}><ArrowLeft size={16} />Back to graph</button>
    </div>
    <div className="code-optics-scroll" tabIndex={0}>{children}</div>
  </dialog>;
}

function Declaration({ node }: { node: GraphNodeV1 }) {
  const line = node.start_line ?? node.span?.start_line;
  const address = editorLocation({ ...node, start_line: line ?? null, end_line: node.end_line ?? node.span?.end_line ?? null });
  return <section>
    <h3>{node.qualified_name ?? displayName(node)}</h3>
    <p>{node.kind} · {address ?? 'File not reported'}</p>
    {line == null && <p>Declaration line unavailable</p>}
    {node.signature ? <><small>Indexed signature</small><pre>{node.signature}</pre></> : <p>No signature in the index</p>}
    {node.doc && <p>{node.doc}</p>}
    <small>{node.id}</small>
  </section>;
}

function Relations({ edges, nodes, select, visit, expanded }: {
  edges: GraphEdgeV1[];
  nodes: Map<string, GraphNodeV1>;
  select(node: GraphNodeV1): void;
  visit?(id: string): void;
  expanded: boolean;
}) {
  const [open, setOpen] = useState<GraphEdgeV1 | undefined>(expanded ? edges[0] : undefined);
  if (!edges.length) return <p>No relations in this slice.</p>;
  return <>{edges.map((edge, i) => {
    const from = nodes.get(edge.source);
    const to = nodes.get(edge.target);
    const sameName = from && to && displayName(from) === displayName(to);
    const show = open === edge;
    return <section key={i}>
      <button type="button" aria-expanded={show} onClick={() => setOpen(show ? undefined : edge)}>
        {from ? sameName ? shortAddress(from) : displayName(from) : edge.source}
        {' → '}{edge.kind}{' → '}
        {to ? sameName ? shortAddress(to) : displayName(to) : edge.target}
      </button>
      {show && <>
        <p>{edge.line === null ? 'Site line unavailable' : `Site · ${from?.file_path ?? edge.source}:${edge.line}`}</p>
        {!from && visit && <button type="button" onClick={() => visit(edge.source)}>Pin {edge.source_name ?? edge.source}</button>}
        {!to && visit && <button type="button" onClick={() => visit(edge.target)}>Pin {edge.target_name ?? edge.target}</button>}
        {from && <button type="button" onClick={() => select(from)}>
          Pin {displayName(from)} · {editorLocation(from) ?? from.id}
        </button>}
        {to && <>
          <Declaration node={to} />
          <button type="button" onClick={() => select(to)}>Pin {displayName(to)}</button>
        </>}
      </>}
    </section>;
  })}</>;
}
