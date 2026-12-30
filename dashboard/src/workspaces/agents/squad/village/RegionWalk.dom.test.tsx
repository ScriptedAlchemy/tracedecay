import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { ProjectTravel, ProjectWork, RepositoryGraph, RepositorySurvey } from '../model.ts';
import { fileAddress, surveySize } from './coastalDistrict.ts';
import { useRegionWalk } from './RegionWalk.tsx';
import { forgetRegions } from './regionLand.ts';
import { surveyPages } from './surveyPage.testHelper.ts';
import { placeAt } from './worldPlan.ts';

const away = { id: 'away', label: 'Away', group: 'Projects' };
const other = { id: 'other', label: 'Other', group: 'Projects' };

function survey(paths: readonly string[], partial = false): RepositorySurvey {
  const entries = paths.map(path => ({ path, folder: false, files: 1, changed: 0, extension: '.ts' }));
  return { checkoutId: 'checkout', branch: 'main', head: 'head', baseline: null, shallow: false, count: entries.length,
    total: entries.length, partial, observedAt: 1, tips: [], largest: [], changes: [], entries };
}

function mount(read: (id: string) => Promise<RepositorySurvey>) {
  const readPlaces = vi.fn() as unknown as NonNullable<ProjectWork['readPlaces']>;
  const travel: ProjectTravel = {
    title: 'Projects', picker: null, places: [away, other], readRegion: id => read(id), regionPlaces: () => readPlaces,
  };
  const { result } = renderHook(() => useRegionWalk('scope', travel));
  const doors = (id: string) => result.current.sites.flatMap(site =>
    site.region?.project.id === id ? [site.region.entry.path] : []);
  const readers = (id: string) => [...result.current.directories.values()].filter(door =>
    door.site.region?.project.id === id && door.read === readPlaces).length;
  return { result, doors, readers, enter: (place = away) => act(() => result.current.enter(place)) };
}

it('withdraws a visited project’s doors and readers when its survey becomes empty', async () => {
  let paths = ['a.ts', 'b.ts'];
  const { result, doors, readers, enter } = mount(async id => survey(id === away.id ? paths : ['kept.ts']));
  await enter(other);
  await enter();
  expect(doors(away.id)).toEqual(['a.ts', 'b.ts']);
  expect(readers(away.id)).toBe(2);

  paths = [];
  await enter();
  expect(doors(away.id)).toEqual([]);
  expect(readers(away.id)).toBe(0);
  expect(result.current.course).toBeUndefined();
  expect(result.current.notice).toBe('Directory changed. Re-enter the project to refresh its streets.');
  expect(doors(other.id)).toEqual(['kept.ts']);
  expect(readers(other.id)).toBe(1);

  await enter();
  expect(doors(away.id)).toEqual([]);
  expect(result.current.notice).toBe('No surveyed doors here.');
});

it('withdraws a visited project after a failed re-read and restores it from the next survey', async () => {
  let refuse = false;
  const { result, doors, readers, enter } = mount(async id => {
    if (refuse && id === away.id) throw new Error('refused');
    return survey(id === away.id ? ['a.ts'] : ['kept.ts']);
  });
  await enter(other);
  await enter();
  refuse = true;
  await enter();
  expect(doors(away.id)).toEqual([]);
  expect(readers(away.id)).toBe(0);
  expect(result.current.course).toBeUndefined();
  expect(result.current.notice).toBe('Project streets unavailable. Try again.');
  expect(doors(other.id)).toEqual(['kept.ts']);

  refuse = false;
  await enter();
  expect(doors(away.id)).toEqual(['a.ts']);
  expect(readers(away.id)).toBe(1);
  expect(result.current.course?.to).toBe(result.current.sites.find(site => site.region?.project.id === away.id)?.key);
});

it('does not report a partial survey without doors as measured empty', async () => {
  const { result, doors, enter } = mount(async () => survey([], true));
  await enter();
  expect(doors(away.id)).toEqual([]);
  expect(result.current.notice).toBe('No surveyed doors in this partial survey.');
});

