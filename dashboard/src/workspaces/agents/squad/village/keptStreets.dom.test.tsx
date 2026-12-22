import { act, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { districtPlan } from '../../../../../scripts/bramblewick-index/districts.mjs';
import type { ProjectTravel, RepositorySurvey } from '../model.ts';
import { gateAddress } from './coastalDistrict.ts';
import { landNeeded } from './neighborhood.ts';
import { forgetRegions } from './regionLand.ts';
import { confirmWithin, useRegionWalk, type HomeStreets } from './RegionWalk.tsx';
import { placeAt } from './worldPlan.ts';

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); forgetRegions(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function repo(tree: string, files: string[], census = true): RepositorySurvey {
  const lots = districtPlan(files) as Map<string, number>;
  return { checkoutId: tree, branch: 'main', head: tree + '-head', baseline: null, shallow: false, partial: false,
    observedAt: 1, tips: [], largest: [], changes: [], count: files.length, total: files.length, directoryRevision: tree,
    entries: files.map(path => ({ path, files: 1, folder: false, changed: 0, extension: '.ts',
      ...(census && { parcel: lots.get(path)! }) })) };
}
const old = repo('old-tree', ['old.ts']), fresh = repo('new-tree', ['new.ts']);
const pages: Record<string, RepositorySurvey> = { a: repo('a-tree', ['a.ts']), b: repo('b-tree', ['b.ts']) };
const readers = Object.fromEntries(['a', 'b'].map(id => [id, { read: async () => pages[id]! }]));
const refusal = () => { throw new Error('denied', { cause: 'refused' }); };
const slow = () => { throw new Error('Git took too long'); };
const hang = () => new Promise<never>(() => {});
type Answer = () => RepositorySurvey | Promise<RepositorySurvey>;
type Stand = 'street' | 'away' | 'quay';
async function wait(ms: number) {
  for (let t = 0; t < ms; t += 250) await act(async () => { await vi.advanceTimersByTimeAsync(Math.min(250, ms - t)); });
}

/** Walk into project c from a, then let the host move the page to b. */
async function visit(stand: Stand, first = old, more: { id: string; answer: Answer }[] = []) {
  let answer: Answer = () => first;
  const reads = vi.fn();
  const readRegion: ProjectTravel['readRegion'] = async (id, query) => {
    reads(id, query);
    const other = more.find(project => project.id === id);
    return id === 'c' ? answer() : other ? other.answer() : pages[id]!;
  };
  let label = 'c';
  const view = renderHook(({ id, visit, holding }: { id: string; visit: number; holding: boolean }) => {
    const places = holding ? undefined : ['a', 'b', 'c', ...more.map(project => project.id)].map(place =>
      ({ id: place, label: place === 'c' ? label : place, group: 'g', generation: place + visit }));
    const home: HomeStreets = { reader: readers[id]!, page: holding ? undefined : pages[id]! };
    return useRegionWalk(id, places && { title: id, picker: null, places, currentId: id, readRegion }, home,
      landNeeded({ directory: '', offset: 0 }, pages[id]!, 0), holding);
  }, { initialProps: { id: 'a', visit: 1, holding: false } });
  for (const { id } of [...more, { id: 'c' }]) await act(() => view.result.current.enter({ id, label: id, group: 'g' }));
  act(() => view.result.current.finish(true));
  const site = (path: string) => view.result.current.sites.find(row => row.region?.entry.path === path);
  const door = site(first.entries[0]!.path)!;
  if (stand === 'quay') act(() => view.result.current.approach(undefined, 'hall'));
  else act(() => view.result.current.approach(placeAt(door.x, door.lane), stand === 'street' ? door.key : 'elsewhere'));
  await wait(1000);
  reads.mockClear();
  let visits = 1;
  return { view, door, site, reads,
    has: (path: string) => !!site(path),
    count: (id = 'c') => reads.mock.calls.filter(([project]) => project === id).length,
    card: () => {
      const at = view.result.current.sites.find(row => row.key === door.key);
      return at ? render(<>{view.result.current.gate(at)}</>).container.textContent! : '';
    },
    move(id: string, next: Answer, name = label) {
      answer = next;
      label = name;
      visits++;
      view.rerender({ id, visit: visits, holding: true });
      view.rerender({ id, visit: visits, holding: false });
    },
    answer(next: Answer) { answer = next; } };
}

for (const stand of ['away', 'street', 'quay'] as const) {
  it(`shows a replaced neighbour’s new street at once (standing: ${stand})`, async () => {
    const world = await visit(stand);
    world.move('b', () => fresh);
    await wait(250);
    expect([world.has('old.ts'), world.has('new.ts')]).toEqual([false, true]);
    // The walker who stood there is sent to the gate, which says why.
    expect(world.view.result.current.retreat(world.door.key)).toBe(gateAddress('c'));
    expect(world.view.result.current.notice).toBe('c has changed. Its old streets were taken away.');
  });

  it(`takes a refused neighbour’s street away at once (standing: ${stand})`, async () => {
    const world = await visit(stand);
    world.move('b', refusal);
    await wait(250);
    expect(world.has('old.ts')).toBe(false);
    expect(world.view.result.current.notice).toBe('c can no longer be read, so its streets were taken away.');
  });

  it(`keeps an unchanged street through one failed read (standing: ${stand})`, async () => {
    const world = await visit(stand);
    world.move('b', slow);
    expect(world.card()).toContain('Checking this street for changes');
    await wait(1000);
    expect(world.has('old.ts')).toBe(true);
    world.answer(() => old);
    await wait(4000);
    expect(world.site('old.ts')).toMatchObject({ x: world.door.x, z: world.door.z });
    expect(world.card()).not.toContain('Checking this street for changes');
    const settled = world.count();
    await wait(confirmWithin);
    expect(world.has('old.ts')).toBe(true);
    expect(world.count()).toBe(settled);
  });

  it.each([['fails every time', slow], ['never answers', hang]])(
    `keeps an unconfirmed street no longer than the limit when its read %s (standing: ${stand})`, async (_name, next) => {
      const world = await visit(stand);
      world.move('b', next);
      await wait(confirmWithin - 500);
      expect(world.has('old.ts')).toBe(true);
      await wait(500);
      expect(world.has('old.ts')).toBe(false);
      expect(world.view.result.current.notice).toBe('The streets of c could not be checked, so they were taken away.');
    });
}

it('does not start the limit again when the player moves on, or let another project use it up', async () => {
  const world = await visit('street', old, [{ id: 'stuck', answer: () => repo('stuck-tree', ['stuck.ts']) }]);
  world.move('b', slow);
  await wait(confirmWithin - 5000);
  world.move('a', slow);
  await wait(4500);
  expect(world.has('old.ts')).toBe(true);
  await wait(500);
  expect(world.has('old.ts')).toBe(false);
});

it('confirms each project on its own while another one hangs', async () => {
  let stuck: Answer = () => repo('stuck-tree', ['stuck.ts']);
  const world = await visit('street', old, [{ id: 'stuck', answer: () => stuck() }]);
  stuck = hang;
  world.move('b', () => fresh);
  await wait(250);
  expect([world.has('stuck.ts'), world.has('new.ts'), world.has('old.ts')]).toEqual([true, true, false]);
});

it('withdraws a kept street whose project no longer has a census', async () => {
  const world = await visit('street');
  world.move('b', () => repo('old-tree', ['old.ts'], false));
  await wait(250);
  expect(world.has('old.ts')).toBe(false);
});

it('gives a hidden page’s streets their time once it is shown', async () => {
  let hidden = false;
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  const turn = (value: boolean) => act(() => { hidden = value; document.dispatchEvent(new Event('visibilitychange')); });
  const world = await visit('street');
  turn(true);
  world.move('b', () => old);
  await wait(confirmWithin * 2);
  expect(world.count()).toBe(0);
  turn(false);
  await wait(250);
  expect(world.count()).toBe(1);
  expect(world.has('old.ts')).toBe(true);
});

it('keeps a street only for a project of the same name', async () => {
  const world = await visit('street');
  world.move('b', () => old, 'renamed');
  expect(world.has('old.ts')).toBe(false);
});

it('reads every kept street again after each move', async () => {
  const world = await visit('street');
  for (const [turn, id] of ['b', 'a', 'b'].entries()) {
    world.move(id, () => old);
    expect(world.has('old.ts')).toBe(true);
    await wait(250);
    expect(world.count()).toBe(turn + 1);
  }
});

it('drops a street without a census when the player moves', async () => {
  const world = await visit('street', repo('old-tree', ['old.ts'], false));
  expect(world.has('old.ts')).toBe(true);
  world.move('b', () => old);
  expect(world.has('old.ts')).toBe(false);
});

it('names the branch on the card, and a number only for projects that share a name', async () => {
  const world = await visit('street');
  expect(world.card()).toContain('c · old.tsmain');
  world.move('b', () => old, 'b');
  // The shared name changed with the project's own, so the street is read by a new visit.
  await act(() => world.view.result.current.enter({ id: 'c', label: 'b', group: 'g' }));
  expect(world.card()).toContain('b (2) · old.tsmain');
  expect(world.card()).not.toMatch(/old-tree/);
});
