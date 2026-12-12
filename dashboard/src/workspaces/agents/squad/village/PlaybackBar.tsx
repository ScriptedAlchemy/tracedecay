import { actorLabel, type Actor } from '../model.ts';
import { lineCounts } from './history.ts';
import type { Moment, Shot } from './playback.ts';

export interface Replay {
  moments: Moment[];
  index: number;
}

export function PlaybackBar({
  replay,
  seek,
  watching,
  shot,
  toggle,
  disabled,
  actors,
  discriminators,
  available,
}: {
  replay: Replay | null;
  seek: (index: number | null) => void;
  watching: boolean;
  shot: Shot | undefined;
  toggle: () => void;
  disabled: boolean;
  actors: ReadonlyMap<string, Actor>;
  discriminators: ReadonlyMap<string, string>;
  available: boolean;
}) {
  const moment = replay?.moments[replay.index];
  const name = (id: string) => actorLabel(actors.get(id)!, discriminators);
  return (
    <div className="td-town-playback">
      <div className="td-town-modes">
        {!replay && (
          <button
            type="button"
            data-town-watch=""
            disabled={disabled}
            aria-pressed={watching}
            onClick={toggle}
            title={disabled ? 'Resume motion and live updates to watch' : 'Follow changes in the village'}
          >
            Watch
          </button>
        )}
        {available && (
          <button type="button" onClick={() => seek(replay ? null : 0)}>
            {replay ? 'Back to live' : 'Replay'}
          </button>
        )}
        {watching && (
          <span role="status">{shot ? name(shot.actor) + ' · ' + shot.caption : 'Watching for changes'}</span>
        )}
        {replay && (
          <strong>
            File replay · {replay.index + 1} of {replay.moments.length}
          </strong>
        )}
      </div>
      {replay && moment && (
        <>
          <div className="td-town-seek">
            <button
              type="button"
              aria-label="Previous observation"
              disabled={!replay.index}
              onClick={() => seek(replay.index - 1)}
            >
              ‹
            </button>
            <input
              type="range"
              aria-label="Village file history"
              min={0}
              max={replay.moments.length - 1}
              value={replay.index}
              disabled={replay.moments.length === 1}
              onChange={(event) => seek(Number(event.target.value))}
            />
            <button
              type="button"
              aria-label="Next observation"
              disabled={replay.index === replay.moments.length - 1}
              onClick={() => seek(replay.index + 1)}
            >
              ›
            </button>
          </div>
          <time dateTime={new Date(moment.time).toISOString()}>{new Date(moment.time).toLocaleString()}</time>
          <ul aria-live="polite">
            {moment.records.map(({ actor, file }) => (
              <li key={JSON.stringify([actor, file.id, file.path])}>
                <strong>{name(actor)}</strong> ·{' '}
                {file.kind === 'checkpoint' ? 'Checkpoint' : (file.action ?? 'File change')} · {file.status}
                <code>
                  {file.previousPath && file.previousPath + ' → '}
                  {file.path} {lineCounts(file)}
                </code>
                {file.revision && <code>{file.revision}</code>}
              </li>
            ))}
          </ul>
          <small>
            Streets follow recorded edits. File history may have gaps. The roster and Attention stay live.
          </small>
        </>
      )}
    </div>
  );
}