it('retires graph reads for a replaced page and the rest of a withdrawn checkout', async () => {
  let refused = false;
  const readRegion = vi.fn<NonNullable<ProjectTravel['readRegion']>>(async (id, { directory }) => {
    if (refused) throw new Error('No longer permitted');
    return survey([directory ? 'src/child.ts' : id + '.ts']);
  });
  const readRegionGraph = vi.fn<NonNullable<ProjectTravel['readRegionGraph']>>((_id, _query, signal) =>
    new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })));
  const travel = { title: 'Projects', picker: null, places: [away, other], readRegion, readRegionGraph };
  const { result, unmount } = renderHook(() => useRegionWalk('scope', travel));
  async function visit(place = away, directory = '') {
    await act(async () => { void result.current.enter(place, directory); });
    return readRegionGraph.mock.calls.at(-1)![2];
  }
  const neighbor = await visit(other);
  const original = await visit();
  const nested = await visit(away, 'src');
  const replacement = await visit();
  expect(original.aborted).toBe(true);
  expect(nested.aborted).toBe(false);
  expect(replacement.aborted).toBe(false);
  refused = true;
  await visit();
  expect(nested.aborted).toBe(true);
  expect(replacement.aborted).toBe(true);
  expect(result.current.notice).toBe('Project streets unavailable. Try again.');
  expect(neighbor.aborted).toBe(false);
  unmount();
  expect(neighbor.aborted).toBe(true);
});

it('withdraws renamed project gates during paging and reads each visited page once', async () => {
  const total = surveySize * 2 + 1;
  const doors = Array.from({ length: total }, (_, parcel) => ({
    path: 'file-' + parcel, folder: false, parcel, extension: '.ts', files: 1, changed: 0,
  }));
  let directoryRevision = 'a'.repeat(64);
  const readRegion = vi.fn<NonNullable<ProjectTravel['readRegion']>>(async (_id, { directory, offset }) => ({
    checkoutId: 'checkout', branch: 'main', head: 'head', baseline: null, shallow: false,
    count: total, total: directory ? 1 : total, partial: false, observedAt: 1,
    tips: [], largest: [], changes: [], directoryRevision: directory ? 'b'.repeat(64) : directoryRevision,
    entries: directory ? [{ ...doors[0]!, path: directory + '/child', parcel: total }]
      : doors.slice(offset, offset + surveySize),
  }));
  const travel = { title: 'Projects', picker: null, places: [away], readRegion };
  const { result } = renderHook(() => useRegionWalk('scope', travel));
  const enter = (offset = 0, directory = '') => act(() => result.current.enter(away, directory, offset));
  const destination = () => result.current.directories.get(result.current.course!.to)?.site.region?.entry.path;
  const reads = () => readRegion.mock.calls.map(([, { directory, offset }]) => [directory, offset]);

  await enter();
  const oldDoor = result.current.course!.to;
  expect(destination()).toBe('file-0');
  await enter(0, 'file-0');
  expect(destination()).toBe('file-0/child');
  await enter(surveySize);
  expect(destination()).toBe('file-' + surveySize);
  expect(reads()).toEqual([['', 0], ['file-0', 0], ['', surveySize]]);

  doors[0] = { ...doors[0]!, path: 'file-0-renamed' };
  directoryRevision = 'c'.repeat(64);
  await enter(surveySize * 2);
  expect(result.current.directories.has(oldDoor)).toBe(false);
  expect(result.current.sites).toHaveLength(0);
  expect(result.current.course).toBeUndefined();

  expect(reads()).toEqual([['', 0], ['file-0', 0], ['', surveySize], ['', surveySize * 2]]);

  readRegion.mockClear();
  await enter();
  expect(destination()).toBe('file-0-renamed');
  await enter(surveySize);
  await enter(surveySize * 2);
  expect(destination()).toBe('file-' + surveySize * 2);
  expect(result.current.sites).toHaveLength(total);
  expect(reads()).toEqual([['', 0], ['', surveySize], ['', surveySize * 2]]);
});

