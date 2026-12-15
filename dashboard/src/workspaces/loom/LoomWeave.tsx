import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { ArrowLeft, ArrowUpRight, GitFork, Minus, Pause, Play, Plus, Scan, SkipBack, SkipForward, SlidersHorizontal } from 'lucide-react';
import { Stage } from '../../viz/scene/Stage';
import { glyphLabel } from '../../viz/temporal/glyphs';
import type { JourneyEvent, JourneyLane, JourneyProjection, SceneWindow, TemporalSceneModel } from '../../viz/temporal/types';
import { paintWeave } from './paintWeave';
import { LOOM_PLAYBACK_SPEEDS, seekPlayback, stepPlayback } from './playback';
import { clampWindow, formatMoment } from './tracks';
import type { LoomPlayback, usePlaybackCursor } from './useLoomPlayback';
import { panToTime, threadWindow, weaveThreads } from './weave';
import './loom.css';

type Pane = 'branches' | 'evidence' | 'controls';
interface Props {
  model: TemporalSceneModel;
  projection: JourneyProjection;
  lane: JourneyLane | null;
  playback: LoomPlayback;
  page: ReturnType<typeof usePlaybackCursor>;
  events: readonly JourneyEvent[];
  reduced: boolean;
  full: SceneWindow;
  window: SceneWindow | null;
  coverage: string;
  chainStatus: string | null;
  onSelect(id: string | null, message?: string): void;
  onWindow(view: SceneWindow | null): void;
  onTail(): void;
  open(pane: Pane): void;
}

const clock = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

