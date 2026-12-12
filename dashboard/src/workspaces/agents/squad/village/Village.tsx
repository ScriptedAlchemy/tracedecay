import { useEffect, useMemo, useLayoutEffect, useRef, useState } from 'react';
import { actorLabel, actorStatus } from '../model.ts';
import { StreetGuide } from './StreetGuide.tsx';
import { working, type Resident } from './residents.ts';
import { destinations, workName, workStatus, checkoutLabel } from './work.ts';
import type { mountWorld } from './world.ts';
import type { mountVillage } from './scene.ts';
import './Village.css';

interface VillageProps {
  streets: readonly (readonly Resident[])[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onUnavailable: () => void;
  stale: boolean;
  subtitle?: string;
  discriminators: ReadonlyMap<string, string>;
}
type Scene = ReturnType<typeof mountVillage | typeof mountWorld>;

const icons = {
  zoomIn: 'M5 12h14M12 5v14',
  zoomOut: 'M5 12h14',
  home: 'M3 10V4h6m6 0h6v6M3 14v6h6m6 0h6v-6 M9 12a3 3 0 1 0 6 0 3 3 0 1 0-6 0',
  links:
    'M10 5a2 2 0 1 0 4 0 2 2 0 1 0-4 0M3 19a2 2 0 1 0 4 0 2 2 0 1 0-4 0M17 19a2 2 0 1 0 4 0 2 2 0 1 0-4 0M12 7v5M5 17v-5h14v5',
  pause: 'M8 5v14m8-14v14',
  play: 'M6 4 20 12 6 20Z',
};
function Icon({ name }: { name: keyof typeof icons }) {
  return (
    <svg
      aria-hidden="true"
      width="17"
      height="17"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2"
    >
      <path d={icons[name]} />
    </svg>
  );
}

export function Village({
  streets,
  selectedId,
  onSelect,
  onUnavailable,
  stale,
  subtitle,
  discriminators,
}: VillageProps) {
  const host = useRef<HTMLCanvasElement>(null);
  const graphics = useRef<Scene | null>(null);
  const labels = useRef(new Map<string, HTMLButtonElement>());
  const places = useMemo(() => destinations(streets), [streets]);
  const [visiting, setVisiting] = useState<string | null>(null);
  const spot = visiting === null ? undefined : places.get(visiting);
  const open = streets.length > 1 || places.size > 0;
  const [anchor, setAnchor] = useState(() => {
    if (streets.length <= 2) return null;
    const people = streets.flat();
    return (people.find((r) => r.requests > 0) ?? people.find(working))?.actor.id ?? null;
  });
  const [paused, pause] = useState(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const [links, toggleLinks] = useState(false);
  const [loaded, setLoaded] = useState<Scene | null>(null);
  const ready = loaded !== null && 'visit' in loaded === open;
  const focus = streets.findIndex((rows) => rows.some((r) => r.actor.id === selectedId));
  const page = streets.findIndex((rows) => rows.some((r) => r.actor.id === anchor));
  const index = focus < 0 ? Math.max(0, page) : focus;
  const residents = streets[index]!;
  useEffect(() => {
    if (focus >= 0) setAnchor(selectedId);
  }, [focus, selectedId]);
  useEffect(() => {
    if (!spot || selectedId) setVisiting(null);
  }, [spot, selectedId]);
  const chosen = residents.find((a) => a.actor.id === selectedId);
  const select = useRef(onSelect);
  const unavailable = useRef(onUnavailable);
  function follow(id: string) {
    setVisiting(null);
    setAnchor(id);
    onSelect(id);
  }
  const travel = useRef<(id: string) => void>(() => {});
  const visit = (id: string) => {
    if (selectedId) onSelect(selectedId);
    setVisiting(id);
  };
  useLayoutEffect(() => {
    select.current = follow;
    travel.current = visit;
    unavailable.current = onUnavailable;
  });
  useLayoutEffect(() => {
    if (!loaded || !ready) return;
    const id = chosen?.actor.id ?? null;
    if ('visit' in loaded) loaded.update(streets, id, links, paused, stale, places, spot?.item.id ?? null);
    else loaded.update(residents, id, links, paused, stale);
  }, [streets, residents, chosen, links, paused, stale, ready, loaded, places, spot]);
  useEffect(() => {
    const canvas = host.current!;
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    function motionChanged() {
      pause(media.matches);
    }
    media.addEventListener('change', motionChanged);
    let closed = false;
    function fallback() {
      if (!closed) unavailable.current();
    }
    canvas.addEventListener('webglcontextlost', fallback);
    const label = (id: string) => labels.current.get(id);
    const pick = (id: string) => select.current(id);
    async function mount() {
      if (open) {
        const { mountWorld } = await import('./world.ts');
        if (closed) return;
        graphics.current = mountWorld(canvas, label, pick, (id) => travel.current(id));
      } else {
        const { mountVillage } = await import('./scene.ts');
        if (closed) return;
        graphics.current = mountVillage(canvas, label, pick);
      }
      setLoaded(graphics.current);
    }
    void mount().catch(fallback);
    return () => {
      closed = true;
      media.removeEventListener('change', motionChanged);
      canvas.removeEventListener('webglcontextlost', fallback);
      graphics.current?.close();
      graphics.current = null;
    };
  }, [open]);
  function walk(next: number, fit = false) {
    setVisiting(null);
    if (graphics.current && 'visit' in graphics.current) graphics.current.visit(next, fit);
    setAnchor(streets[next]?.[0]?.actor.id ?? null);
    if (chosen) onSelect(chosen.actor.id);
  }
  function reset() {
    if (chosen) onSelect(chosen.actor.id);
    setVisiting(null);
    graphics.current?.reset();
  }
  return (
    <>
      <div
        className="td-town"
        data-ready={ready}
        data-world={open}
        onKeyDown={(e) => {
          if (e.key === 'Escape') reset();
        }}
      >
        <canvas key={String(open)} ref={host} aria-hidden="true" />
        {!ready && (
          <span className="td-town-loading" role="status">
            Opening the village…
          </span>
        )}
        <div className="td-town-title">
          <strong>Bramblewick</strong>
          <span>
            {subtitle
              ? subtitle
              : streets.length === 1
                ? 'Squad village'
                : 'Street ' + (index + 1) + ' of ' + streets.length}
          </span>
        </div>
        <div className="td-town-tools">
          <button
            type="button"
            aria-label="Delegation links"
            aria-pressed={links}
            title="Delegation links"
            onClick={() => toggleLinks(!links)}
          >
            <Icon name="links" />
          </button>
          <button
            type="button"
            aria-label={paused ? 'Resume animation' : 'Pause animation'}
            title={paused ? 'Resume animation' : 'Pause animation'}
            onClick={() => pause(!paused)}
          >
            <Icon name={paused ? 'play' : 'pause'} />
          </button>
        </div>
        {(open ? streets.flat() : residents).map(({ actor, active, requests }) => {
          const label = actorLabel(actor, discriminators);
          return (
            <button
              type="button"
              key={actor.id}
              className="td-town-label"
              aria-pressed={actor.id === selectedId}
              title={[label, ...active.map((o) => o.label)].join(' · ')}
              aria-label={[
                label,
                actorStatus(actor),
                ...(active.length ? [active.length + ' active operations'] : []),
                ...(requests ? [requests + ' pending requests'] : []),
              ].join(', ')}
              ref={(el) => {
                if (el) labels.current.set(actor.id, el);
                else labels.current.delete(actor.id);
              }}
              onClick={() => {
                follow(actor.id);
              }}
            >
              <span>
                <span>{actor.name}</span>
                {active.length > 0 && <b>{active.length}</b>}
                {requests > 0 && <i>!</i>}
              </span>
              {discriminators.has(actor.id) && <small>{discriminators.get(actor.id)}</small>}
            </button>
          );
        })}
        {[...places.values()].map(({ item }) => (
          <button
            key={item.id}
            type="button"
            hidden
            className="td-town-work"
            data-kind={item.kind}
            ref={(el) => {
              if (el) labels.current.set('work:' + item.id, el);
              else labels.current.delete('work:' + item.id);
            }}
            aria-label={workName(item) + ' · ' + item.scope}
            title={[item.scope, item.title, workStatus(item)].filter(Boolean).join(' · ')}
            aria-pressed={spot?.item.id === item.id}
            onClick={() => visit(item.id)}
          >
            {workName(item)}
          </button>
        ))}
        <div className="td-town-camera">
          <button type="button" aria-label="Zoom out" onClick={() => graphics.current?.zoom(0.8)}>
            <Icon name="zoomOut" />
          </button>
          <button type="button" aria-label="Reset view" onClick={reset}>
            <Icon name="home" />
          </button>
          <button type="button" aria-label="Zoom in" onClick={() => graphics.current?.zoom(1.25)}>
            <Icon name="zoomIn" />
          </button>
        </div>
        {spot ? (
          <div className="td-town-caption td-town-destination" aria-live="polite">
            <strong title={spot.item.title ?? spot.item.scope}>
              {spot.item.scope} · {workName(spot.item)}
            </strong>
            {spot.item.title && <span>{spot.item.title}</span>}
            <span>
              {stale ? 'Stale · ' : ''}
              {workStatus(spot.item)}
            </span>
            {spot.item.kind === 'pr' && spot.item.snapshot && (
              <time dateTime={spot.item.snapshot.syncedAt}>
                Synced {new Date(spot.item.snapshot.syncedAt).toLocaleString()}
              </time>
            )}
            <div>
              {spot.residents.map((actor) => (
                <button key={actor.id} type="button" onClick={() => follow(actor.id)}>
                  {actorLabel(actor, discriminators)}
                </button>
              ))}
            </div>
          </div>
        ) : chosen ? (
          <div className="td-town-caption" aria-live="polite">
            <strong>
              {actorLabel(chosen.actor, discriminators)} · {chosen.actor.provider}
            </strong>
            {chosen.actor.checkout && <span>{checkoutLabel(chosen.actor)}</span>}
            {chosen.actor.work?.length ? (
              <div>
                {chosen.actor.work.map((item) => (
                  <button key={item.id} type="button" title={item.scope} onClick={() => visit(item.id)}>
                    {workName(item)}
                  </button>
                ))}
              </div>
            ) : null}
            {chosen.active.length > 0 && <span>{chosen.active.map((o) => o.label).join(' · ')}</span>}
            {chosen.requests > 0 && (
              <span>
                {chosen.requests} pending {chosen.requests === 1 ? 'request' : 'requests'} · See Attention
              </span>
            )}
            {!chosen.requests && !chosen.active.length && <span>{actorStatus(chosen.actor)}</span>}
          </div>
        ) : streets.length === 2 ? (
          <div className="td-town-pages">
            <button
              type="button"
              aria-label="Previous street"
              disabled={index === 0}
              onClick={() => walk(index - 1)}
            >
              ‹
            </button>
            <span>
              {index + 1} / {streets.length}
            </span>
            <button
              type="button"
              aria-label="Next street"
              disabled={index === streets.length - 1}
              onClick={() => walk(index + 1)}
            >
              ›
            </button>
          </div>
        ) : (
          <span className="td-town-hint">
            {open ? 'Drag to explore · Scroll or pinch to zoom' : 'Drag to explore'}
          </span>
        )}
      </div>
      {streets.length > 1 && (
        <StreetGuide
          streets={streets}
          index={index}
          walk={walk}
          discriminators={discriminators}
          stale={stale}
        />
      )}
    </>
  );
}
