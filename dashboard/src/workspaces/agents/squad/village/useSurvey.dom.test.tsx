import { act, renderHook } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { SupersededReadError, type Checkout, type MapQuery, type RepositorySurvey } from '../model.ts';
import { useSurvey } from './useSurvey.ts';

afterEach(() => { vi.useRealTimers(); });

const original: Checkout = { id: 'main-worktree', branch: 'main', name: 'Main' };

function map(checkout: Checkout, path: string): RepositorySurvey {
  return {
    checkoutId: checkout.id, branch: checkout.branch, head: 'head', baseline: null,
    shallow: false, count: 1, total: 1, partial: false, observedAt: 1, tips: [], changes: [],
    entries: [{ path, folder: false, files: 1, changed: 0, extension: '.ts' }], largest: [],
  };
}

it('starts a survey when the mounted board becomes visible', async () => {
  vi.useFakeTimers();
  const frame = document.body.appendChild(document.createElement('iframe'));
  const doc = frame.contentDocument!;
  const hidden = vi.spyOn(doc, 'hidden', 'get').mockReturnValue(true);
  const board = { current: doc.body };
  const read = vi.fn(async () => map(original, 'file.ts'));
  const { unmount } = renderHook(() => useSurvey(read, '', original, 'thread', board));
  try {
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(read).not.toHaveBeenCalled();
    hidden.mockReturnValue(false);
    doc.dispatchEvent(new Event('visibilitychange'));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(read).toHaveBeenCalledTimes(1);
  } finally {
    unmount();
    hidden.mockRestore();
    frame.remove();
  }
});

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

/** The survey of one checkout. Each read stays open until the test answers it. */
async function openSurvey() {
  vi.useFakeTimers();
  const replies: { resolve: (page: RepositorySurvey) => void; reject: (error: Error) => void }[] = [];
  const read = vi.fn((_query: MapQuery, _signal: AbortSignal) =>
    new Promise<RepositorySurvey>((resolve, reject) => { replies.push({ resolve, reject }); }));
  const view = renderHook(({ files }) => useSurvey(read, files, original, 'thread'), { initialProps: { files: '0' } });
  const wait = (ms = 300) => act(() => vi.advanceTimersByTimeAsync(ms));
  await wait();
  return { ...view, read, wait, change: (files: string) => view.rerender({ files }),
    answer: (index: number, path: string) => act(async () => replies[index]!.resolve(map(original, path))),
    refuse: (index: number, error: Error) => act(async () => replies[index]!.reject(error)) };
}

it('finishes a read while agents keep changing files, then reads once more', async () => {
  const { result, read, wait, change, answer } = await openSurvey();
  for (const files of ['1', '2', '3']) {
    change(files);
    await wait(1000);
  }
  expect(read).toHaveBeenCalledTimes(1);
  expect(read.mock.lastCall![1].aborted).toBe(false);
  await answer(0, 'before.ts');
  // Shown at once, but not as the current state of the checkout.
  expect(result.current.value?.entries[0]!.path).toBe('before.ts');
  expect(result.current.busy).toBe(true);
  await wait();
  expect(read).toHaveBeenCalledTimes(2);
  await answer(1, 'after.ts');
  expect(result.current).toMatchObject({ busy: false, value: { entries: [{ path: 'after.ts' }] } });
  await wait(60_000);
  expect(read).toHaveBeenCalledTimes(2);
});

it('reads again after adopting a page that was asked for before the latest file event', async () => {
  const { result, read, wait, change, answer } = await openSurvey();
  await answer(0, 'root.ts');
  const { reader } = result.current.nearby!, query = { directory: 'src', offset: 0, branches: false };
  const lookup = reader.read(query, new AbortController().signal);
  change('1');
  await wait();
  await answer(2, 'root.ts');
  expect(result.current.busy).toBe(false);
  await answer(1, 'src/old.ts');
  const page = await lookup;
  act(() => result.current.nearby!.adopt(query, page));
  expect(result.current).toMatchObject({ busy: true, value: { entries: [{ path: 'src/old.ts' }] } });
  await wait();
  expect(read).toHaveBeenCalledTimes(4);
  expect(read.mock.lastCall![0]).toEqual(query);
});

it('keeps the street when a newer read takes over, and reads again', async () => {
  const { result, read, wait, answer, refuse } = await openSurvey();
  await answer(0, 'root.ts');
  act(() => result.current.refresh());
  await wait();
  await refuse(1, new SupersededReadError('Directory read superseded.'));
  expect(result.current).toMatchObject({ error: false, value: { entries: [{ path: 'root.ts' }] } });
  await wait();
  expect(read).toHaveBeenCalledTimes(3);
  await refuse(2, new Error('refused'));
  expect(result.current).toMatchObject({ error: true, value: undefined });
});
