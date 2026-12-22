import { type ReactNode, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { civicPage, type CivicAction, type CivicPlan, type CivicView } from './civicInterior.ts';
import { bays, RoomFloors } from './FileFront.tsx';
import type { Loading } from './interiors.ts';
import './Symbols.css';
import './CivicInterior.css';

// Travel and resident visits leave the building. Requests, source and file
// inspection open on top of it and return here.
const leaves = new Set<CivicAction['kind']>(['walk-to', 'enter-folder', 'enter-region', 'visit-project', 'parent-folder', 'visit-resident']);

type Props = {
  plan: CivicPlan;
  show: (view?: CivicView, status?: (value: Loading) => void) => void;
  pick: ((x: number, y: number) => string | undefined) | undefined;
  act: (action: CivicAction, trigger: HTMLButtonElement) => void;
};

/**
 * The door to a non-file building. `door` marks the keyboard entrance used by
 * Enter at the gate; omit it where Enter already travels (folders, projects).
 */
export function CivicDoor({ door, children, ...props }: Props & { door: boolean; children?: ReactNode }) {
  const [open, setOpen] = useState(false);
  if (open) return <CivicInterior {...props} close={() => setOpen(false)} />;
  return <>
    {children}
    <button type="button" className="td-symbol-open" data-building-door={door || undefined}
      aria-keyshortcuts={door ? 'Enter' : undefined} onClick={() => setOpen(true)}>
      {props.plan.theme === 'gatehouse' ? 'Read the gate board' : door ? 'Enter building' : 'Look inside'}
    </button>
  </>;
}

function CivicInterior({ plan, show, pick, act, close }: Props & { close: () => void }) {
  const panel = useRef<HTMLElement>(null);
  const [model, setModel] = useState<Loading>('loading');
  const [selectedId, select] = useState('');
  const [requestedFloor, setFloor] = useState(0);
  const floors = Math.max(1, Math.ceil(plan.rooms.length / bays));
  const floor = Math.min(requestedFloor, floors - 1);
  const start = floor * bays;
  // Residents and records refresh often. Rebuild the rooms only when what they show changes.
  const signature = JSON.stringify(civicPage(plan, start, bays));
  const view = useMemo(() => JSON.parse(signature) as CivicView, [signature]);
  const selected = plan.rooms.find(room => room.id === selectedId);
  useLayoutEffect(() => {
    show(view, setModel);
  }, [view, show]);
  useLayoutEffect(() => () => show(), [show]);
  useLayoutEffect(() => {
    const target = panel.current!;
    const walk = target.closest<HTMLElement>('.td-walk');
    target.focus({ preventScroll: true });
    return () => {
      const { activeElement, body } = target.ownerDocument;
      if (activeElement === body || target.contains(activeElement)) walk?.focus({ preventScroll: true });
    };
  }, []);
  useLayoutEffect(() => {
    if (selectedId && !selected) select('');
  }, [selectedId, selected]);

  function choose(id: string) {
    select(id);
    const index = plan.rooms.findIndex(room => room.id === id);
    if (index >= 0) setFloor(Math.floor(index / bays));
  }
  function run(action: CivicAction, trigger: HTMLButtonElement) {
    if (leaves.has(action.kind)) close();
    act(action, trigger);
  }
  const buttons = (actions: readonly CivicAction[]) => actions.map((action, i) =>
    <button type="button" key={action.kind + i} onClick={event => run(action, event.currentTarget)}>{action.label}</button>);

  return <>
    {pick && model === 'ready' && !!view.rooms.length && <div className="td-file-front" aria-hidden="true" onClick={event => {
      const id = pick(event.clientX, event.clientY);
      if (id && view.rooms.some(room => room.id === id)) choose(id);
    }} />}
    <section ref={panel} className="td-symbols td-civic-interior" aria-label={plan.subtitle} tabIndex={-1}
      data-interior="civic" data-model={model} data-theme={plan.theme}
      onPointerDown={e => e.stopPropagation()} onKeyUp={e => e.stopPropagation()}
      onKeyDown={e => {
        e.stopPropagation();
        if (e.key !== 'Escape') return;
        e.preventDefault();
        if (selected) select('');
        else close();
      }}>
      <header>
        <strong>{selected?.title ?? plan.title}</strong>
        {selected && <button type="button" onClick={() => select('')}>Back</button>}
        <button type="button" onClick={close}>Street</button>
      </header>
      {model === 'loading' && <small role="status">Opening the building…</small>}
      {model === 'unavailable' && <small role="alert">Building model unavailable. You can still use the records.</small>}
      {selected ? <>
        <small>{selected.detail}</small>
        <div className="td-symbol-steps">{buttons(selected.actions)}</div>
      </> : <>
        <small>{plan.subtitle}{plan.facts.length ? ' · ' + plan.facts.join(' · ') : ''}</small>
        {!!plan.actions.length && <div className="td-symbol-steps">{buttons(plan.actions)}</div>}
        {plan.rooms.length ? <>
          {model === 'ready' && <RoomFloors count={plan.rooms.length} start={start} setFloor={next => {
            select('');
            setFloor(next);
          }} />}
          <ul aria-label="Rooms">
            {view.rooms.map(room => <li key={room.id}>
              <button type="button" onClick={() => choose(room.id)}>
                {room.title}<small>{room.detail}</small>
              </button>
            </li>)}
          </ul>
          {plan.omitted > 0 && <small>{plan.omitted} more {plan.omitted === 1 ? 'record' : 'records'} not shown.</small>}
        </> : plan.empty && <p>{plan.empty}</p>}
      </>}
      <details>
        <summary>Where these records come from</summary>
        {plan.provenance.map((line, i) => <small key={i}>{line}</small>)}
      </details>
    </section>
  </>;
}