it('keeps visited doors and the current destination across registry reorder, growth and removal', async () => {
  const home = { id: 'home', label: 'Home', group: 'Projects', generation: 'home-1' };
  const visited = { ...away, generation: 'away-1' };
  const places = [home, visited];
  const readRegion: NonNullable<ProjectTravel['readRegion']> = async (_id, { directory }) =>
    survey([directory ? 'src/next.ts' : 'first.ts']);
  const { result, rerender } = renderHook(({ places }) => useRegionWalk('scope', {
    title: 'Projects', picker: null, currentId: home.id, places, readRegion,
  }), { initialProps: { places } });
  await act(() => result.current.enter(visited));
  await act(() => result.current.enter(visited, 'src'));
  const before = result.current.sites;
  const destination = result.current.course?.to;
  expect(before).toHaveLength(2);
  expect(destination).toBe(before[1]!.key);
  expect(before[1]!.lane).toBeGreaterThan(before[0]!.lane);

  rerender({ places: [visited, home] });
  expect(result.current.sites).toEqual(before);
  const neighbor = { id: 'neighbor', label: 'Neighbor', group: 'Projects', generation: 'n-1' };
  rerender({ places: [visited, neighbor, home] });
  expect(result.current.sites).toEqual(before);
  expect(result.current.course?.to).toBe(destination);

  const crowd = Array.from({ length: 6 }, (_, i) => ({ id: 'crowd-' + i, label: 'Crowd', group: 'Projects', generation: 'c' }));
  rerender({ places: [visited, neighbor, home, ...crowd] });
  for (const { id } of crowd) expect(result.current.table.gates.has(id)).toBe(true);
  expect(result.current.sites).toEqual(before);
  expect(result.current.course?.to).toBe(destination);
  const moved = result.current.sites;
  expect(moved.map(site => site.key)).toEqual(before.map(site => site.key));
  expect(new Set(moved.map(site => [site.x, site.z].join())).size).toBe(moved.length);

  rerender({ places: [home, visited] });
  expect(result.current.sites).toEqual(before);
  rerender({ places: [{ ...home, generation: 'home-2' }, visited] });
  expect(result.current.sites).toHaveLength(0);
  expect(result.current.course).toBeUndefined();
});

it.each([
  ['the guild hall', 'hall', true],
  ['a project gate', JSON.stringify(['project', 'away']), true],
  ['the gate of a withdrawn project', JSON.stringify(['project', 'gone']), false],
] as const)('a refresh of the projects settles a walk to %s', (_name, to, kept) => {
  const home = { id: 'home', label: 'Home', group: 'Projects', generation: 'home-1' };
  const visited = { ...away, generation: 'away-1' };
  const { result, rerender } = renderHook(({ places }) => useRegionWalk('scope', {
    title: 'Projects', picker: null, currentId: home.id, places, readRegion: async () => survey(['first.ts']),
  }), { initialProps: { places: [home, visited, { ...other, id: 'gone', generation: 'gone-1' }] } });
  act(() => result.current.go(to, 'square'));
  const before = result.current.course;
  expect(before).toEqual({ to, arrival: 'square' });
  rerender({ places: [{ ...home, generation: 'home-2' }, { ...visited, generation: 'away-2' }] });
  // A new object makes the walk measure its road again.
  expect(result.current.course).not.toBe(before);
  expect(result.current.course).toEqual(kept ? before : undefined);
});

