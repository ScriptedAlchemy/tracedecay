import { act, render, renderHook, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { ProjectTravel, RepositoryGraph } from '../model.ts';
import { fileAddress } from './coastalDistrict.ts';
import { useRegionWalk } from './RegionWalk.tsx';
import { surveyPages } from './surveyPage.testHelper.ts';

it('shows a structure failure only on the street whose read failed', async () => {
  const first = { id: 'first', label: 'First', group: 'Structure notice', generation: 'first-1' };
  const second = { id: 'second', label: 'Second', group: 'Structure notice', generation: 'second-1' };
  const firstPage = surveyPages(first.id, ['first.ts']).page('');
  const secondPage = surveyPages(second.id, ['second.ts']).page('');
  const rejectGraph = new Map<string, (error: Error) => void>();
  const readRegionGraph = vi.fn<NonNullable<ProjectTravel['readRegionGraph']>>(id =>
    new Promise<RepositoryGraph>((_resolve, reject) => { rejectGraph.set(id, reject); }));
  const travel: ProjectTravel = { title: 'Projects', picker: null, places: [first, second],
    readRegion: async id => id === first.id ? firstPage : secondPage, readRegionGraph };
  const { result } = renderHook(() => useRegionWalk('structure-notice', travel));

  await act(async () => { void result.current.enter(first); });
  await act(async () => { void result.current.enter(second); });
  const firstDoor = fileAddress(firstPage.checkoutId, '');
  const secondDoor = fileAddress(secondPage.checkoutId, '');
  expect(result.current.course?.to).toBe(secondDoor);
  expect(readRegionGraph.mock.calls.map(([id, , signal]) => [id, signal.aborted])).toEqual([
    [first.id, false], [second.id, false],
  ]);

  const card = (door: string) => result.current.gate(result.current.directories.get(door)!.site);
  const message = 'Project structure unavailable. You can still explore.';
  await act(async () => rejectGraph.get(first.id)!(new Error('First graph unavailable')));
  const view = render(card(secondDoor));
  expect(screen.queryByRole('status')).toBeNull();

  view.rerender(card(firstDoor));
  expect(screen.getByRole('status').textContent).toBe(message);

  await act(async () => rejectGraph.get(second.id)!(new Error('Second graph unavailable')));
  view.rerender(card(secondDoor));
  expect(screen.getByRole('status').textContent).toBe(message);
});