export function LoomWeave({
  model, projection, lane, playback, page, events, reduced, full, window: requested,
  coverage, chainStatus, onSelect, onWindow, onTail, open,
}: Props) {
  const [atlas, setAtlas] = useState<HTMLImageElement | null>(null);
  const [fit, setFit] = useState(false);
  const [pinned, setPinned] = useState<string | null>(null);
  const stage = useRef<HTMLDivElement>(null);
  const drag = useRef({ index: 0, scrub: false });
  useEffect(() => {
    const image = new Image();
    image.onload = () => setAtlas(image);
    image.src = new URL('./art/silk.webp', import.meta.url).href;
    return () => { image.onload = null; };
  }, []);

  const threads = useMemo(() => weaveThreads(projection), [projection]);
  const positions = useMemo(() => new Map(playback.frames.map((frame, index) =>
    [frame.id, (index + .5) / playback.frames.length])), [playback.frames]);
  const { state, setState, eventMissing, cursor } = lane ? playback : page;
  const count = lane ? playback.frames.length : events.length;
  const last = count - 1;
  const turn = lane ? playback.active : null;
  const stop = lane ? turn && 'msg:' + lane.id + ':' + turn.id : events[cursor]?.id ?? null;
  const record = lane ? projection.events.find(e => e.id === stop) : events[cursor];
  const detail = pinned && model.nodes.some(n => n.id === pinned) ? projection.events.find(e => e.id === pinned) : null;
  const link = projection.relations.find(r => r.id === pinned && model.paths.some(p => p.id === r.id));
  const active = detail ?? (link ? null : record);
  const focusId = link?.toLaneId ?? (active?.kind === 'spawn' ? active.ref : active?.laneId);
  const subject = projection.lanes.find(t => t.id === focusId) ?? lane;
  const stamp = link ? link.time : active ? active.time : turn?.timestamp ?? null;
  const home = threadWindow(threads, lane?.id ?? null, full);
  const view = requested ?? (fit ? full : panToTime(home, state.followLive && !lane ? null : stamp));
  const span = view.end - view.start;
  const move = (next: SceneWindow) => {
    if (!projection.extent) return;
    setFit(true);
    onWindow(clampWindow(next, projection.extent));
  };
  const zoom = (factor: number) => {
    const pivot = stamp != null && stamp >= view.start && stamp <= view.end
      ? stamp : (view.start + view.end) / 2;
    move({ start: pivot + (view.start - pivot) * factor, end: pivot + (view.end - pivot) * factor });
  };
  const select = (id: string | null, message?: string) => {
    setPinned(null);
    setFit(false);
    onSelect(id, message);
  };
  const seek = (index: number) => {
    setPinned(null);
    setState(seekPlayback(state, count, index));
  };
  const togglePlay = () => {
    if (count < 2 || eventMissing) return;
    setPinned(null);
    setState({ ...state, playing: !state.playing, followLive: false,
      cursor: cursor === last && !state.playing ? 0 : cursor });
  };
  const tail = () => {
    setPinned(null);
    setFit(true);
    onTail();
  };
  const pause = () => {
    if (state.playing) setState({ ...state, playing: false });
  };
  const pick = (id: string) => {
    const thread = threads.find(t => t.lane.id === id || 'label:' + t.lane.id === id);
    if (thread) {
      if (lane?.id === thread.lane.id) { pause(); open('evidence'); }
      else select(thread.lane.id);
      return;
    }
    const node = model.nodes.find(n => n.id === id);
    if (node && !lane) {
      const index = events.findIndex(event => event.id === id);
      if (index >= 0) { seek(index); return; }
    }
    if (node && lane && node.laneId === lane.id) {
      const index = playback.frames.findIndex(frame => 'msg:' + lane.id + ':' + frame.id === id);
      if (index >= 0) { seek(index); return; }
    }
    pause();
    setPinned(id);
  };
  const back = () => {
    if (pinned) setPinned(null);
    else if (lane) select(null);
    else tail();
  };
  const key = (event: KeyboardEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented
      || event.target instanceof HTMLSelectElement) return;
    switch (event.key) {
      case 'j': if (cursor > 0) seek(cursor - 1); break;
      case 'k': if (cursor < last) seek(cursor + 1); break;
      case '+': case '=': zoom(.5); break;
      case '-': zoom(2); break;
      case '0': setFit(true); onWindow(null); break;
      case 'b': pause(); open('branches'); break;
      case 'e': pause(); open(lane ? 'evidence' : 'controls'); break;
      case 'Escape': back(); break;
      default: return;
    }
    event.preventDefault();
  };

  const more = () => {
    pause();
    if (subject && subject.id !== lane?.id) {
      const message = active?.source === 'recorded_event' && (active.kind === 'tool_call' || active.kind === 'pull_request');
      select(subject.id, message ? active.ref : undefined);
    } else open(lane ? 'evidence' : 'controls');
  };
  const label = active?.kind === 'session_end' && active.grade === 'inferred' ? 'Last message'
    : active?.kind === 'session_start' || active?.kind === 'session_end' ? glyphLabel(active.kind)
    : active ? glyphLabel(active.kind) + ' · ' + active.label
    : link ? link.grade + ' ' + link.kind
    : turn ? turn.tool ?? turn.role : null;
  const context = link?.basis ?? active?.detail ?? turn?.excerpt;
  const reading = eventMissing ? 'Event unavailable' : label ? [subject?.provider, label].filter(Boolean).join(' · ') : chainStatus ?? 'Loaded page';
  const outside = stamp != null && (stamp < view.start || stamp > view.end);
  const status = eventMissing ? 'Event unavailable' : pinned ? 'Inspecting'
    : !count ? lane ? 'Transcript' : 'No visible events' : state.playing ? 'Replaying'
    : !state.followLive ? 'Replay paused' : outside ? 'Tail outside view' : 'Loaded tail';
  return (
    <section className="td-loom" aria-label="Execution weave" onKeyDown={key}>
      <header>
        <div className="loom-title">
          {lane && <button aria-label="All loaded sessions" onClick={() => select(null)}><ArrowLeft size={18} /></button>}
          <span className="loom-wordmark" aria-hidden="true">Loom</span>
          <button data-loom-pane="branches" onClick={() => { pause(); open('branches'); }}>
            <GitFork size={16} />Branches
          </button>
          <button data-loom-pane="controls" aria-label="Views, filters and source coverage" title="Views, filters and source coverage"
            onClick={() => { pause(); open('controls'); }}><SlidersHorizontal size={17} /></button>
        </div>
        <div className="loom-clock">
          <small>{status}</small>
          <strong title={stamp == null ? undefined : new Date(stamp * 1000).toISOString()}>
            {stamp != null ? clock.format(stamp * 1000) : turn ? 'Undated' : '—'}
          </strong>
        </div>
      </header>
      <div className="loom-info">
        <span title={lane?.label}>{lane ? lane.provider + ' · ' + lane.label : coverage}</span>
        <span>{formatMoment(view.start)} – {formatMoment(view.end)}</span>
      </div>
      <div className="loom-field" ref={stage} onPointerDownCapture={event => {
        const rect = event.currentTarget.getBoundingClientRect();
        drag.current = { index: cursor, scrub: count > 1 && (!requested || event.clientY >= rect.bottom - 44) };
      }}>
        {eventMissing ? (
          <p className="absolute inset-0 grid place-content-center px-6 text-center">
            {chainStatus ?? 'This event is outside the loaded page or hidden by filters.'}
          </p>
        ) : <Stage label="Recorded execution. Arrow keys explore, Enter selects, J and K step, B opens branches."
          selectedId={pinned ?? (state.followLive ? lane?.id : stop)}
          draw={frame => paintWeave(frame, {
            model, threads, relations: projection.relations, positions, view, atlas, selected: lane?.id ?? null, reduced,
            stop: pinned ?? (state.followLive ? null : stop), time: stamp,
          })}
          onPick={pick} onBack={back}
          onDrag={dx => {
            const fraction = dx / Math.max(1, (stage.current?.clientWidth ?? 0) - 56);
            if (drag.current.scrub) {
              drag.current.index = Math.min(last, Math.max(0, drag.current.index + fraction * last));
              const index = Math.round(drag.current.index);
              if (index !== cursor || state.playing) seek(index);
            } else {
              move({ start: view.start - span * fraction, end: view.end - span * fraction });
            }
          }}
        />}
      </div>
      <footer>
        <div className="loom-controls">
          <button aria-label="Step to previous stored event" disabled={cursor <= 0} onClick={() => seek(cursor - 1)}><SkipBack size={16} /></button>
          <button aria-label={state.playing ? 'Pause replay' : 'Play replay'}
            disabled={count < 2 || eventMissing} onClick={togglePlay}>
            {state.playing ? <Pause size={19} /> : <Play size={19} fill="currentColor" />}
          </button>
          <button aria-label="Step to next stored event" disabled={cursor < 0 || cursor >= last}
            onClick={() => { setPinned(null); setState(stepPlayback(state, count, 1)); }}><SkipForward size={16} /></button>
          <input type="range" aria-label={lane ? 'Seek loaded turn' : 'Seek loaded event'}
            aria-valuetext={cursor < 0 ? status : (cursor + 1) + ' of ' + count + ' · ' + label}
            min={0} max={Math.max(0, last)} step={1} value={Math.max(0, cursor)}
            disabled={count < 2} onChange={e => seek(e.currentTarget.valueAsNumber)} />
          <select aria-label="Replay speed" value={state.speed} onChange={e => {
            const speed = LOOM_PLAYBACK_SPEEDS.find(s => String(s) === e.currentTarget.value);
            if (speed) setState({ ...state, speed });
          }}>
            {LOOM_PLAYBACK_SPEEDS.map(speed => <option value={speed} key={speed}>{speed}×</option>)}
          </select>
          <button disabled={state.followLive && !pinned && !outside} onClick={tail} aria-label="Return replay to latest loaded event">Tail</button>
          <div className="loom-zoom">
            <button aria-label="Zoom out" onClick={() => zoom(2)}><Minus size={16} /></button>
            <button aria-label="Fit loaded page" title="Fit loaded page" onClick={() => { setFit(true); onWindow(null); }}><Scan size={16} /></button>
            <button aria-label="Zoom in" onClick={() => zoom(.5)}><Plus size={16} /></button>
          </div>
        </div>
        <div className="loom-reading">
          <details>
            <summary aria-live={state.playing ? 'off' : 'polite'}>
              <strong>{reading}</strong>
              <span>{cursor >= 0 && <>{cursor + 1}/{count} {lane ? 'turns' : 'events'} · </>}
                {eventMissing ? 'Use Tail to resume' : context || subject?.label || chainStatus || coverage}
              </span>
            </summary>
            <div>
              {subject && <p>{subject.provider} · {subject.label} · {subject.sessionId}</p>}
              {stamp != null && <time>{new Date(stamp * 1000).toISOString()}</time>}
              {active && <p>{active.grade} · {active.source} · {active.ref}</p>}
              {link && <p>{link.grade} · {link.kind} · {link.id}</p>}
              {context && <p>{context}</p>}
              {chainStatus && <p>{chainStatus}</p>}
            </div>
          </details>
          <button data-loom-pane="evidence" onClick={more}>
            {subject && subject.id !== lane?.id ? 'Focus' : 'Evidence'}<ArrowUpRight size={15} />
          </button>
        </div>
        <div className="loom-key"><span>{!requested && count > 1 ? 'Drag to scrub' : 'Drag to pan'}</span>
          <span>Gold · link</span><span>Silver · other threads</span><span>Dashed · inferred</span>
          <span>{model.counts.eventsWithheld} withheld</span></div>
      </footer>
    </section>
  );
}