it.each([['main.ts', true], ['gone.ts', false]] as const)(
  'a project that arrives before the focused page has its street settles a walk to %s', (path, kept) => {
    const active = { id: 'home', label: 'Home', group: 'Projects', generation: 'home-1' };
    const page = survey(['main.ts']);
    const home = { reader: { read: async () => page, adopt() {} }, readGraph: undefined, page, streamed: false, pending: undefined };
    const { result, rerender } = renderHook(({ places }) => useRegionWalk('scope', {
      title: 'Projects', picker: null, currentId: active.id, places, readRegion: async () => page,
    }, home), { initialProps: { places: [active] } });
    const to = fileAddress(page.checkoutId, path);
    act(() => result.current.go(to));
    expect(result.current.homeStreets).toEqual([]);
    rerender({ places: [active, { ...away, generation: 'away-1' }] });
    expect(result.current.course?.to).toBe(kept ? to : undefined);
  });

it.each(['removal', 'generation', 'scope', 'room reader', 'graph reader', 'legacy registry'] as const)(
  'retires visited doors and pending reads on %s', async change => {
    const visited = change === 'legacy registry' ? away : { ...away, generation: 'away-1' };
    const neighbor = { ...other, generation: 'other-1' };
    const readPlaces = vi.fn<NonNullable<ProjectWork['readPlaces']>>();
    const regionPlaces = () => readPlaces;
    let finishSurvey!: (page: RepositorySurvey) => void;
    let finishGraph!: (graph: RepositoryGraph) => void;
    const lateSurvey = new Promise<RepositorySurvey>(resolve => { finishSurvey = resolve; });
    const lateGraph = new Promise<RepositoryGraph>(resolve => { finishGraph = resolve; });
    const readRegion = vi.fn<NonNullable<ProjectTravel['readRegion']>>(async (id, { directory }) => directory
      ? lateSurvey : survey([id + '.ts']));
    const graph: RepositoryGraph = {
      checkoutId: 'checkout', head: 'head', generation: 'graph', observedAt: 1, state: 'partial',
      nodes: [], edges: [], coverage: { filesListed: 1, filesIndexed: 1, truncated: false, unresolved: 0, limitations: [] },
    };
    const readRegionGraph = vi.fn<NonNullable<ProjectTravel['readRegionGraph']>>(async id =>
      id === visited.id ? lateGraph : graph);
    const places = [visited, neighbor];
    const travel: ProjectTravel = { title: 'Projects', picker: null, places, readRegion, readRegionGraph, regionPlaces };
    const { result, rerender } = renderHook(({ scope, travel }: { scope: string; travel: ProjectTravel }) =>
      useRegionWalk(scope, travel), { initialProps: { scope: 'scope', travel } });
    await act(() => result.current.enter(neighbor));
    await act(async () => { void result.current.enter(visited); });
    const address = result.current.sites.find(site => site.region?.project.id === visited.id)!.key;
    expect(result.current.directories.get(address)?.read).toBe(readPlaces);
    await act(async () => { void result.current.enter(visited, 'late'); });
    const surveySignal = readRegion.mock.calls.at(-1)![2];
    const graphSignal = readRegionGraph.mock.calls.at(-1)![2];
    expect(surveySignal.aborted).toBe(false);
    expect(graphSignal.aborted).toBe(false);

    rerender({
      scope: change === 'scope' ? 'new-scope' : 'scope',
      travel: { ...travel,
        places: change === 'removal' ? [neighbor] : change === 'generation' ?
          [{ ...visited, generation: 'away-2' }, neighbor] : change === 'legacy registry' ?
          [...places, { id: 'new', label: 'New', group: 'Projects' }] : places,
        regionPlaces: change === 'room reader' ? () => vi.fn<NonNullable<ProjectWork['readPlaces']>>() : regionPlaces,
        readRegionGraph: change === 'graph reader' ? async () => graph : readRegionGraph,
      },
    });
    expect(surveySignal.aborted).toBe(true);
    expect(graphSignal.aborted).toBe(true);
    expect(result.current.directories.has(address)).toBe(false);
    await act(async () => {
      finishSurvey(survey(['late.ts']));
      finishGraph(graph);
    });
    expect([...result.current.directories.values()].map(door => door.site.region?.entry.path))
      .toEqual(change === 'scope' || change === 'room reader' || change === 'graph reader' ? [] : ['other.ts']);
    expect(result.current.course).toBeUndefined();
    expect(result.current.notice).toBe('');
  },
);

