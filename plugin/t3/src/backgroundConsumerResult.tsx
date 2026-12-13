import { useFeatureClient, type FeatureScope } from '@t3tools/plugin-api/feature-client';
import { useEffect, useState } from 'react';
import { stableDecisionKey } from './backgroundConsumerSearch.ts';
import { readDecisions } from './decisionSearch.ts';
import { identity } from './schema.ts';

type Hit = Extract<typeof readDecisions.output.Type, { state: 'ready' }>['decisions'][number];

export function DecisionSearchResult({ scope, resultKey }: { scope: FeatureScope; resultKey: string }) {
  const client = useFeatureClient();
  const [hit, setHit] = useState<Hit | null>();
  const { environmentId, projectId, threadId } = scope;
  useEffect(() => {
    const revision = Number(/^decision:([1-9]\d*):[0-9a-f]{8}$/.exec(resultKey)?.[1]);
    if (!Number.isSafeInteger(revision)) {
      setHit(null);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    void client.invoke(identity, readDecisions, { revision, limit: 1 }, {
      scope: { environmentId, projectId, threadId }, signal, deadlineMs: 20000,
    }).then(result => {
      if (signal.aborted) return;
      const row = result.ok && result.value.state === 'ready' ? result.value.decisions[0] : undefined;
      setHit(row && stableDecisionKey(row.path, row.revision) === resultKey ? row : null);
    }, () => {
      if (!signal.aborted) setHit(null);
    });
    return () => controller.abort();
  }, [client, environmentId, projectId, threadId, resultKey]);

  if (!hit) return <p role="status">{hit === null
    ? 'This decision is unavailable. Search again to see current results.'
    : 'Reading decision…'}</p>;
  return <section aria-label="Saved decision">
    <h3>{hit.path} · revision {hit.revision}</h3>
    <p style={{ whiteSpace: 'pre-wrap' }}>{hit.note}</p>
    <p>Source unverified. Check the file in the workspace before relying on this decision.</p>
  </section>;
}
