import { threadKey } from '../src/projection.ts';

/** A synthetic squad. Name a checkout and its files to put the residents on real streets. */
export function population(size, { environmentId = 'env', projectId = 'project', checkout, paths } = {}) {
  const threadId = 'scale';
  const scope = { environmentId, projectId, threadId: size > 1 ? 'viewer' : threadId };
  const root = threadKey(threadId);
  const teamSize = 6;
  const actors = [];
  const operations = [];
  for (let i = 0; i < size; i++) {
    const lead = i - (i % teamSize);
    const node = String(i);
    const id = i === 0 ? root : i === 1 ? threadKey('viewer') : JSON.stringify(['node', threadId, node]);
    const parentId = i === 0 ? null : i === lead ? root : actors[lead].id;
    const name = 'Resident ' + (i + 1);
    const status = i === 0 || lead + teamSize >= size ? 'running' : 'completed';
    const actor = {
      id, name, provider: 'codex', parentId, link: parentId ? 'linked' : 'root',
      status, startedAt: null, endedAt: null, ...(checkout && { checkout }),
    };
    if (i === lead) {
      actor.files = [{
        id: 'edit-' + i, kind: 'file_change', path: paths?.[i % paths.length] ?? 'packages/team-' + i + '/index.ts',
        status: 'completed', at: '2026-12-12T00:00:00Z', checkoutId: checkout?.id ?? null,
      }];
    }
    actors.push(actor);
    if (parentId && status === 'running') {
      operations.push({ id: JSON.stringify([threadId, 'delegate', node]), actorId: parentId,
        kind: 'subagent', label: name, status });
    }
  }
  const threads = [{
    type: 'thread', threadId, revision: 'initial', watermark: 1,
    actors, operations, requests: [], gaps: [],
  }];
  const request = {
    owner: { ...scope, threadId, requestId: 'proposal-' + size },
    implicated: { actorId: actors.at(-1).id, precision: 'ancestor' },
    kind: 'command', reason: 'Check the proposal', response: { type: 'live' },
  };
  if (size > 1) {
    const other = { ...request, owner: { ...scope, requestId: 'existing' },
      implicated: { actorId: actors[1].id, precision: 'ancestor' }, reason: 'Existing request' };
    threads.unshift({ ...threads[0], threadId: 'viewer', actors: [actors[1]], operations: [], requests: [other] });
  }
  return { scope, threads, request };
}
