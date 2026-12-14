import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState, type SetStateAction } from 'react';
import { expect, it, vi } from 'vitest';
import type { GraphQuery, MapQuery, RepositoryGraph, RepositorySurvey } from '../model.ts';
import { Repository, type Plot } from './Repository.tsx';

const estate = vi.hoisted(() => vi.fn());
vi.mock('./estate.ts', () => ({ estate }));

it('enters a folder facing the closest connected road and returns to the resized parent gate', async () => {
  const step = vi.fn(() => Math.PI - 0.1);
  let length = 0.003;
  estate.mockReturnValue({
    walk: (plots: Plot[]) => plots.slice(1).map(({ key }, index) => ({
      path: key, near: 0.001, far: 0.002, length,
      position: () => ({ yaw: index === 0 ? 0 : -Math.PI + 0.1 }),
    })),
    step, overview: vi.fn(), cast: vi.fn(), focus: vi.fn(), paint: vi.fn(), close: vi.fn(),
    save: () => null, roam: () => false,
  });
  const readGraph = async ({ paths, checkoutId, head }: GraphQuery): Promise<RepositoryGraph> => ({
    checkoutId, head, generation: 'fixture-' + length, observedAt: 1, state: 'partial',
    nodes: paths.map(path => ({ id: path, path, kind: 'file' })),
    edges: paths.slice(1).map(target => ({ id: target + length, source: paths[0]!, target,
      kind: 'imports', authority: 'module_resolved' })),
    coverage: { filesListed: paths.length, filesIndexed: paths.length, unresolved: 0, truncated: false, limitations: [] },
  });
  let finishTravel: () => void;
  function FolderWalk() {
    const [query, setQuery] = useState<MapQuery>({ directory: '', branches: false, offset: 0 });
    const go = (next: SetStateAction<MapQuery>) => { finishTravel = () => setQuery(next); };
    const paths = query.directory ? ['src/a.ts', 'src/b.ts', 'src/c.ts'] : ['a.ts', 'src'];
    const value: RepositorySurvey = {
      checkoutId: 'fixture', branch: 'main', head: null, baseline: null, shallow: false, partial: false,
      entries: paths.map(path => ({ path, folder: path === 'src', files: 1, changed: 0, extension: '' })),
      total: paths.length, count: paths.length, observedAt: 1, changes: [], tips: [], largest: [],
    };
    const survey = { value, rootData: value, query, go,
      refresh: vi.fn(), reset: vi.fn(), busy: false, error: false };
    return <Repository survey={survey} people={[]} scope="walk-folders" stale={false}
      departure="fixture" visit={vi.fn()} readGraph={readGraph} />;
  }
  render(<FolderWalk />);
  const walk = await screen.findByRole('group', { name: 'Walk the repository' });
  fireEvent.keyDown(walk, { key: 'ArrowUp' });
  fireEvent.keyUp(walk, { key: 'ArrowUp' });
  fireEvent.click(screen.getByRole('button', { name: 'Enter folder' }));
  act(() => finishTravel());
  const back = await screen.findByRole('button', { name: 'Return' });
  expect(screen.getByTitle('src/c.ts')).toBeTruthy();
  expect(step).toHaveBeenLastCalledWith(expect.objectContaining({ path: 'src/c.ts', distance: 0 }),
    0, expect.objectContaining({ yaw: expect.closeTo(-0.2) }));
  length = 1;
  fireEvent.click(back);
  act(() => finishTravel());
  expect(await screen.findByRole('button', { name: 'Enter folder' })).toBeTruthy();
  expect(step).toHaveBeenLastCalledWith(expect.objectContaining({ path: 'src', distance: 1 }), 0, undefined);
});
