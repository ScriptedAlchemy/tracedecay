import { useEffect, useState } from 'react';
import type { OperatorVisit } from '../model.ts';

const readableMs = 2000;
const done = (visit: OperatorVisit | undefined) => visit?.state === 'sent' || visit?.state === 'approved';

/**
 * Keeps a sent message or an approval on show long enough to read, even when
 * the host's signal ends sooner. Without evidence, or for another owner,
 * nothing is shown or kept.
 */
export function useHeldVisit(evidence: { owner: string; visit: OperatorVisit | undefined } | undefined) {
  const visit = evidence?.visit;
  const owner = evidence?.owner;
  const action = done(visit) ? visit!.state : undefined;
  const [held, hold] = useState<{ owner: string; visit: OperatorVisit }>();
  useEffect(() => {
    if (evidence && action) hold({ owner: evidence.owner, visit: evidence.visit! });
    else hold(last => last?.owner === owner ? last : undefined);
  }, [owner, action]);
  useEffect(() => {
    if (!held) return;
    const timer = setTimeout(() => hold(undefined), readableMs);
    return () => clearTimeout(timer);
  }, [held]);
  return action ? visit : held && held.owner === owner ? held.visit : visit;
}
