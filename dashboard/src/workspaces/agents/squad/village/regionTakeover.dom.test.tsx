import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ProjectTravel, TravelPlace } from '../model.ts';
import { landCoast } from './landClaims.ts';
import { forgetRegions } from './regionLand.ts';
import { useRegionWalk } from './RegionWalk.tsx';
import { surveyPages } from './surveyPage.testHelper.ts';
import { placeAt } from './worldPlan.ts';

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); forgetRegions(); });
afterEach(() => { vi.useRealTimers(); });

// Another repository takes over the folder `api` inside the open project and gets land of its own.
// Surveys answer in 50 ms and land in 600 ms, so the survey is always first.
const home: TravelPlace = { id: 'home', label: 'home', group: 'host', generation: 'h' };
const api = (generation: string): TravelPlace =>
  ({ id: 'api', label: 'api', group: 'host', generation, within: 'home', path: 'api', checkoutId: 'api-' + generation });
const later = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const wait = async (ms: number) => { for (let t = 0; t < ms; t += 50) await act(async () => { await vi.advanceTimersByTimeAsync(50); }); };

for (const how of ['the land read answers', 'the land read fails for a minute']) {
  it('never draws the new repository on the land of the one it replaced when ' + how, async () => {
    const coast = landCoast();
    let tenant = 'one', refuse = false;
    const readLand: ProjectTravel['readLand'] = async (id, { more }) => {
      const record = id === 'api' ? 'api/' + tenant : id;
      await later(600);
      if (refuse && id === 'api') throw new Error('Project land unavailable');
      coast.adopt(record, coast.propose(record, 2, 0, more, id === 'api'));
      return coast.get(record)!;
    };
    const pages = { one: surveyPages('one', ['a.ts', 'b.ts']).page, two: surveyPages('two', ['x.ts', 'y.ts']).page };
    const readRegion = async () => { await later(50); return { ...pages[tenant as 'one'](''), checkoutId: 'api-' + tenant }; };
    const view = renderHook(({ places }) => useRegionWalk('scope',
      { title: 'Home', picker: null, currentId: 'home', places, readRegion, readLand } as never),
    { initialProps: { places: [home, api('one')] } });
    await wait(3000);
    await act(async () => { void view.result.current.enter(api('one')); });
    await wait(500);
    // The two repositories have different files, so only the lanes tell whether land was shared.
    const doors = () => view.result.current.sites.filter(site => site.region?.project.id === 'api' && !site.gateway)
      .map(site => site.lane);
    const site = view.result.current.sites.find(candidate => candidate.region && !candidate.gateway)!;
    act(() => view.result.current.approach(placeAt(site.x, site.lane), site.key));
    const before = doors();
    expect(before).not.toEqual([]);

    tenant = 'two';
    refuse = how !== 'the land read answers';
    view.rerender({ places: [home, api('two')] });
    const seen = new Set<string>();
    const note = () => { const now = doors(); if (now.length) seen.add(JSON.stringify(now)); };
    note();
    for (let t = 0; t < (refuse ? 60_000 : 3000); t += 50) { await wait(50); note(); }
    // Doors of a retained survey never move, so before its land is read the newcomer has none, then one place.
    expect([...seen]).not.toContain(JSON.stringify(before));
    refuse = false;
    for (let t = 0; t < 13_000; t += 50) { await wait(50); note(); }
    expect([...seen]).toHaveLength(1);
    expect([...seen]).not.toContain(JSON.stringify(before));
  });
}
