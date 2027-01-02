import { useId, useMemo } from 'react';
import { actorLabel, type Actor, type ToolObservation } from '../model.ts';
import { recordWord } from '../agentState.ts';
import { lineCounts } from './history.ts';
import { signature, type Moment, type Replay, type Shot } from './playback.ts';

const toolNames: Record<ToolObservation['kind'], string> = {
  command: 'Command',
  test: 'Test command',
  file_search: 'File search',
  web_search: 'Web search',
  message: 'Message',
};

function SelectedObservation({ moment, index }: { moment: Moment; index: number }) {
  const selected = moment.records[index]!;
  const evidence = selected.kind === 'file' ? selected.file : selected.tool;
  const place = selected.kind === 'file' ? selected.file.path : selected.tool.fileAccess?.paths.join(', ');
  const checkouts = new Set(moment.records.flatMap(record => {
    if (record.actor !== selected.actor) return [];
    const item = record.kind === 'file' ? record.file : record.tool;
    return item.checkoutId ? [item.checkoutId] : [];
  }));
  const action = selected.kind === 'file' ? selected.file.action ?? 'File change' : toolNames[selected.tool.kind];
  return <small role="status" aria-label="Selected observation">
    {index + 1} of {moment.records.length} · {action} · {recordWord(evidence.status)} · {place || 'No file recorded'}
    {evidence.checkoutId ? ' · Checkout ' + evidence.checkoutId : ' · Checkout unknown'}
    {checkouts.size > 1 && ' · Multiple checkouts at this time. Agent location unknown.'}
  </small>;
}

export function PlaybackBar({
  replay,
  speed,
  changeSpeed,
  notice,
  live,
  seek,
  focusRecord,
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
  focusRecord: (index: number) => void;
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
  const concurrent = moment && moment.records.length > 1;
  const id = useId();
  const gaps = useMemo(() => {
    let untimed = 0, incomplete = 0;
    for (const actor of actors.values()) {
      if (actor.historyIncomplete) incomplete++;
      for (const file of actor.files ?? []) if (!Number.isFinite(Date.parse(file.at))) untimed++;
      for (const tool of actor.tools ?? []) if (!Number.isFinite(Date.parse(tool.at))) untimed++;
    }
    return <>
      {incomplete > 0 && <small>Incomplete history for {incomplete} {incomplete === 1 ? 'agent' : 'agents'}.</small>}
      {untimed > 0 && <small>{untimed} observation{untimed === 1 ? '' : 's'} without a reliable time omitted.</small>}
    </>;
  }, [actors]);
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
          <time dateTime={new Date(moment.time).toISOString()}>{new Date(moment.time).toLocaleString()}
            {concurrent && ` · ${moment.records.length} observations at this time`}
          </time>
          {concurrent && <SelectedObservation moment={moment} index={replay.selectedRecord} />}
          <ul key={moment.time} aria-live="polite">
            {moment.records.map((record, index) => {
              const { checkoutId: checkout, provider } = record.kind === 'file' ? record.file : record.tool;
              const label = name(record.actor);
              const first = moment.records[index - 1]?.actor !== record.actor;
              return (
                <li key={signature(record)}>
                  {concurrent ? (
                    <button
                      type="button"
                      aria-label={first ? `Focus ${label} in replay` : `Focus ${label} in replay · observation ${index + 1}`}
                      aria-describedby={id + index}
                      aria-pressed={replay.selectedRecord === index}
                      onClick={() => focusRecord(index)}
                    >
                      {label}
                    </button>
                  ) : <strong>{label}</strong>}{' · '}
                  <span id={id + index}>
                    {record.kind === 'file' ? (
                      <>
                        {record.file.kind === 'checkpoint' ? 'Checkpoint' : (record.file.action ?? 'File change')} ·{' '}
                        {recordWord(record.file.status)}
                        <code>
                          {record.file.previousPath && record.file.previousPath + ' → '}
                          {record.file.path} {lineCounts(record.file)}
                        </code>
                        {record.file.revision && <code>{record.file.revision}</code>}
                      </>
                    ) : (
                      <>
                        {toolNames[record.tool.kind]} · {recordWord(record.tool.status)}
                        {record.tool.exitCode !== undefined && ` · Exit code ${record.tool.exitCode}`}
                      </>
                    )}
                    {checkout && <small>Checkout · {checkout}</small>}
                    {provider !== undefined && <small>{provider === null ? 'Provider unknown' : `Provider · ${provider}`}</small>}
                  </span>
                </li>
              );
            })}
          </ul>
          <small>Recorded activity may have gaps.{live && ' Return to live to view current requests.'}</small>
        </>
      )}
      {(replay || !available) && gaps}
    </div>
  );
}
