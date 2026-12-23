import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ProjectTravel, TravelPlace } from '../model.ts';
import { landCoast } from './landClaims.ts';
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
