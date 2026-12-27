import { useRef, type Ref } from 'react';
import { actorLabel, type Actor, type FileObservation } from '../model.ts';
import { activities, occupations } from './activity.ts';
import { homeFor, houseNames, neighbors, lineCounts } from './history.ts';
import type { Resident } from './residents.ts';

export function Doorstep({
  row,
  people,
  discriminators,
  history,
  count,
  seek,
  follow,
  inspect,
  returnButton,
  visitFile,
  stale,
}: {
  row: Resident;
  people: readonly Resident[];
  discriminators: ReadonlyMap<string, string>;
  history: readonly FileObservation[];
  count: number;
  seek: (n: number) => void;
  follow: (id: string) => void;
  visitFile?: ((path: string) => void) | undefined;
  returnButton?: { path: string; ref: Ref<HTMLButtonElement> } | undefined;
  inspect?: ((actor: Actor, path: string) => void) | undefined;
  stale: boolean;
}) {
  const slider = useRef<HTMLInputElement>(null);
  const { actor } = row;
  const home = count === history.length && row.home ? row.home : homeFor(actor, history.slice(0, count));
  const file = history[count - 1];
  const current = count === history.length;
  const address = file && row.home?.resolved?.get(file);
  const inspectPath = address === undefined ? file?.path : address;
  const sameCheckout = !!file?.checkoutId && file.checkoutId === actor.checkout?.id;
  const others =
    sameCheckout && current && inspectPath
      ? neighbors(
          actor,
          inspectPath,
          people.map((p) => p.actor),
          new Map(people.map((p) => [p.actor.id, p.home])),
        )
      : [];
  return (
    <div className="td-town-ledger">
      <div className="td-town-trade">
        <strong>{houseNames[home.style]}</strong>
        <span>{home.area ?? 'Home plot'}</span>
        {home.paths.size > 0 && (
          <span>
            {home.paths.size} {home.paths.size === 1 ? 'file' : 'files'} with completed changes ·{' '}
            {home.areas.size} {home.areas.size === 1 ? 'area' : 'areas'}
          </span>
        )}
      </div>
      {current && (
        <span>
          {stale ? 'Last seen · ' : ''}
          {occupations(row)
            .map((k) => activities[k])
            .join(' · ')}
        </span>
      )}
      {history.length === 0 ? (
        <span>No file observations available.</span>
      ) : (
        <>
          <div className="td-town-scrub">
            <label>
              House history · {count}/{history.length}
              <input
                ref={slider}
                type="range"
                aria-label="House history"
                aria-valuetext={file ? `${count} of ${history.length}, ${file.path}` : 'Before the first available record'}
                min={0}
                max={history.length}
                value={count}
                onChange={(e) => seek(Number(e.target.value))}
              />
            </label>
            {!current && (
              <button
                type="button"
                onClick={() => {
                  seek(history.length);
                  slider.current?.focus({ preventScroll: true });
                }}
              >
                Latest
              </button>
            )}
          </div>
          {file ? (
            <div className="td-town-file">
              {file.previousPath && (
                <span>
                  Moved from <code>{file.previousPath}</code>
                </span>
              )}
              <code>{file.path}</code>
              {lineCounts(file) && <span>{lineCounts(file)}</span>}
              <span>
                {file.kind === 'checkpoint' ? 'Checkpoint' : (file.action ?? 'File change')} · {file.status} ·{' '}
                <time dateTime={file.at}>{new Date(file.at).toLocaleString()}</time>
              </span>
              {file.revision && <code>{file.revision}</code>}
              {address === null && (
                <span>
                  {row.home?.uncertain?.has(file)
                    ? 'This name was reused. The current file is uncertain.'
                    : 'Removed from this checkout'}
                </span>
              )}
              {address && address !== file.path && (
                <span>
                  Now at <code>{address}</code>
                </span>
              )}
              {!sameCheckout && <span>The checkout for this record could not be verified.</span>}
              {visitFile &&
                address &&
                !stale &&
                sameCheckout && (
                  <button type="button" onClick={() => visitFile(address)}>
                    Visit workshop
                  </button>
                )}
              {inspect &&
                inspectPath &&
                !stale &&
                sameCheckout && (
                  <button
                    ref={returnButton?.path === inspectPath ? returnButton.ref : undefined}
                    type="button"
                    onClick={() => inspect(actor, inspectPath)}
                  >
                    Inspect current file
                  </button>
                )}
              {others.length > 0 && (
                <div>
                  Same path in this checkout{' '}
                  {others.map((a) => (
                    <button type="button" key={a.id} onClick={() => follow(a.id)}>
                      {actorLabel(a, discriminators)}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <span>Before the first available record</span>
          )}
          <small>
            Partial history of this home. File changes may have been superseded. Checkpoints record a
            snapshot.
          </small>
        </>
      )}
    </div>
  );
}
