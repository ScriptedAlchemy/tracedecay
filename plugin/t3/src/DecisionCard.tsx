import type { FeatureClient, FeatureScope } from '@t3tools/plugin-api/feature-client';
import type { OpenWorkspaceSource, ScreenViewHand } from '@t3tools/plugin-api/ui';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { readDecisionResultKey } from './decisionSearchSource.ts';
import { readDecisions } from './decisionSearchDefinition.ts';
import { openImpactSource } from './impactSource.ts';
import { identity } from './schema.ts';

type Hit = Extract<typeof readDecisions.output.Type, { state: 'ready' }>['decisions'][number];
type Result = Extract<ScreenViewHand, { at: 'here' }>['result'];
export type CitedDecision = {
  readonly key: string;
  readonly scope: FeatureScope;
  /** Null once T3 no longer has this decision, and undefined until it has answered. */
  readonly hit: Hit | null | undefined;
  /** Reads the decision again, and withdraws it if it changed. */
  readonly confirm: () => Promise<Hit | null>;
  readonly close: () => void;
};

async function readSaved(client: FeatureClient, scope: FeatureScope, key: string, signal: AbortSignal) {
  const target = readDecisionResultKey(key);
  if (!target) return null;
  const result = await client.invoke(identity, readDecisions, { ...target, limit: 1 }, { scope, signal, deadlineMs: 20000 });
  const row = result.ok && result.value.state === 'ready' ? result.value.decisions[0] : undefined;
  return row && row.path === target.path && row.revision === target.revision ? row : null;
}

const isSame = (a: Hit, b: Hit) =>
  a.digest === b.digest && a.worktree === b.worktree && a.threadId === b.threadId && a.note === b.note;

/** The saved decision that a search result names, read again when the window gets focus. */
export function useSavedDecision(client: FeatureClient, scope: FeatureScope | undefined, result: Result): CitedDecision | undefined {
  const owner = scope && result && JSON.stringify([scope.environmentId, scope.projectId, scope.threadId, result.key]);
  const [refresh, setRefresh] = useState(0);
  const shown = useRef<AbortSignal>(undefined);
  const [held, hold] = useState<Pick<CitedDecision, 'confirm'> & { client: FeatureClient; owner: string; hit: Hit | null }>();
  useEffect(() => {
    if (owner === undefined) return;
    const recheck = () => setRefresh(n => n + 1);
    window.addEventListener('focus', recheck);
    return () => window.removeEventListener('focus', recheck);
  }, [owner]);
  // Lasts as long as this decision is on show. A click can also give the window focus, and the read that
  // follows must not cancel the one that the click waits for.
  useLayoutEffect(() => {
    const controller = new AbortController();
    shown.current = controller.signal;
    return () => controller.abort();
  }, [client, owner]);
  useLayoutEffect(() => {
    if (!scope || !result || owner === undefined) return;
    const { key } = result;
    const controller = new AbortController();
    // An answer for another thread, or from before the latest read, changes and opens nothing.
    async function read(signal: AbortSignal, expected?: Hit): Promise<Hit | null> {
      const row = await readSaved(client, scope!, key, signal).catch(() => null);
      if (signal.aborted) return null;
      const hit = row && expected && !isSame(row, expected) ? null : row;
      hold({ client, owner: owner!, hit, confirm: () => read(shown.current!, hit ?? undefined) });
      return hit;
    }
    void read(controller.signal);
    return () => controller.abort();
  }, [client, owner, refresh]);
  if (!scope || !result || owner === undefined) return;
  const current = held?.client === client && held.owner === owner ? held : undefined;
  return { key: owner, scope, hit: current?.hit, confirm: current?.confirm ?? (async () => null), close: result.close };
}

/** How the cited file compares with what the decision was saved against, as the server just read it. */
const sourceWords: Readonly<Record<Hit['source'], string>> = {
  matching: 'The file is unchanged since this was saved.',
  changed: 'The file has changed since this was saved. Check it before you rely on this decision.',
  'other-worktree': 'This was saved in another checkout. Check the file here before you rely on this decision.',
  unavailable: 'The file could not be checked. Look at it before you rely on this decision.',
};

/** A decision that the user found in a search, over the world that walks to its file. */
export function DecisionCard({ decision: { hit, scope, confirm, close }, openSource }: {
  decision: CitedDecision; openSource: OpenWorkspaceSource | undefined;
}) {
  const [opening, setOpening] = useState(false);
  const [notice, setNotice] = useState('');

  async function openCitation() {
    if (!openSource || opening) return;
    setOpening(true);
    setNotice('');
    const current = await confirm();
    const result = current && await openImpactSource({ openSource }, scope, current, { path: current.path });
    setOpening(false);
    if (!result || result.status === 'completed') return;
    setNotice(result.status === 'refused' && result.reason === 'source-changed'
      ? 'The saved file or checkout no longer matches this citation.'
      : 'T3 could not open this citation in the selected thread.');
  }

  return <section aria-label="Saved decision" className="td-decision-card">
    {hit ? <>
      <h3>{hit.path}</h3>
      <p className="td-decision-note">{hit.note}</p>
      <p>{sourceWords[hit.source]}</p>
    </> : <p role="status">{hit === null
      ? 'This decision is unavailable. Search again to see current results.'
      : 'Reading decision…'}</p>}
    <div>
      {hit && openSource && <button type="button" aria-disabled={opening} onClick={() => void openCitation()}>Open cited file</button>}
      <button type="button" onClick={close}>Close</button>
    </div>
    {notice && <p role="status">{notice}</p>}
  </section>;
}
