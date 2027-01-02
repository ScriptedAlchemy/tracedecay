import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { districtPlan, parcelLand } from '../../../../../scripts/bramblewick-index/districts.ts';
import type { MapQuery, ProjectTravel, TravelPlace, RepositorySurvey } from '../model.ts';
import { districtPlaces, districtRoute, surveySize, withoutGlimpses, type DistrictSite } from './coastalDistrict.ts';
import { surveyPages } from './surveyPage.testHelper.ts';
import { awaitedRows, landNeeded, pageBudget, reach, rowsNear, streetIndex, pageRows } from './neighborhood.ts';
import { useRegionWalk, type HomeStreets } from './RegionWalk.tsx';
import { streetDoors, walkCourse } from './threadTravel.ts';
import { forgetRegions } from './regionLand.ts';
import { landTable } from './landTable.testHelper.ts';
import { bandLanes, placeAt, terracePlace } from './worldPlan.ts';

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); forgetRegions(); });
afterEach(() => { vi.useRealTimers(); });

/** A checkout read page by page in the order the engine lists it, with its real census lots. */
function checkout(id: string, paths: readonly string[]) {
  const { page } = surveyPages(id, paths);
  const read = vi.fn(async ({ directory, offset }: MapQuery, _signal?: AbortSignal) => page(directory, offset));
  return { read, paths };
}

const group = 'host';
const harbor = checkout('harbor', [
  ...Array.from({ length: 15 }, (_, i) => 'boat-' + String(i).padStart(2, '0') + '.ts'),
  'dock/pier.ts', 'dock/inner/lamp.ts',
]);
const orchard = checkout('orchard', ['README.md', 'src/app/main.ts', 'src/app/routes.ts', 'src/index.ts',
  // A chain and a folder of folders, none of which holds a file itself.
  'lib/main/java/com/example/App.java', 'lib/main/java/com/example/util/Text.java', 'tools/one/run.ts', 'tools/two/run.ts']);
const worlds = new Map([['harbor', harbor], ['orchard', orchard]]);

async function settle() {
  for (let i = 0; i < 40; i++) await act(async () => { await vi.advanceTimersByTimeAsync(130); });
}

/** Drives the real region hook with the doors and road math that the movement keys use. */
async function world(checkouts: ReadonlyMap<string, ReturnType<typeof checkout>>, currentId: string) {
  const places: TravelPlace[] = [...checkouts.keys()].map(id => ({ id, label: id, group, generation: id }));
  const readRegion: ProjectTravel['readRegion'] = (id, query, signal) => checkouts.get(id)!.read(query, signal);
  const roots = new Map(await Promise.all([...checkouts].map(async ([id, { read }]) =>
    [id, await read({ directory: '', offset: 0, branches: false })] as const)));
  const readers = new Map([...checkouts].map(([id, { read }]) => [id, { read }]));
  const view = renderHook(({ active }) => {
    const home: HomeStreets = { reader: readers.get(active)!, page: roots.get(active), streamed: true };
    return useRegionWalk('panel-' + active, { title: active, picker: null, places, currentId: active, readRegion }, home,
      landNeeded({ directory: '', offset: 0 }, roots.get(active)!, 0));
  }, { initialProps: { active: currentId } });
  let active = currentId;
  const sites = () => {
    return withoutGlimpses(districtPlaces(places, roots.get(active), 0, [], view.result.current.table, active).concat(view.result.current.sites));
  };
  const adopt = () => act(() => view.result.current.adopt({ directory: '', offset: 0 }, roots.get(active)!));
  adopt();
  async function stand(key: string) {
    act(() => view.result.current.approach(placeOf(sites().find(site => site.key === key)!), key));
    await settle();
  }
  return { view, sites, stand,
    activate(id: string) { active = id; view.rerender({ active: id }); adopt(); } };
}
const place = ({ x, y, z, lane, side }: DistrictSite) => ({ x, y, z, lane, side });
const placeOf = (site: Pick<DistrictSite, 'x' | 'lane'>) => placeAt(site.x, site.lane);
const pathOf = (site: DistrictSite) => site.entry?.path ?? site.region?.entry.path;

