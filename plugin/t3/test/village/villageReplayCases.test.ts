import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import type { Actor, AttentionRequest, Operation } from '../../../../dashboard/src/workspaces/agents/squad/model.ts';
import { squadForProject } from '../../src/projection.ts';
import type { ThreadSummary } from '../../src/schema.ts';

const actorId = (threadId: string) => JSON.stringify(['thread', threadId]);

function actor(threadId: string, overrides: Partial<Actor> = {}): Actor {
  return {
    id: actorId(threadId), name: threadId, provider: 'codex', parentId: null, link: 'root',
    status: 'idle', startedAt: null, endedAt: null, ...overrides,
  };
}

function request(threadId: string, requestId: string, implicatedThread = threadId): AttentionRequest {
  return {
    owner: { environmentId: 'env', projectId: 'project', threadId, requestId },
    implicated: { actorId: actorId(implicatedThread), precision: 'exact' },
    kind: 'Nested approval', reason: 'Approve nested work', response: { type: 'live' },
  };
}

function thread(threadId: string, overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    type: 'thread', threadId, revision: '1', watermark: 1, gaps: [],
    actors: [actor(threadId)], operations: [], requests: [], ...overrides,
  };
}

test('projection preserves repeated source pages for the dashboard boundary', () => {
  const lead = thread('lead', { requests: [request('lead', 'approval-1', 'grandchild')] });
  const squad = squadForProject('project', [lead, structuredClone(lead)], false);
  assert.equal(squad.requests.length, 2);
  assert.deepEqual(squad.requests[0]?.owner, {
    environmentId: 'env', projectId: 'project', threadId: 'lead', requestId: 'approval-1',
  });
  assert.equal(squad.requests[0]?.implicated?.actorId, actorId('grandchild'));
});

test('retained actors and late events remain distinguishable from removed actors', () => {
  const lead = actor('lead', { status: 'running' });
  const child = actor('child', { parentId: actorId('lead'), link: 'linked', status: 'waiting' });
  const late = thread('late', {
    actors: [actor('late', { status: 'completed', endedAt: '2026-12-13T00:00:02Z' })],
    gaps: ['A late event arrived after the initial page.'],
  });
  const first = squadForProject('project', [thread('lead', { actors: [lead, child] })], false);
  assert.equal(first.actors.length, 2);

  const refreshed = squadForProject('project', [
    thread('lead', { actors: [lead] }), late,
  ], true);
  const ids = refreshed.actors.map(item => item.id);
  assert.ok(!ids.includes(actorId('child')));
  assert.ok(ids.includes(actorId('late')));
  assert.equal(refreshed.coverage.actors, 'partial');
  assert.match(refreshed.coverage.reasons.join(' '), /late event/);
});

test('parallel operations stay attached to the same delegate and survive page reordering', () => {
  const delegate = actor('delegate', { parentId: actorId('lead'), link: 'linked', status: 'running' });
  const childPage = thread('delegate', { actors: [delegate] });
  const operations: Operation[] = [
    { id: 'op-1', actorId: actorId('delegate'), kind: 'command', label: 'Search callers', status: 'running' },
    { id: 'op-2', actorId: actorId('delegate'), kind: 'test', label: 'Run regressions', status: 'running' },
  ];
  const lead = thread('lead', { operations });
  for (const pages of [[lead, childPage], [childPage, lead]]) {
    const squad = squadForProject('project', pages, false);
    assert.deepEqual(squad.operations.map(op => op.id).sort(), ['op-1', 'op-2']);
    assert.equal(squad.operations.filter(op => op.actorId === actorId('delegate')).length, 2);
  }
});

test('rejected edits and failed tests remain observed evidence without becoming requests', () => {
  const rejectedEdit: NonNullable<Actor['files']>[number] = {
    id: 'edit-rejected', kind: 'file_change', path: 'src/rejected.ts', status: 'failed',
    at: '2026-12-13T00:00:01Z', checkoutId: 'checkout-1', action: 'update',
  };
  const failedTest: NonNullable<Actor['tools']>[number] = {
    id: 'test-failed', at: '2026-12-13T00:00:02Z', kind: 'test', status: 'failed',
    checkoutId: 'checkout-1', exitCode: 1,
  };
  const lead = thread('lead', {
    actors: [actor('lead', { checkout: { id: 'checkout-1', name: 'One', branch: 'main' }, files: [rejectedEdit], tools: [failedTest] })],
  });
  const squad = squadForProject('project', [lead], false);
  const root = squad.actors[0];
  assert.equal(root?.files?.[0]?.status, 'failed');
  assert.equal(root?.tools?.[0]?.status, 'failed');
  assert.equal(root?.tools?.[0]?.exitCode, 1);
  assert.deepEqual(squad.requests, []);
});
