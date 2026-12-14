import { actorLabel, type Actor, type ToolObservation } from '../model.ts';
import { lineCounts } from './history.ts';
import { signature, type Replay, type Shot } from './playback.ts';

const toolNames: Record<ToolObservation['kind'], string> = {
  command: 'Command',
  test: 'Test command',
  file_search: 'File search',
  web_search: 'Web search',
  message: 'Message',
};

export function PlaybackBar({
  replay,
  speed,
  changeSpeed,
  notice,
  live,
  seek,
  focusActor,
  toggleReplay,
  replayDisabled,
  watching,
  shot,
  toggle,
  disabled,
  actors,
  discriminators,
  available,
}: {
  replay: Replay | null;
  speed: number;
  changeSpeed: (speed: number) => void;
  notice: string | null;
  live: boolean;
  seek: (index: number | null) => void;
  focusActor: (actor: string) => void;
  toggleReplay: () => void;
  replayDisabled: boolean;
  watching: boolean;
  shot: Shot | undefined;
  toggle: () => void;
  disabled: boolean;
  actors: ReadonlyMap<string, Actor>;
  discriminators: ReadonlyMap<string, string>;
  available: boolean;
}) {
  const moment = replay?.moments[replay.index];
  const multipleActors = moment?.records.some((record) => record.actor !== replay?.actor);
  const name = (id: string) => actorLabel(actors.get(id)!, discriminators);
  return (
    <div className="td-town-playback">
      <div className="td-town-modes">
        {live && !replay && (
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
        {(available || replay) && (
          <button type="button" disabled={!replay && replayDisabled} onClick={() => seek(replay ? null : 0)}>
            {replay ? (live ? 'Back to live' : 'Exit replay') : 'Replay'}
          </button>
        )}
        {watching && (
          <span role="status">{shot ? name(shot.actor) + ' · ' + shot.caption : 'Watching for changes'}</span>
        )}
        {replay && (
          <strong>
            Replay · {replay.index + 1} of {replay.moments.length}
          </strong>
        )}
      </div>
      {!replay && notice && <span role="status">{notice}</span>}
      {replay && moment && (
        <>
          <div className="td-town-seek">
            <button className="td-town-play" type="button" onClick={toggleReplay}>
              {replay.clock.state === 'playing' ? 'Pause' : 'Play'}
            </button>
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
              aria-label="Replay position"
              aria-valuetext={`${replay.index + 1} of ${replay.moments.length}`}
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
            <label>
              Playback speed
              <select value={speed} onChange={(event) => changeSpeed(Number(event.currentTarget.value))}>
                <option value={0.5}>0.5×</option>
                <option value={1}>1×</option>
                <option value={2}>2×</option>
              </select>
            </label>
          </div>
          <time dateTime={new Date(moment.time).toISOString()}>{new Date(moment.time).toLocaleString()}</time>
          <ul aria-live="polite">
            {moment.records.map((record, index) => (
              <li key={signature(record)}>
                {multipleActors && moment.records[index - 1]?.actor !== record.actor ? (
                  <button
                    type="button"
                    aria-label={`Focus ${name(record.actor)} in replay`}
                    aria-pressed={replay.actor === record.actor}
                    onClick={() => focusActor(record.actor)}
                  >
                    {name(record.actor)}
                  </button>
                ) : <strong>{name(record.actor)}</strong>}{' · '}
                {record.kind === 'file' ? (
                  <>
                    {record.file.kind === 'checkpoint' ? 'Checkpoint' : (record.file.action ?? 'File change')} ·{' '}
                    {record.file.status}
                    <code>
                      {record.file.previousPath && record.file.previousPath + ' → '}
                      {record.file.path} {lineCounts(record.file)}
                    </code>
                    {record.file.revision && <code>{record.file.revision}</code>}
                  </>
                ) : (
                  <>
                    {toolNames[record.tool.kind]} · {record.tool.status}
                    {record.tool.exitCode !== undefined && ` · Exit code ${record.tool.exitCode}`}
                  </>
                )}
              </li>
            ))}
          </ul>
          <small>Recorded activity may have gaps.{live && ' Return to live to view current requests.'}</small>
        </>
      )}
    </div>
  );
}
