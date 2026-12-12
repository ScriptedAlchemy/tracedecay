import type { Actor, AttentionRequest, Operation, Squad } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import type { ThreadSummary } from './schema.ts';

export const threadKey = (id: string) => JSON.stringify(['thread', id]);

interface Observation {
  actor: Actor;
  watermark: number;
  delegate: boolean;
  thread: string;
}

function newer(a: Observation, b: Observation) {
  if (a.watermark !== b.watermark) return a.watermark > b.watermark;
  const left = a.actor.endedAt ?? a.actor.startedAt ?? '';
  const right = b.actor.endedAt ?? b.actor.startedAt ?? '';
  if (left !== right) return left > right;
  if (a.delegate !== b.delegate) return a.delegate;
  return a.thread < b.thread;
}

export function squadForProject(scope: string, threads: readonly ThreadSummary[], incomplete: boolean): Squad {
  const profiles = new Map<string, Observation>();
  const statuses = new Map<string, Observation>();
  const threadOwners = new Map<string, Observation>();
  const operations = new Map<string, Operation>();
  const requests: AttentionRequest[] = [];
  const reasons = new Set<string>();
  if (incomplete) reasons.add('Only part of the project was loaded.');
  for (const thread of threads) {
    for (const reason of thread.gaps) reasons.add(reason);
    for (const actor of thread.actors) {
      const row = { actor, watermark: thread.watermark ?? -1, thread: thread.threadId,
        delegate: actor.id !== threadKey(thread.threadId) };
      const owner = threadOwners.get(actor.id);
      if (!row.delegate && (!owner || newer(row, owner))) threadOwners.set(actor.id, row);
      const profile = profiles.get(actor.id);
      if (!profile || (row.delegate !== profile.delegate ? row.delegate : newer(row, profile)))
        profiles.set(actor.id, row);
      const status = statuses.get(actor.id);
      if (actor.status !== null && (!status || newer(row, status))) statuses.set(actor.id, row);
    }
    for (const operation of thread.operations) operations.set(operation.id, operation);
    requests.push(...thread.requests);
  }
  const actors: Actor[] = [];
  for (const [id, { actor }] of profiles) {
    const current = statuses.get(id)?.actor ?? actor;
    const { checkout: _checkout, work: _work, ...profile } = actor;
    const { checkout, work } = threadOwners.get(id)?.actor ?? {};
    const missing = actor.parentId !== null && !profiles.has(actor.parentId);
    if (missing) reasons.add('A parent is outside the loaded project.');
    actors.push({
      ...profile, ...(checkout && { checkout }), ...(work && { work }),
      link: missing ? 'missing_parent' : actor.link,
      status: current.status, startedAt: current.startedAt, endedAt: current.endedAt,
    });
  }
  const coverage = incomplete || reasons.size > 0 ? 'partial' : 'complete';
  return {
    scope,
    actors,
    operations: [...operations.values()],
    requests,
    coverage: {
      actors: coverage, requests: coverage, operations: 'partial',
      stale: threads.some(thread => thread.watermark === undefined),
      reasons: [...reasons, 'Operations show current calls and recorded background tasks.'],
    },
  };
}
