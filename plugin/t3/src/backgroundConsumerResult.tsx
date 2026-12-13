import { useFeatureClient, type FeatureScope } from '@t3tools/plugin-api/feature-client';
import { useEffect, useState } from 'react';
import { readDecisionResultKey } from './backgroundConsumerSearch.ts';
import { readDecisions } from './decisionSearch.ts';
import { identity } from './schema.ts';

type Hit = Extract<typeof readDecisions.output.Type, { state: 'ready' }>['decisions'][number];

export function DecisionSearchResult({ scope, resultKey }: { scope: FeatureScope; resultKey: string }) {
  const client = useFeatureClient();
  const [selected, setSelected] = useState<{ client: typeof client; owner: string; hit: Hit | null }>();
  const { environmentId, projectId, threadId } = scope;
  const owner = JSON.stringify([environmentId, projectId, threadId, resultKey]);
  const hit = selected?.client === client && selected.owner === owner ? selected.hit : undefined;
  useEffect(() => {
    const target = readDecisionResultKey(resultKey);
    const setHit = (hit: Hit | null) => setSelected({ client, owner, hit });
    if (!target) {
      setHit(null);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    void client.invoke(identity, readDecisions, { ...target, limit: 1 }, {
      scope: { environmentId, projectId, threadId }, signal, deadlineMs: 20000,
    }).then(result => {
      if (signal.aborted) return;
      const row = result.ok && result.value.state === 'ready' ? result.value.decisions[0] : undefined;
      setHit(row && row.path === target.path && row.revision === target.revision ? row : null);
    }, () => {
      if (!signal.aborted) setHit(null);
    });
    return () => controller.abort();
  }, [client, environmentId, projectId, threadId, resultKey, owner]);

  if (!hit) return <p role="status">{hit === null
    ? 'This decision is unavailable. Search again to see current results.'
    : 'Reading decision…'}</p>;
  return <section aria-label="Saved decision">
    <h3>{hit.path} · revision {hit.revision}</h3>
    <p style={{ whiteSpace: 'pre-wrap' }}>{hit.note}</p>
    <p>Source unverified. Check the file in the workspace before relying on this decision.</p>
  </section>;
}