it('leads from the first file of one project through every door of both, each time to the next door', async () => {
  const { sites, stand } = await world(worlds, 'harbor');
  const seen = new Map<string, ReturnType<typeof place>>();
  const walked: string[] = [], paths = new Set<string>();
  const doors = streetDoors(sites().map(districtRoute));
  let here = [...doors].find(([, pair]) => !pair.previous)![0];
  for (let steps = 0; steps < 60; steps++) {
    await stand(here);
    for (const site of sites()) {
      // A door met before must still answer to the same coordinates.
      if (seen.has(site.key)) expect(place(site), site.key).toEqual(seen.get(site.key));
      seen.set(site.key, place(site));
      const path = pathOf(site);
      if (site.key === here && path) paths.add(path);
    }
    walked.push(here);
    const roads = sites().map(districtRoute);
    const next = streetDoors(roads).get(here)!.next;
    if (!next) break;
    const from = roads.find(road => road.path === here)!;
    const trip = walkCourse({ path: here, distance: from.length, side: 0, facing: 1 }, roads, { to: next })!;
    let at = from.position({ path: here, distance: from.length, side: 0, facing: 1 }).at;
    for (let ms = 0; ; ms += 10) {
      const step = trip(ms);
      const to = roads.find(road => road.path === step.pose.path)!.position(step.pose).at;
      if (!step.express) expect(to.distanceTo(at)).toBeLessThan(.4);
      at = to;
      if (step.done) break;
    }
    here = next;
  }
  for (const { paths: files } of worlds.values()) for (const file of files) expect(paths.has(file), file).toBe(true);
  expect(new Set(walked).size).toBe(walked.length);
  // Every gate on the way opens onto files. None of them is passed twice or leads to an empty street.
  const gates = walked.filter(key => sites().find(site => site.key === key)?.gateway);
  expect(gates.map(key => pathOf(sites().find(site => site.key === key)!)).sort()).toEqual(
    expect.arrayContaining(['lib/main/java/com/example', 'lib/main/java/com/example/util', 'tools/one', 'tools/two']));
  for (const path of ['lib', 'lib/main', 'tools']) expect(paths.has(path), path).toBe(false);
});

it('keeps every key and coordinate when the active project changes', async () => {
  const { sites, stand, activate } = await world(worlds, 'harbor');
  const gate = (id: string) => sites().find(site => site.project?.id === id)!;
  await stand(gate('orchard').key);
  await stand(sites().find(site => site.region?.entry.path === 'src')!.key);
  const door = sites().find(site => site.region?.entry.path === 'src/app/main.ts')!;
  expect(door).toBeDefined();
  const gates = ['harbor', 'orchard'].map(id => place(gate(id)));
  activate('orchard');
  await stand(sites().find(site => site.entry?.path === 'src')!.key);
  const after = sites().find(site => site.key === door.key)!;
  expect(after.entry?.path).toBe('src/app/main.ts');
  expect(place(after)).toEqual(place(door));
  expect(['harbor', 'orchard'].map(id => place(gate(id)))).toEqual(gates);
  expect(new Set(sites().map(site => site.key)).size).toBe(sites().length);
});

it('knows which lanes beside a page are streets before their own pages load', async () => {
  const { read } = checkout('ridge', Array.from({ length: 60 }, (_, i) => `ridge/file-${String(i).padStart(2, '0')}.ts`));
  const awaited = async (offset: number) => {
    const survey = await read({ directory: 'ridge', offset, branches: false });
    const rows = pageRows(survey, offset)!;
    return { survey, low: Math.min(...rows), high: Math.max(...rows), waiting: awaitedRows(survey, offset, rows) };
  };
  const start = await awaited(0);
  const middle = await awaited(start.survey.entries.length);
  expect(start.waiting).toContain(start.high + 1);
  expect(middle.waiting).toEqual(expect.arrayContaining([middle.low - 1, middle.high + 1]));
  const end = await awaited(start.survey.total - 1);
  expect(end.waiting).toContain(end.low - 1);
  expect(end.waiting).not.toContain(end.high + 1);
});

it('streams a large project in and out within the page budget and restores the same doors', async () => {
  const large = checkout('large', Array.from({ length: 60 }, (_, i) =>
    Array.from({ length: 30 }, (_, j) => `pkg-${String(i).padStart(2, '0')}/file-${String(j).padStart(2, '0')}.ts`)).flat());
  const { view, stand, sites } = await world(new Map([['large', large]]), 'large');
  const streamed = () => view.result.current.homeStreets;
  const first = sites().find(site => site.entry?.path === 'pkg-00')!.key;
  await stand(first);
  const near = new Map(streamed().flatMap(street => street.sites).map(site => [site.key, place(site)]));
  expect(near.size).toBeGreaterThan(surveySize);
  const estate = view.result.current.table.land.get('large')!;
  expect(estate).toHaveLength(1);
  const rowOf = (path: string) => Math.floor(parcelLand((districtPlan(large.paths) as Map<string, number>).get(path)!).slot / surveySize);
  for (const row of ['pkg-09', 'pkg-31', 'pkg-59'].map(folder => rowOf(folder + '/file-00.ts'))) {
    act(() => view.result.current.approach(terracePlace(estate, row)!, first));
    await settle();
    expect(streamed().length).toBeLessThanOrEqual(pageBudget);
    for (const { rows, sites } of streamed()) {
      if (sites.some(site => site.key === first)) continue; // The road underfoot always stays.
      // A few spare rows between packages do not count towards the band.
      expect(Math.min(...[...rows!].map(r => Math.abs(r - row)))).toBeLessThanOrEqual(2 * bandLanes);
    }
    expect(streamed().some(({ rows }) => rows!.has(row)), 'row ' + row).toBe(true);
  }
  const reads = large.read.mock.calls.length;
  await settle();
  expect(large.read).toHaveBeenCalledTimes(reads); // Standing still reads nothing.
  await stand(first);
  const back = new Map(streamed().flatMap(street => street.sites).map(site => [site.key, place(site)]));
  const home = placeOf(near.get(first)!);
  const close = [...near].filter(([, at]) => placeOf(at).column === home.column && Math.abs(placeOf(at).index - home.index) < reach);
  expect(close.length).toBeGreaterThan(surveySize);
  for (const [key, at] of close) expect(back.get(key), key).toEqual(at);
});

