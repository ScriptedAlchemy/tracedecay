import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { actorLabel } from '../model.ts';
import type { Resident } from './residents.ts';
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
type Scene = ReturnType<typeof mountVillage>;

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

export function Village({ streets, selectedId, onSelect, onUnavailable, stale, subtitle, discriminators }: VillageProps) {
  const host = useRef<HTMLCanvasElement>(null);
  const graphics = useRef<Scene | null>(null);
  const labels = useRef(new Map<string, HTMLButtonElement>());
  const [page, setPage] = useState(0);
  const [paused, pause] = useState(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const [links, toggleLinks] = useState(false);
  const [ready, setReady] = useState(false);
  const focus = streets.findIndex((rows) => rows.some((r) => r.actor.id === selectedId));
  const index = focus < 0 ? Math.min(page, streets.length - 1) : focus;
  const residents = streets[index]!;
  useEffect(() => {
    if (focus >= 0) setPage(focus);
  }, [focus]);
  const chosen = residents.find((a) => a.actor.id === selectedId);
  const select = useRef(onSelect);
  const unavailable = useRef(onUnavailable);
  useLayoutEffect(() => {
    select.current = onSelect;
    unavailable.current = onUnavailable;
  });
  useLayoutEffect(() => {
    graphics.current?.update(residents, chosen?.actor.id ?? null, links, paused, stale);
  }, [residents, chosen, links, paused, stale, ready]);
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
    void import('./scene.ts')
      .then(({ mountVillage }) => {
        if (closed) return;
        graphics.current = mountVillage(
          canvas,
          (id) => labels.current.get(id),
          (id) => select.current(id),
        );
        setReady(true);
      })
      .catch(fallback);
    return () => {
      closed = true;
      media.removeEventListener('change', motionChanged);
      canvas.removeEventListener('webglcontextlost', fallback);
      graphics.current?.close();
      graphics.current = null;
    };
  }, []);
  function walk(next: number) {
    setPage(next);
    if (chosen) onSelect(chosen.actor.id);
  }
  function reset() {
    if (chosen) walk(index);
    graphics.current?.reset();
  }
  return (
    <div
      className="td-town"
      data-ready={ready}
      onKeyDown={(e) => {
        if (e.key === 'Escape') reset();
      }}
    >
      <canvas ref={host} aria-hidden="true" />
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
      {residents.map(({ actor, active, requests }) => {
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
            actor.status?.replaceAll('_', ' ') ?? 'Retained session',
            ...(active.length ? [active.length + ' active operations'] : []),
            ...(requests ? [requests + ' pending requests'] : []),
          ].join(', ')}
          ref={(el) => {
            if (el) labels.current.set(actor.id, el);
            else labels.current.delete(actor.id);
          }}
          onClick={() => {
            setPage(index);
            onSelect(actor.id);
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
      {chosen ? (
        <div className="td-town-caption" aria-live="polite">
          <strong>
            {actorLabel(chosen.actor, discriminators)} · {chosen.actor.provider}
          </strong>
          {chosen.active.length > 0 && <span>{chosen.active.map((o) => o.label).join(' · ')}</span>}
          {chosen.requests > 0 && (
            <span>
              {chosen.requests} pending {chosen.requests === 1 ? 'request' : 'requests'} · See Attention
            </span>
          )}
          {!chosen.requests && !chosen.active.length && (
            <span>{chosen.actor.status?.replaceAll('_', ' ') ?? 'Retained session'}</span>
          )}
        </div>
      ) : streets.length > 1 ? (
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
        <span className="td-town-hint">Drag to explore</span>
      )}
    </div>
  );
}
