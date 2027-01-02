import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Stage } from '../../../../dashboard/src/viz/scene/Stage.tsx';
import { fittedWindowFor } from '../../../../dashboard/src/viz/temporal/layout.ts';
import type { SceneWindow } from '../../../../dashboard/src/viz/temporal/types.ts';
import { paintWeave } from '../../../../dashboard/src/workspaces/loom/paintWeave.ts';
import { clampPlaybackCursor } from '../../../../dashboard/src/workspaces/loom/playback.ts';
import { clampWindow, formatMoment } from '../../../../dashboard/src/workspaces/loom/tracks.ts';
import { panToTime, threadWindow } from '../../../../dashboard/src/workspaces/loom/weave.ts';
import { activityCursor, projectThreads, type ProjectSnapshot } from './project.ts';
import { threadScene } from './scene.ts';
import '../../../../dashboard/src/workspaces/agents/squad/tokens.css';
import '../../../../dashboard/src/workspaces/loom/loom.css';
import './loom.css';

interface Props {
  snapshot: ProjectSnapshot;
  notice: string | null;
  currentId: string | undefined;
  onClose(): void;
}

const positions = new Map<string, number>();

export function ThreadLoom({ snapshot, notice, currentId, onClose }: Props) {
  const { projection, owners, problems, stops, weave } = useMemo(() => projectThreads(snapshot), [snapshot]);
  const { coverage } = snapshot.squad;
  const stale = !!notice || coverage.stale;
  const [selected, setSelected] = useState<string | null>(null);
  const [pinned, setPinned] = useState<string | null>(null);
  const [requested, setWindow] = useState<SceneWindow | null>(null);
  const [atlas, setAtlas] = useState<HTMLImageElement | null>(null);
  const [width, setWidth] = useState(0);
  const field = useRef<HTMLDivElement>(null);
  const [canDraw] = useState(() => typeof ResizeObserver !== 'undefined' &&
    typeof CanvasRenderingContext2D !== 'undefined' && !!document.createElement('canvas').getContext('2d'));
  useLayoutEffect(() => {
    if (!canDraw || !field.current) return;
    const resize = new ResizeObserver(([entry]) => { if (entry) setWidth(entry.contentRect.width); });
    resize.observe(field.current);
    return () => resize.disconnect();
  }, [canDraw]);
  useEffect(() => {
    const image = new Image();
    image.onload = () => setAtlas(image);
    image.src = new URL('../../../../dashboard/src/workspaces/loom/art/silk.webp', import.meta.url).href;
    return () => { image.onload = null; };
  }, []);

  const events = useMemo(() => selected ? stops.filter(event => event.laneId === selected) : stops, [selected, stops]);
  const cursor = activityCursor(events, pinned);
  const active = events[cursor];
  const stop = pinned === null ? null : active ?? null;
  const subject = active && owners.get(active.laneId);
  const unavailable = selected && !owners.has(selected) ? 'This thread is no longer in the loaded project.'
    : pinned && !active ? 'This observation is no longer loaded. Choose Follow latest to resume.'
    : !owners.size ? 'No T3 threads are available in this project.'
    : !active ? 'No dated activity is available for these threads.' : null;
  const scene = useMemo(() => width && active && threadScene(projection, width, selected, stop),
    [projection, width, selected, stop, active]);
  const full = fittedWindowFor(projection.extent);
  const home = selected ? threadWindow(weave, selected, full) : full;
  const view = panToTime(requested ?? home, active?.time ?? null);
  function select(id: string | null) {
    setSelected(id);
    setPinned(null);
    setWindow(null);
  }
  function seek(index: number) {
    const event = events[clampPlaybackCursor(index, events.length)];
    if (event) setPinned(event.id);
  }
  function pick(id: string) {
    const thread = weave.find(t => t.lane.id === id || 'label:' + t.lane.id === id);
    const link = projection.relations.find(link => link.id === id);
    const event = stops.find(event => event.id === id);
    if (thread) select(thread.lane.id);
    else if (link) select(link.toLaneId);
    else if (event) {
      if (selected && selected !== event.laneId) select(event.laneId);
      setPinned(event.id);
    }
  }
  function zoom(factor: number) {
    if (!projection.extent || !active) return;
    const pivot = active.time;
    setWindow(clampWindow({
      start: pivot + (view.start - pivot) * factor, end: pivot + (view.end - pivot) * factor,
    }, projection.extent));
  }
  const gaps = [...coverage.reasons, ...problems];
  const heading = !active ? 'Unavailable' : stale ? 'Last snapshot' : pinned ? 'Paused' : 'Following latest';
  return <section className="td-loom td-thread-loom" aria-label="T3 thread Loom">
    <header>
      <div className="loom-title">
        <button type="button" autoFocus onClick={onClose}>← Bramblewick</button>
        <span className="loom-wordmark">Loom</span>
      </div>
      <div className="loom-clock">
        <small>{heading}</small>
        {active && <time dateTime={new Date(active.time * 1000).toISOString()}>
          {new Date(active.time * 1000).toLocaleString()}
        </time>}
      </div>
    </header>
    <div className="loom-info">
      <select aria-label="Select T3 thread" value={selected ?? ''} onChange={e => select(e.currentTarget.value || null)}>
        <option value="">All threads ({owners.size})</option>
        {selected && !owners.has(selected) && <option value={selected}>Thread unavailable</option>}
        {[...owners.values()].map(actor => <option key={actor.id} value={actor.id}>
          {actor.id === currentId ? 'Current · ' : ''}{actor.name}{!stale && actor.status && ' · ' + actor.status} · {actor.threadId}
        </option>)}
      </select>
      <span>{projection.stats.lanes} dated · {projection.stats.undated} undated</span>
    </div>
    {stale && <p role="status">{notice ?? 'Project freshness is unknown.'}</p>}
    <div className="loom-field" ref={field}>
      {unavailable || !canDraw ? <p role="status">{unavailable ?? 'Canvas unavailable. Use the activity controls below.'}</p>
        : scene && active && <Stage label="T3 thread activity. Arrow keys explore, Enter selects."
          selectedId={pinned ?? selected} onPick={pick} onBack={() => selected || pinned ? select(null) : onClose()}
          draw={frame => paintWeave(frame, {
            model: scene, threads: weave, relations: projection.relations, positions, view, atlas, selected,
            stop: pinned, time: active.time, reduced: frame.reducedMotion,
          })} />}
    </div>
    <footer>
      <div className="loom-controls">
        <button type="button" aria-label="Previous observation" disabled={cursor <= 0} onClick={() => seek(cursor - 1)}>◀</button>
        <input type="range" aria-label="Seek thread activity" min={0} max={Math.max(0, events.length - 1)}
          value={Math.max(0, cursor)} disabled={events.length < 2 || !active}
          aria-valuetext={active ? (cursor + 1) + ' of ' + events.length + ' · ' + active.label : heading}
          onChange={e => seek(e.currentTarget.valueAsNumber)} />
        <button type="button" aria-label="Next observation" disabled={cursor < 0 || cursor === events.length - 1}
          onClick={() => seek(cursor + 1)}>▶</button>
        <button type="button" disabled={!pinned} onClick={() => select(selected)}>Follow latest</button>
        {active && canDraw && <div className="loom-zoom">
          <button type="button" aria-label="Zoom out" onClick={() => zoom(2)}>−</button>
          <button type="button" onClick={() => setWindow(full)}>Fit</button>
          <button type="button" aria-label="Zoom in" onClick={() => zoom(.5)}>+</button>
        </div>}
      </div>
      {subject && active && <div className="loom-reading">
        <details>
          <summary aria-live="polite">
            <strong>{subject.name} · {active.label}</strong>
            <span>{cursor + 1}/{events.length} · {active.detail ?? subject.provider}</span>
          </summary>
          <div>
            <p>{subject.provider} · {subject.threadId}</p>
            {!stale && subject.status && <p>Current state · {subject.status}</p>}
            <p>{new Date(active.time * 1000).toISOString()} · {active.label}</p>
            {active.detail && <p>{active.detail}</p>}
            <p>{active.ref}</p>
          </div>
        </details>
        <button type="button" onClick={() => {
          setSelected(selected ? null : subject.id);
          setWindow(null);
        }}>{selected ? 'All threads' : 'Focus'}</button>
      </div>}
      <details className="td-thread-coverage">
        <summary>{coverage.actors !== 'complete' || coverage.operations !== 'complete' || gaps.length ? 'Partial coverage' : 'Coverage'}
          {active && <> · {formatMoment(view.start)} – {formatMoment(view.end)}</>}</summary>
        <p>Lines span dated observations from T3 thread summaries. Gold marks a recorded delegation. Grey strands are other threads. Select one to bring it forward. The feed does not establish thread lifetimes.</p>
        {coverage.omittedActors !== undefined && <p>{coverage.omittedActors} agents outside the loaded roster.</p>}
        {gaps.map(gap => <p key={gap}>{gap}</p>)}
      </details>
    </footer>
  </section>;
}
