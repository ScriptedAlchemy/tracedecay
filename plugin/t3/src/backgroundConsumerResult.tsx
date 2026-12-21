import { useFeatureClient, type FeatureClient, type FeatureScope } from '@t3tools/plugin-api/feature-client';
import type { PluginPageProps } from '@t3tools/plugin-api/ui';
import { useEffect, useLayoutEffect, useState } from 'react';
import { readAdoptedDecisions } from './adoption/readDefinition.ts';
import { adoptedDecisionKey, readDecisionResultKey } from './backgroundConsumerSearch.ts';
import { readDecisions } from './decisionSearchDefinition.ts';
import { openImpactSource } from './impactSource.ts';
import { identity } from './schema.ts';

type Hit = Extract<typeof readDecisions.output.Type, { state: 'ready' }>['decisions'][number];
type Recalled = Extract<typeof readAdoptedDecisions.output.Type, { state: 'recalled' }>;

function AdoptedResult({ hit }: { hit: Recalled }) {
  const { source, revision } = hit.adoption;
  return <section aria-label="Adopted decision">
    <h3>Adopted · {hit.id} · revision {hit.revision}</h3>
    <p>Read-only snapshot revision {revision} from {source.environmentId} / {source.projectId}.</p>
    <p style={{ whiteSpace: 'pre-wrap' }}>{hit.content}</p>
    <p>Cited messages checked against this thread at evidence revision {hit.evidenceRevision}.</p>
    <ul>{hit.sources.map((ref, index) => <li key={index}>
      Thread <code>{ref.threadId}</code> · message <code>{ref.messageId}</code>
      {ref.runId && <> · run <code>{ref.runId}</code></>}
    </li>)}</ul>
  </section>;
}

async function readSaved(client: FeatureClient, scope: FeatureScope, resultKey: string, signal: AbortSignal) {
  const target = readDecisionResultKey(resultKey);
  if (!target) return null;
  const result = await client.invoke(identity, readDecisions, { ...target, limit: 1 }, { scope, signal, deadlineMs: 20000 });
  const row = result.ok && result.value.state === 'ready' ? result.value.decisions[0] : undefined;
  return row && row.path === target.path && row.revision === target.revision ? row : null;
}

export function DecisionSearchResult({ scope, resultKey, actions }: {
  scope: FeatureScope; resultKey: string; actions?: PluginPageProps['actions'];
}) {
  const client = useFeatureClient();
  const [selected, setSelected] = useState<{ client: typeof client; owner: string; hit: Hit | Recalled | null; signal: AbortSignal }>();
  const [opening, setOpening] = useState(false);
  const [notice, setNotice] = useState('');
  const { environmentId, projectId, threadId } = scope;
  const [refresh, setRefresh] = useState(0);
  const owner = JSON.stringify([environmentId, projectId, threadId, resultKey, refresh]);
  const hit = selected?.client === client && selected.owner === owner ? selected.hit : undefined;
  useEffect(() => {
    const recheck = () => setRefresh(n => n + 1);
    window.addEventListener('focus', recheck);
    return () => window.removeEventListener('focus', recheck);
  }, []);
  useLayoutEffect(() => {
    setOpening(false);
    setNotice('');
    const controller = new AbortController();
    const { signal } = controller;
    const setHit = (hit: Hit | Recalled | null) => setSelected({ client, owner, hit, signal });
    const options = { scope: { environmentId, projectId, threadId }, signal, deadlineMs: 20000 };
    async function read() {
      const adopted = /^decision:adopted:([a-f0-9]{64}):(0|[1-9]\d*)$/.exec(resultKey);
      if (adopted) {
        const index = Number(adopted[2]);
        if (!Number.isSafeInteger(index)) return null;
        const result = await client.invoke(identity, readAdoptedDecisions,
          { recall: { digest: adopted[1]!, index } }, options);
        if (!result.ok || result.value.state !== 'recalled') return null;
        const hit = result.value;
        return hit.adoption.source.projectId === projectId && hit.sources.length > 0 &&
          hit.sources.every(ref => ref.threadId === threadId) &&
          adoptedDecisionKey(hit.adoption.digest, hit.index) === resultKey ? hit : null;
      }
      return readSaved(client, options.scope, resultKey, signal);
    }
    void read().then(row => {
      if (!signal.aborted) setHit(row);
    }, () => {
      if (!signal.aborted) setHit(null);
    });
    return () => controller.abort();
  }, [client, environmentId, projectId, threadId, resultKey, owner]);

  async function openCitation(citation: Hit, signal: AbortSignal) {
    if (!actions?.openSource || opening || signal.aborted) return;
    setOpening(true);
    setNotice('');
    const current = await readSaved(client, scope, resultKey, signal).catch(() => null);
    if (signal.aborted) return;
    if (!current || current.digest !== citation.digest || current.worktree !== citation.worktree ||
        current.threadId !== citation.threadId || current.note !== citation.note) {
      setSelected({ client, owner, hit: null, signal });
      return;
    }
    const result = await openImpactSource(actions, scope, current, { path: current.path });
    if (signal.aborted) return;
    setOpening(false);
    if (result.status === 'completed') return;
    setNotice(result.status === 'refused' && result.reason === 'source-changed'
      ? 'The saved file or checkout no longer matches this citation.'
      : 'T3 could not open this citation in the selected thread.');
  }

  if (!hit) return <p role="status">{hit === null
    ? 'This decision is unavailable. Search again to see current results.'
    : 'Reading decision…'}</p>;
  if ('adoption' in hit) return <AdoptedResult hit={hit} />;
  return <section aria-label="Saved decision">
    <h3>{hit.path} · revision {hit.revision}</h3>
    <p style={{ whiteSpace: 'pre-wrap' }}>{hit.note}</p>
    <p>Source unverified. Check the file in the workspace before relying on this decision.</p>
    {actions?.openSource && selected && <button type="button" disabled={opening}
      onClick={() => void openCitation(hit, selected.signal)}>Open cited file</button>}
    {notice && <p role="status">{notice}</p>}
  </section>;
}
