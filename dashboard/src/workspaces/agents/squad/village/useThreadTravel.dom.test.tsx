import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { MapQuery, RepositorySurvey } from '../model.ts';
import { useSurvey } from './useSurvey.ts';
import { useThreadTravel } from './useThreadTravel.ts';

const path = 'lib/main.ts';

function page(located: boolean, head = 'head'): RepositorySurvey {
  const entries = located ? [{ path, ordinal: 0, folder: false, files: 1, changed: 0, extension: '.ts' }] : [];
  return { checkoutId: 'project', branch: 'main', head, baseline: null, shallow: false, observedAt: Date.now(),
    count: entries.length, total: entries.length, partial: false, tips: [], changes: [], entries, largest: [] };
}

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

function travel(read: NonNullable<Parameters<typeof useSurvey>[0]>, enter: (page: RepositorySurvey) => void) {
  return renderHook(({ files }: { files: string }) => {
    const survey = useSurvey(read, files);
    return useThreadTravel({
      destination: path, following: undefined, thread: undefined, followDigest: undefined, people: [], suspended: false,
      standing: () => undefined, work: undefined, owner: undefined, neighbors: [], survey, value: survey.value, travel: undefined,
      names: new Map(), homes: undefined, find: async () => undefined,
      enter: (page, query) => {
        enter(page);
        survey.nearby?.adopt(query, page);
      },
    });
  }, { initialProps: { files: 'initial' } });
}

afterEach(() => vi.useRealTimers());

it('finishes a retry while file events keep refreshing the same checkout', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  let surveys = 0;
  const attempts: AbortSignal[] = [];
  const read = async ({ locate }: MapQuery, signal: AbortSignal) => {
    if (!locate) {
      await wait(20);
      surveys++;
      return page(false);
    }
    const first = !attempts.length || attempts.at(-1)?.aborted;
    attempts.push(signal);
    await wait(100);
    if (first) throw new Error('Temporary lookup failure');
    return page(true);
  };
  const enter = vi.fn();
  const { result, rerender } = travel(read, enter);
  for (let event = 0; event < 6; event++) {
    await tick(310);
    rerender({ files: String(event) });
    await tick(10);
    if (enter.mock.calls.length) break;
  }
  expect(enter).toHaveBeenCalledTimes(1);
  expect(surveys).toBeGreaterThanOrEqual(2);
  expect(attempts).toHaveLength(2);
  expect(result.current?.phase).toBe('walking');
});

it('discards a pending file lookup when a refreshed survey advances HEAD', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  let head = 'old';
  const attempts: AbortSignal[] = [];
  const read = async ({ locate }: MapQuery, signal: AbortSignal) => {
    if (!locate) return page(false, head);
    attempts.push(signal);
    if (head === 'new') return page(true, 'new');
    await wait(500);
    return page(true, 'old');
  };
  const enter = vi.fn();
  const { rerender } = travel(read, enter);
  await tick(300);
  head = 'new';
  rerender({ files: 'edited' });
  await tick(300);
  await tick(200);
  expect(attempts).toHaveLength(2);
  expect(attempts[0]?.aborted).toBe(true);
  expect(enter).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ head: 'new' }));
});
