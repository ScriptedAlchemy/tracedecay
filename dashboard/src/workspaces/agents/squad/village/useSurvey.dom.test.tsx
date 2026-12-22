import { act, renderHook } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { expect, it, vi } from 'vitest';
import type { Checkout, MapQuery, RepositorySurvey } from '../model.ts';
import { useSurvey } from './useSurvey.ts';

const original: Checkout = { id: 'main-worktree', branch: 'main', name: 'Main' };

function map(checkout: Checkout, path: string): RepositorySurvey {
  return {
    checkoutId: checkout.id, branch: checkout.branch, head: 'head', baseline: null,
    shallow: false, count: 1, total: 1, partial: false, observedAt: 1, tips: [], changes: [],
    entries: [{ path, folder: false, files: 1, changed: 0, extension: '.ts' }], largest: [],
  };
}

it.each([
  { change: 'checkout', checkout: { ...original, id: 'other-worktree' }, actorId: 'thread' },
  { change: 'branch', checkout: { ...original, branch: 'other-branch' }, actorId: 'thread' },
  { change: 'digest', checkout: { ...original, digest: 'new-digest' }, actorId: 'thread' },
  { change: 'actor', checkout: original, actorId: 'other-thread' },
])('reopens at the root when the $change changes with the same reader', async ({ checkout: next, actorId: nextActorId }) => {
  vi.useFakeTimers();
  try {
    const oldRoot = map(original, 'old-root.ts');
    const oldDirectory = map(original, 'old/first.ts');
    const newRoot = map(next, 'new-root.ts');
    let finishOld!: (value: RepositorySurvey) => void;
    const oldRefresh = new Promise<RepositorySurvey>(resolve => { finishOld = resolve; });
    const read = vi.fn((_query: MapQuery, _signal: AbortSignal) => Promise.resolve(newRoot))
      .mockResolvedValueOnce(oldRoot)
      .mockResolvedValueOnce(oldDirectory)
      .mockReturnValueOnce(oldRefresh);
    const committed: ReturnType<typeof useSurvey>[] = [];
    const { result, rerender } = renderHook(({ checkout, actorId }) => {
      const files = JSON.stringify([[actorId, checkout.id, checkout.branch, null, null, null]]);
      const survey = useSurvey(read, files, checkout, actorId);
      useLayoutEffect(() => { committed.push(survey); });
      return survey;
    }, { initialProps: { checkout: original, actorId: 'thread' } });
    const startRead = () => act(async () => { await vi.advanceTimersByTimeAsync(300); });
    await startRead();
    expect(result.current.projectCheckout).toMatchObject({ id: original.id, branch: original.branch });
    act(() => result.current.go({ directory: 'old', offset: 0, branches: false }));
    await startRead();
    expect(result.current.value).toBe(oldDirectory);
    act(() => result.current.refresh());
    await startRead();
    const oldSignal = read.mock.lastCall![1];
    expect(oldSignal.aborted).toBe(false);
    expect(result.current.busy).toBe(true);

    const first = committed.length;
    rerender({ checkout: next, actorId: nextActorId });
    expect(oldSignal.aborted).toBe(true);
    expect(committed[first]).toMatchObject({ value: undefined, rootData: undefined, projectCheckout: undefined, busy: false });

    await act(async () => finishOld(map(original, 'old/late.ts')));
    expect(result.current.value).toBeUndefined();
    await startRead();
    expect(read.mock.lastCall![0]).toEqual({ directory: '', offset: 0, branches: false });
    expect(result.current.value).toBe(newRoot);
    expect(result.current.rootData).toBe(newRoot);
    expect(result.current.projectCheckout).toMatchObject({ id: next.id, branch: next.branch });
  } finally {
    vi.useRealTimers();
  }
});

it('reads the first street of a resumed walk at once, and settles every later change first', async () => {
  vi.useFakeTimers();
  try {
    const read = vi.fn(async (_query: MapQuery, _signal: AbortSignal) => map(original, 'a.ts'));
    const { rerender, result } = renderHook(({ files, resumed }) => useSurvey(read, files, original, 'thread', resumed),
      { initialProps: { files: 'one', resumed: true } });
    const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    await pass(0);
    expect(read).toHaveBeenCalledTimes(1);
    expect(result.current.value?.entries[0]?.path).toBe('a.ts');
    rerender({ files: 'two', resumed: true });
    await pass(299);
    expect(read).toHaveBeenCalledTimes(1);
    await pass(1);
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
