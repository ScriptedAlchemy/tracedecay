import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Actor, OpenPullRequests, PullRequest } from '../model.ts';
import { harborFleet, harborManifest, pierOf } from './harbor.ts';
import { harborNotice, useOpenPullRequests } from './openPullRequests.ts';
import type { Resident } from './residents.ts';
import { destinations } from './work.ts';

function pr(number: number, patch: Partial<NonNullable<PullRequest['snapshot']>> = {}): PullRequest {
  return { id: 'pr-' + number, kind: 'pr', scope: 'example/app', key: '#' + number, title: 'Change ' + number,
    snapshot: { state: 'open', draft: false, checks: null, review: null, syncedAt: '2026-12-10T00:00:00Z', ...patch } };
}
function resident(work: PullRequest[], branch = 'main'): Resident {
  const actor: Actor = { id: 'a', threadId: 'a', name: 'a', provider: 'codex', parentId: null, link: 'root', status: null,
    startedAt: null, endedAt: null, checkout: { id: 'here', name: 'app', branch }, work };
  return { actor, active: [], requests: 0, place: 0 };
}
const checkout = { id: 'here', branch: 'main' };

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('moors every listed pull request on its own pier and marks the ones without a thread', () => {
  const linked = pr(9, { linesChanged: 40, checks: 'failing' });
  const other = resident([pr(8)], 'other');
  const elsewhere = { ...other, actor: { ...other.actor, id: 'b', threadId: 'b' } };
  const open = [pr(9), pr(8), pr(3), pr(4)];
  const manifest = harborManifest([resident([linked]), elsewhere], checkout, open);
  expect(manifest.map(boat => [boat.id, !!boat.unowned])).toEqual([['pr-8', false], ['pr-9', false], ['pr-3', true], ['pr-4', true]]);
  for (const boat of manifest) expect(boat.berth).toBe(pierOf(open.find(item => item.id === boat.id)!));
  // The list knows nothing of checks, so it cannot clear a failure that the link saved.
  expect(manifest.find(boat => boat.id === 'pr-9')!.state).toBe('repair');
  // PRs 3 and 9 share a pier. The one with a thread holds it until the other is visited.
  expect(pierOf(pr(3))).toBe(pierOf(pr(9)));
  expect(harborFleet([resident([linked])], checkout, undefined, open).boats.map(boat => boat.id)).toContain('pr-9');
  expect(harborFleet([resident([linked])], checkout, 'pr-3', open).boats.map(boat => boat.id)).toContain('pr-3');
});

it('reopens a boat whose saved link is older than the list, and keeps a newer merge', () => {
  const at = (saved: PullRequest) => destinations([[resident([saved])]], [], [pr(1)]).get('pr-1')!.item;
  expect(at(pr(1, { state: 'closed', syncedAt: '2026-12-01T00:00:00Z' }))).toMatchObject({ snapshot: { state: 'open' } });
  expect(at(pr(1, { state: 'merged', syncedAt: '2026-12-11T00:00:00Z' }))).toMatchObject({ snapshot: { state: 'merged' } });
  expect(at({ ...pr(1), snapshot: null })).toMatchObject({ snapshot: { state: 'open' } });
});

it('never lets an incomplete or failed list look like closed pull requests', async () => {
  const listed = (incomplete: boolean, ...numbers: number[]): OpenPullRequests =>
    ({ state: 'listed', incomplete, pullRequests: numbers.map(number => pr(number)) });
  const read = vi.fn<(signal: AbortSignal) => Promise<OpenPullRequests>>();
  read.mockResolvedValueOnce(listed(false, 1, 2)).mockResolvedValueOnce(listed(true, 2)).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(listed(false, 2));
  const { result, rerender } = renderHook(({ scope }) => useOpenPullRequests(read, scope), { initialProps: { scope: 'one' } });
  const ids = () => result.current.pullRequests.map(item => item.id).sort();
  const next = () => act(() => vi.advanceTimersByTimeAsync(5 * 60_000));
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect([ids(), harborNotice(result.current)]).toEqual([['pr-1', 'pr-2'], undefined]);
  await next();
  expect(ids()).toEqual(['pr-1', 'pr-2']);
  expect(harborNotice(result.current)).toMatch(/Some open pull requests/);
  await next();
  expect(ids()).toEqual(['pr-1', 'pr-2']);
  expect(harborNotice(result.current)).toMatch(/last list/);
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  // Only a complete list proves that one is gone.
  expect([ids(), result.current.state]).toEqual([['pr-2'], 'complete']);
  read.mockResolvedValue({ state: 'unsupported' });
  rerender({ scope: 'two' });
  expect(ids()).toEqual([]);
  await act(() => vi.advanceTimersByTimeAsync(0));
  const reads = read.mock.calls.length;
  await next();
  expect(read.mock.calls.length).toBe(reads);
  expect(harborNotice(result.current)).toBeUndefined();
});
