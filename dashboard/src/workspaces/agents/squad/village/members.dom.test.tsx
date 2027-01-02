import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { ProjectTravel, RepositorySurvey } from '../model.ts';
import type { CoastalSurvey } from './CoastalWalk.tsx';
import { useThreadTravel } from './useThreadTravel.ts';

const home: RepositorySurvey = {
  checkoutId: 'home-address', branch: null, head: null, baseline: null, shallow: false, count: 1, total: 1, partial: true, observedAt: 1,
  tips: [], largest: [], changes: [], source: 'workspace',
  entries: [{ path: 'api', folder: true, repository: true, files: 0, changed: 0, extension: '', parcel: 0, checkoutId: 'api-address' }],
};
const travel = (closed?: 'not-listed'): ProjectTravel => ({ title: 'Home', picker: null, currentId: 'home', places: [
  { id: 'home', label: 'Home', group: 'g', checkoutId: 'home-address' },
  { id: 'api', label: 'api', group: 'g', within: 'home', path: 'api', checkoutId: 'api-address', ...(closed && { closed }) },
  { id: 'web', label: 'web', group: 'g', within: 'home', path: 'web', checkoutId: 'web-address' },
] });

function search(destination: string, places = travel(), value = home) {
  const read = vi.fn(), find = vi.fn(async () => 'door' as string | undefined);
  const survey = { value, nearby: { reader: { read }, adopt() {} }, refresh() {} } as unknown as CoastalSurvey;
  const hook = renderHook(() => useThreadTravel({ destination, following: undefined, thread: undefined, followDigest: undefined, people: [],
    suspended: false, standing: () => undefined, work: { readMap: read }, owner: undefined, neighbors: [], survey, value, travel: places, names: new Map(), homes: undefined,
    enter() {}, find }));
  return { ...hook, read, find };
}

it('finds a path in the checkout that owns it, not in the folder around it', async () => {
  const { result, find, read } = search('api/src/app.ts');
  await act(async () => {});
  expect(find).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'api' }), 'src/app.ts', expect.any(AbortSignal));
  expect(read).not.toHaveBeenCalled();
  expect(result.current).toMatchObject({ phase: 'walking', course: { to: 'door' } });
});

it('stops at a closed checkout and leaves another worktree’s path to its own survey', async () => {
  const closed = search('api/src/app.ts', travel('not-listed'));
  await act(async () => {});
  expect(closed.find).not.toHaveBeenCalled();
  expect(closed.result.current).toMatchObject({ phase: 'blocked', failure: 'missing' });
  const elsewhere = search('api/src/app.ts', travel(), { ...home, checkoutId: 'worktree-address' });
  await act(async () => {});
  expect(elsewhere.find).not.toHaveBeenCalled();
});
