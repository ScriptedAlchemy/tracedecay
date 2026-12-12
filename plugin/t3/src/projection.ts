import type { Actor, AttentionRequest, Operation, Squad } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import type { ThreadSummary } from './schema.ts';

export const threadKey = (id: string) => JSON.stringify(['thread', id]);

export function squadForProject(scope: string, threads: readonly ThreadSummary[], incomplete: boolean): Squad {
  const roster = new Map<string, Actor>();
  const delegated = new Set<string>();
  const operations = new Map<string, Operation>();
  const requests: AttentionRequest[] = [];
  const reasons = new Set<string>();
  if (incomplete) reasons.add('Only part of the project was loaded.');
  for (const thread of threads) {
    for (const reason of thread.gaps) reasons.add(reason);
    for (const actor of thread.actors) {
      const other = roster.get(actor.id);
      const isDelegate = actor.id !== threadKey(thread.threadId);
      const preferCurrent = isDelegate || !delegated.has(actor.id);
      if (isDelegate) delegated.add(actor.id);
      if (other === undefined) {
        roster.set(actor.id, actor);
        continue;
      }
      const delegate = preferCurrent ? actor : other;
      const root = preferCurrent ? other : actor;
      roster.set(actor.id, {
        ...delegate,
        status: delegate.status ?? root.status,
        startedAt: delegate.startedAt ?? root.startedAt,
        endedAt: delegate.endedAt ?? root.endedAt,
      });
    }
    for (const operation of thread.operations) operations.set(operation.id, operation);
    requests.push(...thread.requests);
  }
  for (const [id, actor] of roster) {
    if (actor.parentId !== null && !roster.has(actor.parentId)) {
      roster.set(id, { ...actor, link: 'missing_parent' });
      reasons.add('A parent is outside the loaded project.');
    }
  }
  const coverage = incomplete || reasons.size > 0 ? 'partial' : 'complete';
  return {
    scope,
    actors: [...roster.values()],
    operations: [...operations.values()],
    requests,
    coverage: {
      actors: coverage, requests: coverage, operations: 'partial', stale: false,
      reasons: [...reasons, 'Operations show current calls and recorded background tasks.'],
    },
  };
}