it('stops reading at the quay and keeps loaded doors after a failed read', async () => {
  const flaky = checkout('flaky', ['a/one.ts', 'a/two.ts', 'b/three.ts']);
  const { view, sites } = await world(new Map([['harbor', harbor], ['flaky', flaky]]), 'harbor');
  expect(flaky.read).toHaveBeenCalledTimes(1); // Only this test's own root read.
  flaky.read.mockRejectedValue(new Error('refused'));
  const gate = sites().find(site => site.project?.id === 'flaky')!.key;
  const before = sites().map(site => site.key);
  act(() => view.result.current.approach(placeOf(sites().find(site => site.key === gate)!), gate));
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(view.result.current.notice).toContain('could not be read');
  for (const key of before) expect(sites().map(site => site.key)).toContain(key);
  act(() => view.result.current.approach(undefined, 'hall'));
  const reads = flaky.read.mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(flaky.read).toHaveBeenCalledTimes(reads);
});

it('counts only inhabited lanes, so spare land never hides the next project', () => {
  const table = landTable(['near', 'far'], 80);
  const inhabited = (id: string, row: number) => id === 'near' ? row === 0 : row < 3;
  const here = terracePlace(table.land.get('near')!, 0)!;
  const next = terracePlace(table.land.get('far')!, 0)!;
  expect(next.index - here.index).toBeGreaterThanOrEqual(18);
  const spans = rowsNear(here, 3, table.land, inhabited);
  expect(spans.get('near')).toEqual({ low: 0, high: 0 });
  expect(spans.get('far')).toEqual({ low: 0, high: 1 });
  expect(rowsNear(next, 3, table.land, inhabited).get('near')).toEqual({ low: 0, high: 0 });
});

it('reports a project as finished only after every named page is read', async () => {
  const index = streetIndex();
  expect(index.complete).toBe(false);
  const order: string[] = [];
  for (let address; (address = index.unread({ low: 0, high: 99 }));) {
    const page = await orchard.read({ directory: address.directory, offset: address.offset, branches: false });
    index.record(address, page, pageRows(page, address.offset)!);
    order.push(address.directory);
  }
  // Each street names the next, so they are read in the order they stand.
  expect(order).toEqual(['', 'lib/main/java/com/example', 'lib/main/java/com/example/util', 'src', 'src/app', 'tools/one', 'tools/two']);
  expect(index.complete).toBe(true);
  expect(index.settled(0)).toBe(true);
  expect(index.unread({ low: 0, high: 9 })).toBeUndefined();
});

it('never reads the entrance of another repository as a folder of this one', () => {
  const entry = { files: 0, changed: 0, extension: '', folder: true };
  const page = { count: 1, total: 2, entries: [{ ...entry, path: 'api', repository: true, parcel: 0 },
    { ...entry, path: 'src', files: 1, entrance: { path: 'src', row: 1 } }] };
  const index = streetIndex();
  index.record({ directory: '', offset: 0 }, page as unknown as RepositorySurvey, new Set([0]));
  expect(index.unread({ low: 0, high: 9 })?.directory).toBe('src');
  index.record({ directory: 'src', offset: 0 }, { ...page, entries: [], total: 0 } as unknown as RepositorySurvey, new Set([1]));
  expect(index.complete).toBe(true);
});

it('retries a failed street after its rest although the walker has stepped, and then drops the notice', async () => {
  const flaky = checkout('flaky', ['a/one.ts', 'a/two.ts', 'b/three.ts']);
  const { view, sites } = await world(new Map([['harbor', harbor], ['flaky', flaky]]), 'harbor');
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  const wait = async (ms: number) => {
    for (let passed = 0; passed < ms; passed += 100) {
      now += 100;
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    }
  };
  try {
    flaky.read.mockRejectedValueOnce(new Error('refused'));
    const gate = sites().find(site => site.project?.id === 'flaky')!;
    act(() => view.result.current.approach(placeOf(gate), gate.key));
    await wait(500);
    expect(view.result.current.notice).toContain('Retrying shortly');
    for (const door of ['departure', gate.key]) {
      act(() => view.result.current.approach(placeOf(gate), door));
      await wait(500);
    }
    await wait(10_000);
    expect(view.result.current.sites.some(site => site.region?.project.id === 'flaky')).toBe(true);
    expect(view.result.current.notice).toBe('');
  } finally {
    clock.mockRestore();
  }
});
