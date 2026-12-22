import { useLayoutEffect, useRef, useState, type ChangeEvent, type ReactNode } from 'react';
import type { Squad } from './model.ts';
import { SquadView } from './SquadView.tsx';
import './LocalReplay.css';

type Replay =
  | { kind: 'stored' }
  | { kind: 'reading' }
  | { kind: 'failed' }
  | { kind: 'ready'; id: number; model: Squad };

const STORED: Replay = { kind: 'stored' };
const CONTROL = 'td-hit rounded-sm border border-edge-subtle bg-surface-2 px-3 text-sm text-text-primary hover:border-accent focus-visible:outline-2 focus-visible:outline-accent';

export function LocalReplay({ enabled, children, returnLabel = 'Return to stored squad' }: {
  enabled: boolean; children: ReactNode; returnLabel?: string;
}) {
  const [replay, setReplay] = useState<Replay>(STORED);
  const active = useRef<AbortController | null>(null);
  const nextId = useRef(0);
  const picker = useRef<HTMLInputElement>(null);
  const open = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    if (!enabled) setReplay(STORED);
    return () => active.current?.abort();
  }, [enabled]);

  async function readFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.item(0);
    event.currentTarget.value = '';
    if (!file) return;

    active.current?.abort();
    const controller = new AbortController();
    const { signal } = controller;
    active.current = controller;
    const id = ++nextId.current;
    setReplay({ kind: 'reading' });
    try {
      const { readCodexReplay } = await import('./codexReplay.ts');
      signal.throwIfAborted();
      const model = await readCodexReplay(file, signal);
      if (!signal.aborted) setReplay({ kind: 'ready', id, model });
    } catch {
      if (!signal.aborted) setReplay({ kind: 'failed' });
    } finally {
      if (active.current === controller) active.current = null;
    }
  }

  function returnToStored() {
    active.current?.abort();
    setReplay(STORED);
    open.current?.focus();
  }

  const showingLocal = enabled && replay.kind !== 'stored';
  return (
    <>
      {enabled && (
        <section aria-label="Local Codex replay" className="shrink-0 border-b border-edge-subtle bg-surface-1 p-2">
          <div className="flex flex-wrap items-center gap-2">
            <button ref={open} type="button" className={CONTROL} onClick={() => picker.current?.click()}>
              {showingLocal ? 'Choose another recording' : 'Open Codex recording'}
            </button>
            <input ref={picker} type="file" accept=".jsonl" aria-label="Codex JSONL recording" hidden onChange={readFile} />
            {showingLocal && (
              <button type="button" className={CONTROL} onClick={returnToStored}>
                {replay.kind === 'reading' ? 'Cancel import' : returnLabel}
              </button>
            )}
          </div>
          <p role="status" className="mt-1 px-1 text-body text-text-secondary">
            {replay.kind === 'stored' && 'Choose a Codex session JSONL file to replay it in this browser.'}
            {replay.kind === 'reading' && 'Reading the local recording…'}
            {replay.kind === 'ready' && 'In Bramblewick, choose Replay, then Play. Playback requires WebGL.'}
          </p>
          {replay.kind === 'failed' && (
            <p role="alert" className="px-1 text-body text-text-primary">
              This file could not be opened as a Codex recording. Choose a Codex session JSONL file to try again.
            </p>
          )}
        </section>
      )}
      <div hidden={showingLocal} className={showingLocal ? undefined : 'contents'}>{children}</div>
      {enabled && replay.kind === 'ready' && <ReplaySquad key={replay.id} model={replay.model} />}
    </>
  );
}

function ReplaySquad({ model }: { model: Squad }) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  return (
    <div className="td-local-replay">
      <SquadView model={model} selectedId={selectedId} onSelect={(id) => setSelectedId((current) => current === id ? null : id)} />
    </div>
  );
}