it('walks into a nested folder of one project, travels to another with the same file names and returns to the same door', async () => {
  const home = { id: 'home', label: 'Home', group: 'Projects' };
  // Both projects contain src/app/main.ts; each census gives it the same parcel.
  const page = (directory: string) => {
    const paths = directory ? ['src/app/main.ts', 'src/app/view.ts'] : ['README.md', 'src'];
    const entries = paths.map((path, i) => ({ path, folder: path === 'src', files: 1, changed: 0, extension: path === 'src' ? '' : '.ts',
      ...(path === 'src' ? { entrance: { path: 'src/app', row: 2 } } : { parcel: (directory ? 24 : 0) + i }) }));
    return { ...survey([]), entries, count: entries.length, total: entries.length,
      ...(directory && { entrance: { path: directory, row: 2 }, neighbourhood: { row: 2, begins: ['src', 'src/app'], district: '', civic: false,
        ways: [], further: 0, beside: [], files: 2, changed: 0, extension: '.ts' } }) };
  };
  const readRegion = vi.fn<NonNullable<ProjectTravel['readRegion']>>(async (id, { directory }) =>
    ({ ...page(directory), checkoutId: id + '-tree' }));
  const travel: ProjectTravel = { title: 'Projects', picker: null, currentId: home.id, places: [home, away, other], readRegion };
  const { result } = renderHook(() => useRegionWalk('scope', travel));
  await act(() => result.current.enter(away));
  await act(() => result.current.enter(away, 'src/app'));
  const door = result.current.sites.find(site => site.region?.project.id === away.id && site.region.entry.path === 'src/app/main.ts')!;
  // The visit ends at the folder's gate, which src shares because it holds no files.
  const root = result.current.sites.find(site => site.region?.project.id === away.id && site.region.entry.path === 'src/app')!;
  expect(result.current.course?.to).toBe(root.key);
  expect(root).toMatchObject({ lane: door.lane, gateway: { kind: 'gate', begins: ['src', 'src/app'] } });
  const kept = { ...door };

  await act(() => result.current.enter(other));
  await act(() => result.current.enter(other, 'src/app'));
  const twin = result.current.sites.find(site => site.region?.project.id === other.id && site.region.entry.path === 'src/app/main.ts')!;
  expect(twin.key).not.toBe(door.key);
  expect([twin.x, twin.z]).not.toEqual([door.x, door.z]);

  // Returning addresses the very same door, terrace height and lane.
  act(() => result.current.go(door.key));
  expect(result.current.course?.to).toBe(door.key);
  expect(result.current.sites.find(site => site.key === door.key)).toEqual(kept);
  // Re-reading the first project after its streets were dropped restores the same coordinates.
  await act(() => result.current.enter(away, 'src/app'));
  expect(result.current.sites.find(site => site.key === door.key)).toEqual(kept);
});

it('restores gates and claimed land on remount without restoring discarded streets or labels', async () => {
  const scope = 'cold-registry';
  const places = ['project-0', 'project-5', 'project-6', 'project-9'].map(id =>
    ({ id, label: 'Original ' + id, group: 'Projects', generation: 'one' }));
  const last = places[3]!;
  const readRegion = vi.fn<NonNullable<ProjectTravel['readRegion']>>(async () =>
    survey(['src/nested/now.ts']));
  const registry = (initialProps: typeof places, group = scope) => renderHook(entries =>
    useRegionWalk('panel', { title: 'Projects', places: entries.map(place => ({ ...place, group })), picker: null, readRegion }), { initialProps });
  const first = registry([last]);
  await act(() => first.result.current.enter(last));
  const { key, x, y, z, lane } = first.result.current.sites[0]!;
  first.rerender(places);
  const before = first.result.current.table;
  expect(new Set(before.gates.values()).size).toBe(places.length);
  first.unmount();

  const changed = [...places].reverse().map(p => ({ ...p, label: 'Renamed ' + p.id, generation: 'two' }));
  const second = registry([]);
  second.rerender(changed.slice(1));
  expect(second.result.current.directories.size).toBe(0);
  second.rerender(changed);
  expect(second.result.current.table).toEqual(before);
  expect(second.result.current.sites).toHaveLength(0);
  expect(readRegion).toHaveBeenCalledTimes(1);
  await act(() => second.result.current.enter(changed[0]!));
  expect(second.result.current.sites[0]).toMatchObject({ key, x, y, z, lane, label: 'Renamed project-9 · src/nested/now.ts' });
  expect(readRegion).toHaveBeenCalledTimes(2);
  second.unmount();

  const independent = registry(places, 'different-registry');
  expect(independent.result.current.table.land.size).toBe(0);
  independent.unmount();
});

