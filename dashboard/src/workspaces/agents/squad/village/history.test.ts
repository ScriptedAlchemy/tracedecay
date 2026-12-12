import { expect, it } from 'vitest';
import { homeFor, neighbors, observations } from './history.ts';
import type { Actor, FileObservation } from '../model.ts';

const file = (path: string, id = path): FileObservation => ({
  id,
  path,
  kind: 'file_change',
  status: 'completed',
  at: '2026-12-10T10:00:00Z',
  checkoutId: 'tree',
});
const actor = (files: FileObservation[], id = 'a'): Actor => ({
  id,
  files,
  name: id,
  provider: 'T3',
  parentId: null,
  link: 'root',
  startedAt: null,
  endedAt: null,
  status: 'idle',
  checkout: { id: 'tree', name: 'Mill', branch: 'main' },
});
it('builds only on distinct completed paths and areas, in observation order', () => {
  const x = file('apps/web/home.tsx', 'a');
  const attempt = { ...file('plugin/t3/test.ts'), status: 'failed' };
  const checkpoint = { ...file('crates/model/lib.rs'), kind: 'checkpoint' as const };
  const history = [attempt, checkpoint, { ...file('x.rs'), checkoutId: 'other' }];
  expect(homeFor(actor(history)).stage).toBe(0);
  history.push(x, x, { ...x, id: 'b' });
  expect(observations(actor(history))).toHaveLength(4);
  expect(homeFor(actor(history))).toMatchObject({ stage: 1, style: 'glasshouse', area: 'apps/web' });
  history.push(file('apps/web/view.css'));
  expect(homeFor(actor(history)).stage).toBe(2);
  history.unshift({ ...file('apps/server/query.ts'), at: '2026-12-10T11:00:00Z' });
  expect(homeFor(actor(history))).toMatchObject({ stage: 3, style: 'glasshouse' });
});
it('shows overlap only for recorded changes in the same known checkout', () => {
  const path = 'src/lib.rs';
  const owner = actor([file(path)]);
  const peer = actor([file(path)], 'b');
  expect(
    neighbors(owner, path, [
      owner,
      peer,
      actor([{ ...file(path), checkoutId: null }], 'c'),
      actor([{ ...file(path), kind: 'checkpoint' }], 'd'),
    ]),
  ).toEqual([peer]);
});
