import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowDownRight, Pause, Play, SkipBack, SkipForward } from 'lucide-react';
import type { LcmMessageV1, LoomSessionRowV1 } from '../../contracts/generated.ts';
import { Stage } from '../../viz/scene/Stage.tsx';
import { drawRecording } from './recordingScene.ts';
import { tokenCountLabel } from './tokenLabel.ts';
import './recording.css';

function stamp(seconds: number | null) {
  if (seconds == null) return 'Time unrecorded';
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime())
    ? date.toISOString().slice(0, 19).replace('T', ' ') + ' UTC'
    : 'Invalid timestamp';
}

export function sessionCue(row: LoomSessionRowV1) {
  return {
    key: JSON.stringify([row.provider, row.session_id]),
    title: row.title?.trim() || `Thread ${row.session_id}`,
    source: row.provider || 'Provider unknown',
    time: row.started_at == null ? 'Start unrecorded' : `Start · ${stamp(row.started_at)}`,
    level: row.messages,
    measure: `${row.messages.toLocaleString()} messages`,
  };
}

export function messageKey(message: LcmMessageV1) {
  return JSON.stringify([message.source, message.session_id, message.message_id, message.store_id]);
}

export function messageCue(message: LcmMessageV1) {
  const tokens = tokenCountLabel(message.token_count, message.token_count_provenance);
  const role = message.role ?? 'Role unrecorded';
  const excerpt = message.content == null
    ? 'Body not held by the store'
    : `“${message.content.slice(0, 180)}${message.content.length > 180 ? '…' : ''}”`;
  return {
    key: messageKey(message),
    title: excerpt,
    source: [message.source ?? 'Source unknown', role, message.tool_name].filter(Boolean).join(' / '),
    time: stamp(message.timestamp),
    level: tokens == null ? null : message.token_count,
    measure: tokens ? `Turn · ${tokens}` : 'Token count unavailable',
  };
}

interface RecordingProps {
  cues: ReturnType<typeof messageCue>[];
  mode: 'session' | 'turn';
  page: number;
  status: string;
  cueKey: string | null;
  onCueChange: (key: string) => void;
  onOpen: (index: number) => void;
  actions?: ReactNode;
}

export function Recording({ cues, mode, page, status, cueKey, onCueChange, onOpen, actions }: RecordingProps) {
  const [playing, setPlaying] = useState(false);
  const drag = useRef(0);
  // An untouched deck follows the first record in server order. Scrubbing
  // or playing pins an identity even if the next read shifts the whole page.
  const index = cueKey == null ? 0 : cues.findIndex(cue => cue.key === cueKey);
  const cue = cues[index];
  const last = cues.length - 1;
  const next = cue && cues[index + 1]?.key;
  const session = mode === 'session';
  const label = session ? 'Session' : 'Turn';

  // Advance by record in the order served. No simulated timestamps or automatic page fetches.
  useEffect(() => {
    if (!playing) return;
    if (!next) {
      setPlaying(false);
      return;
    }
    const timer = window.setTimeout(() => onCueChange(next), 1800);
    const pause = () => setPlaying(false);
    document.addEventListener('visibilitychange', pause);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', pause);
    };
  }, [playing, next]);

  if (!cue) {
    return (
      <>
        {cueKey != null && (
          <div role="status" className="flex flex-wrap items-center justify-center gap-3 p-3 text-sm">
            {label} outside this loaded page · {status}
            {cues.length > 0 && (
              <button type="button" className="td-hit session-tape__open" onClick={() => onCueChange(cues[0]!.key)}>
                Show first {mode} on this page
              </button>
            )}
          </div>
        )}
        {actions}
      </>
    );
  }
  const levels = cues.map(item => item.level);
  const seek = (position: number) => {
    setPlaying(false);
    onCueChange(cues[Math.min(last, Math.max(0, position))]!.key);
  };
  const open = () => {
    setPlaying(false);
    onOpen(index);
  };
  const title = `${label} ${index + 1} / ${cues.length} · Page ${page}`;
  return (
    <section tabIndex={-1} className="session-tape" aria-label={session ? 'Session recordings' : 'Transcript playback'}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setPlaying(false);
      }}
    >
      <div className="session-tape__glass" aria-live={playing ? 'off' : 'polite'}>
        <div className="session-tape__line">
          <strong title={cue.source}>{cue.source}</strong>
          <span>{title}</span>
        </div>
        <h2 title={cue.title}>{cue.title}</h2>
        <div className="session-tape__line">
          <span>{cue.time}</span>
          <span>{cue.measure}</span>
        </div>
      </div>
      <div className="session-tape__machine" onPointerDown={() => {
        drag.current = 0;
        setPlaying(false);
      }}>
        <Stage
          label="Tape reels"
          draw={frame => drawRecording(frame, levels, index)}
          selectedId="open"
          onPick={id => id === 'open' ? open() : seek(index + (id === 'previous' ? -1 : 1))}
          onDrag={dx => {
            drag.current += dx;
            const steps = Math.trunc(drag.current / 16);
            if (steps) {
              drag.current -= steps * 16;
              seek(index + steps);
            }
          }}
          touchAction="pan-y"
        />
        {last > 0 && (
          <input
            className="session-tape__scrub" type="range"
            min={1} max={cues.length} value={index + 1}
            aria-label={session ? 'Scrub sessions' : 'Scrub transcript'}
            aria-valuetext={`${title} · ${cue.source} · ${cue.time} · ${cue.measure} · ${cue.title}`}
            onChange={event => seek(event.currentTarget.valueAsNumber - 1)}
          />
        )}
      </div>
      <div className="session-tape__legend">
        <span>{session ? 'Messages per session' : 'Estimated tokens per turn'} · log scale</span>
        {levels.includes(null) && <span>– No count</span>}
        {status && <span>{status}</span>}
      </div>
      <div className="session-tape__transport">
        <div className="session-tape__controls">
          {last > 0 && <>
            <button type="button" disabled={!index} aria-label={`Previous ${mode}`} onClick={() => seek(index - 1)}>
              <SkipBack size={17} aria-hidden />
            </button>
            <button type="button" aria-label={playing ? 'Pause playback' : `Play ${mode}s on this page`}
              title={playing ? 'Pause' : 'Play · one record every 1.8 seconds'}
              onClick={() => {
                if (index === last) onCueChange(cues[0]!.key);
                setPlaying(!playing);
              }}>
              {playing ? <Pause size={19} fill="currentColor" aria-hidden /> : <Play size={19} fill="currentColor" aria-hidden />}
            </button>
            <button type="button" disabled={index === last} aria-label={`Next ${mode}`} onClick={() => seek(index + 1)}>
              <SkipForward size={17} aria-hidden />
            </button>
          </>}
          <button className="session-tape__open" type="button" onClick={open}>
            {session ? 'Transcript' : 'Read turn'} <ArrowDownRight size={16} aria-hidden />
          </button>
        </div>
        {actions && <div className="session-tape__links">{actions}</div>}
      </div>
    </section>
  );
}

export function reveal(target: HTMLElement | null) {
  target?.focus({ preventScroll: true });
  const section = target?.closest('.session-tape');
  (section ?? target)?.scrollIntoView?.({ block: 'start' });
}
