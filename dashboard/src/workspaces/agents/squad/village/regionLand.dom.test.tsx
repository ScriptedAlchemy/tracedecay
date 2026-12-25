import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ProjectTravel, TravelPlace } from '../model.ts';
import { landCoast, landRows } from './landClaims.ts';
import { forgetRegions, useRegionLand } from './regionLand.ts';

const project = (id: string): TravelPlace => ({ id, label: id, group: 'g', generation: id + '-1' });
const member = (id: string, within: string): TravelPlace => ({ ...project(id), within, path: id });

/** A host that settles places in the order they are asked for. */
function mount(places: readonly TravelPlace[]) {
  const coast = landCoast();
  const read = vi.fn<NonNullable<ProjectTravel['readLand']>>(async id => {
    coast.adopt(id, coast.propose(id, 10, 0, false, places.some(place => place.id === id && place.within !== undefined)));
    return coast.get(id)!;
  });
  let renders = 0;
  const view = renderHook(({ places }) => { renders++; return useRegionLand(places, 'home', read, 0); }, { initialProps: { places } });
  return { ...view, asked: () => read.mock.calls.map(([id]) => id), renders: () => renders, settle: () => act(() => vi.advanceTimersByTimeAsync(1000)) };
}

beforeEach(() => { vi.useFakeTimers(); forgetRegions(); });
afterEach(() => { vi.useRealTimers(); });

it('asks for the open project, then every other project, then the checkouts inside them', async () => {
  const { asked, settle, result } = mount([member('api', 'home'), member('web', 'home'), project('alpha'), project('home'), project('omega')]);
  await settle();
  expect(asked()).toEqual(['home', 'alpha', 'omega', 'api', 'web']);
  expect([...result.current.table.land.keys()].sort()).toEqual(['alpha', 'api', 'home', 'omega', 'web']);
});

it('asks again only for a place that is new or that another repository took over', async () => {
  const places = [project('home'), member('api', 'home'), member('web', 'home')];
  const { asked, settle, rerender } = mount(places);
  await settle();
  rerender({ places: [...places, member('new', 'home')] });
  await settle();
  expect(asked().slice(3)).toEqual(['new']);
  rerender({ places: [places[0]!, { ...places[1]!, generation: 'replaced' }, places[2]!, member('new', 'home')] });
  await settle();
  expect(asked().slice(4)).toEqual(['api']);
  rerender({ places: [{ ...places[0]!, generation: 'replaced' }, { ...places[1]!, generation: 'replaced' }, places[2]!, member('new', 'home')] });
  await settle();
  expect(asked()).toHaveLength(5);
});

it('asks for no land behind a closed entrance until it opens', async () => {
  const places = [project('home'), { ...member('private', 'home'), closed: 'not-listed' as const }];
  const { asked, settle, rerender } = mount(places);
  await settle();
  expect(asked()).toEqual(['home']);
  rerender({ places: [places[0]!, member('private', 'home')] });
  await settle();
  expect(asked()).toEqual(['home', 'private']);
});

it('publishes the land of many checkouts together', async () => {
  const { settle, renders, result } = mount([project('home'), ...Array.from({ length: 12 }, (_, i) => member('m' + i, 'home'))]);
  await settle();
  expect(result.current.table.land.size).toBe(13);
  // One for the project, one for all twelve, and the first render.
  expect(renders()).toBeLessThanOrEqual(4);
});

/** A host that keeps a settled place and adds an annex only for `more`. */
function annexHost() {
  const coast = landCoast();
  const answer = (id: string, more?: boolean) => {
    if (more || !coast.get(id)) coast.adopt(id, coast.propose(id, 10, 0, more));
    return coast.get(id)!;
  };
  const read = vi.fn<NonNullable<ProjectTravel['readLand']>>(async (id, { more }) => answer(id, more));
  const places = [project('home'), project('orchard')];
  const open = () => renderHook(({ active }) => useRegionLand(places, active, read, 0), { initialProps: { active: 'home' } });
  const rows = (view: ReturnType<typeof open>) => landRows(view.result.current.table.land.get('orchard') ?? []);
  const settle = (ms = 1000) => act(() => vi.advanceTimersByTimeAsync(ms));
  return { read, answer, open, rows, settle, annexes: () => coast.get('orchard')!.land.length - 1 };
}

it('gets an annex that was asked for while the place was still being read', async () => {
  const { read, open, rows, settle, annexes } = annexHost();
  const first = open();
  await settle();
  first.unmount();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; }), reply = read.getMockImplementation()!;
  read.mockImplementationOnce(async (...query) => { await held; return reply(...query); });
  const view = open(), before = rows(view);
  act(() => { view.result.current.claim('orchard', before + 1); });
  release();
  await settle();
  expect(rows(view)).toBeGreaterThan(before);
  expect(annexes()).toBe(1);
});

it.each(['request', 'reply'])('asks again for an annex after a lost %s and adds only one', async lost => {
  const { read, answer, open, rows, settle, annexes } = annexHost(), view = open();
  await settle();
  const before = rows(view);
  read.mockImplementationOnce(async (id, { more }) => {
    if (lost === 'reply') answer(id, more);
    throw new Error('lost');
  });
  act(() => { view.result.current.claim('orchard', before + 1); });
  await settle(11_000);
  expect(rows(view)).toBeGreaterThan(before);
  expect(annexes()).toBe(1);
});

it('still gets an annex when another project is opened before the answer', async () => {
  const { read, open, rows, settle, annexes } = annexHost(), view = open();
  await settle();
  const before = rows(view);
  read.mockImplementationOnce(() => new Promise(() => {}));
  act(() => { view.result.current.claim('orchard', before + 1); });
  view.rerender({ active: 'orchard' });
  await settle();
  expect(rows(view)).toBeGreaterThan(before);
  expect(annexes()).toBe(1);
});