it('keeps distinct project registries on the same panel local to their own coast', () => {
  const registry = (ids: string[], group: string) => renderHook(() => useRegionWalk('shared-panel', {
    title: 'Projects', currentId: ids[0], picker: null, places: ids.map(id => ({ id, label: id, group })),
  }));
  registry(['first', 'second', 'third'], 'one-host').unmount();
  const { result } = registry(['home', 'away'], 'another-host');
  expect([...result.current.table.gates.values()].sort()).toEqual([0, 1]);
});

it('drops plans that earlier releases saved in the browser and writes none', () => {
  const retired = ['tracedecay.bramblewick.land', 'tracedecay.bramblewick.regions'];
  const scope = 'registry-retired';
  const away = { id: 'away', label: 'Away', group: scope }, other = { id: 'other', label: 'Other', group: scope };
  localStorage.setItem(retired[0]!, JSON.stringify([[JSON.stringify([scope]), [[away.id, 7], [other.id, 9]], []]]));
  localStorage.setItem(retired[1]!, 'unreadable');
  localStorage.setItem('unrelated', 'kept');
  const writes = vi.spyOn(Storage.prototype, 'setItem');
  try {
    const { result, rerender } = renderHook(places =>
      useRegionWalk(scope, { title: 'Projects', places, picker: null }), { initialProps: [away, other] });
    expect([...result.current.table.gates.values()].sort()).toEqual([0, 1]);
    expect(retired.map(key => localStorage.getItem(key))).toEqual([null, null]);
    expect(localStorage.getItem('unrelated')).toBe('kept');
    const { gates } = result.current.table;
    rerender([other, away, { ...away, id: 'another' }]);
    expect(result.current.table.gates.get(away.id)).toBe(gates.get(away.id));
    expect(writes).not.toHaveBeenCalled();
  } finally {
    writes.mockRestore();
    localStorage.removeItem('unrelated');
  }
});

it('walks into a member checkout from its entrance and finds the same path in the right one', async () => {
  const api = { id: 'api', label: 'api', group: 'Away', within: 'away', path: 'api', checkoutId: 'api-address' };
  const web = { id: 'web', label: 'web', group: 'Away', within: 'away', path: 'web', checkoutId: 'web-address' };
  const file = { path: 'app.ts', folder: false, files: 1, changed: 0, extension: '.ts', parcel: 0, ordinal: 0 };
  const readRegion = vi.fn<NonNullable<ProjectTravel['readRegion']>>(async id => id === 'away'
    ? { ...survey([]), checkoutId: 'away-address', count: 1, total: 2, entries: [{ ...file, parcel: 2 },
      { path: 'api', folder: true, repository: true, files: 0, changed: 0, extension: '', parcel: 1, checkoutId: 'api-address' }] }
    : { ...survey([]), checkoutId: id + '-address', count: 1, total: 1, entries: [file] });
  const travel: ProjectTravel = { title: 'Projects', picker: null, places: [away, api, web], readRegion };
  const { result } = renderHook(() => useRegionWalk('scope', travel));
  const owners = () => result.current.sites.flatMap(site => site.region ? [[site.region.project.id, site.region.entry.path]] : []);

  await act(() => result.current.enter(away));
  // Every old way into a folder leads to the checkout, never to an empty page of the folder around it.
  await act(() => result.current.enter(away, 'api'));
  expect(readRegion).toHaveBeenLastCalledWith('api', { directory: '', offset: 0, branches: false }, expect.anything());
  expect(result.current.course?.to).toBe(JSON.stringify(['path', 'api-address', 'app.ts']));

  let door: string | undefined;
  await act(async () => { door = await result.current.find(web, 'app.ts', new AbortController().signal); });
  expect(door).toBe(JSON.stringify(['path', 'web-address', 'app.ts']));
  expect(owners()).toEqual([['away', 'app.ts'], ['away', 'api'], ['api', 'app.ts'], ['web', 'app.ts']]);
  await act(async () => { door = await result.current.find(web, 'missing.ts', new AbortController().signal); });
  expect(door).toBeUndefined();
});

it('keeps a visit under way when other places arrive, and ends it when its own is replaced', async () => {
  const place = { ...away, generation: 'one' };
  let answer: (value: RepositorySurvey) => void = () => {};
  const readRegion = () => new Promise<RepositorySurvey>(resolve => { answer = resolve; });
  const travel = (places: ProjectTravel['places']): ProjectTravel => ({ title: 'Projects', picker: null, places: places!, readRegion });
  const { result, rerender } = renderHook(({ places }) => useRegionWalk('scope', travel(places)), { initialProps: { places: [place] } });
  const start = () => act(async () => { void result.current.enter(place); });
  await start();
  rerender({ places: [place, { ...other, generation: 'one' }] });
  await act(async () => answer(survey(['a.ts'])));
  expect(result.current.sites.map(site => site.region?.entry.path)).toEqual(['a.ts']);
  await start();
  rerender({ places: [{ ...place, generation: 'two' }] });
  await act(async () => answer(survey(['a.ts'])));
  expect(result.current.sites).toEqual([]);
});

it('reads building structure again when new projects interrupt the visit’s read', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  forgetRegions();
  const visited = { ...away, generation: 'one' };
  const { page } = surveyPages(visited.id, ['a.ts', 'b.ts']);
  const readRegion: ProjectTravel['readRegion'] = async (_id, { directory, offset }) => page(directory, offset);
  const readRegionGraph = vi.fn<NonNullable<ProjectTravel['readRegionGraph']>>(async (_id, query) => ({
    state: 'partial', generation: 'graph', observedAt: 1, checkoutId: query.checkoutId, head: query.head,
    nodes: query.paths.map(path => ({ id: path + ':run', path, kind: 'function' })), edges: [],
    coverage: { filesIndexed: 2, filesListed: 2, unresolved: 0, truncated: false, limitations: [] },
  })).mockImplementationOnce((_id, _query, signal) =>
    new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })));
  const view = renderHook(({ places }) => useRegionWalk('structure', { title: 'Projects', picker: null, places, readRegion, readRegionGraph }),
    { initialProps: { places: [visited] } });
  try {
    await act(async () => { void view.result.current.enter(visited); });
    const files = () => view.result.current.sites.filter(site => site.region?.project.id === visited.id && !site.gateway);
    const door = files()[0]!;
    expect(files()).toHaveLength(2);
    expect(readRegionGraph).toHaveBeenCalledTimes(1);
    act(() => view.result.current.approach(placeAt(door.x, door.lane), door.key));
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    expect(readRegionGraph).toHaveBeenCalledTimes(1);

    view.rerender({ places: [visited, { ...other, generation: 'one' }] });
    expect(readRegionGraph.mock.calls[0]![2].aborted).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    expect(files().map(site => site.profile?.functions)).toEqual([1, 1]);
    expect(readRegionGraph).toHaveBeenCalledTimes(2);
  } finally {
    view.unmount();
    vi.useRealTimers();
    forgetRegions();
  }
});
