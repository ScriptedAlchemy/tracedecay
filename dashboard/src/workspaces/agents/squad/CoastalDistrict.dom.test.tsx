import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { cloneElement } from 'react';
import userEvent from '@testing-library/user-event';
import { useLayoutEffect, useState } from 'react';
import { Group, type WebGLRenderer } from 'three';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { SquadView } from './SquadView.tsx';
import {
  FileAccessError,
  SourceVerificationError, type Actor, type GraphQuery, type MapQuery, type ProjectTravel, type ProjectWork, type PullRequest, type RepositoryEntry,
  type RepositoryGraph, type RepositorySurvey, type Squad, type VerifiedSource,
} from './model.ts';
import { coastalHarbor } from './village/coastalHarbor.ts';
import { dispose } from './village/models.ts';
import { districtPlaces, districtRoute, type DistrictSite } from './village/coastalDistrict.ts';
import { addresses, coastalRoute } from './village/coastalRoutes.ts';
import { streetKit } from './village/streetKit.ts';
import { surveyPages } from './village/surveyPage.testHelper.ts';
import { crossing, journeys, roadPosition, type Stance } from './village/threadTravel.ts';
import type { LandClaim } from './village/landClaims.ts';
import { mountWorld, type WorldView } from './village/world.ts';
import './village/CoastalWalk.tsx';

const position = vi.hoisted(() => vi.fn());
const explore = vi.hoisted(() => vi.fn());
const build = vi.hoisted(() => vi.fn());
const close = vi.hoisted(() => vi.fn());
const mounted = vi.hoisted(() => ({ sites: [] as readonly DistrictSite[] }));
const plan = vi.hoisted(() => vi.fn());
const depart = vi.hoisted(() => vi.fn(() => true));
const clearFrame = vi.hoisted(() => vi.fn());
let project: (view: WorldView) => void;
let harborScene: { harbor: ReturnType<typeof coastalHarbor>; town: Group } | undefined;

vi.mock('./village/world.ts', () => ({
  mountWorld: vi.fn((_: HTMLCanvasElement, show: typeof project) => {
    project = show;
    return {
      update() {}, reset() {}, presence() {}, visit() {}, close() {},
      streets: () => ({ seed: 12, renderer: {}, wake() {}, release() {}, clearSoftwareFrame: clearFrame }),
      viewpoint: () => ({ x: 0, y: 0, z: 0, width: 10 }),
    };
  }),
}));
const house = vi.hoisted(() => ({
  show: vi.fn(),
  pick: vi.fn<() => string | undefined>(),
}));
vi.mock('./village/coastalScene.ts', () => ({
  *raiseCoast() {},
  coastalScene: (...args: unknown[]) => (build(), {
    updateDistrict(sites: DistrictSite[]) {
      plan(sites);
      mounted.sites = sites;
      return [...addresses.map(coastalRoute), ...sites.map(districtRoute)];
    },
    depart,
    room(view?: unknown, status?: (state: string) => void) {
      house.show(view);
      status?.('ready');
    },
    pickDefinition: house.pick,
    // Every pose reaches the screen at once.
    position(...pose: unknown[]) {
      (args[5] as () => void)();
      return position(...pose);
    },
    explore, cast() {}, signs() {}, attend() {}, relabel() {},
    moor: harborScene?.harbor.moor ?? (() => false),
    sail: harborScene?.harbor.sail,
    close,
  }),
}));

const frames = new Map<number, FrameRequestCallback>();
let frameId = 0;
beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
    frames.set(++frameId, callback);
    return frameId;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => { frames.delete(id); });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  frames.clear();
  position.mockClear();
  explore.mockReset();
  build.mockClear();
  close.mockClear();
  plan.mockClear();
  depart.mockClear();
  clearFrame.mockClear();
  vi.mocked(mountWorld).mockClear();
  if (harborScene) {
    dispose(harborScene.town);
    harborScene = undefined;
  }
  house.pick.mockReset();
  house.show.mockClear();
});

const live: Squad = {
  scope: 'example-project', actors: [], requests: [], operations: [],
  coverage: { actors: 'complete', operations: 'complete', requests: 'complete', stale: false, reasons: [] },
};

function entry(path: string, folder = false): RepositoryEntry {
  return { path, folder, files: folder ? 320 : 1, changed: 0, extension: folder ? '.md' : '.ts' };
}

function projectMap(entries: readonly RepositoryEntry[], offset = 0, scope = { checkoutId: 'project', branch: 'main' }): RepositorySurvey {
  return {
    ...scope, head: 'head', baseline: null, shallow: false, count: entries.length, total: entries.length,
    partial: false, observedAt: 1, tips: [], changes: [], entries: entries.slice(offset, offset + 12),
    largest: entries.filter(item => item.folder),
  };
}

function squad(projectWork: ProjectWork, model: Squad = live, selectedId: string | null = null) {
  return <SquadView model={model} selectedId={selectedId} onSelect={vi.fn()} projectWork={projectWork} />;
}

/** The walk once its coast stands. Before that it ignores every key, press and choice. */
async function standingWalk() {
  const walk = await screen.findByRole('group', { name: 'Walk Bramblewick' });
  await waitFor(() => expect(walk.getAttribute('aria-disabled')).toBeNull());
  return walk;
}

async function openWalk() {
  fireEvent.click(await screen.findByRole('button', { name: 'Walk Bramblewick' }));
  await act(() => vi.dynamicImportSettled());
  const walk = await standingWalk();
  await waitFor(() => expect(position).toHaveBeenCalled());
  return walk;
}

// The survey arrives after the walk. Avoid formatting the whole district on each missed lookup.
function waitForFootpath(walk: HTMLElement, name: string) {
  return waitFor(() => expect(within(walk).queryByRole('option', { name }), name).not.toBeNull(), { container: walk });
}

function chooseFootpath(walk: HTMLElement, path: string, address?: string) {
  const picker = within(walk).getByRole('combobox', { name: 'Choose a road' });
  const option = within(picker).getByRole('option', { name: path }) as HTMLOptionElement;
  if (address) expect(option.value).toBe(address);
  fireEvent.change(picker, { target: { value: option.value } });
  return option.value;
}

it('shows recent changes on the chosen road without renaming the gate', async () => {
  const entries = [{ ...entry('src', true), changed: 2 }, { ...entry('price.ts'), changed: 1 }, entry('other.ts')];
  render(squad({ readMap: async () => projectMap(entries) }));
  const walk = await openWalk();
  await within(walk).findByRole('option', { name: 'price.ts' });
  chooseFootpath(walk, 'src');
  expect(within(walk).getByText(/2 files changed/)).toBeTruthy();
  chooseFootpath(walk, 'price.ts');
  expect(within(walk).getByText(/1 file changed/)).toBeTruthy();
  chooseFootpath(walk, 'other.ts');
  expect(within(walk).queryByText(/files? changed/)).toBeNull();
});

function walkTo(walk: HTMLElement, key: 'ArrowUp' | 'ArrowDown', turn = false) {
  walk.focus();
  const now = window.performance.now();
  act(() => {
    fireEvent.keyDown(walk, { key });
    for (let step = 1; step < 3000 && frames.size; step++) {
      const pending = [...frames.values()];
      frames.clear();
      pending.forEach(callback => callback(now + 80 * step));
    }
    fireEvent.keyUp(walk, { key });
  });
  expect(walk.dataset.zone).toBe(turn ? 'Approach' : key === 'ArrowUp' ? 'Gate' : 'Market square');
}

it('keeps the surveyed street, sidestep, facing and look through the map and walks to another projected gate', async () => {
  const readMap = vi.fn(async ({ directory }: MapQuery) => projectMap(directory
    ? [entry('lib/left.ts'), entry('lib/right.ts')] : [entry('lib', true)]));
  const inspectPath = vi.fn();
  const view = render(squad({ startOnFoot: true, readMap, inspectPath }));
  const walk = await standingWalk();
  const ui = within(walk);
  await ui.findByRole('option', { name: 'lib' });
  await waitFor(() => expect(position).toHaveBeenCalled());
  chooseFootpath(walk, 'lib');
  walkTo(walk, 'ArrowUp');
  fireEvent.click(ui.getByText('Enter folder'));
  await ui.findByRole('option', { name: 'lib/left.ts' });
  const left = chooseFootpath(walk, 'lib/left.ts');
  walkTo(walk, 'ArrowUp');
  for (const key of ['ArrowRight', 'ArrowDown']) {
    fireEvent.keyDown(walk, { key });
    fireEvent.keyUp(walk, { key });
  }
  fireEvent.click(ui.getByText('Overlook'));
  const [pose, , look] = position.mock.lastCall!;
  expect(pose).toMatchObject({ path: left, facing: -1 });
  expect(pose.side).not.toBe(0);
  expect(look.view).toBe('overlook');
  fireEvent.keyDown(walk, { key: 'm' });
  expect(position).toHaveBeenLastCalledWith(pose, 0, look, true);
  const resume = screen.getByRole('button', { name: 'Walk Bramblewick' });
  expect(document.activeElement).toBe(resume);
  fireEvent.keyDown(resume, { key: 'm', repeat: true });
  expect(document.activeElement).toBe(resume);
  fireEvent.keyDown(resume, { key: 'M' });
  expect(document.activeElement).toBe(walk);
  expect(position).toHaveBeenLastCalledWith(pose, 0, look, false);
  expect(ui.getByText('Overlook').getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(ui.getByRole('button', { name: 'Map overview' }));
  const right = JSON.stringify(['path', 'project', 'lib/right.ts']);
  act(() => project({ level: 'home', detailed: 0, residents: 0, tags: [{ key: 'gate:' + right, x: 200, y: 130 }] }));
  const pin = screen.getByRole('button', { name: 'Walk to lib/right.ts' });
  act(() => project({ level: 'home', detailed: 0, residents: 0, tags: [{ key: 'gate:' + right, x: 145, y: 120 }] }));
  expect(screen.getByRole('button', { name: 'Walk to lib/right.ts' })).toBe(pin);
  expect(pin.style.left).toBe('145px');
  fireEvent.click(pin);
  runFrames(3);
  expect(walk.dataset.road).toBe(right);
  expect(walk.dataset.zone).toBe('Gate');
  expect(readMap.mock.calls.map(([query]) => query.directory)).toEqual(['', 'lib']);
  expect(inspectPath).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  view.unmount();
  expect(close).toHaveBeenCalledOnce();
});

it('keeps free coordinates through Map and names the road rejoin before starting a selected trip', async () => {
  const readMap = async () => projectMap([entry('left.ts'), entry('right.ts')]);
  render(squad({ startOnFoot: true, readMap }));
  const walk = await standingWalk();
  const ui = within(walk);
  await ui.findByRole('option', { name: 'left.ts' });
  await waitFor(() => expect(position).toHaveBeenCalled());
  const left = chooseFootpath(walk, 'left.ts');
  const point = { x: 1, y: 0, z: -1, bearing: 1.23, tilt: -.2 };
  explore.mockReturnValue({ point });
  fireEvent.click(ui.getByText('Free walk'));
  const road = position.mock.lastCall![0];
  expect(road.path).toBe(left);
  fireEvent.keyDown(walk, { key: 'm' });
  expect(position).toHaveBeenLastCalledWith(road, 0, undefined, true, false, point);
  fireEvent.keyDown(screen.getByRole('button', { name: 'Walk Bramblewick' }), { key: 'm' });
  expect(position).toHaveBeenLastCalledWith(road, 0, undefined, false, false, point);
  fireEvent.keyDown(walk, { key: 'm' });
  const right = JSON.stringify(['path', 'project', 'right.ts']);
  act(() => project({ level: 'home', detailed: 0, residents: 0, tags: [{ key: 'gate:' + right, x: 200, y: 130 }] }));
  fireEvent.click(screen.getByRole('button', { name: 'Back to road, then walk to right.ts' }));
  runFrames(3);
  expect(walk.dataset.road).toBe(right);
  expect(walk.dataset.zone).toBe('Gate');
  expect(position.mock.lastCall![0].path).toBe(right);
  expect(position.mock.lastCall![5]).toBeUndefined();
});

it('discards a mapped directory when the survey reader changes and reopens at the new root', async () => {
  const first = vi.fn(async ({ directory }: MapQuery) => projectMap(directory
    ? [entry('lib/private.ts')] : [entry('lib', true)]));
  const view = render(squad({ startOnFoot: true, readMap: first }));
  const walk = await standingWalk();
  await waitForFootpath(walk, 'lib');
  chooseFootpath(walk, 'lib');
  walkTo(walk, 'ArrowUp');
  fireEvent.click(within(walk).getByText('Enter folder'));
  await waitForFootpath(walk, 'lib/private.ts');
  expect(first.mock.calls.map(([query]) => query.directory)).toEqual(['', 'lib']);
  fireEvent.keyDown(walk, { key: 'm' });
  const next = vi.fn(async (_query: MapQuery) => projectMap([entry('new.ts')], 0, { checkoutId: 'next', branch: 'other' }));
  view.rerender(squad({ startOnFoot: true, readMap: next }));
  const resumed = await openWalk();
  await waitForFootpath(resumed, 'new.ts');
  expect(within(resumed).queryByRole('option', { name: 'lib/private.ts' })).toBeNull();
  expect(next.mock.calls.map(([query]) => query.directory)).toEqual(['']);
});

it('reopens the mounted walk at the new root when the same thread changes checkout', async () => {
  const previous = { checkoutId: 'project', branch: 'main' };
  const next = { checkoutId: 'next', branch: 'other' };
  let finishRoot!: (value: RepositorySurvey) => void;
  const newRoot = new Promise<RepositorySurvey>(resolve => { finishRoot = resolve; });
  const readMap = vi.fn<NonNullable<ProjectWork['readMap']>>()
    .mockResolvedValueOnce(projectMap([entry('lib', true)], 0, previous))
    .mockResolvedValueOnce(projectMap([entry('lib/previous.ts')], 0, previous))
    .mockReturnValue(newRoot);
  const work = { startOnFoot: true, currentActorId: active.id, readMap };
  const view = render(squad(work, { ...live, actors: [active] }));
  const walk = await standingWalk();
  const ui = within(walk);
  await ui.findByRole('option', { name: 'lib' });
  chooseFootpath(walk, 'lib');
  walkTo(walk, 'ArrowUp');
  fireEvent.click(ui.getByText('Enter folder'));
  await ui.findByRole('option', { name: 'lib/previous.ts' });

  view.rerender(squad(work, { ...live, actors: [{ ...active, checkout: { ...active.checkout! } }] }));
  expect(ui.getByRole('option', { name: 'lib/previous.ts' })).toBeTruthy();

  view.rerender(squad(work, { ...live, actors: [
    { ...active, checkout: { id: next.checkoutId, branch: next.branch, name: 'Next checkout' } },
  ] }));
  expect(ui.queryByRole('option', { name: 'lib/previous.ts' })).toBeNull();
  await waitFor(() => expect(readMap.mock.calls.map(([query]) => query.directory)).toEqual(['', 'lib', '']));
  await act(async () => finishRoot(projectMap([entry('current.ts')], 0, next)));
  expect(await ui.findByRole('option', { name: 'current.ts' })).toHaveProperty(
    'value', JSON.stringify(['path', 'next', 'current.ts']));
});

it.each(['same checkout', 'different actor', 'different digest', 'withheld digest'] as const)(
  'handles a file-change refresh during a held approach with %s', async change => {
    const { checkout: original, files, ...actor } = active;
    const checkout = { ...original!, digest: 'a'.repeat(64) };
    const before = { ...actor, checkout };
    const after = {
      ...before,
      checkout: change === 'different digest' ? { ...checkout, digest: 'b'.repeat(64) }
        : change === 'withheld digest' ? original! : { ...checkout },
      ...(change === 'different actor' && { id: 'replacement', threadId: 'replacement-thread' }),
      files: [{ ...files![0]!, path: 'src/index.ts', status: 'running' as const }],
    };
    const entries = [{ ...entry('app', true), parcel: 0 }, { ...entry('src', true), parcel: 1 }];
    let page = projectMap(entries);
    const readMap = vi.fn(async ({ directory }: MapQuery, _signal: AbortSignal) => directory ? projectMap([]) : page);
    const roots = () => readMap.mock.calls.filter(([query]) => !query.directory);
    const readGraph = vi.fn(async (query: GraphQuery) => streetGraph(query));
    const viewFor = (actor: Actor) => squad({ startOnFoot: true, currentActorId: actor.id, readMap, readGraph },
      { ...live, actors: [actor] });
    const view = render(viewFor(before));
    const walk = await standingWalk();
    const ui = within(walk);
    await ui.findByRole('option', { name: 'src' });
    await waitFor(() => expect(readGraph).toHaveBeenCalledTimes(1));
    const road = chooseFootpath(walk, 'src');
    expect(document.activeElement).toBe(walk);
    fireEvent.keyDown(walk, { key: 'ArrowUp' });
    runFrames(3);
    expect(walk.dataset.zone).toBe('Approach');
    expect(walk.dataset.road).toBe(road);

    page = { ...projectMap(entries), observedAt: 2 };
    if (change === 'different actor') page = projectMap([entry('replacement.ts')]);
    view.rerender(viewFor(after));
    // Only another reader or checkout gives up a read. A file event in the same checkout asks once more.
    expect(readMap.mock.calls[0]![1].aborted).toBe(change !== 'same checkout');
    if (change !== 'same checkout') {
      expect(walk.dataset.zone).toBe('Market square');
      expect(walk.dataset.road).toBe('hall');
      expect(ui.queryByRole('option', { name: 'src' })).toBeNull();
    }

    await waitFor(() => expect(roots()).toHaveLength(2));
    if (change !== 'different actor') await waitFor(() => expect(readGraph).toHaveBeenCalledTimes(2));
    runFrames(250);
    expect(roots()).toHaveLength(2);
    fireEvent.keyUp(walk, { key: 'ArrowUp' });
    if (change === 'same checkout') {
      expect(readGraph.mock.calls.map(([query]) => query.paths)).toEqual([['app', 'src'], ['app', 'src']]);
      expect(walk.dataset.road).toBe(road);
      expect(walk.dataset.zone).toBe('Gate');
    } else {
      expect(walk.dataset.road).toBe('hall');
      expect(walk.dataset.zone).toBe('Market square');
    }
  },
);

it('keeps the new checkout on the coast when an aborted survey resolves late', async () => {
  let finishFirst!: (value: RepositorySurvey) => void;
  const pending = new Promise<RepositorySurvey>(resolve => { finishFirst = resolve; });
  const first = vi.fn<NonNullable<ProjectWork['readMap']>>().mockReturnValue(pending);
  const next = vi.fn<NonNullable<ProjectWork['readMap']>>().mockResolvedValue(
    projectMap([entry('current.ts')], 0, { checkoutId: 'next', branch: 'other' }));
  const view = render(squad({ startOnFoot: true, readMap: first }));
  await waitFor(() => expect(first).toHaveBeenCalledOnce());

  view.rerender(squad({ startOnFoot: true, readMap: next }));
  expect(first.mock.calls[0]![1].aborted).toBe(true);
  const walk = await standingWalk();
  await within(walk).findByRole('option', { name: 'current.ts' });

  await act(async () => finishFirst(projectMap([entry('previous.ts')])));
  const current = within(screen.getByRole('group', { name: 'Walk Bramblewick' }));
  expect(current.getByRole('option', { name: 'current.ts' })).toHaveProperty(
    'value', JSON.stringify(['path', 'next', 'current.ts']));
  expect(current.queryByRole('option', { name: 'previous.ts' })).toBeNull();
});

it('takes a project with no residents into a real folder and back, and inspects the selected file', async () => {
  const readMap = vi.fn(async ({ directory, offset }: MapQuery) => projectMap(
    directory === 'docs' ? [entry('docs/guide.ts')] : [entry('docs', true), entry('main.ts')], offset));
  const inspectPath = vi.fn();
  const view = render(squad({ readIssues: vi.fn(), readMap, inspectPath }));
  const walk = await openWalk();
  await within(walk).findByRole('option', { name: 'docs' });

  chooseFootpath(walk, 'docs');
  walkTo(walk, 'ArrowUp');
  fireEvent.click(within(walk).getByRole('button', { name: 'Enter folder' }));
  await within(walk).findByRole('option', { name: 'docs/guide.ts' });
  expect(readMap.mock.calls.map(([query]) => query.directory)).toEqual(['', 'docs']);
  chooseFootpath(walk, 'docs/guide.ts');
  walkTo(walk, 'ArrowUp');
  fireEvent.click(within(walk).getByRole('button', { name: 'Inspect file' }));
  expect(inspectPath).toHaveBeenCalledExactlyOnceWith('docs/guide.ts');
  const returned = within(walk).getByRole('button', { name: 'Inspect file' });
  returned.focus();
  fireEvent.keyDown(returned, { key: 'ArrowDown' });
  expect(document.activeElement).toBe(walk);
  fireEvent.keyUp(walk, { key: 'ArrowDown' });
  expect(within(walk).queryByRole('button', { name: 'Visit agent' })).toBeNull();

  walkTo(walk, 'ArrowDown');
  chooseFootpath(walk, 'Guild hall · docs', 'hall');
  walkTo(walk, 'ArrowUp');
  expect(within(walk).queryByRole('button', { name: 'Inspect file' })).toBeNull();
  expect(within(walk).getByRole('region', { name: 'Current directory' }).textContent).toContain('docs');
  fireEvent.click(within(walk).getByRole('button', { name: 'Parent folder' }));
  await within(walk).findByRole('option', { name: 'docs' });
  expect(within(walk).queryByRole('option', { name: 'docs/guide.ts' })).toBeNull();
  expect(readMap.mock.calls.map(([query]) => query.directory)).toEqual(['', 'docs', '']);
  view.unmount();
});

const source: VerifiedSource = {
  path: 'main.ts', generation: 'edition', digest: 'a'.repeat(64),
  source: '// entry\r\nfunction run() {\r\n  return 1;\r\n}\r\nrun();',
  symbols: [{ id: 'main.run', occurrence: 'run-in-orchard', name: 'run', kind: 'function', line: 2, endLine: 4 }],
  limitations: ['An external call is unresolved.'],
};

function indexedMap(checkoutId: string) {
  return async (): Promise<Extract<RepositorySurvey, { source: 'indexed' }>> => ({
    ...projectMap([entry(source.path), entry('lib.ts')]), checkoutId, projectId: 'project-' + checkoutId, generation: source.generation, source: 'indexed',
  });
}

it('binds indexed signs to verified source across floors and clears them on return', async () => {
  const symbols = Array.from({ length: 8 }, (_, i) => ({
    ...source.symbols[0]!, id: 'd' + i, occurrence: 'occ' + i, name: 'sameName', line: i + 1, endLine: i + 1,
  }));
  const readSource = vi.fn(async () => ({
    ...source, symbols, source: symbols.map((_, i) => 'line ' + (i + 1)).join('\n'),
  }));
  render(squad({ readMap: indexedMap('orchard'), source: 'indexed', readSource }));
  const walk = await openWalk();
  const ui = within(walk);
  await waitForFootpath(walk, source.path);
  chooseFootpath(walk, source.path);
  walkTo(walk, 'ArrowUp');
  const gate = walk.dataset.road;
  fireEvent.click(ui.getByRole('button', { name: 'Enter building' }));
  const next = await ui.findByRole('button', { name: 'Next rooms' });
  expect(house.show.mock.lastCall?.[0].definitions).toEqual(symbols.slice(0, 6));
  fireEvent.click(next);
  expect(house.show.mock.lastCall?.[0].definitions).toEqual(symbols.slice(6));
  const front = walk.querySelector('.td-file-front')!;
  house.pick.mockReturnValueOnce('d0').mockReturnValueOnce('d7');
  fireEvent.click(front);
  expect(ui.queryByText('Back')).toBeNull();
  fireEvent.click(front);
  expect(ui.getByLabelText('Source').textContent).toBe('line 8');
  expect(ui.getByText(/Operation flow unavailable/)).toBeTruthy();
  fireEvent.click(ui.getByText('Expand source'));
  expect(walk.querySelector('.td-file-front')).toBeNull();
  fireEvent.click(ui.getByText('Show building'));
  fireEvent.change(ui.getByLabelText('Go to symbol'), { target: { value: 'd0' } });
  expect(house.show.mock.lastCall?.[0].definitions).toEqual(symbols.slice(0, 6));
  expect(readSource).toHaveBeenCalledTimes(1);
  fireEvent.click(ui.getByText('Street'));
  expect(house.show.mock.lastCall?.[0]).toBeUndefined();
  expect(walk.dataset.road).toBe(gate);
  expect(walk.dataset.zone).toBe('Gate');
  expect(document.activeElement).toBe(walk);
});

it('opens verified source only on request, navigates its exact lines and returns to the same gate', async () => {
  const readSource = vi.fn<NonNullable<ProjectWork['readSource']>>(async ({ path }) =>
    path === source.path ? source : { ...source, path, symbols: [], source: '// library' });
  const readGraph = vi.fn<NonNullable<ProjectWork['readGraph']>>(async ({ checkoutId, head, generation }) => ({
    checkoutId, head, generation: generation ?? null, observedAt: 1, state: 'partial',
    nodes: [source.path, 'lib.ts'].map(path => ({ id: path, path, kind: 'file' })),
    edges: [{ id: 'ref', source: source.path, target: 'lib.ts', kind: 'imports', authority: 'module_resolved' }],
    coverage: { filesIndexed: 2, filesListed: 2, truncated: false, unresolved: 0, limitations: [] },
  }));
  const readMap = vi.fn(indexedMap('orchard'));
  const pinSymbol = vi.fn();
  render(squad({ readMap, readGraph, readSource, pinSymbol, source: 'indexed' }));
  const walk = await openWalk();
  const ui = within(walk);
  await ui.findByRole('option', { name: source.path });
  chooseFootpath(walk, source.path);
  walkTo(walk, 'ArrowUp');
  expect(readSource).not.toHaveBeenCalled();
  fireEvent.keyDown(walk, { key: 'Enter' });
  const code = await ui.findByLabelText('Source');
  const address = { projectId: 'project-orchard', checkoutId: 'orchard', head: 'head', generation: 'edition' };
  expect(readSource.mock.calls[0]![0]).toEqual({ ...address, path: source.path });
  expect(readGraph.mock.calls[0]![0]).toMatchObject(address);
  const heading = () => ui.getByRole('region', { name: 'Symbol directory' }).querySelector('header')!;
  function expectAddress(path: string) {
    const header = within(heading());
    expect(header.getByText(path)).toBeTruthy();
    expect(header.getByText(address.head).title).toBe(address.head);
  }
  expectAddress(source.path);
  expect(code.textContent).toContain('run();');
  expect(ui.getByText(source.limitations[0]!)).toBeTruthy();
  const picker = ui.getByRole('combobox', { name: 'Go to symbol' });
  fireEvent.change(picker, { target: { value: 'main.run' } });
  expect(code.textContent).toBe('function run() {\n  return 1;\n}\n');
  expectAddress(source.path);
  expect(ui.getByText('Symbol ID main.run')).toBeTruthy();
  fireEvent.click(ui.getByRole('button', { name: 'Pin to Code' }));
  expect(pinSymbol).toHaveBeenCalledExactlyOnceWith('run-in-orchard');
  expect(ui.getByText('Digest ' + source.digest)).toBeTruthy();
  fireEvent.keyDown(picker, { key: 'Escape' });
  expect(code.textContent).toContain('// entry');
  expect(ui.queryByRole('button', { name: 'Pin to Code' })).toBeNull();
  fireEvent.click(ui.getByRole('button', { name: 'Street' }));
  expect(document.activeElement).toBe(walk);
  expect(walk.dataset.zone).toBe('Gate');
  expect(ui.getByRole('status').textContent).toContain(source.path);
  expect(readGraph.mock.calls[0]![0].generation).toBe('edition');
  expect(ui.getByText(/Blue lanterns/)).toBeTruthy();
  fireEvent.click(ui.getByText('lib.ts · Code link'));
  fireEvent.click(ui.getByRole('button', { name: 'Inspect target lib.ts' }));
  expect((await ui.findByLabelText('Source')).textContent).toContain('// library');
  expectAddress('lib.ts');
  expect(ui.getByText('No verified declarations in this file.')).toBeTruthy();
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(document.activeElement).toBe(walk);
  expect(ui.getByRole('status').textContent).toContain(source.path);

  let finish!: (survey: Extract<RepositorySurvey, { source: 'indexed' }>) => void;
  readMap.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  readSource.mockResolvedValueOnce({ ...source, generation: 'previous' });
  fireEvent.click(ui.getByRole('button', { name: 'Inspect file' }));
  expect((await ui.findByRole('alert')).textContent).toContain('no longer matches this survey');
  expect(heading().textContent).not.toContain(address.head);
  expect(ui.queryByText('lib.ts · Code link')).toBeNull();
  expect(ui.queryByText(/Blue lanterns/)).toBeNull();
  expect(ui.queryByLabelText('Source')).toBeNull();
  await waitFor(() => expect(readMap).toHaveBeenCalledTimes(2));
  await act(async () => finish({ ...await indexedMap('orchard')(), generation: 'new' }));
  await ui.findByText('lib.ts · Code link');
  expect(readGraph.mock.calls.map(([query]) => query.generation)).toEqual(['edition', 'new']);
  expect(readSource).toHaveBeenCalledTimes(3);
  expect(ui.queryByLabelText('Source')).toBeNull();
});

it('cancels a standalone read on project switch and withdraws the new source on denial', async () => {
  let finish!: (value: VerifiedSource) => void;
  const old = new Promise<VerifiedSource>(resolve => { finish = resolve; });
  const readSource = vi.fn<NonNullable<ProjectWork['readSource']>>().mockReturnValueOnce(old)
    .mockResolvedValueOnce(source).mockRejectedValueOnce(new SourceVerificationError('Access withdrawn.'));
  const project = (scope: string) => squad({
    source: 'indexed', startOnFoot: true, readMap: indexedMap(scope), readSource,
  }, { ...live, scope });
  const view = render(project('old'));
  const walk = await standingWalk();
  await within(walk).findByRole('option', { name: source.path });
  chooseFootpath(walk, source.path);
  walkTo(walk, 'ArrowUp');
  fireEvent.click(within(walk).getByRole('button', { name: 'Enter building' }));
  expect(screen.queryByLabelText('Open local index')).toBeNull();
  view.rerender(project('new'));
  expect(readSource.mock.calls[0]![1].aborted).toBe(true);
  // The walker stays at the door, which is now the new project's own.
  await waitFor(() => expect(screen.getByRole('group', { name: 'Walk Bramblewick' }).dataset.road).toContain('new'));
  fireEvent.click(await screen.findByRole('button', { name: 'Inspect file' }));
  const code = await screen.findByLabelText('Source');
  expect(readSource.mock.calls.map(([query]) => query.checkoutId)).toEqual(['old', 'new']);
  await act(async () => finish({ ...source, source: 'foreign source', symbols: [] }));
  expect(code.textContent).toContain('return 1;');
  fireEvent.click(screen.getByRole('button', { name: 'Refresh file' }));
  expect((await screen.findByRole('alert')).textContent).toContain('Access withdrawn.');
  expect(screen.queryByLabelText('Source')).toBeNull();
  expect(screen.queryByLabelText('Open local index')).toBeNull();
});

it('explains a closed door, rejects stale or misplaced symbols and pages a verified retry', async () => {
  const readSource = vi.fn<NonNullable<ProjectWork['readSource']>>()
    .mockRejectedValueOnce(new Error('Unsupported file.'))
    .mockResolvedValueOnce({ ...source, symbols: [{ ...source.symbols[0]!, endLine: 500 }] })
    .mockResolvedValueOnce({ ...source, symbols: [], source: '// first\n'.repeat(100) + '// last' });
  render(squad({ readMap: indexedMap('orchard'), readSource, source: 'indexed' }));
  const walk = await openWalk();
  const ui = within(walk);
  await ui.findByRole('option', { name: source.path });
  chooseFootpath(walk, source.path);
  walkTo(walk, 'ArrowUp');
  fireEvent.click(ui.getByRole('button', { name: 'Inspect file' }));
  for (const reason of ['Unsupported file', 'does not match this source']) {
    expect((await ui.findByRole('alert')).textContent).toContain(reason);
    expect(ui.queryByLabelText('Source')).toBeNull();
    expect(ui.queryByLabelText('Open local index')).toBeNull();
    fireEvent.click(ui.getByRole('button', { name: 'Retry main.ts' }));
  }
  const code = await ui.findByLabelText('Source');
  expect(code.textContent).not.toContain('// last');
  fireEvent.click(ui.getByRole('button', { name: 'Next lines' }));
  expect(code.textContent).toBe('// last');
  expect(document.activeElement).toBe(code);
  fireEvent.click(ui.getByRole('button', { name: 'Previous lines' }));
  expect(code.textContent).toContain('// first');
  fireEvent.keyDown(code, { key: 'Escape' });
  expect(document.activeElement).toBe(walk);
});

it('keeps the entire directory window on one street and preserves addresses on return', async () => {
  const paths = Array.from({ length: 13 }, (_, i) => entry('sample-' + (i + 1) + '.ts'));
  const readMap = vi.fn(async ({ offset }: MapQuery) => projectMap(paths, offset));
  render(squad({ readIssues: vi.fn(), readMap }));
  const walk = await openWalk();
  await within(walk).findByRole('option', { name: 'sample-6.ts' });
  const keys = paths.slice(0, 12).map(item => chooseFootpath(walk, item.path));
  expect(new Set(keys).size).toBe(12);
  expect(readMap.mock.calls.map(([query]) => query.offset)).toEqual([0]);
  fireEvent.click(within(walk).getByRole('button', { name: 'Next street' }));
  await within(walk).findByRole('option', { name: 'sample-13.ts' });
  expect(readMap.mock.calls.map(([query]) => query.offset)).toEqual([0, 12]);
  fireEvent.click(within(walk).getByRole('button', { name: 'Previous street' }));
  await within(walk).findByRole('option', { name: 'sample-12.ts' });
  expect(within(walk).queryByRole('option', { name: 'sample-13.ts' })).toBeNull();
  expect(chooseFootpath(walk, 'sample-12.ts')).toBe(keys[11]);
});

it('steps back from a street past the end of a shrunken directory to its last page', async () => {
  const paths = Array.from({ length: 25 }, (_, i) => entry('sample-' + (i + 1) + '.ts'));
  let current = paths;
  const readMap = vi.fn(async ({ offset }: MapQuery) => projectMap(current, offset));
  render(squad({ readIssues: vi.fn(), readMap }));
  const walk = await openWalk();
  const ui = within(walk);
  await ui.findByRole('option', { name: 'sample-1.ts' });
  fireEvent.click(ui.getByRole('button', { name: 'Next street' }));
  await ui.findByRole('option', { name: 'sample-13.ts' });
  current = paths.slice(0, 5);
  fireEvent.click(ui.getByRole('button', { name: 'Next street' }));
  await ui.findByText('This street is no longer available.');
  expect(ui.queryByText(/ of 5$/)).toBeNull();
  expect(ui.queryByRole('button', { name: 'Next street' })).toBeNull();
  fireEvent.click(ui.getByRole('button', { name: 'Previous street' }));
  await ui.findByRole('option', { name: 'sample-5.ts' });
  expect(ui.queryByRole('option', { name: 'sample-6.ts' })).toBeNull();
  expect(readMap.mock.calls.map(([query]) => query.offset)).toEqual([0, 12, 24, 0]);
});

it.each([
  { checkoutId: 'other-worktree', branch: 'main' },
  { checkoutId: 'project', branch: 'other-branch' },
])('keeps a resident on their own checkout when the repository map is for $checkoutId $branch', async scope => {
  const resident: Actor = {
    id: 'operator', threadId: 'operator-thread', name: 'Operator', provider: 'codex',
    parentId: null, link: 'root', status: 'idle', startedAt: null, endedAt: null,
    checkout: { id: 'project', name: 'Example', branch: 'main' },
    files: [{ id: 'edit', path: 'src/own.ts', status: 'completed', kind: 'file_change', checkoutId: 'project', at: '2026-09-01T00:00:00Z' }],
  };
  const readMap = vi.fn(async () => projectMap([entry('foreign-docs', true), entry('foreign.ts')], 0, scope));
  const onInspectFile = vi.fn();
  const inspectPath = vi.fn();
  const projectWork = { readIssues: vi.fn(), readMap, inspectPath };
  const model = { ...live, actors: [resident] };
  const view = render(<SquadView model={model} selectedId={resident.id} projectWork={projectWork}
    onSelect={vi.fn()} onInspectFile={onInspectFile} />);
  const walk = await openWalk();
  await waitFor(() => expect(readMap).toHaveBeenCalledOnce());
  expect(within(walk).queryByRole('option', { name: 'foreign-docs' })).toBeNull();
  expect(within(walk).queryByRole('navigation', { name: 'Repository streets' })).toBeNull();
  chooseFootpath(walk, 'Workshop · Market square', 'workshop');
  walkTo(walk, 'ArrowUp');
  fireEvent.click(within(walk).getByRole('button', { name: 'Open source' }));
  expect(onInspectFile).toHaveBeenCalledWith(resident, 'src/own.ts');
  expect(inspectPath).not.toHaveBeenCalled();
  view.rerender(squad(projectWork, { ...model, coverage: { ...model.coverage, stale: true } }, resident.id));
  expect(screen.getByRole('group', { name: 'Walk Bramblewick' })).toBe(walk);
  expect(within(walk).queryByRole('button', { name: 'Open source' })).toBeNull();
  expect(within(walk).queryByRole('button', { name: 'Visit agent' })).toBeNull();
});

it('keeps a held walk going while the roster is reread, without its agents', async () => {
  const readMap = vi.fn(async () => projectMap([entry('docs', true)]));
  const work = { readIssues: vi.fn(), readMap };
  const view = render(squad(work, live));
  const walk = await openWalk();
  await within(walk).findByRole('option', { name: 'docs' });
  chooseFootpath(walk, 'docs');
  walk.focus();
  fireEvent.keyDown(walk, { key: 'ArrowUp' });
  runFrames(4);
  expect(walk.dataset.zone).toBe('Approach');
  view.rerender(squad(work, { ...live, coverage: { ...live.coverage, stale: true } }));
  expect(screen.getByRole('group', { name: 'Walk Bramblewick' })).toBe(walk);
  expect(screen.queryByRole('button', { name: 'Replay' })).toBeNull();
  runFrames(3000);
  expect(walk.dataset.zone).toBe('Gate');
  view.rerender(squad(work, live));
  expect(walk.dataset.zone).toBe('Gate');
  fireEvent.keyUp(walk, { key: 'ArrowUp' });
});

it('keeps the mounted coast when the roster takes the follow data away', async () => {
  const { journey, ...withheld } = followWork(vi.fn(async () => projectMap([entry('docs', true)])));
  const work: ProjectWork = { ...withheld, journey: { ...journey, switched: false } };
  const model = { ...live, actors: [active] };
  const view = render(squad(work, model));
  const walk = await standingWalk();
  await within(walk).findByRole('option', { name: 'docs' });
  await waitFor(() => expect(walk.getAttribute('aria-disabled')).toBeNull());
  close.mockClear();
  view.rerender(squad(withheld, { ...model, coverage: { ...model.coverage, stale: true } }));
  view.rerender(squad(work, model));
  await act(() => vi.dynamicImportSettled());
  expect(screen.getByRole('group', { name: 'Walk Bramblewick' })).toBe(walk);
  expect(walk.getAttribute('aria-disabled')).toBeNull();
  expect(close).not.toHaveBeenCalled();
});

it.each(['touch', 'mouse'])('never hands a %s press to a control that appears under it', async pointerType => {
  render(squad({ readIssues: vi.fn() }, { ...live, actors: [active] }));
  const walk = await openWalk();
  const forward = within(walk).getByRole('button', { name: 'Walk forward' });
  forward.setPointerCapture = vi.fn();
  const press = { pointerId: 7, pointerType, isPrimary: true, button: 0 };
  fireEvent.pointerDown(forward, press);
  fireEvent.keyDown(walk, { key: 'm' });
  const release = (control: HTMLElement) => {
    fireEvent.pointerUp(control, press);
    fireEvent.click(control, { detail: 1 });
  };
  release(await screen.findByRole('button', { name: 'Replay' }));
  expect(screen.queryByText(/^Replay · /)).toBeNull();
  const clicks = vi.fn();
  for (const name of ['Replay', 'Watch', 'Explore', 'Zoom in', 'Reset view', 'Delegation links', 'Walk Bramblewick']) {
    const control = screen.getByRole('button', { name });
    control.addEventListener('click', clicks);
    fireEvent.pointerDown(document.querySelector('.td-town-title')!, press);
    release(control);
    expect(clicks, name).not.toHaveBeenCalled();
  }
  // A press that begins on the control works, and so do the keyboard and assistive technology.
  const explore = screen.getByRole('button', { name: 'Explore' });
  fireEvent.pointerDown(explore, press);
  release(explore);
  fireEvent.click(explore);
  fireEvent.click(explore, { detail: 1 });
  expect(clicks).toHaveBeenCalledTimes(3);
});

it('uses a path match before putting a resident at a repository door', async () => {
  const checkout = { id: 'project', name: 'Example', branch: 'main' };
  const resident = (id: string, path: string): Actor => ({
    id, name: id, threadId: id + '-thread', provider: 'codex', parentId: null, link: 'root',
    status: 'idle', startedAt: null, endedAt: null, checkout,
    files: [{ id: 'edit', path, status: 'completed', kind: 'file_change', checkoutId: checkout.id, at: '2026-09-01T00:00:00Z' }],
  });
  const lead = resident('Lead', 'style.css');
  const unrelated = resident('Unrelated', 'elsewhere/manual.md');
  const workingHere = resident('Contributor', 'guides/manual.md');
  const readMap = vi.fn(async () => projectMap([entry('docs', true), entry('guides', true)]));
  const model = { ...live, actors: [lead, unrelated, workingHere] };
  render(<SquadView model={model} selectedId={lead.id} onSelect={vi.fn()} onInspectFile={vi.fn()}
    projectWork={{ readMap, readIssues: vi.fn() }} />);
  const walk = await openWalk();
  await within(walk).findByRole('option', { name: 'docs' });
  chooseFootpath(walk, 'docs');
  walkTo(walk, 'ArrowUp');
  expect(within(walk).queryByRole('button', { name: 'Visit agent' })).toBeNull();
  walkTo(walk, 'ArrowDown');
  chooseFootpath(walk, 'guides');
  walkTo(walk, 'ArrowUp');
  const gate = within(walk).getByRole('region', { name: 'Neighbourhood entrance' });
  expect(gate.textContent).toContain('Contributor');
  expect(gate.textContent).toContain('guides/manual.md');
  expect(gate.textContent).not.toContain('Unrelated');
});

it('withholds project entries and walks during Codex replay', async () => {
  const readMap = vi.fn(async () => projectMap([entry('docs', true)]));
  render(squad({ readIssues: vi.fn(), readMap }, { ...live, scope: 'codex-replay' }));
  await waitFor(() => expect(screen.queryByText('Opening the village…')).toBeNull());
  expect(screen.queryByRole('button', { name: 'Walk Bramblewick' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Repository' })).toBeNull();
  expect(readMap).not.toHaveBeenCalled();
});

it.each(['stale', 'refused'])('rechecks a %s graph from the same gate and uses the new survey', async state => {
  const readMap = vi.fn<NonNullable<ProjectWork['readMap']>>(async () => ({
    ...projectMap([entry('docs', true), entry('tests', true)]),
    source: 'indexed', projectId: 'example-project', generation: 'new',
  }));
  readMap.mockResolvedValueOnce({
    ...projectMap([entry('docs', true), entry('tests', true)]),
    source: 'indexed', projectId: 'example-project', generation: 'old',
  });
  const readGraph = vi.fn<NonNullable<ProjectWork['readGraph']>>(async ({ checkoutId, head, generation }) => {
    if (generation === 'old' && state === 'refused') throw new Error('graph_generation_stale');
    return {
      checkoutId, head, generation: 'new', observedAt: 1, state: 'partial',
      nodes: [{ id: 'manual', path: 'docs/api.ts', kind: 'file' }, { id: 'spec', path: 'tests/api.test.ts', kind: 'file' }],
      edges: [{ id: 'ref', source: 'spec', target: 'manual', kind: 'imports', authority: 'module_resolved' }],
      coverage: { filesIndexed: 2, filesListed: 2, truncated: false, unresolved: 0,
        limitations: [generation === 'old' ? 'Different generation coverage' : 'Current generation coverage'] },
    };
  });
  render(squad({ source: 'indexed', readMap, readGraph, readIssues: vi.fn() }));
  const walk = await openWalk();
  const ui = within(walk);
  await ui.findByRole('option', { name: 'docs' });
  const coverage = within(ui.getByRole('navigation', { name: 'Repository streets' }));
  await waitFor(() => {
    expect(readGraph).toHaveBeenCalledWith({
      checkoutId: 'project', head: 'head', paths: ['docs', 'tests'], projectId: 'example-project', generation: 'old',
    }, expect.any(AbortSignal));
    expect(coverage.queryByText('Reading links…')).toBeNull();
  });
  fireEvent.click(coverage.getByText('Some files not shown'));
  expect(coverage.queryByText('Different generation coverage')).toBeNull();
  chooseFootpath(walk, 'docs');
  walkTo(walk, 'ArrowUp');
  const retry = await ui.findByRole('button', { name: 'Read links again' });
  expect(ui.getByText(state === 'stale' ? 'The code changed. Links are hidden until they are read again.'
    : 'Links between files can’t be read right now. You can still walk.')).toBeTruthy();
  expect(ui.queryByText(/Code link/)).toBeNull();
  expect(ui.queryByText('Guide me to tests')).toBeNull();
  retry.focus();
  fireEvent.click(retry);
  const link = await ui.findByText('tests · Code link');
  expect(document.activeElement).toBe(walk);
  expect(readMap.mock.calls[1]![0]).toEqual(readMap.mock.calls[0]![0]);
  expect(readGraph.mock.calls.map(([query]) => query.generation)).toEqual(['old', 'new']);
  expect(walk.dataset.zone).toBe('Gate');
  expect(ui.queryByRole('button', { name: 'Read links again' })).toBeNull();
  fireEvent.click(link);
  expect(ui.getByRole('button', { name: 'Guide me to tests' })).toBeTruthy();
  walkTo(walk, 'ArrowDown');
  const refreshed = within(ui.getByRole('navigation', { name: 'Repository streets' }));
  fireEvent.click(refreshed.getByText('Some files not shown'));
  expect(refreshed.getByText('Current generation coverage')).toBeTruthy();
});

it.each(['current', 'stale', 'guessed'])('guides a walker only along a current admitted relation (%s)', async state => {
  const readMap = vi.fn(async () => projectMap([entry('docs', true), entry('tests', true)]));
  const readGraph = vi.fn<NonNullable<ProjectWork['readGraph']>>(async ({ checkoutId, head }) => ({
    checkoutId, head: state === 'stale' ? 'older' : head, generation: 'one', observedAt: 1, state: 'partial',
    nodes: [{ id: 'manual', path: 'docs/api.ts', kind: 'file', unresolved: 1 },
      { id: 'fn', path: 'docs/api.ts', kind: 'function', unresolved: 1 }, { id: 'spec', path: 'tests/api.test.ts', kind: 'file' }],
    edges: [{ id: 'ref', source: 'spec', target: 'manual', kind: 'imports',
      authority: state === 'guessed' ? 'heuristic_candidate' : 'module_resolved' }],
    coverage: { filesIndexed: 2, filesListed: 640, truncated: true, unresolved: 3, limitations: [] },
  }));
  const inspectFile = vi.fn();
  render(squad({ readIssues: vi.fn(), readMap, readGraph, inspectPath: inspectFile }));
  const walk = await openWalk();
  await waitFor(() => expect(readGraph).toHaveBeenCalledOnce());
  await act(async () => { await readGraph.mock.results[0]!.value; });
  chooseFootpath(walk, 'docs');
  walkTo(walk, 'ArrowUp');
  if (state === 'stale') {
    expect(within(walk).getByText(/The code changed/)).toBeTruthy();
    expect(within(walk).queryByText(/unresolved references/)).toBeNull();
  } else {
    fireEvent.click(within(walk).getByText(state === 'current' ? 'About these links' : 'No imports found here'));
    expect(within(walk).getByText('docs/api.ts · 2')).toBeTruthy();
    fireEvent.click(within(walk).getByRole('button', { name: 'Inspect file docs/api.ts' }));
    expect(inspectFile).toHaveBeenCalledWith('docs/api.ts');
    expect(within(walk).getByText('TraceDecay has read 2 of 640 files · 3 names here could not be traced · more links exist than are shown')).toBeTruthy();
  }
  if (state !== 'current') {
    expect(within(walk).queryByText(/Code link/)).toBeNull();
    expect(within(walk).queryByText(/Guide me to/)).toBeNull();
    expect(within(walk).queryByText(/Inspect (source|target)/)).toBeNull();
    return;
  }
  fireEvent.click(await within(walk).findByText('tests · Code link'));
  expect(within(walk).getByText('imports · module_resolved', { exact: false })).toBeTruthy();
  fireEvent.click(within(walk).getByRole('button', { name: 'Guide me to tests' }));
  expect(walk.dataset.zone).toBe('Gate');
  walkTo(walk, 'ArrowDown', true);
  expect(within(walk).getByRole('status').textContent).toContain('tests');
  walkTo(walk, 'ArrowUp');
  expect(within(walk).getByRole('status').textContent).toContain('tests');
  fireEvent.click(await within(walk).findByText('docs · Code link'));
  fireEvent.click(within(walk).getByRole('button', { name: 'Guide me to docs' }));
  expect(within(walk).getByText('↓ Turn toward docs')).toBeTruthy();
  fireEvent.keyDown(walk, { key: 'm' });
  act(() => project({ level: 'home', detailed: 0, residents: 0, tags: [{ key: 'gate:library', x: 200, y: 130 }] }));
  fireEvent.click(screen.getByRole('button', { name: 'Walk to Library · West lane' }));
  runFrames(3);
  expect(walk.dataset.road).toBe('library');
  expect(within(walk).queryByText('↓ Turn toward docs')).toBeNull();
  walkTo(walk, 'ArrowDown');
  expect(walk.dataset.road).toBe('library');
});

const sampleFolders = Array.from({ length: 18 }, (_, i) => entry('area-' + String(i).padStart(2, '0'), true));

function featuredMap(offset: number, checkoutId = 'project') {
  return { ...projectMap(sampleFolders, offset, { checkoutId, branch: 'main' }),
    largest: offset ? [] : sampleFolders.slice(12).map((folder, i) => ({ ...folder, ordinal: 12 + i })) };
}

function streetGraph({ paths, checkoutId, head, reviewUnused }: GraphQuery, featuredTarget = 'area-01'): RepositoryGraph {
  const nodes = paths.map(path => ({ id: path, path: path + '/index.ts', kind: 'file' }));
  const imports = [['area-11', 'area-10'], ['area-12', featuredTarget]] as const;
  const edges = imports.filter(([source, target]) => paths.includes(source) && paths.includes(target))
    .map(([source, target]) => ({ id: source + target, source, target, kind: 'imports', authority: 'module_resolved' }));
  if (paths.includes('area-10')) nodes.push({ id: 'helper', path: 'area-10/index.ts', kind: 'function' });
  return {
    checkoutId, head, generation: featuredTarget, observedAt: 1, state: 'partial', nodes, edges,
    coverage: { filesIndexed: paths.length, filesListed: paths.length, truncated: false, unresolved: 0, limitations: [] },
    ...(reviewUnused && { unused: { limited: false, candidates: paths.includes('area-10')
      ? [{ id: 'helper', path: 'area-10/index.ts', name: 'helper', startLine: 1 }] : [] } }),
  };
}

it('keeps ordinary graph evidence until a walker explicitly samples a featured gate and can restore it', async () => {
  const readMap = vi.fn(async ({ offset }: MapQuery) => featuredMap(offset));
  let featuredTarget = 'area-01';
  const readGraph = vi.fn<NonNullable<ProjectWork['readGraph']>>(async query => streetGraph(query, featuredTarget));
  const actor = { ...active, files: ['area-11', 'area-10'].map((path, i) => ({
    id: 'edit-' + i, path: path + '/index.ts', checkoutId: 'project', status: 'completed' as const,
    kind: 'file_change' as const, at: '2026-09-01T00:00:0' + i + 'Z',
  })) };
  render(squad({ readMap, readGraph, currentActorId: actor.id }, { ...live, actors: [actor] }));
  const walk = await openWalk();
  const ui = within(walk);
  const standard = sampleFolders.slice(0, 12).map(folder => folder.path);
  await ui.findByRole('option', { name: 'area-10' });
  expect(readGraph.mock.calls.map(([query]) => query.paths)).toEqual([standard]);
  const ordinaryGate = chooseFootpath(walk, 'area-10');
  walkTo(walk, 'ArrowUp');
  fireEvent.click(await ui.findByText('area-11 · Code link'));
  expect(ui.getByText(/Verified static graph.*1 function/)).toBeTruthy();
  expect(ui.getByText('1 agent journeys · 0 inferred crossings')).toBeTruthy();

  walkTo(walk, 'ArrowDown');
  fireEvent.click(ui.getByRole('button', { name: 'Code warnings' }));
  await ui.findByRole('option', { name: '⚠ area-10 · 1 unused candidate' });
  const featuredGate = chooseFootpath(walk, 'area-12');
  walkTo(walk, 'ArrowUp');
  const sampleHere = ui.getByRole('button', { name: 'Sample connections here' });
  sampleHere.focus();
  expect(ui.getByText('Outside this street’s graph sample.')).toBeTruthy();
  expect(ui.queryByText('No imports found here')).toBeNull();
  expect(readGraph.mock.calls.map(([query]) => query.paths)).toEqual([standard, standard]);
  fireEvent.click(sampleHere);
  const link = await ui.findByText('area-01 · Code link');
  expect(link.closest('summary')?.textContent).toContain('Imports from');
  fireEvent.click(link);
  expect(ui.getByText('imports · module_resolved')).toBeTruthy();
  expect(ui.getByRole('button', { name: 'Guide me to area-01' })).toBeTruthy();
  const focused = readGraph.mock.calls[2]![0].paths;
  expect(new Set(focused).size).toBe(12);
  expect(focused).toEqual(expect.arrayContaining(['area-12', 'area-13', 'area-01']));
  expect(focused).not.toContain('area-10');
  const gates = districtPlaces([], featuredMap(0));
  const here = gates.find(gate => gate.key === featuredGate)!;
  const distance = (gate: DistrictSite) => Math.hypot(gate.x - here.x, gate.z - here.z);
  const included = gates.filter(gate => focused.includes(gate.label));
  const excluded = gates.filter(gate => !focused.includes(gate.label));
  expect(Math.max(...included.map(distance))).toBeLessThanOrEqual(Math.min(...excluded.map(distance)));

  walkTo(walk, 'ArrowDown');
  chooseFootpath(walk, 'area-10', ordinaryGate);
  walkTo(walk, 'ArrowUp');
  expect(ui.getByText('Outside this street’s graph sample.')).toBeTruthy();
  expect(ui.queryByText(/Verified static graph|unused candidate|area-11 · Code link/)).toBeNull();
  expect(readGraph).toHaveBeenCalledTimes(3);
  fireEvent.click(ui.getByRole('button', { name: 'Restore street sample' }));
  fireEvent.click(await ui.findByText('area-11 · Code link'));
  expect(ui.getByText(/Verified static graph.*1 function/)).toBeTruthy();
  expect(ui.getByText('1 agent journeys · 0 inferred crossings')).toBeTruthy();
  expect(ui.getByText(/1 unused candidate/, { selector: 'summary' })).toBeTruthy();
  expect(readGraph.mock.calls[3]![0].paths).toEqual(standard);

  featuredTarget = 'area-13';
  walkTo(walk, 'ArrowDown');
  chooseFootpath(walk, 'area-12', featuredGate);
  walkTo(walk, 'ArrowUp');
  expect(ui.getByText('Outside this street’s graph sample.')).toBeTruthy();
  fireEvent.click(ui.getByRole('button', { name: 'Sample connections here' }));
  expect(await ui.findByText('area-13 · Code link')).toBeTruthy();
  expect(ui.queryByText('area-01 · Code link')).toBeNull();
  expect(readGraph.mock.calls[4]![0].paths).toEqual(focused);
  fireEvent.click(ui.getByRole('button', { name: 'Restore street sample' }));
  expect(document.activeElement).toBe(walk);
  expect(ui.getByText('Outside this street’s graph sample.')).toBeTruthy();
  expect(ui.queryByText('area-13 · Code link')).toBeNull();
  expect(readGraph.mock.calls[5]![0].paths).toEqual(standard);
  expect(readMap).toHaveBeenCalledOnce();
});

it.each(['page', 'checkout'])('drops a focused sample and its late reply on a %s change', async boundary => {
  let checkoutId = 'project';
  const readMap = vi.fn(async ({ offset }: MapQuery) => featuredMap(offset, checkoutId));
  let finish!: (graph: RepositoryGraph) => void;
  const readGraph = vi.fn<NonNullable<ProjectWork['readGraph']>>((query) =>
    query.paths.includes('area-12') && query.paths.includes('area-01')
      ? new Promise(resolve => { finish = resolve; })
      : Promise.resolve(streetGraph(query)));
  const work = { readMap, readGraph, currentActorId: active.id, startOnFoot: true };
  const view = render(squad(work, { ...live, actors: [active] }));
  const walk = await standingWalk();
  const ui = within(walk);
  await ui.findByRole('option', { name: 'area-12' });
  chooseFootpath(walk, 'area-12');
  walkTo(walk, 'ArrowUp');
  fireEvent.click(ui.getByRole('button', { name: 'Sample connections here' }));
  const [focused, signal] = readGraph.mock.calls[1]!;
  expect(ui.getByText('Reading links…')).toBeTruthy();

  if (boundary === 'page') {
    walkTo(walk, 'ArrowDown');
    fireEvent.click(ui.getByRole('button', { name: 'Next street' }));
  } else {
    checkoutId = 'other';
    view.rerender(squad(work, { ...live, actors: [
      { ...active, checkout: { ...active.checkout!, id: checkoutId } },
    ] }));
  }
  expect(signal.aborted).toBe(true);
  await waitFor(() => expect(readGraph).toHaveBeenCalledTimes(3));
  expect(readGraph.mock.calls[2]![0]).toMatchObject({
    checkoutId, paths: featuredMap(boundary === 'page' ? 12 : 0).entries.map(folder => folder.path),
  });
  await act(async () => finish(streetGraph(focused)));
  if (boundary === 'page') {
    fireEvent.click(ui.getByRole('button', { name: 'Previous street' }));
    await ui.findByRole('option', { name: 'area-10' });
    expect(readGraph).toHaveBeenCalledTimes(4);
  }
  chooseFootpath(walk, 'area-12', JSON.stringify(['path', checkoutId, 'area-12']));
  walkTo(walk, 'ArrowUp');
  expect(ui.getByText('Outside this street’s graph sample.')).toBeTruthy();
  expect(ui.getByRole('button', { name: 'Sample connections here' })).toBeTruthy();
  expect(ui.queryByText('area-01 · Code link')).toBeNull();
});

it('keeps the project directory reachable at the guild hall with no agents or Git survey', async () => {
  const travel = vi.fn();
  render(<SquadView model={live} onSelect={vi.fn()} selectedId={null}
    projectTravel={{ title: 'Orchard', picker: <button onClick={travel}>Visit another project</button> }} />);
  const walk = await openWalk();
  chooseFootpath(walk, 'Guild hall · Projects', 'hall');
  walkTo(walk, 'ArrowUp');
  const directory = within(walk).getByRole('region', { name: 'Project travel' });
  expect(directory.textContent).toContain('Orchard');
  fireEvent.click(within(directory).getByRole('button', { name: 'Visit another project' }));
  expect(travel).toHaveBeenCalledOnce();
});

it('opens one pair of file actions for repeated evidence and guides across both halves of the survey', async () => {
  const paths = Array.from({ length: 12 }, (_, i) => entry('file-' + i + '.ts'));
  const readMap = vi.fn(async () => projectMap(paths));
  const inspectPath = vi.fn();
  const readGraph = vi.fn<NonNullable<ProjectWork['readGraph']>>(async ({ checkoutId, head }) => ({
    checkoutId, head, generation: 'one', observedAt: 1, state: 'partial',
    nodes: [
      { id: 'A', path: 'file-0.ts', kind: 'file' },
      { id: 'B', path: 'file-11.ts', kind: 'file' },
      { id: 'call-site', path: 'file-11.ts', kind: 'symbol' },
      { id: 'definition', path: 'file-0.ts', kind: 'symbol' },
    ],
    edges: [
      ...Array.from({ length: 24 }, (_, index) => ({
        id: 'call-' + index, source: 'call-site', target: 'definition', kind: 'calls', authority: 'name_resolved',
      })),
      { id: 'module', source: 'B', target: 'A', kind: 'imports', authority: 'module_resolved' },
      { id: 'named', source: 'B', target: 'A', kind: 'imports', authority: 'name_resolved' },
      { id: 'guess', source: 'B', target: 'A', kind: 'calls', authority: 'heuristic_candidate' },
    ],
    coverage: { filesIndexed: 12, filesListed: 12, truncated: false, unresolved: 0, limitations: [] },
  }));
  render(squad({ readIssues: vi.fn(), readMap, readGraph, inspectPath }));
  const walk = await openWalk();
  await waitFor(() => expect(readGraph).toHaveBeenCalledOnce());
  expect(readGraph.mock.calls[0]![0].paths).toEqual(paths.map(item => item.path));
  chooseFootpath(walk, 'file-0.ts');
  walkTo(walk, 'ArrowUp');
  for (const [from, to] of [['file-0.ts', 'file-11.ts'], ['file-11.ts', 'file-0.ts']] as const) {
    const link = within(walk).getByText(to + ' · Code link').closest('summary')!;
    expect(link.textContent).toContain(from === 'file-0.ts' ? 'Imported by' : 'Imports from');
    fireEvent.click(link);
    const sourceActions = within(walk).getAllByRole('button', { name: 'Inspect source file-11.ts' });
    const targetActions = within(walk).getAllByRole('button', { name: 'Inspect target file-0.ts' });
    expect([sourceActions.length, targetActions.length]).toEqual([1, 1]);
    fireEvent.click(sourceActions[0]!);
    fireEvent.click(targetActions[0]!);
    expect(inspectPath.mock.calls.splice(0)).toEqual([['file-11.ts'], ['file-0.ts']]);
    expect(within(walk).getByText('calls · name_resolved · 24 edges')).toBeTruthy();
    const direction = from === 'file-11.ts' ? 'Trace outgoing pipe' : 'Trace incoming pipe';
    const trace = within(walk).getByRole('button', { name: direction + ' file-11.ts → file-0.ts' });
    expect(trace.textContent).toBe(direction);
    fireEvent.click(trace);
    expect(trace.getAttribute('aria-pressed')).toBe('true');
    expect(within(walk).queryByRole('button', { name: /pipe file-0\.ts → file-11\.ts/ })).toBeNull();
    expect(within(walk).getByText(/Static pipe trace · file-11\.ts → file-0\.ts/)).toBeTruthy();
    fireEvent.click(within(walk).getByRole('button', { name: 'Show all pipes' }));
    expect(within(walk).getByText('imports · module_resolved')).toBeTruthy();
    expect(within(walk).getByText('imports · name_resolved')).toBeTruthy();
    expect(within(walk).queryByText(/heuristic_candidate/)).toBeNull();
    fireEvent.click(within(walk).getByRole('button', { name: 'Guide me to ' + to }));
    expect(within(walk).getByRole('status').textContent).toContain(from);
    walkTo(walk, 'ArrowDown', true);
    expect(within(walk).getByRole('status').textContent).toContain(to);
    walkTo(walk, 'ArrowUp');
    fireEvent.click(within(walk).getByRole('button', { name: 'Inspect file' }));
    expect(inspectPath.mock.calls.splice(0)).toEqual([[to]]);
  }
  expect(readGraph).toHaveBeenCalledOnce();
  expect(readMap).toHaveBeenCalledOnce();
});

it.each([['keeps', 'one'], ['ends', 'two']] as const)('%s a pipe trace when a refresh answers with generation %s', async (outcome, generation) => {
  const readMap = vi.fn(async () => projectMap([entry('guide.ts'), entry('tool.ts')]));
  const answer = (id: string) => async ({ checkoutId, head }: GraphQuery): Promise<RepositoryGraph> => ({
    checkoutId, head, generation: id, observedAt: 1, state: 'partial',
    nodes: ['guide.ts', 'tool.ts'].map(path => ({ id: path, path, kind: 'file' })),
    edges: [{ id: 'link', source: 'guide.ts', target: 'tool.ts', kind: 'imports', authority: 'module_resolved' }],
    coverage: { filesIndexed: 2, filesListed: 2, truncated: false, unresolved: 0, limitations: [] },
  });
  const view = render(squad({ readMap, readGraph: answer('one') }));
  const walk = await openWalk();
  const ui = within(walk);
  await waitForFootpath(walk, 'guide.ts');
  chooseFootpath(walk, 'guide.ts');
  walkTo(walk, 'ArrowUp');
  fireEvent.click(await ui.findByText('tool.ts · Code link'));
  fireEvent.click(ui.getByRole('button', { name: 'Trace outgoing pipe guide.ts → tool.ts' }));
  const tracing = () => ui.queryByText(/Static pipe trace · guide\.ts → tool\.ts/);
  expect(tracing()).toBeTruthy();

  let finish!: () => void;
  const settled = new Promise<void>(resolve => { finish = resolve; });
  view.rerender(squad({ readMap, readGraph: async query => {
    await settled;
    return answer(generation)(query);
  } }));
  // The walk claims nothing about the link until the new answer arrives.
  await waitFor(() => expect(tracing()).toBeNull());
  await act(async () => finish());
  await ui.findByText('tool.ts · Code link');
  expect(!!tracing()).toBe(outcome === 'keeps');
  if (outcome === 'ends') return;
  fireEvent.click(ui.getByRole('button', { name: 'Show all pipes' }));
  expect(tracing()).toBeNull();
});

it.each([['keeps an open link', 'head'], ['closes a link', 'later']] as const)('%s while a refresh of commit %s is read', async (_, head) => {
  const survey = projectMap([entry('guide.ts'), entry('tool.ts')]);
  const readMap = vi.fn(async () => ({ ...survey }));
  let answered = Promise.resolve();
  const readGraph = vi.fn(async (query: GraphQuery): Promise<RepositoryGraph> => {
    await answered;
    return {
      checkoutId: query.checkoutId, head: query.head, generation: 'one', observedAt: 1, state: 'partial',
      nodes: ['guide.ts', 'tool.ts'].map(path => ({ id: path, path, kind: 'file' })),
      edges: [{ id: 'link', source: 'guide.ts', target: 'tool.ts', kind: 'imports', authority: 'module_resolved' }],
      coverage: { filesIndexed: 2, filesListed: 2, truncated: false, unresolved: 0, limitations: [] },
    };
  });
  render(squad({ readMap, readGraph }));
  const walk = await openWalk();
  const ui = within(walk);
  await waitForFootpath(walk, 'guide.ts');
  chooseFootpath(walk, 'guide.ts');
  walkTo(walk, 'ArrowUp');
  const summary = await ui.findByText('tool.ts · Code link');
  fireEvent.click(summary);
  const pipe = ui.getByRole('button', { name: 'Trace outgoing pipe guide.ts → tool.ts' });

  let finish!: () => void;
  answered = new Promise<void>(resolve => { finish = resolve; });
  const reads = readGraph.mock.calls.length;
  if (head === 'later') readMap.mockImplementation(async () => ({ ...survey, head }));
  fireEvent(document, new Event('visibilitychange'));
  await waitFor(() => expect(readGraph.mock.calls.length).toBeGreaterThan(reads));
  await waitFor(() => expect(pipe.isConnected).toBe(head === 'head'));
  await act(async () => finish());
  await ui.findByText('tool.ts · Code link');
  if (head === 'later') return;
  expect(pipe.isConnected).toBe(true);
  expect(summary.closest('details')!.open).toBe(true);
});

it('walks to the right project among duplicate names and withdraws access when a gate disappears', async () => {
  const visit = vi.fn();
  const places = ['first', 'second'].map(id => ({ id, label: 'Team/Common', group: 'Team' }));
  const panel = (allowed: typeof places) => <SquadView model={live} onSelect={vi.fn()} selectedId={null}
    projectTravel={{ title: 'Projects', places: allowed, currentId: 'first', visit, picker: null }} />;
  const view = render(panel(places));
  const walk = await openWalk();
  const label = 'Project · Team/Common · Team · second';
  const key = JSON.stringify(['project', 'second']);
  fireEvent.click(within(walk).getByRole('button', { name: 'Map overview' }));
  act(() => project({ level: 'home', detailed: 0, residents: 0, tags: [{ key: 'gate:' + key, x: 210, y: 135 }] }));
  const pin = screen.getByRole('button', { name: 'Walk to ' + label });
  expect(pin.textContent).toBe(label);
  fireEvent.click(pin);
  runFrames(3);
  expect(walk.dataset.road).toBe(key);
  expect(walk.dataset.zone).toBe('Gate');
  expect(within(walk).queryByRole('button', { name: 'Inspect file' })).toBeNull();
  fireEvent.click(within(walk).getByRole('button', { name: 'Visit Team/Common' }));
  expect(visit).toHaveBeenCalledExactlyOnceWith('second');
  view.rerender(panel(places.slice(0, 1)));
  expect(within(walk).queryByRole('button', { name: 'Visit Team/Common' })).toBeNull();
  expect(walk.dataset.zone).toBe('Market square');
  chooseFootpath(walk, 'Project · Team/Common');
  fireEvent.click(within(walk).getByRole('button', { name: 'Go to gate' }));
  expect(within(walk).getByText('Current project')).toBeTruthy();
  fireEvent.click(within(walk).getByRole('button', { name: 'Return to square' }));
  expect(walk.dataset.zone).toBe('Market square');
});

it('keeps separate directed file pairs inspectable on a shared folder route', async () => {
  const readMap = vi.fn(async () => projectMap([entry('docs', true), entry('tests', true)]));
  const inspectPath = vi.fn();
  const pairs = [
    ['docs/api.ts', 'tests/api.test.ts'],
    ['tests/api.test.ts', 'docs/api.ts'],
    ['docs/guide.ts', 'tests/guide.test.ts'],
  ] as const;
  const nodes = [...new Set(pairs.flat())].map(path => ({ id: path, path, kind: 'file' }));
  const readGraph = vi.fn<NonNullable<ProjectWork['readGraph']>>(async ({ checkoutId, head }) => ({
    checkoutId, head, generation: 'one', observedAt: 1, state: 'partial', nodes,
    edges: pairs.flatMap(([source, target], index) => [1, 2].map(copy => ({
      id: index + '-' + copy, source, target, kind: 'imports', authority: 'module_resolved',
    }))),
    coverage: { filesIndexed: 4, filesListed: 4, truncated: false, unresolved: 0, limitations: [] },
  }));
  render(squad({ readIssues: vi.fn(), readMap, readGraph, inspectPath }));
  const walk = await openWalk();
  await waitFor(() => expect(readGraph).toHaveBeenCalledOnce());
  chooseFootpath(walk, 'docs');
  walkTo(walk, 'ArrowUp');
  const link = await within(walk).findByText('tests · Code link');
  expect(link.closest('summary')?.textContent).toContain('Imports both ways');
  fireEvent.click(link);
  const gate = within(walk).getByRole('region', { name: 'Neighbourhood entrance' });
  expect(within(gate).getAllByRole('button', { name: /^Inspect source / })).toHaveLength(pairs.length);
  expect(within(gate).getAllByRole('button', { name: /^Inspect target / })).toHaveLength(pairs.length);
  for (const [source, target] of pairs) {
    const pair = within(gate).getByRole('group', { name: source + ' → ' + target });
    expect(within(pair).getByText('imports · module_resolved · 2 edges')).toBeTruthy();
    fireEvent.click(within(pair).getByRole('button', { name: 'Inspect source ' + source }));
    fireEvent.click(within(pair).getByRole('button', { name: 'Inspect target ' + target }));
    expect(inspectPath.mock.calls.splice(0)).toEqual([[source], [target]]);
  }
});

it('returns to a verified file gate without a resident and drops a changed checkout before locating it', async () => {
  const path = 'docs/guide.ts';
  const readMap = vi.fn(async ({ directory }: MapQuery) => projectMap(
    directory ? [{ ...entry(path), ordinal: 0 }] : [entry('docs', true)]));
  const rememberGate = vi.fn();
  const work = { readMap, startOnFoot: true, rememberGate };
  const first = render(squad(work));
  const walk = await standingWalk();
  await within(walk).findByRole('option', { name: 'docs' });
  chooseFootpath(walk, 'docs');
  walkTo(walk, 'ArrowUp');
  fireEvent.click(within(walk).getByRole('button', { name: 'Enter folder' }));
  await within(walk).findByRole('option', { name: path });
  const key = chooseFootpath(walk, path);
  walkTo(walk, 'ArrowUp');
  fireEvent.click(within(walk).getByRole('button', { name: 'Overlook' }));
  walk.setPointerCapture = vi.fn();
  for (const [type, x] of [['pointerdown', 200], ['pointermove', 160], ['lostpointercapture', 160]] as const) {
    const event = new MouseEvent(type, { clientX: x, clientY: x / 2, bubbles: true });
    Object.defineProperty(event, 'pointerId', { value: 3 });
    fireEvent(walk, event);
  }
  const [pose, , look] = position.mock.lastCall!;
  expect(look).toEqual({ view: 'overlook', yaw: .16, pitch: -.04 });
  expect(rememberGate).toHaveBeenCalled();
  const gate = rememberGate.mock.lastCall![0];
  expect(gate).toMatchObject({ path, checkoutId: 'project', branch: 'main', head: 'head', pose: { path: key, facing: 1 } });
  first.unmount();
  readMap.mockClear();
  rememberGate.mockClear();
  const returnGate = vi.fn(() => gate);
  const next = render(squad({ ...work, returnGate }));
  const returned = await standingWalk();
  expect((await within(returned).findByTitle(key)).textContent).toBe(path);
  expect(returned.dataset.zone).toBe('Gate');
  expect(returnGate).toHaveBeenCalledExactlyOnceWith('project');
  expect(rememberGate.mock.lastCall![0]).toEqual(gate);
  expect(position).toHaveBeenLastCalledWith(pose, 0, look, false);
  expect(within(returned).getByRole('button', { name: 'Overlook' }).getAttribute('aria-pressed')).toBe('true');
  expect(document.activeElement).toBe(returned);
  expect(readMap.mock.calls.map(([query]) => query.locate)).toEqual([undefined, path]);
  walkTo(returned, 'ArrowDown');
  chooseFootpath(returned, 'Guild hall · docs');
  walkTo(returned, 'ArrowUp');
  fireEvent.click(within(returned).getByRole('button', { name: 'Parent folder' }));
  await within(returned).findByRole('option', { name: 'docs' });
  next.unmount();
  for (const change of [{ checkoutId: 'other' }, { branch: 'other' }, { head: 'other' },
    { pose: { ...gate.pose, path: 'hall' } }, { route: { ...gate.route, path: 'hall' } }]) {
    readMap.mockClear();
    const stale = render(squad({ ...work, returnGate: () => ({ ...gate, ...change }) }));
    await screen.findByText('The previous file gate could not be verified.');
    expect(screen.getByRole('group', { name: 'Walk Bramblewick' }).dataset.zone).toBe('Market square');
    expect(readMap.mock.calls.map(([query]) => query.directory)).toEqual(['']);
    stale.unmount();
  }
}, 15_000);

it('stays at the project’s own gate when its workspace opens there, with every door where it was', async () => {
  const places = ['home', 'away'].map(id => ({ id, label: id, group: 'stay-in-place' }));
  const page = (id: string) => projectMap([{ ...entry(id + '.ts'), parcel: 0 }], 0, { checkoutId: id + '-tree', branch: 'main' });
  const view = (id: string, more: Partial<ProjectWork> = {}) => <SquadView model={{ ...live, scope: id }} selectedId={null}
    onSelect={vi.fn()} projectWork={{ readMap: async () => page(id), startOnFoot: true, ...more }}
    projectTravel={{ title: id, places, currentId: id, visit: vi.fn(), picker: null, readRegion: async other => page(other) }} />;
  const first = render(view('home'));
  const before = await standingWalk();
  await within(before).findByRole('option', { name: 'home.ts' });
  chooseFootpath(before, 'Project · away');
  walkTo(before, 'ArrowUp');
  const visited = await within(before).findByRole<HTMLOptionElement>('option', { name: 'away · away.ts' });
  const key = visited.value;
  first.rerender(view('away', { returnGate: () => undefined }));
  await waitFor(() => expect(within(before).getByRole<HTMLOptionElement>('option', { name: 'away.ts' }).value).toBe(key));
  runFrames(5);
  expect(screen.getByRole('group', { name: 'Walk Bramblewick' })).toBe(before);
  expect(before.dataset.zone).toBe('Gate');
  expect(before.dataset.follow).toBeUndefined();
});

it('keeps the walker on the road when T3 empties the project list of a page it is leaving', async () => {
  const places = ['home', 'away'].map(id => ({ id, label: id, group: 'leaving' }));
  const view = (listed: boolean) => <SquadView model={live} selectedId={null} onSelect={vi.fn()}
    projectTravel={listed ? { title: 'home', places, currentId: 'home', visit: vi.fn(), picker: null } : undefined} />;
  const ui = render(view(true));
  const walk = await openWalk();
  chooseFootpath(walk, 'Project · away');
  walkTo(walk, 'ArrowUp');
  expect(walk.dataset.zone).toBe('Gate');
  const { distance, side, facing } = position.mock.lastCall![0];
  ui.rerender(view(false));
  expect(within(walk).queryByRole('region', { name: 'Project gate' })).toBeNull();
  expect(walk.dataset.zone).toBe('Gate');
  expect(position.mock.lastCall![0]).toMatchObject({ path: 'departure', distance, side, facing });
});

const unlisted: Squad['coverage'] = { actors: 'unavailable', operations: 'unavailable', requests: 'unavailable', stale: false, reasons: [] };

it('keeps one scene, both streets and a held key when the host moves the page to another project and back', async () => {
  const places = ['home', 'away'].map(id => ({ id, label: id, group: 'one-world' }));
  // Each project has a file at its root and a neighbourhood behind a gate.
  const page = (id: string, { directory, offset }: MapQuery) => surveyPages(id, [id + '.ts', 'lib/tree.ts']).page(directory, offset);
  const resident = (id: string): Actor => ({ ...active, id: id + '-agent', name: id + ' agent', threadId: id + '-thread' });
  const late: ((value: RepositorySurvey) => void)[] = [];
  const readers = new Map<string, ProjectWork['readMap']>();
  // T3 names the listed generations afresh with each visit. The plugin holds the last list for the first render of one.
  function Host({ id, visit, stay = visit, arriving = false, listed = places }: {
    id: string; visit: number; stay?: number; arriving?: boolean; listed?: typeof places;
  }) {
    const [held, hold] = useState({ visit, listed });
    useLayoutEffect(() => hold({ visit, listed }), [visit, listed]);
    const settling = held.visit !== visit, current = settling ? held : { visit, listed };
    return view(id, stay, { arriving, settling, listed: current.listed, generation: current.visit });
  }
  const view = (id: string, visit: number, { listed = places, arriving = false, settling = false, generation = visit } = {}) => {
    const key = id + visit;
    if (!readers.has(key)) readers.set(key, visit === 3 ? () => new Promise(resolve => late.push(resolve)) : async query => page(id, query));
    return <SquadView model={{ ...live, scope: id, actors: arriving ? [] : [resident(id)], ...(arriving && { coverage: unlisted }) }}
      selectedId={null} onSelect={vi.fn()} projectWork={{ readMap: readers.get(key)!, startOnFoot: true,
        ...(arriving && { arriving }), returnGate: () => undefined }}
      projectTravel={listed.length ? { title: id, currentId: id, settling, visit: vi.fn(), picker: null, readRegion: async (other, query) => page(other, query),
        places: listed.map(place => ({ ...place, generation: place.id + generation })) } : undefined} />;
  };
  /** Every build of a scene so far, also one that a later commit or a timer brought. */
  const oneScene = () => expect([build.mock.calls.length, vi.mocked(mountWorld).mock.calls.length]).toEqual([1, 1]);
  const move = (id: string, visit: number, options = {}) => {
    oneScene();
    ui.rerender(<Host id={id} visit={visit} arriving {...options} />);
  };
  const ui = render(<Host id="home" visit={1} />);
  await waitFor(() => expect(ui.container.querySelector('.td-town[data-ready="true"]')).toBeTruthy());
  await act(() => vi.dynamicImportSettled());
  const walk = await standingWalk();
  const canvas = ui.container.querySelector('canvas');
  await within(walk).findByRole('option', { name: 'home.ts' });
  chooseFootpath(walk, 'Project · away');
  walkTo(walk, 'ArrowUp');
  await within(walk).findByRole('option', { name: 'away · away.ts' });
  // Walking in leads to the signpost on the project's own street.
  const door = JSON.stringify(['path', 'away-tree', '']);
  fireEvent.click(within(walk).getByRole('button', { name: 'Walk into away' }));
  await waitFor(() => { runFrames(3); expect(walk.dataset.road).toBe(door); expect(walk.dataset.follow).toBeUndefined(); });
  const plots = () => (plan.mock.lastCall![0] as DistrictSite[]).flatMap(({ key, x, y, z, lane, side }) =>
    key === 'departure' ? [] : [[key, x, y, z, lane, side]]).sort();
  await waitFor(() => { for (const id of ['home', 'away']) for (const path of ['lib', 'lib/tree.ts'])
    expect(plots().map(([key]) => key)).toContain(JSON.stringify(['path', id + '-tree', path])); });
  const settled = plots();
  const at = () => position.mock.lastCall![0];

  walk.focus();
  fireEvent.keyDown(walk, { key: 'ArrowDown' });
  runFrames(4);
  const before = at();
  plan.mockClear();
  move('away', 2);
  // Every plan the scene received kept both projects where they stood. None of them lost a building.
  expect(plan).toHaveBeenCalled();
  for (const [sites] of plan.mock.calls) for (const path of ['home.ts', 'away.ts', 'home-tree","lib"', 'away-tree","lib"'])
    expect((sites as DistrictSite[]).some(site => site.key.includes(path))).toBe(true);
  expect(plots()).toEqual(settled);
  expect(at()).toMatchObject({ path: door, distance: before.distance });
  expect(document.activeElement).toBe(walk);
  runFrames(4);
  expect(at().distance).toBeLessThan(before.distance);
  expect(walk.dataset.follow).toBeUndefined();
  expect(ui.container.textContent).not.toMatch(/home agent|Opening streets/);

  ui.rerender(<Host id="away" visit={2} />);
  await act(async () => {});
  const label = (path: string) => (plan.mock.lastCall![0] as DistrictSite[]).find(site => site.key.includes(path))?.label;
  expect([label('away.ts'), label('home.ts')]).toEqual(['away.ts', 'home · home.ts']);
  expect(plots()).toEqual(settled);
  fireEvent.keyUp(walk, { key: 'ArrowDown' });
  const rested = at();
  // With no key held, the walker still stays on the street underfoot.
  move('home', 7);
  await act(async () => {});
  runFrames(4);
  expect(walk.dataset.follow).toBeUndefined();
  expect(at()).toMatchObject({ path: door, distance: rested.distance });
  // The host's address can settle after its project, which replaces only the project list once more.
  move('home', 8, { stay: 7 });
  runFrames(4);
  expect(at()).toMatchObject({ path: door, distance: rested.distance });
  expect(plots()).toEqual(settled);
  move('away', 9);
  expect(clearFrame).not.toHaveBeenCalled();

  // A visit whose survey never answers, then a return. The late survey belongs to neither.
  move('home', 3);
  await waitFor(() => expect(late.length).toBeGreaterThan(0));
  move('away', 4);
  await act(async () => { for (const answer of late) answer(projectMap([{ ...entry('ghost.ts'), parcel: 1 }], 0,
    { checkoutId: 'home-tree', branch: 'main' })); });
  expect(ui.container.textContent).not.toContain('ghost.ts');
  expect(at()).toMatchObject({ distance: rested.distance });

  // A project that the new owner is not listed for leaves at once.
  plan.mockClear();
  move('away', 5, { listed: places.slice(1) });
  expect(clearFrame).toHaveBeenCalledOnce();
  move('home', 6, { listed: places.slice(0, 1) });
  expect((plan.mock.lastCall![0] as DistrictSite[]).some(site => site.key.includes('away.ts'))).toBe(false);

  expect(screen.getByRole('group', { name: 'Walk Bramblewick' })).toBe(walk);
  expect(ui.container.querySelector('canvas')).toBe(canvas);
  await act(() => vi.dynamicImportSettled());
  oneScene();
  expect(close).not.toHaveBeenCalled();
});

/** A crossing that holds the scene which the last mount cleared, with the walker where it stood. */
function parked(origin: Stance) {
  const bridge = crossing();
  const renderer = { domElement: document.createElement('canvas'), renderLists: { dispose() {} }, dispose() {},
    forceContextLoss() {}, getContext: () => ({ isContextLost: () => false }) } as unknown as WebGLRenderer;
  bridge.park(renderer, streetKit(), { origin, dispose() {} } as never);
  onTestFinished(bridge.release);
  return bridge;
}

it('goes on from the last mount at its exact step and lens, and takes up a key only while it repeats', async () => {
  const site = districtPlaces([], projectMap([{ ...entry('home.ts'), parcel: 0 }]))[0]!;
  const look = { yaw: .2, pitch: .1 };
  const pose = { path: site.key, distance: 2, side: 0, facing: 1 as const };
  const bridge = parked({ ...roadPosition(pose, site), look, keys: ['ArrowUp'] }), { canvas } = bridge;
  const ui = render(squad({ startOnFoot: true, arriving: true, bridge, returnGate: () => { throw new Error('No walk back'); },
    readMap: () => new Promise(() => {}) }, { ...live, coverage: unlisted }));
  const walk = await screen.findByRole('group', { name: 'Walk Bramblewick' });
  // The key is still down from the last mount. It repeats before the coast stands, and must count after that.
  expect(walk.getAttribute('aria-disabled')).toBe('true');
  fireEvent.keyDown(walk, { key: 'ArrowUp', repeat: true });
  expect(ui.container.querySelector('canvas')).toBe(canvas);
  expect(ui.container.textContent).not.toContain('Opening streets');
  await act(() => vi.dynamicImportSettled());
  await standingWalk();
  await waitFor(() => expect(position).toHaveBeenCalled());
  const [first, , lens] = position.mock.calls[0]!;
  expect(first).toMatchObject({ path: 'departure', distance: 2 });
  expect(lens).toEqual(look);
  expect(document.activeElement).toBe(walk);
  runFrames(3);
  expect(position.mock.lastCall![0].distance).toBe(2);
  fireEvent.keyDown(walk, { key: 'ArrowUp', repeat: true });
  runFrames(3);
  const moved = position.mock.lastCall![0].distance;
  expect(moved).toBeGreaterThan(2);
  fireEvent.keyUp(walk, { key: 'ArrowUp' });
  fireEvent.keyDown(walk, { key: 'ArrowUp', repeat: true });
  runFrames(3);
  expect(position.mock.lastCall![0].distance).toBe(moved);
  ui.unmount();
  expect(depart).toHaveBeenCalledWith(expect.objectContaining({ distance: moved }), expect.objectContaining({ keys: [] }));
  expect(close).toHaveBeenLastCalledWith(true);
});

it('drops a key that was let go between two mounts and pressed again while the coast is being built', async () => {
  const site = districtPlaces([], projectMap([{ ...entry('home.ts'), parcel: 0 }]))[0]!;
  const look = { yaw: .2, pitch: .1 };
  const pose = { path: site.key, distance: 2, side: 0, facing: 1 as const };
  const bridge = parked({ ...roadPosition(pose, site), look, keys: ['ArrowUp'] });
  const ui = render(squad({ startOnFoot: true, arriving: true, bridge, returnGate: () => { throw new Error('No walk back'); },
    readMap: () => new Promise(() => {}) }, { ...live, coverage: unlisted }));
  const walk = await screen.findByRole('group', { name: 'Walk Bramblewick' });
  // The release reached neither mount. This press is new, and so is every repeat of it.
  expect(walk.getAttribute('aria-disabled')).toBe('true');
  fireEvent.keyDown(walk, { key: 'ArrowUp' });
  await act(() => vi.dynamicImportSettled());
  await standingWalk();
  await waitFor(() => expect(position).toHaveBeenCalled());
  fireEvent.keyDown(walk, { key: 'ArrowUp', repeat: true });
  runFrames(3);
  expect(position.mock.lastCall![0].distance).toBe(2);
  ui.unmount();
});

it('walks back to a project’s file gate in the same world, at the verified sidestep, facing and camera', async () => {
  const path = 'guide.ts';
  const page = projectMap([{ ...entry(path), ordinal: 0 }]);
  const { path: address, length, near, far } = districtRoute(districtPlaces([], page)[0]!);
  const pose = { path: address, facing: -1 as const, distance: length - .006, side: -.007 };
  const look = { yaw: -.28, pitch: .12 };
  const gate = { checkoutId: page.checkoutId, head: page.head, branch: page.branch, path,
    pose, route: { path: address, length, near, far }, look };
  const rememberGate = vi.fn();
  const ui = render(squad({ readMap: async () => projectMap([entry('other.ts')]), startOnFoot: true }, { ...live, scope: 'other' }));
  const walk = await standingWalk();
  await within(walk).findByRole('option', { name: 'other.ts' });
  ui.rerender(squad({ readMap: async () => page, startOnFoot: true, returnGate: () => gate, rememberGate }));
  await waitFor(() => expect(walk.dataset.follow).toBe('walking'));
  expect(rememberGate).not.toHaveBeenCalled();
  runFrames(2);
  expect(walk.dataset.follow).toBeUndefined();
  expect(walk.dataset.road).toBe(address);
  expect(walk.dataset.zone).toBe('Gate');
  expect(rememberGate.mock.lastCall![0]).toEqual(gate);
  expect(position).toHaveBeenLastCalledWith(pose, 0, look, false);
});

it('keeps a manual choice when a delayed file gate returns and refuses a missing gate', async () => {
  const path = 'src/same.ts', key = JSON.stringify(['path', 'project', path]);
  const gate = {
    checkoutId: 'project', branch: 'main', head: 'head', path,
    pose: { path: key, facing: 1 as const, distance: 1, side: 0 },
    route: { path: key, length: 1, near: 1, far: 1 },
  };
  const root = projectMap([entry('src', true), entry('other.ts')]);
  let finish!: (survey: RepositorySurvey) => void;
  const waiting = new Promise<RepositorySurvey>(resolve => { finish = resolve; });
  const readMap = vi.fn(async (query: MapQuery) => query.locate ? waiting : root);
  const work = { readMap, startOnFoot: true, returnGate: () => gate };
  const first = render(squad(work));
  const walk = await standingWalk();
  await waitFor(() => expect(readMap).toHaveBeenCalledTimes(2));
  chooseFootpath(walk, 'other.ts');
  walkTo(walk, 'ArrowUp');
  await act(async () => finish(projectMap([{ ...entry(path), ordinal: 0 }])));
  expect(within(walk).getByTitle(JSON.stringify(['path', 'project', 'other.ts'])).textContent).toBe('other.ts');
  first.unmount();
  render(squad({ ...work, readMap: async query => query.locate ? projectMap([]) : root }));
  await screen.findByText('The previous file gate could not be verified.');
  expect(screen.getByRole('group', { name: 'Walk Bramblewick' }).dataset.zone).toBe('Market square');
});

it('keeps both project travel and the return to the parent folder available inside a directory', async () => {
  const readMap = vi.fn(async ({ directory }: MapQuery) => projectMap(
    directory ? [entry('docs/guide.ts')] : [entry('docs', true)]));
  const visit = vi.fn();
  render(<SquadView model={live} selectedId={null} onSelect={vi.fn()} projectWork={{ readMap }}
    projectTravel={{ title: 'Orchard', picker: <button type="button" onClick={visit}>Other projects</button> }} />);
  const walk = await openWalk();
  await within(walk).findByRole('option', { name: 'docs' });
  chooseFootpath(walk, 'docs');
  walkTo(walk, 'ArrowUp');
  fireEvent.click(within(walk).getByRole('button', { name: 'Enter folder' }));
  await within(walk).findByRole('option', { name: 'docs/guide.ts' });
  fireEvent.click(within(walk).getByRole('button', { name: 'Projects' }));
  const hall = within(walk).getByRole('region', { name: 'Project travel' });
  fireEvent.click(within(hall).getByRole('button', { name: 'Other projects' }));
  expect(visit).toHaveBeenCalledOnce();
  fireEvent.click(within(hall).getByRole('button', { name: 'Parent folder' }));
  await within(walk).findByRole('option', { name: 'docs' });
  runFrames(3);
  expect(walk.dataset.zone).toBe('Market square');
  expect(walk.dataset.follow).toBeUndefined();
});

it('walks a selected sibling repository while retaining the thread actor on its own checkout', async () => {
  const actor = { ...active, checkout: { id: 'folder', name: 'Workspace', branch: null } };
  const model = { ...live, actors: [actor] };
  const props = { currentActorId: actor.id, startOnFoot: true };
  const folder: RepositorySurvey = {
    ...projectMap([entry('web', true)], 0, { checkoutId: 'folder', branch: 'main' }),
    source: 'workspace', head: null, branch: null,
  };
  const readFolder = vi.fn(async () => folder);
  const sibling = projectMap([entry('src/index.ts')], 0, { checkoutId: 'web-tree', branch: 'main' });
  const readSibling = vi.fn(async () => sibling);
  const view = render(squad({ ...props, readMap: readFolder }, model));
  const walk = await standingWalk();
  const ui = within(walk);
  expect(await ui.findByRole('option', { name: 'web' })).toHaveProperty('value', JSON.stringify(['path', 'folder', 'web']));

  view.rerender(squad({ ...props, selectedRepository: 'registered-web', readMap: readSibling }, model));
  expect(ui.queryByRole('option', { name: 'web' })).toBeNull();
  expect(await ui.findByRole('option', { name: 'src/index.ts' })).toHaveProperty(
    'value', JSON.stringify(['path', 'web-tree', 'src/index.ts']));
  chooseFootpath(walk, 'src/index.ts');
  walkTo(walk, 'ArrowUp');
  expect(ui.queryByRole('button', { name: 'Inspect file' })).toBeNull();

  view.rerender(squad({ startOnFoot: true, selectedRepository: 'registered-web', readMap: readSibling }));
  await ui.findByRole('option', { name: 'src/index.ts' });
  expect(ui.queryByText('These streets were read from another checkout or branch.')).toBeNull();

  view.rerender(squad({ ...props, readMap: readFolder }, model));
  expect(ui.queryByRole('option', { name: 'src/index.ts' })).toBeNull();
  await ui.findByRole('option', { name: 'web' });
  expect(walk.dataset.zone).toBe('Market square');
});

it('walks a workspace directory without offering Git inspection or a code graph', async () => {
  const readMap = vi.fn(async ({ directory }: MapQuery): Promise<RepositorySurvey> => ({
    ...projectMap(directory ? [entry('garden/rose.py')] : [entry('garden', true)]),
    head: null, branch: null, partial: true, largest: [], source: 'workspace',
  }));
  const inspectPath = vi.fn(), readGraph = vi.fn(), readPlaces = vi.fn();
  render(squad({ readIssues: vi.fn(), readMap, readGraph, readPlaces, inspectPath }));
  const walk = await openWalk();
  await waitForFootpath(walk, 'garden');
  expect(walk.textContent).toContain('Visible entries only');
  chooseFootpath(walk, 'garden');
  walkTo(walk, 'ArrowUp');
  fireEvent.click(within(walk).getByRole('button', { name: 'Enter folder' }));
  await waitForFootpath(walk, 'garden/rose.py');
  chooseFootpath(walk, 'garden/rose.py');
  walkTo(walk, 'ArrowUp');
  expect(walk.textContent).toContain('This file is not in Git');
  expect(within(walk).queryByRole('button', { name: 'Inspect file' })).toBeNull();
  fireEvent.click(within(walk).getByRole('button', { name: 'Symbols' }));
  expect(within(walk).queryByLabelText('Open local index')).toBeNull();
  expect(readPlaces).not.toHaveBeenCalled();
  expect(readGraph).not.toHaveBeenCalled();
  expect(inspectPath).not.toHaveBeenCalled();
});

it('arrives on foot with the new project’s own root, then allows leaving the walk', async () => {
  const readMap = vi.fn(async () => projectMap([entry('port.ts')]));
  const destination = <SquadView model={live} selectedId={null} onSelect={vi.fn()} projectWork={{ readMap, startOnFoot: true }}
    projectTravel={{ title: 'Port', picker: null }} />;
  const view = render(destination);
  const walk = await standingWalk();
  await within(walk).findByRole('option', { name: 'port.ts' });
  expect(walk.dataset.zone).toBe('Market square');
  fireEvent.click(within(walk).getByRole('button', { name: 'Map overview' }));
  view.rerender(destination);
  expect(screen.queryByRole('group', { name: 'Walk Bramblewick' })).toBeNull();
});

it('opens requests from the first street and returns focus without leaving the walk', async () => {
  const readMap = vi.fn(async () => projectMap([entry('quiet.ts')]));
  render(squad({ readMap, startOnFoot: true }));
  const walk = await standingWalk();
  await within(walk).findByRole('option', { name: 'quiet.ts' });
  const requests = within(walk).getByRole('button', { name: 'Requests' });
  fireEvent.click(requests);
  const drawer = await screen.findByRole('complementary', { name: 'Requests' });
  fireEvent.click(within(drawer).getByRole('button', { name: 'Close details' }));
  expect(document.activeElement).toBe(requests);
  expect(screen.getByRole('group', { name: 'Walk Bramblewick' })).toBe(walk);
  expect(walk.dataset.zone).toBe('Market square');
});

it('shows how many requests wait while walking', async () => {
  const request: Squad['requests'][number] = { owner: { environmentId: 'env', projectId: 'here', threadId: 'thread', requestId: 'one' },
    implicated: null, kind: 'approval', reason: null, response: { type: 'live' } };
  const model = (requests: Squad['requests'], coverage: Squad['coverage']['requests']): Squad =>
    ({ ...live, requests, coverage: { ...live.coverage, requests: coverage } });
  const page = render(squad({ startOnFoot: true }, model([request], 'complete')));
  const walk = await standingWalk();
  const button = () => within(walk).getByRole('button', { name: 'Requests' });
  expect(button().textContent).toBe('Requests1');
  expect(button().getAttribute('aria-description')).toBe('1 request needs you');
  page.rerender(squad({ startOnFoot: true }, model([request], 'partial')));
  expect(button().textContent).toBe('Requests1+');
  page.rerender(squad({ startOnFoot: true }, model([], 'complete')));
  expect(button().textContent).toBe('Requests');
  page.rerender(squad({ startOnFoot: true }, model([], 'unavailable')));
  expect(button().getAttribute('aria-description')).toBeNull();
});

it('keeps requests usable but holds the walker before graphics mount, without taking focus', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    render(<SquadView model={live} selectedId={null} onSelect={vi.fn()} projectWork={{ startOnFoot: true }}
      projectTravel={{ title: 'Project travel', picker: null }} />);
    await act(() => vi.dynamicImportSettled());
    const walk = screen.getByRole('group', { name: 'Walk Bramblewick' });
    const street = within(walk);
    expect(mountWorld).not.toHaveBeenCalled();
    expect(walk.getAttribute('aria-disabled')).toBe('true');

    walk.focus();
    fireEvent.keyDown(walk, { key: 'ArrowUp' });
    fireEvent.keyUp(walk, { key: 'ArrowUp' });
    fireEvent.click(street.getByRole('button', { name: 'Go to gate' }));
    expect(frames.size).toBe(0);
    expect(walk.dataset.zone).toBe('Market square');

    const requests = street.getByRole('button', { name: 'Requests' });
    fireEvent.click(requests);
    const drawer = screen.getByRole('complementary', { name: 'Requests' });
    fireEvent.click(within(drawer).getByRole('button', { name: 'Close details' }));
    expect(document.activeElement).toBe(requests);
    expect(position).not.toHaveBeenCalled();

    await act(() => vi.advanceTimersByTimeAsync(0));
    await act(() => vi.dynamicImportSettled());
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(mountWorld).toHaveBeenCalledOnce();
    expect(position.mock.lastCall?.[0]).toMatchObject({ distance: 0 });
    expect(document.activeElement).toBe(requests);
    expect(walk.getAttribute('aria-disabled')).toBeNull();
    chooseFootpath(walk, 'Guild hall · Projects');
    walkTo(walk, 'ArrowUp');
    expect(position.mock.lastCall?.[0]).toMatchObject({ path: 'hall', distance: coastalRoute('hall').length });
  } finally {
    vi.useRealTimers();
  }
});

it('builds one world on one canvas when the project changes before it is built', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const { rerender } = render(squad({ startOnFoot: true }));
    await act(() => vi.dynamicImportSettled());
    const canvas = document.querySelector('canvas');
    expect(canvas).toBeTruthy();

    rerender(squad({ startOnFoot: true }, { ...live, scope: 'neighbor' }));
    await act(() => vi.dynamicImportSettled());
    expect(document.querySelector('canvas')).toBe(canvas);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(mountWorld).toHaveBeenCalledOnce();
    expect(vi.mocked(mountWorld).mock.calls[0]?.[0]).toBe(canvas);
  } finally {
    vi.useRealTimers();
  }
});

it('retries the exact street after a failed census without leaving the current folder', async () => {
  let failed = false;
  const readMap = vi.fn(async ({ directory }: MapQuery) => {
    if (!directory) return projectMap([entry('garden', true)]);
    if (!failed) {
      failed = true;
      throw new Error('Directory read timed out');
    }
    return projectMap([entry('garden/rose.ts')]);
  });
  render(squad({ startOnFoot: true, readMap }));
  const walk = await standingWalk();
  await within(walk).findByRole('option', { name: 'garden' });
  chooseFootpath(walk, 'garden');
  walkTo(walk, 'ArrowUp');
  fireEvent.click(within(walk).getByRole('button', { name: 'Enter folder' }));
  await within(walk).findByText('This folder can’t be read right now.');
  expect(within(walk).queryByRole('option', { name: 'garden' })).toBeNull();
  fireEvent.click(within(walk).getByRole('button', { name: 'Try again' }));
  await within(walk).findByRole('option', { name: 'garden/rose.ts' });
  expect(readMap.mock.calls.filter(([query]) => query.directory === 'garden')).toHaveLength(2);
});

it('names missing file access and advises a repair only for a checkout that could not be read', async () => {
  let failure = new Error('Repository map unavailable');
  const readMap = async () => { throw failure; };
  render(squad({ startOnFoot: true, readMap, findWorktree: vi.fn() }));
  const walk = within(await standingWalk());
  await walk.findByText(/could not read this checkout.*git worktree repair/);
  expect(walk.queryByText(/file access/)).toBeNull();
  failure = new FileAccessError('Repository map unavailable');
  fireEvent.click(walk.getByRole('button', { name: 'Try again' }));
  await walk.findByText(/does not allow this view to read project files/);
  expect(walk.queryByText(/git worktree repair|core\.worktree/)).toBeNull();
  expect(walk.getByRole('button', { name: 'Try again' })).toBeTruthy();
});

it('returns from a request to the walk or the map that the user left, even from a saved roster', async () => {
  const owner = { environmentId: 'env', projectId: 'here', threadId: 'thread', requestId: 'one' };
  const request: Squad['requests'][number] = { owner, implicated: null, kind: 'approval', reason: null, response: { type: 'live' } };
  const model = { ...live, requests: [request] };
  const readMap = async () => projectMap([entry('one.ts')]);
  const rememberView = vi.fn();
  const left = render(squad({ startOnFoot: true, readMap, rememberView }, model));
  const walk = await standingWalk();
  expect(rememberView).toHaveBeenLastCalledWith(true);
  fireEvent.click(within(walk).getByRole('button', { name: 'Map overview' }));
  expect(rememberView).toHaveBeenLastCalledWith(false);
  left.unmount();
  for (const returnOnFoot of [true, false]) for (const stale of [false, true]) {
    const back = render(<SquadView model={{ ...model, coverage: { ...live.coverage, stale } }} selectedId={null} onSelect={vi.fn()}
      returnToRequest={owner} projectWork={{ startOnFoot: true, readMap, returnOnFoot, rememberView }} />);
    expect(screen.getByRole('region', { name: 'Needs you' })).toBeTruthy();
    if (returnOnFoot) await standingWalk();
    expect(rememberView).toHaveBeenLastCalledWith(returnOnFoot);
    back.unmount();
  }
});

it('starts a first visit on foot even when it opens with a saved roster', async () => {
  const readMap = async () => projectMap([entry('one.ts')]);
  const page = (stale: boolean) => squad({ startOnFoot: true, readMap }, { ...live, coverage: { ...live.coverage, stale } });
  const { rerender } = render(page(true));
  const walk = await standingWalk();
  rerender(page(false));
  expect(await standingWalk()).toBe(walk);
});

it('returns from a request to the walk', async () => {
  const owner = { environmentId: 'env', projectId: 'here', threadId: 'thread', requestId: 'one' };
  const request: Squad['requests'][number] = { owner, implicated: null, kind: 'approval', reason: null, response: { type: 'live' } };
  const rememberView = vi.fn();
  render(<SquadView model={{ ...live, requests: [request] }} selectedId={null} onSelect={vi.fn()} returnToRequest={owner}
    projectWork={{ startOnFoot: true, readMap: async () => projectMap([entry('one.ts')]), returnOnFoot: true, rememberView }} />);
  await standingWalk();
  expect(rememberView).toHaveBeenLastCalledWith(true);
});

it('closing the drawer of a returned request on foot leaves focus on the walk’s Requests button', async () => {
  const owner = { environmentId: 'env', projectId: 'here', threadId: 'thread', requestId: 'one' };
  const request: Squad['requests'][number] = { owner, implicated: null, kind: 'approval', reason: null, response: { type: 'live' } };
  render(<SquadView model={{ ...live, requests: [request] }} selectedId={null} onSelect={vi.fn()} onOpenRequest={vi.fn()} returnToRequest={owner}
    projectWork={{ startOnFoot: true, readMap: async () => projectMap([entry('one.ts')]), returnOnFoot: true }} />);
  const walk = await standingWalk();
  const open = screen.getByRole('button', { name: 'Open request' });
  await waitFor(() => expect(document.activeElement).toBe(open));
  fireEvent.keyDown(open, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Needs you' })).toBeNull());
  expect(document.activeElement).toBe(within(walk).getByRole('button', { name: 'Requests' }));
});

// A checkout with real lots: a folder with a subfolder, and a chain that holds no files on the way.
const garden = surveyPages('garden', ['README.ts', 'garden/rose.ts', 'garden/shed/spade.ts', 'maps/old/north/sea.ts']);
const gardenDoor = (path: string) => JSON.stringify(['path', 'garden-tree', path]);
const gardenPages = () => vi.fn(async ({ directory, offset, locate }: MapQuery) => {
  const page = garden.page(directory, offset);
  return locate ? { ...page, entries: page.entries.map((entry, ordinal) => ({ ...entry, ordinal })) } : page;
});
async function openGarden(readMap: NonNullable<ProjectWork['readMap']>, extra: Partial<ProjectWork> = {}) {
  render(squad({ startOnFoot: true, readMap, ...extra }));
  const walk = await standingWalk();
  await within(walk).findByRole('option', { name: 'README.ts' });
  await waitFor(() => expect(position).toHaveBeenCalled());
  return walk;
}
/** Stand at a door and let the streets around it load. */
async function standAt(walk: HTMLElement, path: string) {
  await within(walk).findByRole('option', { name: path });
  chooseFootpath(walk, path, gardenDoor(path));
  walkTo(walk, 'ArrowUp');
  await act(() => new Promise(resolve => setTimeout(resolve, 200)));
}

it('names a folder’s gate, keeps its card for the keyboard, and needs no button to go in', async () => {
  const walk = await openGarden(gardenPages()), ui = within(walk);
  await standAt(walk, 'garden');
  expect(ui.getByRole('status').textContent).toContain('Entrance to the garden neighbourhood');
  const card = await ui.findByRole('region', { name: 'Neighbourhood entrance' });
  await waitFor(() => expect(card.textContent).toContain('2 files · No changes'));
  expect(ui.queryByRole('button', { name: 'Enter folder' })).toBeNull();
  expect(ui.queryByRole('button', { name: 'Look inside' })).toBeNull();
  // The next step to the right is the folder's own file, and the one after that its subfolder.
  for (const path of ['garden/rose.ts', 'garden/shed', 'garden/shed/spade.ts', 'maps/old/north']) {
    fireEvent.keyDown(walk, { key: 'ArrowRight' });
    fireEvent.keyUp(walk, { key: 'ArrowRight' });
    runFrames(3);
    expect(walk.dataset.road).toBe(gardenDoor(path));
    await act(() => new Promise(resolve => setTimeout(resolve, 300)));
  }
  // One gate stands for the whole chain, and says so.
  await waitFor(() => expect(ui.getByRole('region', { name: 'Neighbourhood entrance' }).textContent).toContain('Also begins here: maps · maps/old'));
}, 15_000);

it('leads from a gate to its subfolders by keyboard', async () => {
  const user = userEvent.setup();
  const walk = await openGarden(gardenPages()), ui = within(walk);
  await standAt(walk, 'garden');
  const list = await ui.findByText('1 subfolder from here');
  list.focus();
  fireEvent.click(list);
  const button = ui.getByRole('button', { name: 'Walk to garden/shed' });
  button.focus();
  await user.keyboard('{Enter}');
  runFrames(3);
  expect(walk.dataset.road).toBe(gardenDoor('garden/shed'));
  expect(walk.dataset.zone).toBe('Gate');
});

it.each(['hall', 'interior'])('walks from the %s to the gate of the enclosing folder', async source => {
  const walk = await openGarden(gardenPages()), ui = within(walk);
  await standAt(walk, 'garden');
  await standAtLoaded(walk, 'garden/shed/spade.ts');
  walkTo(walk, 'ArrowDown');
  chooseFootpath(walk, 'Guild hall · garden/shed');
  walkTo(walk, 'ArrowUp');
  if (source === 'interior') fireEvent.keyDown(walk, { key: 'Enter' });
  const panel = source === 'interior' ? walk.querySelector<HTMLElement>('.td-civic-interior')! : walk;
  fireEvent.click(within(panel).getByRole('button', { name: 'Parent folder' }));
  await waitFor(() => expect(walk.dataset.follow).toBe('walking'));
  runFrames(3);
  expect(walk.dataset.road).toBe(gardenDoor('garden'));
  expect(walk.dataset.zone).toBe('Gate');
  expect(document.activeElement).toBe(walk);
  expect(ui.queryByText('That folder’s gate could not be verified.')).toBeNull();
});
async function standAtLoaded(walk: HTMLElement, path: string) {
  walkTo(walk, 'ArrowDown');
  await standAt(walk, path);
}

it.each(['revision', 'denied', 'manual'])('stays put after a %s look-up of a folder’s gate', async reason => {
  const read = gardenPages();
  let finish!: (page: RepositorySurvey) => void, returning = false;
  const pending = new Promise<RepositorySurvey>(resolve => { finish = resolve; });
  const walk = await openGarden(async (query, signal) => {
    if (returning && !query.directory && reason === 'denied') throw new Error('Unavailable');
    return returning && !query.directory ? pending : read(query);
  }), ui = within(walk);
  await standAt(walk, 'garden');
  await standAtLoaded(walk, 'garden/rose.ts');
  walkTo(walk, 'ArrowDown');
  chooseFootpath(walk, 'Guild hall · garden');
  walkTo(walk, 'ArrowUp');
  returning = true;
  fireEvent.click(ui.getByRole('button', { name: 'Parent folder' }));
  if (reason === 'manual') fireEvent.click(ui.getByText('Return to square'));
  await act(async () => finish(reason === 'revision' ? { ...garden.page(''), head: 'next' } : garden.page('')));
  runFrames(3);
  expect(walk.dataset.follow).toBeUndefined();
  expect(walk.dataset.road).toBe('hall');
  expect(!!ui.queryByText('That folder’s gate could not be verified.')).toBe(reason !== 'manual');
});

it('keeps a newer destination when the look-up of a folder’s gate answers late', async () => {
  const read = gardenPages(), orchard = surveyPages('orchard', ['pear.ts']);
  let finish!: (page: RepositorySurvey) => void, returning = false;
  let walkInto!: (place: { id: string; label: string; group: string; generation: string }) => void;
  const pending = new Promise<RepositorySurvey>(resolve => { finish = resolve; });
  const places = ['garden', 'orchard'].map(id => ({ id, label: id, group: 'team', generation: id }));
  render(<SquadView model={live} selectedId={null} onSelect={vi.fn()}
    projectWork={{ startOnFoot: true, readMap: async query => returning && !query.directory ? pending : read(query) }}
    projectTravel={{ title: 'Garden', picker: null, places, currentId: 'garden', visit: vi.fn(),
      readRegion: async (_, { directory, offset }) => orchard.page(directory, offset),
      walkPicker: walk => { walkInto = place => walk(place); return null; } }} />);
  const walk = await standingWalk();
  await within(walk).findByRole('option', { name: 'README.ts' });
  await standAt(walk, 'garden');
  await standAtLoaded(walk, 'garden/rose.ts');
  walkTo(walk, 'ArrowDown');
  chooseFootpath(walk, 'Guild hall · Projects');
  walkTo(walk, 'ArrowUp');
  returning = true;
  fireEvent.click(within(walk).getByRole('button', { name: 'Parent folder' }));
  await act(async () => walkInto(places[1]!));
  await waitFor(() => expect(walk.dataset.follow).toBe('walking'));
  await act(async () => finish(garden.page('')));
  runFrames(3);
  expect(walk.dataset.road).toBe(JSON.stringify(['path', 'orchard-tree', '']));
  expect(within(walk).queryByText('That folder’s gate could not be verified.')).toBeNull();
});

it('refuses a folder’s gate from a revision older than the street on show', async () => {
  const later = surveyPages('garden', ['README.ts', 'garden/rose.ts', 'garden/tulip.ts', 'garden/shed/spade.ts', 'maps/old/north/sea.ts']);
  const read = gardenPages();
  let finish!: (page: RepositorySurvey) => void, returning = false, moved = false;
  const pending = new Promise<RepositorySurvey>(resolve => { finish = resolve; });
  const walk = await openGarden(async query => returning && !query.directory ? pending
    : moved ? { ...later.page(query.directory, query.offset), head: 'next' } : read(query));
  await standAt(walk, 'garden');
  await standAtLoaded(walk, 'garden/rose.ts');
  walkTo(walk, 'ArrowDown');
  chooseFootpath(walk, 'Guild hall · garden');
  walkTo(walk, 'ArrowUp');
  returning = true;
  fireEvent.click(within(walk).getByRole('button', { name: 'Parent folder' }));
  moved = true;
  fireEvent(document, new Event('visibilitychange'));
  const tulip = () => mounted.sites.some(site => site.entry?.path === 'garden/tulip.ts');
  await waitFor(() => expect(tulip()).toBe(true));
  await act(async () => finish(garden.page('')));
  runFrames(3);
  expect(tulip()).toBe(true);
  expect(walk.dataset.road).toBe('hall');
  expect(within(walk).getByText('That folder’s gate could not be verified.')).toBeTruthy();
});

it('gives up the look-up of a folder’s gate when the page moves to another project', async () => {
  const read = gardenPages();
  let lookup: AbortSignal | undefined, returning = false;
  const readMap: NonNullable<ProjectWork['readMap']> = (query, signal) => {
    if (!returning || query.directory) return read(query);
    lookup = signal;
    return new Promise(() => {});
  };
  const view = render(squad({ startOnFoot: true, readMap }));
  const walk = await standingWalk();
  await standAt(walk, 'garden');
  await standAtLoaded(walk, 'garden/rose.ts');
  walkTo(walk, 'ArrowDown');
  chooseFootpath(walk, 'Guild hall · garden');
  walkTo(walk, 'ArrowUp');
  returning = true;
  fireEvent.click(within(walk).getByRole('button', { name: 'Parent folder' }));
  await waitFor(() => expect(lookup?.aborted).toBe(false));
  view.rerender(squad({ startOnFoot: true, readMap: async () => projectMap([entry('other.ts')]) }, { ...live, scope: 'other' }));
  expect(lookup!.aborted).toBe(true);
  walkTo(walk, 'ArrowDown');
  await within(walk).findByRole('option', { name: 'other.ts' });
  expect(screen.getByRole('group', { name: 'Walk Bramblewick' })).toBe(walk);
  expect(within(walk).queryByText('That folder’s gate could not be verified.')).toBeNull();
});

it('says why a repository inside the project is closed, and walks into one that is open', async () => {
  const pages = surveyPages('garden', ['README.ts', 'vendor/library', 'vendor/locked']);
  const readMap = async ({ directory }: MapQuery) => {
    const page = pages.page(directory);
    return { ...page, entries: page.entries.map(entry => /library|locked/.test(entry.path) && entry.path !== 'vendor'
      ? { ...entry, folder: true, repository: true, files: 0, ...(entry.path === 'vendor/locked' && { closed: 'not-initialised' as const }) } : entry) };
  };
  const readRegion = vi.fn(async () => ({ ...pages.page(''), checkoutId: 'library-address' }));
  render(cloneElement(squad({ startOnFoot: true, readMap }), { projectTravel: { title: 'Garden', picker: null, currentId: 'home', readRegion, places: [
    { id: 'home', label: 'Garden', group: 'g' }, { id: 'inner', label: 'library', group: 'g', within: 'home', path: 'vendor/library' },
  ] } }));
  const walk = await screen.findByRole('group', { name: 'Walk Bramblewick' }), ui = within(walk);
  await ui.findByRole('option', { name: 'README.ts' });
  await waitFor(() => expect(position).toHaveBeenCalled());
  await standAt(walk, 'vendor');
  await standAtLoaded(walk, 'vendor/locked');
  expect(ui.getByRole('region', { name: 'Neighbourhood entrance' }).textContent).toContain('This submodule isn’t checked out here.');
  expect(ui.queryByRole('button', { name: /Enter folder|Walk into/ })).toBeNull();
  await standAtLoaded(walk, 'vendor/library');
  expect(ui.getByRole('region', { name: 'Neighbourhood entrance' }).textContent).toContain('Walk in to see its streets.');
  readRegion.mockClear();
  fireEvent.click(ui.getByRole('button', { name: 'Walk into library' }));
  await waitFor(() => expect(readRegion).toHaveBeenCalledWith('inner', expect.anything(), expect.anything()));
});

const active: Actor = {
  id: 'lead', threadId: 'lead-thread', name: 'Aster', provider: 'codex', parentId: null, link: 'root',
  checkout: { id: 'project', name: 'Example', branch: 'main' }, startedAt: null, endedAt: null, status: 'idle',
  files: [{ id: 'edit', path: 'lib/active.ts', status: 'completed', kind: 'file_change', checkoutId: 'project', at: '2026-09-01T00:00:00Z' }],
};

function harborFixture(work: PullRequest[], readPullRequests?: ProjectWork['readPullRequests']) {
  const town = new Group();
  const harbor = coastalHarbor(town);
  const sail = vi.spyOn(harbor, 'sail');
  const moor = vi.spyOn(harbor, 'moor');
  harborScene = { harbor, town };
  const panel = (work: PullRequest[], coverage: Partial<Squad['coverage']> = {}, others: Actor[] = []) =>
    squad({ currentActorId: active.id, startOnFoot: true, ...(readPullRequests && { readPullRequests }) },
      { ...live, actors: [{ ...active, work }, ...others], coverage: { ...live.coverage, ...coverage } });
  const { rerender } = render(panel(work));
  return { harbor, sail, moor, refresh: (...args: Parameters<typeof panel>) => rerender(panel(...args)) };
}

async function openHarbor() {
  const walk = await standingWalk();
  await waitFor(() => expect(position).toHaveBeenCalled());
  if (!within(walk).queryByRole('region', { name: 'Harbor pull requests' }))
    fireEvent.click(within(walk).getByRole('button', { name: 'Harbor' }));
  return within(within(walk).getByRole('region', { name: 'Harbor pull requests' }));
}

function harborPullRequest(number: number, host = 'github.com', repository = 'crew/mill'): PullRequest {
  return {
    id: host + '/' + repository + '#' + number, key: '#' + number, kind: 'pr', scope: repository,
    title: null, snapshot: null, linkKey: { host, repository, number },
  };
}

it('reports incomplete PR lists and missing thread links independently', async () => {
  const work = [harborPullRequest(1)];
  const { refresh } = harborFixture(work, async () => ({
    state: 'listed', incomplete: true, pullRequests: [harborPullRequest(2)],
  }));
  refresh(work, { actors: 'complete', links: 'partial' });
  const controls = await openHarbor();
  const notice = 'Some open pull requests could not be listed.';
  expect(await controls.findByText(notice)).toBeTruthy();
  expect(controls.getByText('Some linked pull requests may be missing')).toBeTruthy();
  expect(controls.getByRole('button', { name: 'PR #2 · No linked thread among those loaded' })).toBeTruthy();
  refresh(work, { actors: 'complete', links: 'complete' });
  expect(controls.getByText(notice)).toBeTruthy();
  expect(controls.queryByText('Some linked pull requests may be missing')).toBeNull();
  expect(controls.getByRole('button', { name: 'PR #2 · No linked thread' })).toBeTruthy();
});

it('keeps a full harbor when a newer PR joins and only replaces the pier it shares on request', async () => {
  const a = harborPullRequest(5), b = harborPullRequest(2), c = harborPullRequest(3), d = harborPullRequest(4);
  const { harbor, refresh } = harborFixture([b, c, d]);
  const controls = await openHarbor();
  const before = new Map([...harbor.positions].map(([id, position]) => [id, position.clone()]));
  const current = { ...a, snapshot: { state: 'open' as const, draft: false, checks: null, review: null,
    syncedAt: '2026-12-10T00:00:00Z' } };
  refresh([d, current, c, b]);
  expect(harbor.positions).toEqual(before);
  const picker = controls.getByRole('combobox', { name: 'Bring pull request to berth' });
  expect(picker).toHaveProperty('value', d.id);
  expect(controls.queryByRole('button', { name: 'PR #5' })).toBeNull();
  refresh([c, a, b, d]);
  fireEvent.change(picker, { target: { value: a.id } });
  expect(harbor.positions).toEqual(new Map([
    [d.id, before.get(d.id)], [c.id, before.get(c.id)], [a.id, before.get(b.id)],
  ]));
  refresh([a, c, d]);
  expect(harbor.positions).toEqual(new Map([
    [d.id, before.get(d.id)], [c.id, before.get(c.id)], [a.id, before.get(b.id)],
  ]));
});

it('retains the sailing hull and its neighbors until withdrawal and frees the picker on cancellation', async () => {
  const a = harborPullRequest(1), b = harborPullRequest(2), c = harborPullRequest(3);
  const d = harborPullRequest(4), e = harborPullRequest(5);
  const { harbor, refresh } = harborFixture([b, c, d]);
  const controls = await openHarbor();
  const before = new Map([...harbor.positions].map(([id, position]) => [id, position.clone()]));
  fireEvent.click(controls.getByRole('button', { name: 'Sail PR #4 under bridge' }));
  harbor.advance(performance.now() + 900, true);
  const moving = harbor.positions.get(d.id)!.clone();
  expect(moving).not.toEqual(before.get(d.id));
  refresh([c, a, e, b, d]);
  expect(harbor.sailing).toBe(true);
  expect(harbor.positions).toEqual(new Map([
    [b.id, before.get(b.id)], [c.id, before.get(c.id)], [d.id, moving],
  ]));
  refresh([a, e, c, b]);
  expect(harbor.sailing).toBe(false);
  expect(harbor.positions.get(a.id)).toEqual(before.get(d.id));
  expect(controls.getByRole('combobox')).toHaveProperty('disabled', false);
});

it('changes the moored overflow PR with arrow, Home and End keys without opening a popup', async () => {
  const user = userEvent.setup();
  const work = [1, 2, 3, 4].map(n => harborPullRequest(n));
  const { harbor } = harborFixture(work);
  const controls = await openHarbor();
  const picker = controls.getByRole('combobox', { name: 'Bring pull request to berth' });
  picker.focus();
  await user.keyboard('{ArrowDown}');
  expect(picker).toHaveProperty('value', work[1]!.id);
  await user.keyboard('{End}');
  expect(picker).toHaveProperty('value', work[3]!.id);
  expect(controls.getByRole('button', { name: 'PR #4' })).toBeTruthy();
  await user.keyboard('{End}');
  expect(picker).toHaveProperty('value', work[3]!.id);
  await user.keyboard('{ArrowUp}');
  expect(picker).toHaveProperty('value', work[2]!.id);
  await user.keyboard('{Home}');
  expect(picker).toHaveProperty('value', work[0]!.id);
  expect(harbor.positions.has(work[0]!.id)).toBe(true);
});

it('restores focus to the overflow PR when returning to the harbor from the map', async () => {
  const user = userEvent.setup();
  const work = [1, 2, 3, 4].map(n => harborPullRequest(n));
  const { harbor, refresh } = harborFixture(work);
  const controls = await openHarbor();
  await user.selectOptions(controls.getByRole('combobox'), work[3]!.id);
  const before = new Map([...harbor.positions].map(([id, position]) => [id, position.clone()]));
  controls.getByRole('button', { name: 'PR #4' }).focus();
  await user.keyboard('{Enter}');
  const heading = screen.getByRole('heading', { name: 'github.com/crew/mill · PR #4' });
  expect(document.activeElement).toBe(heading);
  refresh([...work].reverse());
  expect(harbor.positions).toEqual(before);
  await user.keyboard('m');
  const returned = await openHarbor();
  expect(document.activeElement).toBe(returned.getByRole('button', { name: 'PR #4' }));
  expect(returned.getByRole('combobox')).toHaveProperty('value', work[3]!.id);
  expect(harbor.positions).toEqual(before);
});

it('does not focus another vessel after the visited boat leaves', async () => {
  const user = userEvent.setup();
  const work = [1, 2, 3, 4].map(n => harborPullRequest(n));
  const { refresh } = harborFixture(work);
  const controls = await openHarbor();
  await user.click(controls.getByRole('button', { name: 'PR #2' }));
  refresh(work.filter(item => item.key !== '#2'));
  expect(screen.queryByRole('heading', { name: /PR #2/ })).toBeNull();
  const walk = await openWalk();
  expect(document.activeElement).toBe(walk);
  expect(within(walk).queryByRole('button', { name: 'PR #2' })).toBeNull();
});

it('clears a withdrawn visit but keeps the pier for the same PR', async () => {
  const user = userEvent.setup();
  const a = harborPullRequest(1), b = harborPullRequest(2), c = harborPullRequest(3), d = harborPullRequest(4);
  const { harbor, refresh } = harborFixture([a, b, c, d]);
  const controls = await openHarbor();
  const before = new Map([...harbor.positions].map(([id, position]) => [id, position.clone()]));
  await user.click(controls.getByRole('button', { name: 'PR #2' }));
  refresh([a, c, d]);
  expect(harbor.positions).toEqual(new Map([[a.id, before.get(a.id)], [c.id, before.get(c.id)]]));
  refresh([a, b, c, d]);
  expect(screen.queryByRole('heading', { name: /PR #2/ })).toBeNull();
  expect(harbor.positions).toEqual(before);
  const walk = await openWalk();
  const returned = await openHarbor();
  expect(document.activeElement).toBe(walk);
  const picker = returned.getByRole('combobox');
  expect(picker).toHaveProperty('value', a.id);
  await user.selectOptions(picker, d.id);
  expect(harbor.positions).toEqual(new Map([
    [d.id, before.get(a.id)], [b.id, before.get(b.id)], [c.id, before.get(c.id)],
  ]));
});

it('says when linked pull requests can be missing from the harbor', async () => {
  const work = [harborPullRequest(1)];
  const { refresh } = harborFixture(work);
  const controls = await openHarbor();
  const notice = () => controls.queryByText('Some linked pull requests may be missing');
  expect(notice()).toBeNull();
  refresh(work, { actors: 'partial', links: 'complete' });
  expect(notice()).toBeNull();
  refresh(work, { actors: 'partial', links: 'partial', omittedLinks: 2 });
  expect(notice()).toBeTruthy();
});

it('says that links are missing when no linked pull request loaded', async () => {
  const { refresh } = harborFixture([]);
  const walk = await standingWalk();
  await waitFor(() => expect(position).toHaveBeenCalled());
  fireEvent.click(within(walk).getByRole('button', { name: 'Harbor' }));
  const card = () => within(walk).queryByRole('region', { name: 'Harbor pull requests' });
  expect(card()).toBeNull();
  refresh([], { actors: 'partial', links: 'partial', omittedLinks: 2 });
  expect(card()?.textContent).toBe('Example · HarborSome linked pull requests may be missing');
  refresh([], { actors: 'partial', links: 'complete' });
  expect(card()).toBeNull();
});

it('keeps a globally linked card without reviving a withdrawn local berth', async () => {
  const user = userEvent.setup();
  const a = harborPullRequest(1), b = harborPullRequest(2), c = harborPullRequest(3), d = harborPullRequest(4);
  const stack = { base: 'main', partial: false, layers: [{ id: a.id, position: 1 }, { id: b.id, position: 2 }] };
  const first = { ...a, stack }, second = { ...b, stack };
  const peer = { ...active, id: 'peer', threadId: 'peer-thread', work: [second],
    checkout: { id: 'other', name: 'Other', branch: 'main' } };
  const { harbor, refresh } = harborFixture([first, second, c, d]);
  const controls = await openHarbor();
  const before = new Map([...harbor.positions].map(([id, position]) => [id, position.clone()]));
  await user.click(controls.getByRole('button', { name: 'PR #2' }));
  refresh([first, c, d], {}, [peer]);
  expect(screen.getByRole('heading', { name: /PR #2/ })).toBeTruthy();
  expect([...harbor.positions.keys()]).toEqual([a.id, c.id]);
  refresh([first, second, c, d], {}, [peer]);
  expect(screen.getByRole('heading', { name: /PR #2/ })).toBeTruthy();
  expect(harbor.positions).toEqual(before);
  const walk = await openWalk();
  const returned = await openHarbor();
  expect(document.activeElement).toBe(walk);
  expect(returned.getByRole('combobox')).toHaveProperty('value', a.id);
  await user.click(returned.getByRole('button', { name: 'PR #1' }));
  await user.click(screen.getByRole('button', { name: '2 · PR #2' }));
  await openWalk();
  const selected = await openHarbor();
  expect(selected.getByRole('combobox')).toHaveProperty('value', b.id);
  expect(document.activeElement).toBe(selected.getByRole('button', { name: 'PR #2' }));
  expect(harbor.positions).toEqual(before);
});

it.each(['back', 'stay', 'withdrawn'])('returns from a peer-only stack layer without substituting another boat (%s)', async action => {
  const user = userEvent.setup();
  const local = harborPullRequest(2), remote = harborPullRequest(5);
  const stack = { base: 'main', partial: false, layers: [{ id: local.id, position: 1 }, { id: remote.id, position: 2 }] };
  const origin = { ...local, stack };
  const peer = { ...active, id: 'peer', threadId: 'peer-thread', work: [origin, { ...remote, stack }],
    checkout: { id: 'other', name: 'Other', branch: 'main' } };
  const others = [1, 3, 4].map(n => harborPullRequest(n));
  const work = [origin, ...others];
  const { harbor, refresh } = harborFixture(work);
  refresh(work, {}, [peer]);
  const controls = await openHarbor();
  const before = new Map([...harbor.positions].map(([id, position]) => [id, position.clone()]));
  await user.click(controls.getByRole('button', { name: 'PR #2' }));
  await user.click(screen.getByRole('button', { name: '2 · PR #5' }));
  const back = screen.getByRole('button', { name: 'Back to PR #2 · github.com/crew/mill' });
  expect(document.activeElement).toBe(back);
  expect(harbor.positions).toEqual(before);
  if (action === 'withdrawn') refresh(others, {}, [peer]);
  if (action !== 'stay') {
    await user.click(back);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '2 · PR #5' }));
  }
  const walk = await openWalk();
  const returned = await openHarbor();
  expect(document.activeElement).toBe(action === 'back' ? returned.getByRole('button', { name: 'PR #2' }) : walk);
  expect(returned.queryByRole('button', { name: 'PR #5' })).toBeNull();
  if (action === 'withdrawn') expect(harbor.positions.has(origin.id)).toBe(false);
  else {
    expect(harbor.positions).toEqual(before);
    expect(returned.getByRole('combobox')).toHaveProperty('value', action === 'back' ? local.id : others[0]!.id);
  }
});

it.each([
  { actors: 'partial', links: 'complete' },
  { actors: 'complete', links: 'partial' },
] as const)('returns focus to the visited boat after a gap (actors $actors, links $links)', async coverage => {
  const user = userEvent.setup();
  const work = [1, 2, 3, 4].map(n => harborPullRequest(n));
  const { harbor, refresh } = harborFixture(work);
  const controls = await openHarbor();
  await user.click(controls.getByRole('button', { name: 'PR #2' }));
  refresh(work.filter(item => item.key !== '#2'), coverage);
  expect(harbor.positions.has(work[1]!.id)).toBe(false);
  refresh(work);
  expect(screen.getByRole('heading', { name: /PR #2/ })).toBeTruthy();
  await openWalk();
  const returned = await openHarbor();
  expect(returned.getByRole('combobox')).toHaveProperty('value', work[1]!.id);
  expect(document.activeElement).toBe(returned.getByRole('button', { name: 'PR #2' }));
});

it('forgets a withdrawn picker choice even when another checkout still links it', async () => {
  const user = userEvent.setup();
  const a = harborPullRequest(1), b = harborPullRequest(2), c = harborPullRequest(3), d = harborPullRequest(4);
  const { harbor, refresh } = harborFixture([a, b, c, d]);
  const controls = await openHarbor();
  const before = new Map([...harbor.positions].map(([id, position]) => [id, position.clone()]));
  await user.selectOptions(controls.getByRole('combobox'), d.id);
  expect(harbor.positions.get(d.id)).toEqual(before.get(a.id));
  refresh([a, b, c], {}, [{ ...active, id: 'peer', threadId: 'peer-thread', work: [d],
    checkout: { id: 'other', name: 'Other', branch: 'main' } }]);
  expect(harbor.positions).toEqual(before);
  refresh([a, b, c, d]);
  expect(harbor.positions).toEqual(before);
  expect(controls.getByRole('combobox')).toHaveProperty('value', a.id);
  expect(controls.queryByRole('button', { name: 'PR #4' })).toBeNull();
});

it.each(['partial', 'stale', 'replay'])('keeps the chosen boat through a temporary %s absence', async absence => {
  const user = userEvent.setup();
  const work = [1, 2, 3, 4].map(n => harborPullRequest(n));
  const { harbor, refresh } = harborFixture(work);
  const controls = await openHarbor();
  const id = work[3]!.id;
  await user.selectOptions(controls.getByRole('combobox'), id);
  const before = new Map([...harbor.positions].map(([key, position]) => [key, position.clone()]));
  if (absence === 'replay') {
    await user.click(screen.getByRole('button', { name: 'Map overview' }));
    await user.click(screen.getByRole('button', { name: 'Replay' }));
    expect(harbor.positions.size).toBe(0);
    await user.click(screen.getByRole('button', { name: 'Back to live' }));
  } else {
    refresh(work.slice(0, 3), absence === 'partial' ? { actors: 'partial' } : { stale: true });
    expect(harbor.positions.has(id)).toBe(false);
    refresh(work);
  }
  if (absence === 'replay') await openWalk();
  const returned = await openHarbor();
  expect(returned.getByRole('combobox')).toHaveProperty('value', id);
  expect(returned.getByRole('button', { name: 'PR #4' })).toBeTruthy();
  expect(harbor.positions).toEqual(before);
});

it('preserves a vacant middle berth through replay and a fresh harbor scene', async () => {
  const user = userEvent.setup();
  const a = harborPullRequest(1), b = harborPullRequest(2), c = harborPullRequest(3), d = harborPullRequest(5);
  const { harbor, moor, refresh } = harborFixture([a, b, c]);
  await openHarbor();
  const middle = harbor.positions.get(b.id)!.clone();
  refresh([a, c]);
  const sparse = new Map([...harbor.positions].map(([id, position]) => [id, position.clone()]));
  expect([...sparse.keys()]).toEqual([a.id, c.id]);
  expect(sparse.get(c.id)).not.toEqual(middle);
  await user.click(screen.getByRole('button', { name: 'Map overview' }));
  await user.click(screen.getByRole('button', { name: 'Replay' }));
  expect(harbor.positions.size).toBe(0);
  await user.click(screen.getByRole('button', { name: 'Back to live' }));
  expect(harbor.positions).toEqual(sparse);
  const town = new Group();
  onTestFinished(() => dispose(town));
  const rebuilt = coastalHarbor(town);
  rebuilt.moor(moor.mock.calls.at(-1)![0]);
  expect(rebuilt.positions).toEqual(sparse);
  await openWalk();
  refresh([c, d, a]);
  rebuilt.moor(moor.mock.calls.at(-1)![0]);
  const filled = new Map(sparse).set(d.id, middle);
  expect(harbor.positions).toEqual(filled);
  expect(rebuilt.positions).toEqual(filled);
});

it('keeps the picker override after replay clears an earlier visit', async () => {
  const user = userEvent.setup();
  const work = [1, 2, 3, 4].map(n => harborPullRequest(n));
  const { harbor } = harborFixture(work);
  const controls = await openHarbor();
  await user.click(controls.getByRole('button', { name: 'PR #2' }));
  await openWalk();
  const returned = await openHarbor();
  await user.selectOptions(returned.getByRole('combobox'), work[3]!.id);
  const chosen = new Map([...harbor.positions].map(([id, position]) => [id, position.clone()]));
  await user.click(screen.getByRole('button', { name: 'Map overview' }));
  await user.click(screen.getByRole('button', { name: 'Replay' }));
  expect(harbor.positions.size).toBe(0);
  await user.click(screen.getByRole('button', { name: 'Back to live' }));
  await openWalk();
  expect(harbor.positions).toEqual(chosen);
  expect((await openHarbor()).getByRole('combobox')).toHaveProperty('value', work[3]!.id);
  await user.click(screen.getByRole('button', { name: 'Map overview' }));
  await user.click(screen.getByRole('button', { name: 'Explore' }));
  await user.selectOptions(screen.getByLabelText('Visit issue or pull request'), work[2]!.id);
  await openWalk();
  expect((await openHarbor()).getByRole('combobox')).toHaveProperty('value', work[2]!.id);
  expect(harbor.positions.get(work[2]!.id)).toEqual(chosen.get(work[2]!.id));
});

it.each(['on first arrival', 'after visiting a moored PR'])('sails the fourth eligible PR %s', async arrival => {
  const first = harborPullRequest(1);
  const second = harborPullRequest(2);
  const third = harborPullRequest(3);
  const fourth = harborPullRequest(4);
  const { harbor, sail } = harborFixture([first, second, third, fourth]);
  let controls = await openHarbor();
  if (arrival === 'after visiting a moored PR') {
    fireEvent.click(controls.getByRole('button', { name: 'PR #1' }));
    expect(screen.getByRole('heading', { name: 'github.com/crew/mill · PR #1' })).toBeTruthy();
    await openWalk();
    controls = await openHarbor();
  }

  const before = new Map([...harbor.positions].map(([id, position]) => [id, position.clone()]));
  expect([...before.keys()]).toEqual([first.id, second.id, third.id]);
  const picker = controls.getByRole('combobox', { name: 'Bring pull request to berth' });
  const option = within(picker).getByRole('option', { name: 'PR #4' });
  expect(option).toHaveProperty('value', fourth.id);
  fireEvent.change(picker, { target: { value: fourth.id } });
  expect(picker).toHaveProperty('value', fourth.id);
  expect(harbor.positions).toEqual(new Map([
    [fourth.id, before.get(first.id)], [second.id, before.get(second.id)], [third.id, before.get(third.id)],
  ]));

  const sailFourth = controls.getByRole('button', { name: 'Sail PR #4 under bridge' });
  fireEvent.click(sailFourth);
  fireEvent.click(sailFourth);
  fireEvent.click(controls.getByRole('button', { name: 'Sail PR #2 under bridge' }));
  expect(sail.mock.calls.map(([id]) => id)).toEqual([fourth.id]);
  expect(harbor.sailing).toBe(true);
  expect(picker).toHaveProperty('disabled', true);
  harbor.advance(performance.now() + 900, true);
  expect(harbor.positions.get(third.id)).toEqual(before.get(third.id));
  expect(harbor.positions.get(second.id)).toEqual(before.get(second.id));
  expect(harbor.positions.get(fourth.id)).not.toEqual(before.get(first.id));
});

it.each(['github.com/crew/mill', 'gitlab.com/crew/mill', 'github.com/crew/yard'])(
  'labels, sails and visits PR #7 at %s',
  async scope => {
    const work = [harborPullRequest(7), harborPullRequest(7, 'gitlab.com'), harborPullRequest(7, 'github.com', 'crew/yard')];
    const { harbor } = harborFixture(work);
    const controls = await openHarbor();
    const label = 'PR #7 · ' + scope;
    // Two of these repositories share a pier. The picker brings either one in.
    fireEvent.change(controls.getByRole('combobox'), { target: { value: scope + '#7' } });
    const visit = controls.getByRole('button', { name: label });
    const sailLabel = 'Sail ' + label + ' under bridge';
    const sail = controls.getByRole('button', { name: sailLabel });
    expect(visit.textContent).toBe(label);
    expect(sail.textContent).toBe(sailLabel);
    const before = new Map([...harbor.positions].map(([id, position]) => [id, position.clone()]));
    fireEvent.click(sail);
    expect(harbor.sailing).toBe(true);
    harbor.advance(performance.now() + 900, true);
    const moved = [...harbor.positions].filter(([id, position]) =>
      !position.equals(before.get(id)!));
    expect(moved.map(([id]) => id)).toEqual([scope + '#7']);

    fireEvent.click(visit);
    expect(screen.getByRole('heading', { name: scope + ' · PR #7' })).toBeTruthy();
  },
);

function followWork(readMap: NonNullable<ProjectWork['readMap']>) {
  return {
    readMap, readIssues: vi.fn(), inspectPath: vi.fn(), currentActorId: active.id, startOnFoot: true,
    journey: { switched: true, projectChanged: false, place: vi.fn() },
  };
}

function runFrames(count: number) {
  const now = window.performance.now();
  act(() => {
    for (let i = 0; i < count; ++i) {
      const pending = [...frames.values()];
      frames.clear();
      pending.forEach(callback => callback(now + 50 * i));
    }
  });
}

const rowan: Actor = {
  ...active, id: 'rowan', threadId: 'rowan-thread', parentId: active.id, link: 'linked', name: 'Rowan',
  files: [{ ...active.files![0]!, path: 'child/tools.ts' }],
};

async function followResident() {
  fireEvent.click(await within(await screen.findByRole('complementary', { name: 'Agent details' }))
    .findByRole('button', { name: 'Follow in world' }));
  await act(() => vi.dynamicImportSettled());
  return standingWalk();
}

it.each(['during lookup', 'at the gate'])('keeps surveyed gates when all residents leave %s', async stage => {
  let finish!: (page: RepositorySurvey) => void;
  let lookup: AbortSignal | undefined;
  const readMap = vi.fn(async ({ locate }: MapQuery, signal: AbortSignal) => {
    if (!locate) return projectMap([entry('quiet.ts')]);
    lookup = signal;
    return new Promise<RepositorySurvey>(resolve => { finish = resolve; });
  });
  const inspectPath = vi.fn();
  const work = { readMap, inspectPath };
  const view = render(squad(work, { ...live, actors: [active, rowan] }, rowan.id));
  const walk = await followResident();
  const ui = within(walk);
  await ui.findByRole('option', { name: 'quiet.ts' });
  await waitFor(() => expect(lookup).toBeDefined());
  if (stage === 'at the gate') {
    await act(async () => finish(projectMap([{ ...entry('child/tools.ts'), ordinal: 0 }, entry('quiet.ts')])));
    await waitFor(() => expect(walk.dataset.follow).toBe('walking'));
    runFrames(2);
    expect(ui.getByRole('button', { name: 'Visit Rowan · gate · rowan-thread' })).toBeTruthy();
  }

  view.rerender(squad(work));
  expect(screen.getByRole('group', { name: 'Walk Bramblewick' })).toBe(walk);
  expect(ui.getByRole('option', { name: 'quiet.ts' })).toHaveProperty(
    'value', JSON.stringify(['path', 'project', 'quiet.ts']));
  expect(walk.dataset.follow).toBeUndefined();
  expect(ui.queryByRole('button', { name: /Follow Rowan|Visit Rowan/ })).toBeNull();
  if (stage === 'during lookup') {
    expect(lookup!.aborted).toBe(true);
    await act(async () => finish(projectMap([{ ...entry('late.ts'), ordinal: 0 }])));
    expect(ui.queryByRole('option', { name: 'late.ts' })).toBeNull();
  } else {
    walkTo(walk, 'ArrowDown');
  }

  chooseFootpath(walk, 'quiet.ts');
  walkTo(walk, 'ArrowUp');
  fireEvent.click(ui.getByRole('button', { name: 'Inspect file' }));
  expect(inspectPath).toHaveBeenCalledExactlyOnceWith('quiet.ts');

  const replacement = { ...rowan, threadId: 'replacement-thread', name: 'Replacement' };
  const late = followWork(readMap);
  view.rerender(squad({ ...late, journey: { ...late.journey, switched: false }, currentActorId: replacement.id },
    { ...live, actors: [replacement] }));
  await ui.findByRole('option', { name: 'quiet.ts' });
  expect(walk.dataset.follow).toBeUndefined();
  expect(readMap.mock.calls.flatMap(([query]) => query.locate ?? [])).toEqual(['child/tools.ts']);
});

it.each([
  { checkoutId: 'foreign', branch: 'main' },
  { checkoutId: 'project', branch: 'foreign' },
])('refuses $checkoutId $branch after the last resident leaves and a fresh reader resolves', async foreign => {
  const original = projectMap([entry('old.ts')]);
  const first = vi.fn<NonNullable<ProjectWork['readMap']>>().mockResolvedValueOnce(original);
  let finish!: (page: RepositorySurvey) => void;
  first.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const view = render(squad({ startOnFoot: true, currentActorId: active.id, readMap: first },
    { ...live, actors: [active] }));
  const walk = await standingWalk();
  const ui = within(walk);
  await ui.findByRole('option', { name: 'old.ts' });
  fireEvent(document, new Event('visibilitychange'));
  await waitFor(() => expect(first).toHaveBeenCalledTimes(2));

  const outside = vi.fn(async () => projectMap([entry('foreign.ts')], 0, foreign));
  view.rerender(squad({ startOnFoot: true, readMap: outside }));
  expect(first.mock.lastCall![1].aborted).toBe(true);
  expect(ui.queryByRole('option', { name: 'old.ts' })).toBeNull();
  await ui.findByText('These streets were read from another checkout or branch.');
  expect(ui.queryByRole('option', { name: 'foreign.ts' })).toBeNull();
  await act(async () => finish(projectMap([entry('late.ts')])));
  expect(ui.queryByRole('option', { name: 'late.ts' })).toBeNull();

  const matching = vi.fn(async () => projectMap([entry('current.ts')]));
  view.rerender(squad({ startOnFoot: true, readMap: matching }));
  expect(ui.queryByRole('option', { name: 'old.ts' })).toBeNull();
  expect(await ui.findByRole('option', { name: 'current.ts' })).toHaveProperty(
    'value', JSON.stringify(['path', 'project', 'current.ts']));
  expect(ui.queryByRole('option', { name: 'foreign.ts' })).toBeNull();
  expect(ui.queryByRole('option', { name: 'late.ts' })).toBeNull();

  const newActor = { ...active, id: 'next', threadId: 'next-thread', checkout: {
    id: foreign.checkoutId, name: 'Next checkout', branch: foreign.branch,
  } };
  const actors = { ...live, actors: [newActor] };
  const wrongReader = vi.fn(async () => projectMap([entry('wrong.ts')]));
  view.rerender(squad({ startOnFoot: true, currentActorId: newActor.id, readMap: wrongReader }, actors));
  await ui.findByText('This thread’s checkout has changed. Reopen the thread to refresh its streets.');
  expect(ui.queryByRole('option', { name: 'wrong.ts' })).toBeNull();
  const next = vi.fn(async () => projectMap([entry('next.ts')], 0, foreign));
  view.rerender(squad({ startOnFoot: true, currentActorId: newActor.id, readMap: next }, actors));
  expect(await ui.findByRole('option', { name: 'next.ts' })).toHaveProperty(
    'value', JSON.stringify(['path', foreign.checkoutId, 'next.ts']));
});

it('opens a surveyed project before its first resident is listed', async () => {
  const readMap = vi.fn(async () => projectMap([entry('quiet.ts')]));
  render(squad({ startOnFoot: true, currentActorId: active.id, readMap }));
  const walk = await standingWalk();
  expect(await within(walk).findByRole('option', { name: 'quiet.ts' })).toHaveProperty(
    'value', JSON.stringify(['path', 'project', 'quiet.ts']));
  expect(walk.dataset.follow).toBeUndefined();
});

it('follows the chosen resident across edits and reads on foot until explicitly interrupted', async () => {
  const readMap = vi.fn(async ({ locate }: MapQuery) => projectMap(locate
    ? [{ ...entry(locate), ordinal: 0 }] : [entry('lib', true)]));
  const inspectPath = vi.fn();
  const work = { readMap, inspectPath, currentActorId: active.id };
  const view = render(squad(work, { ...live, actors: [active, rowan] }, rowan.id));
  const walk = await followResident();
  const ui = within(walk);
  async function arrive(path: string, reason: string) {
    await waitFor(() => expect(walk.dataset.follow).toBe('walking'));
    runFrames(2);
    expect(walk.dataset.zone).toBe('Gate');
    expect(ui.getByRole('status').textContent).toContain('Rowan · ' + reason);
    expect(ui.getByRole('region', { name: 'Doorstep' }).textContent).toContain(path);
    expect(ui.getByRole('button', { name: 'Visit Rowan · gate · rowan-thread' })).toBeTruthy();
  }
  const reading: Actor = { ...rowan, tools: [{ id: 'read', kind: 'command', status: 'completed',
    at: '2026-09-01T00:00:01Z', checkoutId: 'project', fileAccess: { kind: 'read', paths: ['src/focus.ts'] } }] };
  await arrive('child/tools.ts', 'Last edit');
  view.rerender(squad(work, { ...live, actors: [active, reading] }, rowan.id));
  await arrive('src/focus.ts', 'Last read');
  fireEvent.click(ui.getByRole('button', { name: 'Stop' }));
  view.rerender(squad(work, { ...live, actors: [active, rowan] }, rowan.id));
  runFrames(10);
  expect(walk.dataset.follow).toBe('paused');
  expect(readMap.mock.calls.flatMap(([query]) => query.locate ?? [])).toEqual(['child/tools.ts', 'src/focus.ts']);
  fireEvent.click(ui.getByRole('button', { name: 'Follow Rowan' }));
  await arrive('child/tools.ts', 'Last edit');
  expect(inspectPath).not.toHaveBeenCalled();
});

it('identifies a home as a fallback when there is no confirmed file location', async () => {
  const unknown: Actor = { ...rowan, historyIncomplete: true, editsIncomplete: true };
  render(squad({ currentActorId: active.id }, { ...live, actors: [active, unknown] }, rowan.id));
  const walk = await followResident();
  await waitFor(() => expect(walk.dataset.follow).toBe('walking'));
  runFrames(2);
  expect(walk.dataset.zone).toBe('Gate');
  expect(within(walk).getByRole('status').textContent).toContain('Rowan · Home · work location unknown');
  expect(within(walk).queryByText('child/tools.ts')).toBeNull();
});

it('revokes resident travel and both follow controls when actor observations become unavailable', async () => {
  let signal: AbortSignal | undefined;
  const readMap = vi.fn(async (query: MapQuery, abort: AbortSignal): Promise<RepositorySurvey> => {
    if (!query.locate) return projectMap([entry('child', true)]);
    signal = abort;
    return new Promise(resolve => abort.addEventListener('abort', () => resolve(projectMap([]))));
  });
  const work = { readMap, currentActorId: active.id };
  const partial: Squad = { ...live, actors: [active, rowan], coverage: { ...live.coverage, actors: 'partial' } };
  const view = render(squad(work, partial, rowan.id));
  const walk = await followResident();
  await waitFor(() => expect(signal).toBeDefined());
  const unavailable: Squad = { ...partial, coverage: { ...live.coverage, actors: 'unavailable' } };
  view.rerender(squad(work, unavailable, rowan.id));
  expect(signal!.aborted).toBe(true);
  expect(walk.dataset.follow).toBeUndefined();
  fireEvent.click(within(walk).getByRole('button', { name: 'Map overview' }));
  expect(screen.queryByRole('button', { name: 'Follow in world' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Agent details' }));
  expect(screen.queryByRole('button', { name: 'Follow in world' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Close details' }));
  view.rerender(squad(work, partial, rowan.id));
  expect(screen.getByRole('button', { name: 'Follow in world' })).toBeTruthy();
  const resumed = await openWalk();
  expect(resumed.dataset.follow).toBeUndefined();
  expect(readMap.mock.calls.flatMap(([query]) => query.locate ?? [])).toEqual(['child/tools.ts']);
});

it('cancels the walk if another thread takes the same actor ID during a lookup', async () => {
  let finish!: (page: RepositorySurvey) => void;
  let signal: AbortSignal | undefined;
  const readMap = vi.fn(async (query: MapQuery, abort: AbortSignal): Promise<RepositorySurvey> => {
    if (!query.locate) return projectMap([entry('child', true)]);
    signal = abort;
    return new Promise(resolve => { finish = resolve; });
  });
  const work = { readMap, currentActorId: active.id };
  const view = render(squad(work, { ...live, actors: [active, rowan] }, rowan.id));
  const walk = await followResident();
  await waitFor(() => expect(signal).toBeDefined());
  const other = { ...rowan, threadId: 'replacement-thread' };
  view.rerender(squad(work, { ...live, actors: [active, other] }, rowan.id));
  expect(signal!.aborted).toBe(true);
  await act(async () => finish(projectMap([{ ...entry('child/tools.ts'), ordinal: 0 }])));
  runFrames(10);
  expect(walk.dataset.follow).toBe('unknown');
  expect(walk.dataset.zone).toBe('Market square');
  expect(readMap.mock.calls.flatMap(([query]) => query.locate ?? [])).toEqual(['child/tools.ts']);
});

it('does not transfer a requested follow to another checkout for the same thread', async () => {
  const readMap = vi.fn(async ({ locate }: MapQuery) => projectMap(locate
    ? [{ ...entry(locate), ordinal: 0 }] : [entry('child', true)]));
  const work = { readMap, currentActorId: active.id };
  const viewFor = (resident: Actor) => squad(work, { ...live, actors: [active, resident] }, rowan.id);
  const view = render(viewFor(rowan));
  const walk = await followResident();
  await waitFor(() => expect(walk.dataset.follow).toBe('walking'));
  view.rerender(viewFor({ ...rowan, checkout: { ...rowan.checkout!, branch: 'other' } }));
  expect(walk.dataset.follow).toBe('unknown');
  expect(readMap.mock.calls.flatMap(([query]) => query.locate ?? [])).toEqual(['child/tools.ts']);
});

it.each([
  { stage: 'lookup', digest: 'b'.repeat(64) },
  { stage: 'lookup', digest: undefined },
  { stage: 'approach', digest: 'b'.repeat(64) },
  { stage: 'approach', digest: undefined },
])('withdraws resident follow in $stage when the physical checkout digest becomes $digest', async ({ stage, digest }) => {
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
  const original = 'a'.repeat(64);
  const lead = { ...active, checkout: { ...active.checkout!, digest: original } };
  const path = rowan.files![0]!.path;
  const viewFor = (current: string | undefined) => squad(work, { ...live, actors: [lead, {
    ...rowan, checkout: { id: 'project', branch: 'main', name: 'Example', ...(current && { digest: current }) },
  }] }, rowan.id);
  let finish!: (page: RepositorySurvey) => void;
  let started!: (signal: AbortSignal) => void;
  const lookup = new Promise<AbortSignal>(resolve => { started = resolve; });
  const readMap = vi.fn(async ({ locate }: MapQuery, signal: AbortSignal) => {
    if (!locate) return projectMap([entry('child', true)]);
    started(signal);
    return new Promise<RepositorySurvey>(resolve => { finish = resolve; });
  });
  const work = { readMap, currentActorId: active.id };
  const view = render(viewFor(original));
  const walk = await followResident();
  const signal = await lookup;
  const page = projectMap([{ ...entry(path), ordinal: 0 }]);

  if (stage === 'approach') {
    await act(async () => finish(page));
    await waitFor(() => expect(walk.dataset.follow).toBe('walking'));
    runFrames(14);
    expect(walk.dataset.zone).toBe('Approach');
  }

  view.rerender(viewFor(digest));
  expect(signal.aborted).toBe(true);
  expect(walk.dataset.follow).toBe('unknown');
  if (stage === 'lookup') await act(async () => finish(page));
  runFrames(260);
  expect(walk.dataset.zone).not.toBe('Gate');
  expect(readMap.mock.calls.flatMap(([query]) => query.locate ?? [])).toEqual([path]);
});

it('retries a blocked lookup once when a newer edit names the same file', async () => {
  const edit = rowan.files![0]!;
  const path = edit.path;
  let available = false;
  const readMap = vi.fn(async ({ locate }: MapQuery) => locate
    ? projectMap(available ? [{ ...entry(path), ordinal: 0 }] : [])
    : projectMap([entry('child', true)]));
  const work = { readMap, currentActorId: active.id };
  const viewFor = (resident: Actor) => squad(work, { ...live, actors: [active, resident] }, rowan.id);
  const view = render(viewFor(rowan));
  const walk = await followResident();
  const lookups = () => readMap.mock.calls.flatMap(([query]) => query.locate ?? []);
  await waitFor(() => expect(walk.dataset.follow).toBe('blocked'));
  expect(lookups()).toEqual([path]);
  available = true;
  view.rerender(viewFor({ ...rowan, files: [edit, { ...edit, id: 'retry', at: '2026-09-01T00:00:03Z' }] }));
  await waitFor(() => expect(walk.dataset.follow).toBe('walking'));
  runFrames(8);
  expect(walk.dataset.zone).toBe('Gate');
  expect(lookups()).toEqual([path, path]);
});

it.each(['Stop', 'Walk forward'])('keeps %s in effect when a new edit arrives at the same file', async control => {
  const edit = rowan.files![0]!;
  const path = edit.path;
  let signal: AbortSignal | undefined;
  const readMap = vi.fn(async ({ locate }: MapQuery, abort: AbortSignal) => {
    if (!locate) return projectMap([entry('child', true)]);
    if (control === 'Walk forward') return projectMap([]);
    signal = abort;
    return new Promise<RepositorySurvey>(resolve => abort.addEventListener('abort', () => resolve(projectMap([]))));
  });
  const work = { readMap, currentActorId: active.id };
  const viewFor = (resident: Actor) => squad(work, { ...live, actors: [active, resident] }, rowan.id);
  const view = render(viewFor(rowan));
  const walk = await followResident();
  if (control === 'Stop') await waitFor(() => expect(signal).toBeDefined());
  else await waitFor(() => expect(walk.dataset.follow).toBe('blocked'));
  fireEvent.click(within(walk).getByRole('button', { name: control }));
  if (control === 'Stop') expect(signal!.aborted).toBe(true);

  view.rerender(viewFor({ ...rowan, files: [edit, { ...edit, id: 'retry', at: '2026-09-01T00:00:03Z' }] }));
  runFrames(10);
  expect(walk.dataset.follow).toBe('paused');
  expect(walk.dataset.zone).not.toBe('Gate');
  expect(readMap.mock.calls.flatMap(([query]) => query.locate ?? [])).toEqual([path]);
});

it('refuses to locate a follow target on a different branch even when paths match', async () => {
  const foreign = { ...rowan, checkout: { ...rowan.checkout!, branch: 'other' } };
  const readMap = vi.fn(async (_: MapQuery) => projectMap([entry('child/tools.ts')]));
  render(squad({ readMap, currentActorId: active.id }, { ...live, actors: [active, foreign] }, rowan.id));
  const walk = await followResident();
  await waitFor(() => expect(walk.dataset.follow).toBe('blocked'));
  runFrames(10);
  expect(walk.dataset.zone).toBe('Market square');
  expect(within(walk).getByText('Different checkout or branch')).toBeTruthy();
  expect(readMap.mock.calls.some(([query]) => query.locate)).toBe(false);
});

it('keeps the player in place until a stale or ambiguous resident observation is replaced', async () => {
  const path = rowan.files![0]!.path;
  const readMap = vi.fn(async ({ locate }: MapQuery) => projectMap(locate
    ? [{ ...entry(locate), ordinal: 0 }] : [entry('child', true)]));
  const work = { readMap, currentActorId: active.id };
  const viewFor = (resident: Actor) => squad(work, { ...live, actors: [active, resident] }, rowan.id);
  const edit = rowan.files![0]!;
  const view = render(viewFor({ ...rowan, files: [{ ...edit, revision: 'old' }] }));
  const walk = await followResident();
  const ui = within(walk);
  await ui.findByText('Work was observed at a different revision');
  expect(walk.dataset.follow).toBe('blocked');
  expect(walk.dataset.zone).toBe('Market square');

  view.rerender(viewFor({ ...rowan, files: [edit, { ...edit, path: 'child/neighbor.ts' }] }));
  await ui.findByText('Work location is missing or ambiguous');
  expect(walk.dataset.zone).toBe('Market square');
  expect(readMap.mock.calls.flatMap(([query]) => query.locate ?? [])).toEqual([]);

  view.rerender(viewFor({ ...rowan, files: [{ ...edit, revision: 'head' }] }));
  await waitFor(() => expect(walk.dataset.follow).toBe('walking'));
  runFrames(2);
  expect(walk.dataset.zone).toBe('Gate');
  expect(ui.getByRole('region', { name: 'Doorstep' }).textContent).toContain(path);
  expect(readMap.mock.calls.flatMap(([query]) => query.locate ?? [])).toEqual([path]);
});

it('walks to an observed edit on the real street without opening source or taking typing focus', async () => {
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
  const work = followWork(async query => query.locate
    ? { ...projectMap([{ ...entry('lib/active.ts'), ordinal: 12 }]), total: 13 }
    : projectMap([entry('lib', true)]));
  const select = vi.fn();
  render(<><input aria-label="Message" autoFocus /><SquadView model={{ ...live, actors: [active] }}
    projectWork={work} selectedId={null} onSelect={select} /></>);
  const walk = await standingWalk();
  await within(walk).findByText('Following Aster');
  await within(walk).findByRole('option', { name: 'lib/active.ts' });
  runFrames(14);
  expect(walk.dataset.zone).toBe('Approach');
  expect(document.activeElement).toBe(screen.getByRole('textbox'));
  runFrames(180);
  expect(walk.dataset.zone).toBe('Gate');
  expect(within(walk).getByRole('region', { name: 'Doorstep' }).textContent).toContain('Aster');
  expect(select).not.toHaveBeenCalled();
  expect(work.inspectPath).not.toHaveBeenCalled();
});

it('manual movement cancels a pending follow and invalidates its eventual street result', async () => {
  let finish!: (page: RepositorySurvey) => void;
  let signal: AbortSignal | undefined;
  const work = followWork(async (query, abort) => {
    if (!query.locate) return projectMap([entry('lib', true)]);
    signal = abort;
    return new Promise(resolve => { finish = resolve; });
  });
  render(squad(work, { ...live, actors: [active] }));
  const walk = await standingWalk();
  await waitFor(() => expect(signal).toBeDefined());
  fireEvent.click(within(walk).getByRole('button', { name: 'Walk forward' }));
  expect(signal!.aborted).toBe(true);
  await act(async () => finish(projectMap([{ ...entry('lib/active.ts'), ordinal: 0 }])));
  runFrames(100);
  expect(walk.dataset.zone).toBe('Approach');
  expect(within(walk).getByRole('button', { name: 'Follow Aster' })).toBeTruthy();
  expect(work.inspectPath).not.toHaveBeenCalled();
});

it('withdraws arrival when a refreshed street loses the file or changes checkout authority', async () => {
  let page = projectMap([{ ...entry('lib/active.ts'), ordinal: 0 }]);
  const work = followWork(async () => page);
  render(squad(work, { ...live, actors: [active] }));
  const walk = await standingWalk();
  await waitFor(() => expect(walk.dataset.follow).toBe('walking'));
  runFrames(2);
  expect(walk.dataset.follow).toBe('arrived');
  async function refresh(next: RepositorySurvey, phase: string) {
    page = next;
    fireEvent(document, new Event('visibilitychange'));
    await waitFor(() => expect(walk.dataset.follow).toBe(phase));
  }
  const original = page;
  await refresh(projectMap([]), 'blocked');
  expect(within(walk).queryByText('Aster · Last edit')).toBeNull();
  await refresh({ ...original, head: 'new-head' }, 'walking');
  runFrames(2);
  expect(walk.dataset.follow).toBe('arrived');
  await refresh({ ...page, source: 'workspace' }, 'blocked');
  expect(work.inspectPath).not.toHaveBeenCalled();
});

it('walks from the last known door to a newer observation, then to an explicitly visited teammate', async () => {
  const map = vi.fn(async ({ locate }: MapQuery) => projectMap(locate
    ? [{ ...entry(locate), ordinal: 0 }] : [entry('lib', true)]));
  const work = { ...followWork(map), followFile: 'readme.md' };
  const helper: Actor = {
    ...active, id: 'child', threadId: 'helper', parentId: active.id, link: 'linked', name: 'Rowan',
    files: [{ ...active.files![0]!, path: 'child/tools.ts' }],
  };
  const next: Actor = { ...active, tools: [{ id: 'read', kind: 'command', status: 'completed',
    at: '2026-09-01T00:00:01Z', checkoutId: 'project', fileAccess: { kind: 'read', paths: ['src/focus.ts'] } }] };
  const view = render(squad(work, { ...live, actors: [active, helper] }));
  const walk = await standingWalk();
  async function arrive(path: string, sign: string) {
    await waitFor(() => expect(walk.dataset.follow).toBe('walking'));
    runFrames(2);
    expect(walk.dataset.zone).toBe('Gate');
    expect(within(walk).getByRole('status').textContent).toContain(path);
    expect(within(walk).getByRole('status').textContent).toContain(sign);
  }
  await arrive('readme.md', 'Aster · Selected file');
  const first = walk.dataset.distance;
  view.rerender(squad(work, { ...live, actors: [next, helper] }));
  await waitFor(() => expect(walk.dataset.follow).toBe('walking'));
  expect(walk.dataset.distance).toBe(first);
  await arrive('src/focus.ts', 'Aster · Last read');
  const operator = { actorId: next.id, targetActorId: helper.id, state: 'subagent' as const };
  view.rerender(squad({ ...work, operator }, { ...live, actors: [next, helper] }));
  await arrive('child/tools.ts', 'Rowan · Last edit');
  view.rerender(squad(work, { ...live, actors: [next, helper] }));
  runFrames(10);
  expect(within(walk).getByRole('status').textContent).toContain('Rowan · Last edit');
  expect(work.inspectPath).not.toHaveBeenCalled();
  expect(map.mock.calls.flatMap(([query]) => query.locate ?? [])).toEqual(['readme.md', 'src/focus.ts', 'child/tools.ts']);
});

it('stays put when the user opens the file where they stand, and walks to another one', async () => {
  const work = followWork(async ({ locate }) => projectMap([{ ...entry(locate ?? 'lib/active.ts'), ordinal: 0 }]));
  const reading = (path: string) => squad({ ...work, operator: { actorId: active.id, state: 'file' as const, path } }, { ...live, actors: [active] });
  const view = render(squad(work, { ...live, actors: [active] }));
  const walk = await standingWalk();
  await waitFor(() => { runFrames(2); expect(walk.dataset.follow).toBe('arrived'); });
  walkTo(walk, 'ArrowDown');
  walkTo(walk, 'ArrowUp');
  expect(walk.dataset).toMatchObject({ zone: 'Gate', follow: 'paused' });
  view.rerender(reading('lib/active.ts'));
  await act(async () => {});
  expect(walk.dataset.follow).toBe('paused');
  view.rerender(reading('lib/next.ts'));
  await waitFor(() => expect(walk.dataset.follow).toBe('walking'));
});

/** Feeds the world as the plugin does: one journey and one set of readers for each thread. */
function threadsInHand(read: (actor: Actor, query: MapQuery) => RepositorySurvey) {
  const begin = journeys(), bridge = crossing();
  const stays = new Map<string, ProjectWork>();
  return (actor: Actor, actors: Actor[], selectedId: string | null = null) => {
    let work = stays.get(actor.id);
    if (!work) {
      const { journey, activate } = begin(live.scope, actor.id, stays.size > 0);
      activate();
      stays.set(actor.id, work = { startOnFoot: true, currentActorId: actor.id, journey, bridge, readMap: async query => read(actor, query) });
    }
    return squad(work, { ...live, actors }, selectedId);
  };
}
const briar: Actor = { ...active, id: 'briar', threadId: 'briar-thread', name: 'Briar',
  files: [{ ...active.files![0]!, path: 'lib/next.ts' }] };

it('walks on to another thread on the same canvas, with its lens and a held key', async () => {
  const view = threadsInHand(({ files }, { locate }) => {
    const paths = ['lib/active.ts', 'lib/next.ts'];
    return projectMap((locate ? paths : ['lib/active.ts', files![0]!.path]).map((path, ordinal) => ({ ...entry(path), ordinal })));
  });
  const ui = render(view(active, [active, briar]));
  const walk = await standingWalk();
  const canvas = ui.container.querySelector('canvas');
  const world = vi.mocked(mountWorld).mock.results[0]!.value as ReturnType<typeof mountWorld>;
  const closeWorld = vi.spyOn(world, 'close');
  await waitForFootpath(walk, 'lib/active.ts');
  chooseFootpath(walk, 'lib/active.ts');
  walk.focus();
  fireEvent.keyDown(walk, { key: 'ArrowUp' });
  runFrames(4);
  walk.setPointerCapture = vi.fn();
  fireEvent.pointerDown(walk, { pointerId: 1, button: 0, clientX: 100, clientY: 100 });
  fireEvent.pointerMove(walk, { pointerId: 1, buttons: 1, clientX: 60, clientY: 90 });
  fireEvent.pointerUp(walk, { pointerId: 1 });
  const [before, , lens] = position.mock.lastCall!;
  expect(before.distance).toBeGreaterThan(0);
  expect(lens.yaw).not.toBe(0);

  ui.rerender(view(briar, [active, briar]));
  const [after, , kept] = position.mock.lastCall!;
  expect(after).toMatchObject({ distance: before.distance, side: before.side, facing: before.facing });
  expect(kept).toEqual(lens);
  // The key was down before the thread changed. It keeps its walk, and the journey waits for its release.
  await waitFor(() => expect(walk.dataset.follow).toBe('walking'));
  runFrames(4);
  expect(position.mock.lastCall![0].distance).toBeGreaterThan(before.distance);
  expect(position.mock.lastCall![2]).toEqual(lens);
  fireEvent.keyUp(walk, { key: 'ArrowUp' });
  runFrames(3);
  expect(walk.dataset.follow).toBe('arrived');
  expect(walk.dataset.road).toBe(JSON.stringify(['path', 'project', 'lib/next.ts']));
  expect(within(walk).getByRole('region', { name: 'Doorstep' }).textContent).toContain('Briar');

  expect(screen.getByRole('group', { name: 'Walk Bramblewick' })).toBe(walk);
  expect(ui.container.querySelector('canvas')).toBe(canvas);
  // The world owns the WebGL context. It was built once and never closed.
  expect(mountWorld).toHaveBeenCalledOnce();
  expect(closeWorld).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
});

it('waits where it stands for a new thread in another checkout that the roster does not list yet', async () => {
  const elsewhere: Actor = { ...briar, checkout: { id: 'worktree', name: 'Worktree', branch: 'topic' },
    files: [{ ...briar.files![0]!, checkoutId: 'worktree' }] };
  const view = threadsInHand((actor, { locate }) => projectMap([{ ...entry(locate ?? actor.files![0]!.path), ordinal: 0 }], 0,
    { checkoutId: actor.checkout!.id, branch: actor.checkout!.branch! }));
  const ui = render(view(active, [active]));
  const walk = await standingWalk();
  await waitForFootpath(walk, 'lib/active.ts');
  chooseFootpath(walk, 'lib/active.ts');
  walkTo(walk, 'ArrowUp');
  const { distance } = position.mock.lastCall![0];

  ui.rerender(view(elsewhere, [active]));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 500)); });
  // Nothing of the last thread stays behind, and the walker does not go back to the square.
  expect(ui.container.textContent).not.toMatch(/Aster|active\.ts/);
  expect(position.mock.lastCall![0]).toMatchObject({ path: 'departure', distance });
  expect(walk.dataset.follow).not.toBe('arrived');

  ui.rerender(view(elsewhere, [active, elsewhere]));
  expect(position.mock.lastCall![0]).toMatchObject({ path: 'departure', distance });
  await waitFor(() => { runFrames(3); expect(walk.dataset.follow).toBe('arrived'); });
  expect(walk.dataset.road).toBe(JSON.stringify(['path', 'worktree', 'lib/next.ts']));
  expect(mountWorld).toHaveBeenCalledOnce();
});

it('drops a walk chosen for the last thread, and a new press ends the next journey while it waits', async () => {
  const view = threadsInHand(({ files }, { locate }) => {
    const paths = ['lib/active.ts', 'lib/next.ts'];
    return projectMap((locate ? paths : ['lib/active.ts', files![0]!.path]).map((path, ordinal) => ({ ...entry(path), ordinal })));
  });
  const ui = render(view(active, [active, briar]));
  const walk = await standingWalk();
  await waitForFootpath(walk, 'lib/active.ts');
  chooseFootpath(walk, 'lib/active.ts');
  walk.focus();
  fireEvent.keyDown(walk, { key: 'ArrowUp' });
  runFrames(2);
  ui.rerender(view(briar, [active, briar]));
  await waitFor(() => expect(walk.dataset.follow).toBe('walking'));
  fireEvent.keyDown(walk, { key: 'ArrowRight' });
  expect(walk.dataset.follow).toBe('paused');
  fireEvent.keyUp(walk, { key: 'ArrowRight' });
  fireEvent.keyUp(walk, { key: 'ArrowUp' });
  const stopped = position.mock.lastCall![0];
  runFrames(20);
  expect(position.mock.lastCall![0]).toEqual(stopped);
  // Another thread is another journey, whatever was said about the last one.
  const cleo = { ...briar, id: 'cleo', threadId: 'cleo-thread', name: 'Cleo' };
  ui.rerender(view(cleo, [active, briar, cleo]));
  await waitFor(() => { runFrames(3); expect(walk.dataset.follow).toBe('arrived'); });
  expect(within(walk).getByRole('status').textContent).toContain('Cleo');
});

it('closes the details opened for the last thread and keeps the roster as it was', async () => {
  const view = threadsInHand(() => projectMap([entry('lib/next.ts')]));
  const ui = render(view(active, [active, briar], briar.id));
  const details = await screen.findByRole('complementary', { name: 'Agent details' });
  expect(details.textContent).toContain('Briar');
  ui.rerender(view(briar, [active, briar]));
  expect(screen.queryByRole('complementary')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Agents' }));
  expect(screen.getByRole('complementary', { name: 'Agents' }).textContent).toMatch(/Aster[^]*Briar/);
});

it('keeps the map open on a thread change and walks to the thread once the user goes on foot', async () => {
  const view = threadsInHand((_, { locate }) => projectMap([{ ...entry(locate ?? 'lib/next.ts'), ordinal: 0 }]));
  const ui = render(view(active, [active, briar]));
  const walk = await standingWalk();
  await waitForFootpath(walk, 'lib/next.ts');
  fireEvent.keyDown(walk, { key: 'm' });
  const resume = screen.getByRole('button', { name: 'Walk Bramblewick' });
  ui.rerender(view(briar, [active, briar]));
  expect(screen.getByRole('button', { name: 'Walk Bramblewick' })).toBe(resume);
  fireEvent.click(resume);
  const resumed = await standingWalk();
  await waitFor(() => { runFrames(3); expect(resumed.dataset.follow).toBe('arrived'); });
  expect(within(resumed).getByRole('status').textContent).toContain('Briar');
  expect(mountWorld).toHaveBeenCalledOnce();
});

it('keeps the connecting road out of the manual route picker and arrow cycle', async () => {
  const work = followWork(async ({ locate }) => projectMap([{ ...entry(locate ?? 'lib/active.ts'), ordinal: 0 }]));
  const bridge = parked({ pose: { path: 'departure', distance: 1, side: 0, facing: 1 },
    lane: { key: 'departure', label: 'Connecting road', x: -4.6, y: .33, z: 10.3, lane: 12, side: -1 } });
  render(squad({ ...work, bridge }, { ...live, actors: [active] }));
  const walk = await standingWalk();
  await waitFor(() => expect(walk.dataset.follow).toBe('walking'));
  runFrames(2);
  fireEvent.click(within(walk).getByRole('button', { name: 'Return to square' }));
  const paths = within(walk).getAllByRole('option');
  // The sign names the square. Its roads are the options of the list, and their number is not spelled out.
  expect(paths.length).toBeGreaterThan(0);
  expect(within(walk).getByRole('status').textContent).toContain('Market square');
  chooseFootpath(walk, paths[0]!.textContent!);
  fireEvent.keyDown(walk, { key: 'ArrowLeft' });
  expect((within(walk).getByRole('combobox', { name: 'Choose a road' }) as HTMLSelectElement).selectedIndex).toBe(paths.length - 1);
});

it('shows the scope of a partial unused candidate review at the owning gate and opens its source', async () => {
  const readMap = vi.fn(async () => projectMap([entry('docs', true), entry('tests', true)]));
  const readGraph = vi.fn<NonNullable<ProjectWork['readGraph']>>(async ({ checkoutId, head, reviewUnused }) => ({
    checkoutId, head, generation: 'checked', observedAt: 2, state: 'partial', nodes: [], edges: [],
    coverage: { filesIndexed: 2, filesListed: 127, truncated: true, unresolved: 0,
      limitations: ['Each candidate has no observed use and one whole-word match in Git-visible text.'] },
    ...(reviewUnused && { unused: { limited: true,
      candidates: [{ id: 'fn', path: 'docs/helper.rs', name: 'draft', startLine: 3 }],
    } }),
  }));
  const inspectPath = vi.fn();
  render(squad({ readIssues: vi.fn(), readMap, readGraph, inspectPath }));
  const walk = await openWalk();
  fireEvent.click(await within(walk).findByRole('button', { name: 'Code warnings' }));
  const sign = '⚠ docs · 1 unused candidate';
  await within(walk).findByRole('option', { name: sign });
  expect(within(walk).getByRole('option', { name: 'tests' })).toBeTruthy();
  fireEvent.click(within(walk).getByRole('button', { name: 'Find warning' }));
  expect(walk.dataset.zone).toBe('Gate');
  const gate = within(walk).getByRole('region', { name: 'Neighbourhood entrance' });
  fireEvent.click(within(gate).getByText('⚠ 1 unused candidate', { selector: 'summary' }));
  expect(gate.textContent).toContain('head · checked');
  expect(gate.textContent).toContain('Partial sample · TraceDecay has read 2 of 127 files');
  expect(gate.textContent).toContain('no observed use and one whole-word match in Git-visible text');
  expect(gate.textContent).toContain('Some review results were withheld.');
  fireEvent.click(within(gate).getByRole('button', { name: 'Inspect draft · docs/helper.rs:3' }));
  expect(inspectPath.mock.calls).toEqual([['docs/helper.rs']]);
  walkTo(walk, 'ArrowDown');
  fireEvent.click(within(walk).getByRole('button', { name: 'Code warnings' }));
  expect(within(walk).queryByRole('option', { name: sign })).toBeNull();
});

it('shows the scope of an empty unused candidate review without a marked gate', async () => {
  const readMap = vi.fn(async () => projectMap([entry('src', true)]));
  const limit = 'Only ASCII identifiers up to 128 characters were checked.';
  const readGraph: NonNullable<ProjectWork['readGraph']> = async ({ checkoutId, head, reviewUnused }) => ({
    checkoutId, head, generation: 'checked', observedAt: 2, state: 'partial', nodes: [], edges: [],
    coverage: { filesIndexed: 1, filesListed: 3, truncated: true, unresolved: 0, limitations: reviewUnused ? [limit] : [] },
    ...(reviewUnused && { unused: { limited: false, candidates: [] } }),
  });
  render(squad({ readIssues: vi.fn(), readMap, readGraph }));
  const ui = within(await openWalk());
  const toggle = await ui.findByRole('button', { name: 'Code warnings' });
  fireEvent.click(toggle);
  fireEvent.click(await ui.findByText('Review scope', { selector: 'summary' }));
  expect(ui.getByText('No warnings shown in this partial view')).toBeTruthy();
  expect(ui.getByText(limit)).toBeTruthy();
  fireEvent.click(toggle);
  expect(ui.queryByText(limit)).toBeNull();
});

async function openFileSearch(walk: HTMLElement) {
  const ui = within(walk);
  // The search disclosure arrives with the survey, after the coast is ready.
  const toggle = await waitFor(() => {
    const summary = ui.queryByText('Find file', { selector: 'summary' });
    if (!summary) throw new Error('Waiting for the Find file disclosure');
    return summary;
  }, { container: walk });
  fireEvent.click(toggle);
  return ui.getByRole('textbox', { name: 'Project file path' });
}

it('walks to an exact file in the same world with no residents and refuses changed checkouts', async () => {
  const inspectPath = vi.fn();
  const readMap = vi.fn(async ({ locate }: MapQuery) => locate
    ? { ...projectMap([{ ...entry(locate), ordinal: 12 }]), total: 13,
      checkoutId: locate.startsWith('foreign/') ? 'other' : 'project' }
    : projectMap([entry('src', true)]));
  render(squad({ readMap, inspectPath, startOnFoot: true }));
  const walk = await standingWalk();
  const go = async (path: string) => {
    const field = await openFileSearch(walk);
    fireEvent.keyDown(field, { key: 'm' });
    fireEvent.change(field, { target: { value: path } });
    fireEvent.click(within(walk).getByRole('button', { name: 'Walk to file' }));
  };
  await go('foreign/index.ts');
  await within(walk).findByText('Route unavailable');
  expect(within(walk).getByText('The checkout changed during the lookup.')).toBeTruthy();
  expect(walk.dataset.routeFailure).toBe('changed');
  expect(walk.dataset.zone).toBe('Market square');
  await go('src/main.ts');
  await within(walk).findByRole('option', { name: 'src/main.ts' });
  runFrames(3);
  expect(walk.dataset.zone).toBe('Gate');
  expect(within(walk).getByText('Selected file')).toBeTruthy();
  expect(within(walk).getByText('src/main.ts')).toBeTruthy();
  fireEvent.click(within(walk).getByRole('button', { name: 'Inspect file' }));
  expect(inspectPath.mock.calls).toEqual([['src/main.ts']]);
  await go('lib/util.ts');
  await waitFor(() => expect(walk.dataset.follow).toBe('walking'));
  runFrames(3);
  expect(walk.dataset.zone).toBe('Gate');
  expect(within(walk).getByText('lib/util.ts')).toBeTruthy();
  expect(inspectPath).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('group', { name: 'Walk Bramblewick' })).toBe(walk);
  expect(screen.queryByRole('button', { name: 'Repository' })).toBeNull();
});

async function findFile(readMap: NonNullable<ProjectWork['readMap']>, path: string) {
  render(squad({ readMap, inspectPath: vi.fn(), startOnFoot: true }));
  const walk = await standingWalk();
  async function search(path: string) {
    fireEvent.change(await openFileSearch(walk), { target: { value: path } });
    fireEvent.click(within(walk).getByRole('button', { name: 'Walk to file' }));
  }
  await search(path);
  return { walk, search };
}
const located = (path: string): RepositorySurvey => ({ ...projectMap([{ ...entry(path), ordinal: 0 }]) });
const unread = (code: string) => new Error('Repository map unavailable', { cause: { ok: false, code } });

it('finds a file after one lost survey read', async () => {
  let lookups = 0;
  const { walk } = await findFile(vi.fn(async ({ locate }: MapQuery) => {
    if (!locate) return projectMap([entry('src', true)]);
    // One Git step of a busy checkout ran out of time. The next survey answers.
    if (++lookups === 1) throw unread('plugin-error');
    return located(locate);
  }), 'src/main.ts');
  await within(walk).findByRole('option', { name: 'src/main.ts' }, { timeout: 4000 });
  runFrames(3);
  expect(walk.dataset.zone).toBe('Gate');
  expect(within(walk).queryByText('Route unavailable')).toBeNull();
  expect(lookups).toBe(2);
});

it('holds a file search until the project has its place on the map', async () => {
  let settle!: (claim: LandClaim) => void;
  const place = new Promise<LandClaim>(resolve => { settle = resolve; });
  const readMap = vi.fn(async ({ locate }: MapQuery) => locate ? located(locate) : projectMap([entry('src', true)]));
  const rows = [{ id: 'here', label: 'Here', group: 'Projects', generation: 'here' }];
  render(<SquadView model={live} selectedId={null} onSelect={vi.fn()}
    projectWork={{ readMap, inspectPath: vi.fn(), startOnFoot: true, startFile: 'src/main.ts' }}
    projectTravel={{ title: 'Here', places: rows, currentId: 'here', visit: vi.fn(), picker: null,
      readRegion: (_id, input) => readMap(input), readLand: () => place }} />);
  const walk = await screen.findByRole('group', { name: 'Walk Bramblewick' });
  await within(walk).findByText('Finding this project’s place on the map…');
  // Give an early search the time to look the file up and start walking.
  await act(() => new Promise(resolve => setTimeout(resolve, 100)));
  runFrames(3);
  expect(within(walk).queryByText('Route unavailable')).toBeNull();
  await act(async () => settle({ gate: 0, land: [{ band: 1, bands: 2, width: 1 }], settled: 1 }));
  await within(walk).findByRole('option', { name: 'src/main.ts' });
  runFrames(3);
  expect(walk.dataset.zone).toBe('Gate');
  expect(within(walk).getByText('src/main.ts')).toBeTruthy();
});

it.each([
  ['plugin-error', 'lookup', 'The file lookup could not be read.', 3],
  ['deadline', 'timeout', 'The file lookup took too long.', 3],
  ['forbidden', 'denied', 'Access to this checkout was withdrawn.', 1],
])('stops a search that keeps failing with %s and says why', async (code, failure, message, reads) => {
  let lookups = 0;
  const { walk } = await findFile(vi.fn(async ({ locate }: MapQuery) => {
    if (!locate) return projectMap([entry('src', true)]);
    lookups++;
    throw unread(code);
  }), 'src/main.ts');
  await within(walk).findByText('Route unavailable', {}, { timeout: 4000 });
  expect(within(walk).getByText(message)).toBeTruthy();
  expect(walk.dataset.routeFailure).toBe(failure);
  expect(lookups).toBe(reads);
  expect(walk.textContent).not.toContain(code);
}, 15_000);

it('says a file is missing without asking again', async () => {
  let lookups = 0;
  const { walk } = await findFile(vi.fn(async ({ locate }: MapQuery) => {
    if (locate) lookups++;
    return projectMap([entry('src', true)]);
  }), 'src/absent.ts');
  await within(walk).findByText('No file at this path in the checkout.');
  expect(lookups).toBe(1);
});

it('searches again from the new survey when a commit lands during the lookup', async () => {
  let head = 'head', lookups = 0;
  const { walk } = await findFile(vi.fn(async ({ locate }: MapQuery) => {
    if (locate && ++lookups === 1) head = 'next';
    return { ...(locate ? located(locate) : projectMap([entry('src', true)])), head };
  }), 'src/main.ts');
  await within(walk).findByRole('option', { name: 'src/main.ts' }, { timeout: 4000 });
  runFrames(3);
  expect(walk.dataset.zone).toBe('Gate');
  expect(lookups).toBe(2);
});

it('drops a slow lookup when another file is asked for', async () => {
  let answer!: (page: RepositorySurvey) => void;
  const slow = new Promise<RepositorySurvey>(resolve => { answer = resolve; });
  const signals: AbortSignal[] = [];
  const { walk, search } = await findFile(vi.fn(async ({ locate }: MapQuery, signal: AbortSignal) => {
    if (!locate) return projectMap([entry('src', true)]);
    signals.push(signal);
    return locate === 'src/slow.ts' ? slow : located(locate);
  }), 'src/slow.ts');
  await waitFor(() => expect(signals).toHaveLength(1));
  expect(walk.dataset.follow).toBe('finding');
  await search('src/main.ts');
  await within(walk).findByRole('option', { name: 'src/main.ts' });
  expect(signals[0]!.aborted).toBe(true);
  await act(async () => answer(located('src/slow.ts')));
  runFrames(3);
  expect(walk.dataset.zone).toBe('Gate');
  expect(within(walk).getByText('src/main.ts')).toBeTruthy();
  expect(within(walk).queryByRole('option', { name: 'src/slow.ts' })).toBeNull();
});

it('says a street of plain files has no code links and offers no retry', async () => {
  const graph = (noCode: boolean): NonNullable<ProjectWork['readGraph']> => async ({ checkoutId, head }) => ({
    checkoutId, head, generation: null, observedAt: 1, state: 'unavailable', nodes: [], edges: [],
    coverage: { filesIndexed: 0, filesListed: 2, truncated: false, unresolved: 0, limitations: [], ...(noCode && { noCode }) },
  });
  const readMap = async () => projectMap([entry('LICENSE'), entry('SECURITY.md')]);
  const { rerender } = render(squad({ readMap, readGraph: graph(true) }));
  const walk = await openWalk();
  await within(walk).findByRole('option', { name: 'LICENSE' });
  chooseFootpath(walk, 'LICENSE');
  walkTo(walk, 'ArrowUp');
  await within(walk).findByText('No supported code on this street, so its doors have no code links.');
  expect(within(walk).queryByRole('button', { name: 'Read links again' })).toBeNull();
  // A graph that failed to load is still worth another try.
  rerender(squad({ readMap, readGraph: graph(false) }));
  await within(walk).findByRole('button', { name: 'Read links again' });
});

it('keeps the start and the ending of a long name on its map plate and shows the whole path on focus', async () => {
  const paths = ['web/src/ChatMarkdown.browser.test.tsx', 'web/src/bootstrapThreadModel.browser.tsx', 'web/src/LICENSE'];
  render(squad({ readMap: async () => projectMap(paths.map(path => entry(path))) }));
  const walk = await openWalk();
  const keys = await Promise.all(paths.map(async name => (await within(walk).findByRole('option', { name }) as HTMLOptionElement).value));
  fireEvent.keyDown(walk, { key: 'm' });
  act(() => project({ level: 'home', detailed: 0, residents: 0, tags: keys.map((key, i) => ({ key: 'gate:' + key, x: 200, y: 100 * i })) }));
  const plates = paths.map(path => screen.getByRole('button', { name: 'Walk to ' + path }));
  expect(plates.map(plate => [...plate.children].map(part => part.textContent))).toEqual([
    ['ChatMarkdown.browser', '.test.tsx'], ['bootstrapThreadModel.browser', '.tsx'], ['LICENSE']]);
  expect(plates[0]!.lastElementChild!.className).toBe('td-town-gate-ending');
  const whole = () => document.querySelector('.td-town-gate-path')?.textContent;
  expect(whole()).toBeUndefined();
  fireEvent.focus(plates[0]!);
  expect(whole()).toBe(paths[0]);
  fireEvent.blur(plates[0]!);
  expect(whole()).toBeUndefined();
});

it('walks between checkout-specific doors without opening a page or using the original file actions', async () => {
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
  const visit = vi.fn();
  const placesRead = vi.fn(async () => ({ state: 'unavailable' as const }));
  const regionPlaces = vi.fn(() => placesRead);
  const places = ['first', 'second', 'third'].map(id => ({ id, label: id, group: 'Team' }));
  const readRegion = vi.fn(async (id: string, query: MapQuery) => projectMap(
    query.directory ? [entry('src/index.ts')] : [entry('src', true)], 0, { checkoutId: id + '-tree', branch: 'main' }));
  const readRegionGraph = vi.fn(async (id: string, { checkoutId, head }: { checkoutId: string; head: string | null }) => ({
    checkoutId, head: id === 'third' ? 'old' : head, generation: 'generation', state: 'partial' as const, observedAt: 1,
    nodes: [{ path: 'src/index.ts', kind: 'function', id: 'function' }], edges: [],
    coverage: { filesListed: 1, filesIndexed: 1, unresolved: 0, truncated: false, limitations: [] },
  }));
  const panel = (allowed: typeof places) => <SquadView model={live} onSelect={vi.fn()} selectedId={null}
    projectTravel={{ title: 'Projects', places: allowed, currentId: 'first', visit, readRegion, readRegionGraph, regionPlaces, picker: null }} />;
  const view = render(panel(places));
  const walk = await openWalk();
  const ui = within(walk);
  const gate = chooseFootpath(walk, 'Project · second');
  fireEvent.click(ui.getByRole('button', { name: 'Walk to gate' }));
  runFrames(30);
  expect(walk.dataset.zone).toBe('Approach');
  expect(readRegion).not.toHaveBeenCalled();
  runFrames(240);
  expect(walk.dataset.road).toBe(gate);
  expect(walk.dataset.zone).toBe('Gate');
  expect(document.activeElement).toBe(walk);
  await act(async () => { fireEvent.keyDown(walk, { key: 'Enter' }); });
  runFrames(30);
  expect(walk.dataset.zone).toBe('Approach');
  runFrames(200);
  expect(walk.dataset.road).toBe(JSON.stringify(['path', 'second-tree', 'src']));
  await act(async () => { fireEvent.click(ui.getByText('Walk into folder')); });
  runFrames(240);
  expect(walk.dataset.road).toBe(JSON.stringify(['path', 'second-tree', 'src/index.ts']));
  expect(readRegionGraph).toHaveBeenCalledWith('second', {
    checkoutId: 'second-tree', head: 'head', paths: ['src/index.ts'],
  }, expect.any(AbortSignal));
  const graphLabel = 'Verified static graph · runtime behavior not shown · 1 function';
  expect(ui.getByText(graphLabel)).toBeTruthy();
  expect(ui.queryByText('Inspect file')).toBeNull();
  expect(ui.getByText('Enter building').getAttribute('aria-keyshortcuts')).toBe('Enter');
  expect(placesRead).not.toHaveBeenCalled();
  await act(async () => { fireEvent.keyDown(walk, { key: 'Enter' }); });
  expect(regionPlaces).toHaveBeenCalledWith('second');
  expect(placesRead).toHaveBeenCalledExactlyOnceWith(
    { path: 'src/index.ts', checkoutId: 'second-tree', head: 'head' }, expect.any(AbortSignal));
  fireEvent.click(ui.getByText('Street'));
  fireEvent.change(ui.getByLabelText('Walk to another door'), { target: { value: JSON.stringify(['project', 'third']) } });
  runFrames(240);
  await act(async () => { fireEvent.click(ui.getByText('Walk into third')); });
  runFrames(240);
  expect(walk.dataset.road).toBe(JSON.stringify(['path', 'third-tree', 'src']));
  expect(ui.queryByText(graphLabel)).toBeNull();
  expect(ui.getByRole('option', { name: 'second · src' })).toBeTruthy();
  expect(visit).not.toHaveBeenCalled();
  view.rerender(panel(places.slice(0, 1)));
  expect(walk.isConnected).toBe(true);
  expect(ui.queryByText('Walk into folder')).toBeNull();
  expect(ui.queryByRole('option', { name: 'second · src' })).toBeNull();
});

it('keeps an open project room through a rename and a new project in its old lane', async () => {
  const { createHash } = await import('node:crypto');
  const path = 'src/kept.ts';
  const data = Buffer.from(JSON.stringify({
    format: 'bramblewick.program/1', analyzer: 'test', configuration: 'isolated', revision: 'head',
    limitations: [], dirty: false, files: [{
      path, digest: 'a'.repeat(64), status: 'analyzed', limitations: [], diagnostics: [],
      definitions: [{ id: 'keep', name: 'keep', line: 1, endLine: 2, owner: '', kind: 'function',
        exported: true, limitations: [], blocks: [{ id: 'body', exits: [], operations: [
          { id: 'output', kind: 'return', line: 2, endLine: 2, text: 'return 42' },
        ] }] }],
    }],
  }));
  const page = {
    state: 'page' as const, checkoutId: 'away-tree', head: 'head', gzip: false, offset: 0, next: null,
    data: data.toString('base64'), generation: createHash('sha256').update(data).digest('hex'),
  };
  const readPlaces = vi.fn<NonNullable<ProjectWork['readPlaces']>>(async () => page);
  const regionPlaces = () => (query: Parameters<typeof readPlaces>[0], signal: AbortSignal) => readPlaces(query, signal);
  const readRegion = vi.fn(async (id: string) => projectMap(
    id === 'away' ? [{ ...entry(path), parcel: 24 }, { ...entry('src/near.ts'), parcel: 0 }]
      : [{ ...entry('new.ts'), parcel: 12 }], 0, { checkoutId: id + '-tree', branch: 'main' }));
  const home = { id: 'home', label: 'Home', group: 'Team', generation: 'home-1' };
  const away = { id: 'away', label: 'Away', group: 'Team', generation: 'away-1' };
  const added = { id: 'added', label: 'Added', group: 'Team', generation: 'added-1' };
  const visit = vi.fn();
  const panel = (places: typeof away[]) => <SquadView model={live} onSelect={vi.fn()} selectedId={null}
    projectTravel={{ title: 'Home', places, currentId: home.id, visit, picker: null,
      regionPlaces, readRegion: id => readRegion(id) }} />;
  const view = render(panel([home, away]));
  const walk = await openWalk();
  const ui = within(walk);
  const door = JSON.stringify(['path', 'away-tree', path]);
  async function enter(label: string) {
    const picker = ui.queryByLabelText('Walk to another door');
    if (picker) {
      const option = within(picker).getByRole<HTMLOptionElement>('option', { name: 'Project · ' + label });
      fireEvent.change(picker, { target: { value: option.value } });
      runFrames(3);
    } else {
      chooseFootpath(walk, 'Project · ' + label);
      walkTo(walk, 'ArrowUp');
    }
    await act(async () => { fireEvent.click(ui.getByText('Walk into ' + label)); });
    runFrames(3);
  }
  await enter('Away');
  expect(walk.dataset.road).toBe(door);
  fireEvent.click(ui.getByRole('button', { name: 'Enter building' }));
  fireEvent.click(await ui.findByRole('button', { name: /^keep / }));
  expect(ui.getByText('return 42')).toBeTruthy();

  const renamed = { ...away, label: 'Renamed' };
  view.rerender(panel([home, renamed]));
  expect(walk.dataset.road).toBe(door);
  expect(within(ui.getByRole('region', { name: 'Project street' })).getByText('Renamed · ' + path)).toBeTruthy();
  expect(ui.queryByText('Away · ' + path)).toBeNull();
  expect(ui.getByText('return 42')).toBeTruthy();
  expect(ui.getByRole('option', { name: 'Renamed · src/near.ts' })).toBeTruthy();

  view.rerender(panel([home, renamed, added]));
  expect(walk.dataset.road).toBe(door);
  expect(walk.dataset.zone).toBe('Gate');
  expect(ui.getByText('return 42')).toBeTruthy();
  expect(readPlaces).toHaveBeenCalledOnce();
  expect(readRegion.mock.calls).toEqual([['away']]);

  fireEvent.click(ui.getByRole('button', { name: /Step closer/ }));
  expect(house.show.mock.lastCall?.[0]).toMatchObject({ path, definition: { id: 'keep' }, distance: 1.5 });
  fireEvent.click(ui.getByRole('button', { name: 'Street' }));
  await enter('Added');
  expect(walk.dataset.road).toBe(JSON.stringify(['path', 'added-tree', 'new.ts']));
  const visited = ui.getByRole<HTMLOptionElement>('option', { name: 'Renamed · ' + path });
  expect(visited.value).toBe(door);
  fireEvent.change(ui.getByLabelText('Walk to another door'), { target: { value: door } });
  runFrames(3);
  let respond!: (value: typeof page) => void;
  readPlaces.mockImplementationOnce(() => new Promise(resolve => { respond = resolve; }));
  fireEvent.click(ui.getByRole('button', { name: 'Enter building' }));
  const signal = readPlaces.mock.calls.at(-1)![1];
  expect(signal.aborted).toBe(false);
  view.rerender(panel([home, { ...renamed, generation: 'away-2' }, added]));
  expect(signal.aborted).toBe(true);
  await act(async () => respond(page));
  expect(ui.queryByRole('region', { name: 'Symbol directory' })).toBeNull();
  expect(ui.queryByRole('option', { name: 'Renamed · ' + path })).toBeNull();
  expect(ui.getByRole('option', { name: 'Added · new.ts' })).toBeTruthy();
});

it('walks between neighboring file gates by arrow or touch and offers other surveyed doors without opening them', async () => {
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
  const readMap = vi.fn(async () => projectMap([entry('a.ts'), entry('b.ts'), entry('c.ts')]));
  const readPlaces = vi.fn(), inspectPath = vi.fn();
  render(squad({ readMap, readPlaces, inspectPath }));
  const walk = await openWalk();
  const ui = within(walk);
  const address = (file: string) => JSON.stringify(['path', 'project', file]);
  await ui.findByRole('option', { name: 'b.ts' });
  chooseFootpath(walk, 'b.ts');
  fireEvent.keyDown(walk, { key: 'ArrowUp' });
  fireEvent.keyDown(walk, { key: 'ArrowRight' });
  runFrames(12);
  fireEvent.keyUp(walk, { key: 'ArrowRight' });
  fireEvent.keyUp(walk, { key: 'ArrowUp' });
  expect(walk.dataset.road).toBe(address('b.ts'));
  expect(walk.dataset.zone).toBe('Approach');
  walkTo(walk, 'ArrowUp');
  fireEvent.keyDown(walk, { key: 'ArrowRight' });
  fireEvent.keyUp(walk, { key: 'ArrowRight' });
  runFrames(12);
  expect(walk.dataset.zone).toBe('Approach');
  expect(ui.queryByRole('button', { name: 'Enter building' })).toBeNull();
  runFrames(90);
  expect(walk.dataset.road).toBe(address('c.ts'));
  expect(walk.dataset.zone).toBe('Gate');
  const previous = ui.getByRole('button', { name: 'Walk to previous door' });
  previous.setPointerCapture = vi.fn();
  for (const type of ['pointerdown', 'pointerup']) {
    const pointer = new MouseEvent(type, { bubbles: true, button: 0 });
    Object.defineProperty(pointer, 'pointerId', { value: 5 });
    fireEvent(previous, pointer);
  }
  runFrames(90);
  expect(walk.dataset.road).toBe(address('b.ts'));
  const picker = ui.getByLabelText('Walk to another door');
  expect(within(picker).queryByRole('option', { name: 'b.ts' })).toBeNull();
  fireEvent.change(picker, { target: { value: address('a.ts') } });
  runFrames(90);
  expect(walk.dataset.road).toBe(address('a.ts'));
  expect(walk.dataset.zone).toBe('Gate');
  expect(ui.getByRole('button', { name: 'Enter building' })).toBeTruthy();
  expect(readPlaces).not.toHaveBeenCalled();
  expect(inspectPath).not.toHaveBeenCalled();
  expect(readMap).toHaveBeenCalledOnce();
  expect(walk.isConnected).toBe(true);
});

it.each(['focused', 'streamed'])('finishes a walk to a %s door across project updates', async kind => {
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
  const page = projectMap([{ ...entry('main.ts'), ...(kind === 'streamed' && { parcel: 0 }) }]);
  const readMap = async () => page;
  const home = { id: 'here', label: 'Here', group: 'Walk' };
  const away = { id: 'away', label: 'Away', group: 'Walk' };
  const view = (places: typeof home[], refreshed = false) =>
    <SquadView model={live} selectedId={null} onSelect={vi.fn()} projectWork={{ startOnFoot: true, readMap }}
      projectTravel={{ title: 'Here', currentId: home.id, places, visit: vi.fn(), picker: null, readRegion: readMap,
        ...(refreshed && { regionPlaces: () => async () => ({ state: 'unavailable' as const }) }) }} />;
  const { rerender } = render(view([home]));
  const walk = await standingWalk();
  await waitForFootpath(walk, 'main.ts');
  const door = chooseFootpath(walk, 'main.ts');
  fireEvent.click(within(walk).getByRole('button', { name: 'Walk to gate' }));
  rerender(view([home, away]));
  runFrames(20);
  const pose = position.mock.lastCall![0];
  expect(pose.distance).toBeGreaterThan(0);
  rerender(view([home, away], true));
  expect(position.mock.lastCall![0]).toEqual(pose);
  expect(walk.dataset.follow).toBe('walking');
  runFrames(240);
  expect(walk.dataset.road).toBe(door);
  expect(walk.dataset.zone).toBe('Gate');
  expect(walk.dataset.follow).toBeUndefined();
});

it.each(['verified', 'verified without lots', 'stopped', 'changed', 'missing', 'denied'])('rechecks a guided walk when a new map reader takes over (%s)', async outcome => {
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
  const page = projectMap([{ ...entry('main.ts'), ...(outcome !== 'verified without lots' && { parcel: 0 }) }]);
  const home = { id: 'here', label: 'Here', group: 'Readers' };
  const view = (readMap: NonNullable<ProjectWork['readMap']>) => <SquadView model={live} selectedId={null} onSelect={vi.fn()}
    projectWork={{ startOnFoot: true, readMap }}
    projectTravel={{ title: 'Here', currentId: home.id, places: [home], picker: null, visit: vi.fn() }} />;
  const { rerender } = render(view(async () => page));
  const walk = await standingWalk();
  await waitForFootpath(walk, 'main.ts');
  const door = chooseFootpath(walk, 'main.ts');
  fireEvent.click(within(walk).getByRole('button', { name: 'Walk to gate' }));
  runFrames(20);
  const { distance } = position.mock.lastCall![0];
  expect(distance).toBeGreaterThan(0);

  let answer!: (page: RepositorySurvey) => void;
  const reply = new Promise<RepositorySurvey>(resolve => { answer = resolve; });
  const readMap = vi.fn(async () => {
    const next = await reply;
    if (outcome === 'denied') throw new FileAccessError('No access');
    return next;
  });
  rerender(view(readMap));
  runFrames(240);
  expect(mounted.sites.some(site => site.key === door)).toBe(false);
  expect(position.mock.lastCall![0]).toMatchObject({ path: 'departure', distance });
  if (outcome === 'stopped') fireEvent.click(within(walk).getByRole('button', { name: 'Stop walking' }));
  await waitFor(() => expect(readMap).toHaveBeenCalled());
  await act(async () => answer(outcome === 'missing' ? projectMap([]) : { ...page, head: outcome === 'changed' ? 'another' : page.head }));
  runFrames(240);
  expect(walk.dataset.follow).toBeUndefined();
  if (outcome === 'verified' || outcome === 'verified without lots') {
    expect(walk.dataset.road).toBe(door);
    expect(walk.dataset.zone).toBe('Gate');
  } else {
    expect(position.mock.lastCall![0].distance).toBe(distance);
    if (outcome === 'stopped') expect(walk.textContent).not.toContain('Route unavailable');
    else expect(walk.textContent).toContain('Route unavailable');
    if (outcome === 'denied') expect(walk.textContent).toContain('Access to this checkout was withdrawn.');
  }
});

it.each(['settles', 'fails', 'has only a gate', 'is invalid'])('waits on the approach until the project’s land claim %s', async outcome => {
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
  const readMap = async () => projectMap([entry('main.ts')]);
  const home = { id: 'here', label: 'Here', group: 'Walk land ' + outcome };
  let settle!: (claim: LandClaim) => void;
  const claim = new Promise<LandClaim>(resolve => { settle = resolve; });
  const readLand = async () => {
    const result = await claim;
    if (outcome === 'fails') throw new Error('Unavailable');
    return result;
  };
  const view = (shared: boolean) => <SquadView model={live} selectedId={null} onSelect={vi.fn()}
    projectWork={{ startOnFoot: true, readMap }}
    projectTravel={{ title: 'Here', currentId: home.id, places: [home], picker: null, visit: vi.fn(), ...(shared && { readLand }) }} />;
  const { rerender } = render(view(false));
  const walk = await standingWalk();
  await waitForFootpath(walk, 'main.ts');
  const door = chooseFootpath(walk, 'main.ts');
  fireEvent.click(within(walk).getByRole('button', { name: 'Walk to gate' }));
  runFrames(20);
  const { distance } = position.mock.lastCall![0];
  rerender(view(true));
  runFrames(240);
  expect(position.mock.lastCall![0]).toMatchObject({ path: 'departure', distance });
  expect(walk.textContent).toContain('Checking the route');
  await act(async () => settle({ gate: outcome === 'is invalid' ? -1 : 0,
    land: outcome === 'has only a gate' ? [] : [{ band: 1, bands: 2, width: 1 }], settled: 1 }));
  runFrames(240);
  expect(walk.dataset.follow).toBeUndefined();
  if (outcome === 'settles') {
    expect(walk.dataset.road).toBe(door);
    expect(walk.dataset.zone).toBe('Gate');
  } else {
    expect(walk.textContent).toContain('Route unavailable');
    expect(position.mock.lastCall![0].distance).toBe(distance);
  }
});

it('drops an interrupted neighbor route when the checkout changes and hides the picker for one door', async () => {
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
  const readPlaces = vi.fn();
  const first = vi.fn(async () => projectMap([entry('a.ts'), entry('private.ts')]));
  const view = render(squad({ startOnFoot: true, readMap: first, readPlaces }));
  const walk = await standingWalk();
  await within(walk).findByRole('option', { name: 'a.ts' });
  chooseFootpath(walk, 'a.ts');
  walkTo(walk, 'ArrowUp');
  fireEvent.keyDown(walk, { key: 'ArrowRight' });
  fireEvent.keyUp(walk, { key: 'ArrowRight' });
  runFrames(10);
  expect(walk.dataset.follow).toBe('walking');
  const next = vi.fn(async () => projectMap([entry('a.ts')], 0, { checkoutId: 'other', branch: 'main' }));
  view.rerender(squad({ startOnFoot: true, readMap: next, readPlaces }));
  const current = await standingWalk();
  await within(current).findByRole('option', { name: 'a.ts' });
  runFrames(100);
  expect(current.textContent).not.toContain('private.ts');
  chooseFootpath(current, 'a.ts', JSON.stringify(['path', 'other', 'a.ts']));
  walkTo(current, 'ArrowUp');
  expect(within(current).queryByLabelText('Walk to another door')).toBeNull();
  expect(within(current).queryByRole('button', { name: 'Walk to next door' })).toBeNull();
  expect(readPlaces).not.toHaveBeenCalled();
});

it.each(['empty', 'failed'])('withdraws stale doors after a region refresh is %s and admits a retry', async state => {
  const places = ['home', 'away'].map(id => ({ id, label: id, group: 'Team' }));
  const readRegion = vi.fn(async () => projectMap([entry('old.ts')]));
  render(<SquadView model={live} onSelect={vi.fn()} selectedId={null}
    projectTravel={{ title: 'Projects', places, currentId: 'home', visit: vi.fn(), readRegion, picker: null }} />);
  const walk = await openWalk();
  const ui = within(walk);
  chooseFootpath(walk, 'Project · away');
  walkTo(walk, 'ArrowUp');
  async function enter() {
    await act(async () => { fireEvent.click(ui.getByText('Walk into away')); });
    runFrames(240);
  }
  await enter();
  expect(walk.dataset.road).toBe(JSON.stringify(['path', 'project', 'old.ts']));
  fireEvent.click(ui.getByText('Walk back to gate'));
  runFrames(240);
  if (state === 'empty') readRegion.mockResolvedValueOnce(projectMap([]));
  else readRegion.mockRejectedValueOnce(new Error('unavailable'));
  await enter();
  expect(ui.queryByText('away · old.ts')).toBeNull();
  readRegion.mockResolvedValueOnce(projectMap([entry('new.ts')]));
  await enter();
  expect(walk.dataset.road).toBe(JSON.stringify(['path', 'project', 'new.ts']));
});

it('aborts a withdrawn project survey before a late response can start walking', async () => {
  const places = ['home', 'away'].map(id => ({ id, label: id, group: 'Team' }));
  let resolve!: (survey: RepositorySurvey) => void;
  const pending = new Promise<RepositorySurvey>(done => { resolve = done; });
  const readRegion = vi.fn((_id: string, _query: MapQuery, _signal: AbortSignal) => pending);
  const panel = (allowed: typeof places) => <SquadView model={live} onSelect={vi.fn()} selectedId={null}
    projectTravel={{ title: 'Projects', places: allowed, currentId: 'home', visit: vi.fn(), readRegion, picker: null }} />;
  const view = render(panel(places));
  const walk = await openWalk();
  chooseFootpath(walk, 'Project · away');
  walkTo(walk, 'ArrowUp');
  fireEvent.click(within(walk).getByText('Walk into away'));
  view.rerender(panel(places.slice(0, 1)));
  expect(readRegion.mock.calls[0]![2].aborted).toBe(true);
  await act(async () => resolve(projectMap([entry('withdrawn.ts')])));
  runFrames(10);
  expect(walk.textContent).not.toContain('withdrawn.ts');
  expect(walk.dataset.zone).toBe('Market square');
});

it('continues a held walk through authorized gates and folders, stopping on release or focus loss', async () => {
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
  const places = ['home', 'away'].map(id => ({ id, label: id, group: 'Team' }));
  const visit = vi.fn();
  const readRegion = vi.fn(async (_id: string, query: MapQuery) =>
    projectMap(query.directory ? [entry('src/index.ts')] : [entry('src', true)]));
  render(<SquadView model={live} onSelect={vi.fn()} selectedId={null}
    projectTravel={{ title: 'Projects', places, currentId: 'home', visit, readRegion, picker: null }} />);
  const walk = await openWalk();
  chooseFootpath(walk, 'Project · away');
  walk.focus();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  // The gate stands on the shore of the visited project's band.
  const toGate = 4000;
  const hold = async () => {
    fireEvent.keyDown(walk, { key: 'ArrowUp' });
    runFrames(toGate);
    await act(async () => { await vi.advanceTimersByTimeAsync(800); });
    runFrames(240);
    fireEvent.keyUp(walk, { key: 'ArrowUp' });
  };
  try {
    fireEvent.keyDown(walk, { key: 'ArrowUp' });
    runFrames(toGate);
    expect(walk.dataset.zone).toBe('Gate');
    fireEvent.keyUp(walk, { key: 'ArrowUp' });
    // Approaching loads the street. Only a held step walks on to its first door.
    const projectGate = walk.dataset.road;
    await act(async () => { await vi.advanceTimersByTimeAsync(800); });
    expect(walk.dataset.follow).toBeUndefined();
    fireEvent.keyDown(walk, { key: 'ArrowUp' });
    fireEvent.blur(window);
    await act(async () => { await vi.advanceTimersByTimeAsync(800); });
    expect(walk.dataset.follow).toBeUndefined();
    expect(walk.dataset.road).toBe(projectGate);
    walkTo(walk, 'ArrowDown');
    await hold();
    expect(walk.dataset.road).toBe(JSON.stringify(['path', 'project', 'src']));
    const landed = { ...position.mock.lastCall![0] };
    expect(landed.path).toBe(walk.dataset.road);
    runFrames(3);
    expect(position.mock.lastCall).toEqual([landed, 0, undefined, false]);
    const overlook = within(walk).getByRole('button', { name: 'Overlook' });
    fireEvent.click(overlook);
    expect(position.mock.lastCall).toEqual([landed, 0, { view: 'overlook', yaw: 0, pitch: 0 }, false]);
    fireEvent.click(overlook);
    expect(position.mock.lastCall).toEqual([landed, 0, undefined, false]);
    await hold();
    expect(walk.dataset.road).toBe(JSON.stringify(['path', 'project', 'src/index.ts']));
    const reads = readRegion.mock.calls.length;
    await hold();
    expect(readRegion).toHaveBeenCalledTimes(reads);
    expect(visit).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('walks from checkout search to a workbench, follows a call across streets and retraces the exact station', async () => {
  const { createHash } = await import('node:crypto');
  const readMap = vi.fn(async ({ locate }: MapQuery) => projectMap(locate
    ? [{ ...entry(locate), ordinal: 0 }] : [entry('src', true)]));
  const caller = { path: 'src/main.ts', digest: 'a'.repeat(64) };
  const callee = { path: 'lib/fold.ts', digest: 'b'.repeat(64) };
  const declaration = { line: 1, endLine: 2, owner: '', kind: 'function', exported: true, limitations: [] };
  const file = { status: 'analyzed', limitations: [], diagnostics: [] };
  const input = { id: 'input', kind: 'input', line: 1, endLine: 1, text: 'list' };
  const call = { id: 'invoke', kind: 'call', line: 2, endLine: 2, text: 'fold(list)', binding: 'resolved', target: 'fold' };
  const address = { checkoutId: 'project', head: 'head' };
  const payload = Buffer.from(JSON.stringify({
    format: 'bramblewick.program/1', analyzer: 'test', configuration: 'isolated', revision: 'head',
    limitations: [], dirty: false, files: [
      { ...file, ...caller, definitions: [{ ...declaration, id: 'main', name: 'main',
        blocks: [{ id: 'start', exits: [], operations: [input, call] }] }] },
      { ...file, ...callee, definitions: [{ ...declaration, id: 'fold', name: 'fold',
        blocks: [{ id: 'body', exits: [], operations: [{ ...input, id: 'items' }] }] }] },
    ],
  }));
  const reads: string[] = [];
  const readPlaces: ProjectWork['readPlaces'] = async query => {
    if ('search' in query) return { state: 'search', ...address, next: null, limitations: [],
      hits: [{ ...caller, id: 'main', owner: '', name: 'main', line: 1, kind: 'function' }] };
    reads.push(query.path);
    const expected = query.path === caller.path ? caller : callee;
    if (query.digest !== expected.digest) return { state: 'stale' };
    return { state: 'page', ...address, gzip: false, offset: 0, next: null,
      data: payload.toString('base64'), generation: createHash('sha256').update(payload).digest('hex') };
  };
  render(squad({ startOnFoot: true, readMap, readPlaces }));
  await screen.findByRole('group', { name: 'Walk Bramblewick' }, { timeout: 15000 });
  const walk = await standingWalk();
  const ui = within(walk);
  await ui.findByRole('option', { name: 'src' });
  fireEvent.click(ui.getByRole('button', { name: 'Symbols' }));
  fireEvent.change(ui.getByRole('searchbox'), { target: { value: 'main' } });
  fireEvent.click(ui.getByRole('button', { name: 'Find' }));
  async function arrive(action: string, path: string, symbol: string, operation: number, distance: number) {
    const previous = reads.length;
    fireEvent.click(await ui.findByRole('button', { name: action }));
    await waitFor(() => expect(walk.dataset.follow).toBe('walking'));
    expect(reads).toHaveLength(previous);
    runFrames(3);
    expect(walk.dataset.zone).toBe('Gate');
    await waitFor(() => expect(house.show.mock.lastCall?.[0]).toMatchObject({
      path, definition: { id: symbol }, operation, distance,
    }));
    expect(reads.at(-1)).toBe(path);
    expect(screen.getByRole('group', { name: 'Walk Bramblewick' })).toBe(walk);
  }
  await arrive('Walk to main in src/main.ts', caller.path, 'main', 0, 1);
  fireEvent.click(ui.getByRole('button', { name: 'call · L2' }));
  fireEvent.click(ui.getByRole('button', { name: /Step closer/ }));
  await arrive('Walk to fold in lib/fold.ts', callee.path, 'fold', 0, 1);
  await arrive('Back', caller.path, 'main', 1, 1.5);
  expect(ui.getByText('fold(list)')).toBeTruthy();
  expect(readMap.mock.calls.flatMap(([query]) => query.locate ?? [])).toEqual([caller.path, callee.path, caller.path]);
  expect(reads).toEqual([caller.path, callee.path, caller.path]);
});

it('keeps the chosen project when a selected global resident belongs to another checkout', async () => {
  const external = { ...active, checkout: { id: 'foreign', branch: 'main', name: 'Elsewhere' } };
  const readMap = vi.fn(async () => projectMap([entry('here.ts')]));
  render(<SquadView model={{ ...live, actors: [external] }} selectedId={external.id} onSelect={vi.fn()}
    onInspectFile={vi.fn()} projectWork={{ readMap }}
    projectTravel={{ title: 'Current', currentId: 'chosen-project', picker: null }} />);
  const walk = await openWalk();
  await within(walk).findByRole('option', { name: 'here.ts' });
  expect(within(walk).queryByRole('button', { name: /Visit Aster/ })).toBeNull();
});

const pagedParcels = Array.from({ length: 13 }, (_, i) => ({
  ...entry('lot-' + i + '.ts'), ordinal: i, parcel: 24 + i,
}));

it('walks past a survey page and back with the arrow keys alone', async () => {
  const readMap = vi.fn(async ({ offset }: MapQuery) => projectMap(pagedParcels, offset));
  render(squad({ readMap }));
  const walk = await openWalk();
  const ui = within(walk);
  await ui.findByRole('option', { name: 'lot-4.ts' });
  const first = chooseFootpath(walk, 'lot-0.ts');
  walkTo(walk, 'ArrowUp');
  await ui.findAllByRole('option', { name: 'lot-12.ts' });
  expect(ui.queryByRole('button', { name: 'Next street' })).toBeNull();
  const visited = new Set([walk.dataset.road]);
  function step(key: 'ArrowRight' | 'ArrowLeft') {
    fireEvent.keyDown(walk, { key });
    fireEvent.keyUp(walk, { key });
    runFrames(3);
    expect(walk.dataset.zone).toBe('Gate');
    visited.add(walk.dataset.road);
  }
  for (let i = 1; i < pagedParcels.length; i++) step('ArrowRight');
  expect(visited.size).toBe(pagedParcels.length);
  expect(walk.dataset.road).toBe(JSON.stringify(['path', 'project', 'lot-12.ts']));
  // Stopping at a door on the next page moves the inspected street with the player.
  expect(ui.getByRole('button', { name: 'Return to square' })).toBeTruthy();
  for (let i = 1; i < pagedParcels.length; i++) step('ArrowLeft');
  expect(walk.dataset.road).toBe(first);
  expect(screen.getByRole('group', { name: 'Walk Bramblewick' })).toBe(walk);
});

it('stays at the square when paging from the guild hall', async () => {
  const readMap = async ({ offset }: MapQuery) => projectMap(pagedParcels.map(({ parcel: _, ...legacy }) => legacy), offset);
  render(<SquadView model={live} selectedId={null} onSelect={vi.fn()} projectWork={{ readMap }}
    projectTravel={{ title: 'Quarry', picker: null }} />);
  const walk = await openWalk();
  const ui = within(walk);
  await ui.findByRole('option', { name: 'lot-4.ts' });
  chooseFootpath(walk, 'lot-4.ts');
  fireEvent.click(ui.getByRole('button', { name: 'Projects' }));
  fireEvent.click(ui.getByRole('button', { name: 'Return to square' }));
  expect(walk.dataset.road).toBe('hall');
  expect(walk.dataset.zone).toBe('Market square');
  fireEvent.click(ui.getByRole('button', { name: 'Next street' }));
  await ui.findByText('13–13 of 13');
  runFrames(3);
  expect(walk.dataset.follow).not.toBe('walking');
  expect(walk.dataset.zone).toBe('Market square');
  expect(walk.dataset.road).toBe('hall');
});

it('walks to local and linked tips without rebinding files or guessing residents by branch', async () => {
  const current = { name: 'main', worktree: 'app', checkoutId: 'project', current: true, primary: true,
    prunable: false, at: null, ahead: 0, behind: 0 };
  const linked = { ...current, current: false, primary: false, checkoutId: 'linked', worktree: 'lib', name: 'work/topic' };
  const local = { ...linked, checkoutId: null, worktree: null, name: 'local/topic' };
  const directory = { ...projectMap([entry('one.ts'), entry('two.ts')]), tips: [current, linked] };
  const readMap = vi.fn(async ({ branches }: MapQuery) => branches
    ? { ...directory, entries: [], total: 3, tips: [current, linked, local] } : directory);
  const readGraph = vi.fn<NonNullable<ProjectWork['readGraph']>>(async ({ checkoutId, head }) => ({
    checkoutId, head, generation: 'sample', state: 'partial', observedAt: 10, nodes: [], edges: [],
    coverage: { filesIndexed: 2, filesListed: 2, truncated: false, unresolved: 0, limitations: [] },
  }));
  const person = (id: string, checkoutId: string, branch: string) => ({
    ...active, id, name: id, threadId: id, checkout: { id: checkoutId, name: 'lib', branch },
  });
  render(squad({ currentActorId: active.id, readMap, readGraph }, { ...live, actors: [
    active, person('Bee', 'linked', linked.name), person('Ivy', 'another', linked.name), person('Oak', 'linked', 'old'),
    { ...person('Former', 'linked', linked.name), retained: true },
  ] }));
  const walk = await openWalk();
  const ui = within(walk);
  await ui.findByRole('option', { name: 'Current checkout · main · app' });
  const address = chooseFootpath(walk, 'one.ts');
  await waitFor(() => expect(readGraph).toHaveBeenCalledOnce());
  const branches = ui.getByRole('button', { name: 'Local branches' });
  branches.focus();
  await userEvent.setup().keyboard('{Enter}');
  await ui.findByRole('option', { name: 'Local branch · local/topic' });
  expect(readMap.mock.calls.at(-1)![0]).toEqual({ branches: true, directory: '', offset: 0 });
  expect(chooseFootpath(walk, 'one.ts')).toBe(address);
  chooseFootpath(walk, 'Linked worktree · work/topic · lib');
  walkTo(walk, 'ArrowUp');
  const card = within(ui.getByRole('region', { name: 'Checkout landing' }));
  expect(card.getByRole('button', { name: /Visit agent · Bee/ })).toBeTruthy();
  expect(card.getAllByRole('button')).toHaveLength(1);
  expect(card.getByText(/walking access only/)).toBeTruthy();
  walkTo(walk, 'ArrowDown');
  chooseFootpath(walk, 'Local branch · local/topic');
  walkTo(walk, 'ArrowUp');
  expect(within(ui.getByRole('region', { name: 'Checkout landing' })).queryByRole('button')).toBeNull();
  walkTo(walk, 'ArrowDown');
  chooseFootpath(walk, 'one.ts');
  walkTo(walk, 'ArrowUp');
  expect(ui.getByText('No imports found here')).toBeTruthy();
  expect(readGraph).toHaveBeenCalledOnce();
});

/** Enters a neighboring project whose survey names the linked worktree's branch and HEAD from the given checkout. */
async function enterWorktreeProject(checkoutId: string) {
  const tip = { name: 'main', worktree: 'home', checkoutId: 'project', current: true, primary: true,
    prunable: false, at: null, ahead: 0, behind: 0 };
  const linked = { ...tip, name: 'topic', worktree: 'away', checkoutId: 'away-tree', current: false, primary: false };
  const places = ['home', 'away'].map(id => ({ id, label: id, group: 'Team' }));
  render(cloneElement(squad({ startOnFoot: true, readMap: async () => ({ ...projectMap([entry('home.ts')]), tips: [tip, linked] }) }), {
    projectTravel: { title: 'home', places, currentId: 'home', visit: vi.fn(), picker: null,
      readRegion: async () => projectMap([entry('away.ts')], 0, { checkoutId, branch: 'topic' }) },
  }));
  const walk = await standingWalk(), ui = within(walk);
  await ui.findByRole('option', { name: 'home.ts' });
  await waitFor(() => expect(position).toHaveBeenCalled());
  const landing = chooseFootpath(walk, 'Linked worktree · topic · away');
  walkTo(walk, 'ArrowUp');
  const card = () => within(ui.getByRole('region', { name: 'Checkout landing' }));
  expect(card().queryByRole('button')).toBeNull();
  walkTo(walk, 'ArrowDown');
  chooseFootpath(walk, 'Project · away');
  walkTo(walk, 'ArrowUp');
  fireEvent.click(ui.getByRole('button', { name: 'Walk into away' }));
  const door = JSON.stringify(['path', checkoutId, 'away.ts']);
  const arrive = (road: string) => waitFor(() => {
    runFrames(3);
    expect(walk.dataset.road).toBe(road);
    expect(walk.dataset.zone).toBe('Gate');
    expect(walk.dataset.follow).toBeUndefined();
  });
  await arrive(door);
  return { walk, ui, card, landing, door, arrive };
}

it('keeps the keyboard on the walk each way between a worktree landing and its street', async () => {
  const { walk, ui, landing, door, arrive } = await enterWorktreeProject('away-tree');
  const distance = () => position.mock.lastCall![0].distance;
  const press = (key: string, count: number) => {
    // Send keys where the browser would. Focusing the walk here would hide a lost keyboard.
    fireEvent.keyDown(document.activeElement!, { key });
    runFrames(count);
    fireEvent.keyUp(document.activeElement!, { key });
  };
  for (const [name, road] of [['Walk back to worktree landing', landing], ['Walk into worktree · away', door],
    ['Walk back to worktree landing', landing]] as const) {
    const control = ui.getByRole('button', { name });
    control.focus();
    fireEvent.click(control);
    await arrive(road);
    expect(document.activeElement).toBe(walk);
    const gate = distance();
    press('ArrowDown', 4);
    expect(distance()).toBeLessThan(gate);
    press('ArrowUp', 10);
    expect(walk.dataset.road).toBe(road);
    expect(walk.dataset.zone).toBe('Gate');
  }
});

it('offers no way into a worktree from a project that only matches its branch and HEAD', async () => {
  const { walk, ui, card, landing } = await enterWorktreeProject('twin-tree');
  expect(ui.queryByRole('button', { name: 'Walk back to worktree landing' })).toBeNull();
  walkTo(walk, 'ArrowDown');
  chooseFootpath(walk, 'Linked worktree · topic · away', landing);
  walkTo(walk, 'ArrowUp');
  expect(card().queryByRole('button')).toBeNull();
});

it.each(['its survey', 'the host’s list'])('walks from a landing named by %s into a linked worktree without leaving the spot, and back', async source => {
  const hosted = source !== 'its survey';
  const main = { name: 'main', worktree: 'app', checkoutId: 'project', current: true, primary: true,
    prunable: false, at: null, ahead: 0, behind: 0 };
  const topic = { ...main, current: false, primary: false, checkoutId: 'linked', worktree: 'lib', name: 'topic' };
  const home = { ...projectMap([entry('one.ts')]), repository: 'repository', tips: hosted ? [main] : [main, topic] };
  const away: RepositorySurvey = { ...projectMap([entry('two.ts')]), repository: 'repository', checkoutId: 'linked', branch: 'topic',
    tips: [{ ...topic, current: true }, ...(hosted ? [] : [{ ...main, current: false }])] };
  const readWorktrees = vi.fn<NonNullable<ProjectWork['readWorktrees']>>(async () => ({ state: 'listed', incomplete: false,
    worktrees: [{ id: 'tree', name: 'lib', branch: 'topic', checkoutId: 'linked' }] }));
  const readHome = vi.fn(async () => home), readAway = vi.fn(async () => away);
  const leave = vi.fn(), enter = vi.fn();
  let answer: 'missing' | 'found' = 'missing';
  const findWorktree = vi.fn<NonNullable<ProjectWork['findWorktree']>>(async () =>
    answer === 'found' ? { state: 'found', enter } : { state: 'missing' });
  const model = { ...live, actors: [active] };
  const page = (visiting: boolean) => squad({ findWorktree, readMap: visiting ? readAway : readHome,
    ...(hosted && { readWorktrees }), ...(visiting && { selectedRepository: 'tree', worktree: { id: 'tree', leave } }) }, model);
  const view = render(page(false));
  const walk = await openWalk();
  const ui = within(walk);
  await ui.findByRole('option', { name: 'Linked worktree · topic · lib' });
  chooseFootpath(walk, 'Linked worktree · topic · lib');
  walkTo(walk, 'ArrowUp');
  await ui.findByText(/T3 does not offer this worktree/);
  answer = 'found';
  fireEvent.click(ui.getByRole('button', { name: 'Check again' }));
  fireEvent.click(await ui.findByRole('button', { name: 'Walk into worktree' }));
  expect(enter).toHaveBeenCalledOnce();
  expect(document.activeElement).toBe(walk);
  const spot = walk.dataset.road;
  view.rerender(page(true));
  await ui.findByRole('option', { name: 'two.ts' });
  expect(ui.queryByRole('option', { name: 'one.ts' })).toBeNull();
  expect(walk.dataset.road).toBe(spot);
  fireEvent.click(await ui.findByRole('button', { name: 'Return to the project’s checkout' }));
  expect(leave).toHaveBeenCalledOnce();
  view.rerender(page(false));
  await ui.findByRole('option', { name: 'one.ts' });
  expect(walk.dataset.road).toBe(spot);
  expect(await ui.findByText('Linked worktree · topic')).toBeTruthy();
  expect(readWorktrees).toHaveBeenCalledTimes(hosted ? 1 : 0);
});

it('rejects a branch page from another revision without withdrawing the directory', async () => {
  const readMap = async ({ branches }: MapQuery): Promise<RepositorySurvey> => branches
    ? { ...projectMap([]), head: 'stale', tips: [{ name: 'retired', checkoutId: null, worktree: null, current: false,
      primary: false, prunable: false, at: null, ahead: null, behind: null }] }
    : projectMap([entry('still-here.ts')]);
  render(squad({ readMap }));
  const walk = await openWalk();
  const ui = within(walk);
  fireEvent.click(await ui.findByRole('button', { name: 'Local branches' }));
  await ui.findByText(/Branch list unavailable/);
  expect(ui.queryByRole('option', { name: /retired/ })).toBeNull();
  chooseFootpath(walk, 'still-here.ts');
  walkTo(walk, 'ArrowUp');
});

it('pages past a full lane of tips and cancels a pending read without losing the active checkout', async () => {
  const current = { name: 'main', worktree: 'repo', checkoutId: 'project', current: true, primary: true,
    prunable: false, at: null, ahead: 0, behind: 0 };
  const directory = { ...projectMap([entry('here.ts')]), tips: [current] };
  const tips = [current, ...Array.from({ length: 12 }, (_, n) => ({
    ...current, current: false, primary: false, checkoutId: null, worktree: null, name: 'topic/' + n,
  }))];
  let finish!: (page: RepositorySurvey) => void;
  const pending = new Promise<RepositorySurvey>(resolve => { finish = resolve; });
  const readMap = vi.fn(async ({ branches, offset }: MapQuery, _signal: AbortSignal) => {
    if (!branches) return directory;
    if (offset) return pending;
    return { ...directory, entries: [], total: tips.length, tips: tips.slice(0, 12) };
  });
  render(squad({ readMap }));
  const walk = await openWalk();
  const ui = within(walk);
  const button = await ui.findByRole('button', { name: 'Local branches' });
  const root = chooseFootpath(walk, 'Current checkout · main · repo');
  fireEvent.click(button);
  fireEvent.click(await ui.findByRole('button', { name: 'Next branches' }));
  const [query, signal] = readMap.mock.calls.at(-1)!;
  expect(query.offset).toBe(12);
  chooseFootpath(walk, 'Current checkout · main · repo', root);
  fireEvent.click(button);
  expect(signal.aborted).toBe(true);
  await act(async () => finish({ ...directory, entries: [], total: tips.length, tips: tips.slice(12) }));
  expect(ui.queryByRole('option', { name: 'Local branch · topic/11' })).toBeNull();
  fireEvent.click(button);
  fireEvent.click(await ui.findByRole('button', { name: 'Next branches' }));
  await ui.findByRole('option', { name: 'Local branch · topic/11' });
  chooseFootpath(walk, 'Current checkout · main · repo', root);
  fireEvent.click(ui.getByRole('button', { name: 'Previous branches' }));
  await ui.findByRole('option', { name: 'Local branch · topic/0' });
  chooseFootpath(walk, 'here.ts');
});

it.each(['withdrawn', 'reversed', 'refused', 'kept'] as const)('returns to the exact step after a followed link is %s', async change => {
  const page = projectMap(['guide.ts', 'tool.ts'].map((path, ordinal) => ({ ...entry(path), ordinal })));
  const { path: address, length, near, far } = districtRoute(districtPlaces([], page)[0]!);
  const gate = { checkoutId: page.checkoutId, head: page.head, branch: page.branch, path: 'guide.ts',
    pose: { path: address, facing: -1 as const, distance: length - .006, side: -.007 },
    route: { path: address, length, near, far }, look: { yaw: -.28, pitch: .12 } };
  function graphOf(generation: string, links: readonly (readonly [string, string])[]): NonNullable<ProjectWork['readGraph']> {
    return async ({ checkoutId, head }) => ({
      checkoutId, head, generation, state: 'partial', observedAt: 1,
      nodes: page.entries.map(({ path }) => ({ id: path, path, kind: 'file' })),
      edges: links.map(([source, target]) => ({ id: source + target, source, target, kind: 'imports', authority: 'module_resolved' })),
      coverage: { filesIndexed: 2, filesListed: 2, truncated: false, unresolved: 0, limitations: [] },
    });
  }
  const next = {
    withdrawn: graphOf('two', []),
    reversed: graphOf('two', [['tool.ts', 'guide.ts']]),
    refused: async () => { throw new Error('graph_unavailable'); },
    kept: graphOf('two', [['guide.ts', 'tool.ts']]),
  }[change];
  const work = { readMap: async () => page, startOnFoot: true, returnGate: () => gate,
    readGraph: graphOf('one', [['guide.ts', 'tool.ts']]) };
  const view = render(squad(work));
  const walk = await standingWalk();
  const ui = within(walk);
  fireEvent.click(await ui.findByText('tool.ts · Code link'));
  const [pose, , look] = position.mock.lastCall!;
  expect(pose).toMatchObject({ path: address, facing: -1, side: -.007 });
  expect(look).toEqual(gate.look);
  const trace = ui.getByRole('button', { name: 'Trace outgoing pipe guide.ts → tool.ts' });
  trace.focus();
  fireEvent.click(trace);
  expect(document.activeElement).toBe(trace);

  // The controls leave with the link. The walker and the keyboard stay.
  view.rerender(squad({ ...work, readGraph: next }));
  await waitFor(() => expect(trace.isConnected).toBe(false));
  expect(document.activeElement).toBe(walk);
  expect(position).toHaveBeenLastCalledWith(pose, 0, look, false);
  if (change === 'kept') {
    await ui.findByText('tool.ts · Code link');
    expect(ui.queryByText(/^Link guide\.ts/)).toBeNull();
    return;
  }
  const notice = 'Link guide.ts → tool.ts ' + (change === 'refused' ? 'can’t be verified now.' : 'is no longer in the verified graph.');
  await ui.findByText(notice);
  expect(ui.queryByRole('button', { name: 'Return to guide.ts' })).toBeNull();

  const doors = ui.getByRole('combobox', { name: 'Walk to another door' });
  const tool = within(doors).getByRole('option', { name: 'tool.ts' }) as HTMLOptionElement;
  fireEvent.change(doors, { target: { value: tool.value } });
  runFrames(3);
  expect(walk.dataset.road).toBe(tool.value);
  expect(ui.getByText(notice)).toBeTruthy();
  const back = ui.getByRole('button', { name: 'Return to guide.ts' });
  back.focus();
  fireEvent.click(back);
  expect(document.activeElement).toBe(walk);
  runFrames(3);
  expect(walk.dataset.road).toBe(address);
  expect(walk.dataset.zone).toBe('Gate');
  expect(position).toHaveBeenLastCalledWith(pose, 0, look, false);
  expect(ui.queryByText(notice)).toBeNull();
});

it.each(['withdrawn', 'refused'] as const)('says on another street that a followed link is %s and keeps saying so until it returns', async change => {
  const readMap = async ({ offset }: MapQuery) => projectMap(pagedParcels, offset);
  const reading = (generation: string, linked: boolean) => vi.fn(async ({ checkoutId, head, paths }: GraphQuery): Promise<RepositoryGraph> => ({
    checkoutId, head, generation, state: 'partial', observedAt: 1,
    nodes: paths.map(path => ({ id: path, path, kind: 'file' })),
    edges: linked && paths.includes('lot-0.ts') && paths.includes('lot-1.ts')
      ? [{ id: 'link', source: 'lot-0.ts', target: 'lot-1.ts', kind: 'imports', authority: 'module_resolved' }] : [],
    coverage: { filesIndexed: 13, filesListed: 13, truncated: false, unresolved: 0, limitations: [] },
  }));
  const pending = () => vi.fn((_query: GraphQuery) => new Promise<RepositoryGraph>(() => {}));
  const first = reading('one', true);
  const view = render(squad({ readMap, readGraph: first }));
  const walk = await openWalk();
  const ui = within(walk);
  await ui.findByRole('option', { name: 'lot-4.ts' });
  const origin = chooseFootpath(walk, 'lot-0.ts');
  walkTo(walk, 'ArrowUp');
  await ui.findAllByRole('option', { name: 'lot-12.ts' });
  fireEvent.click(await ui.findByText('lot-1.ts · Code link'));
  const [pose] = position.mock.lastCall!;
  fireEvent.click(ui.getByRole('button', { name: 'Trace outgoing pipe lot-0.ts → lot-1.ts' }));

  async function visit(path: string) {
    const doors = ui.getByRole('combobox', { name: 'Walk to another door' });
    const door = await within(doors).findByRole('option', { name: path }) as HTMLOptionElement;
    fireEvent.change(doors, { target: { value: door.value } });
    runFrames(3);
    expect(walk.dataset.road).toBe(door.value);
    expect(walk.dataset.zone).toBe('Gate');
  }
  const rereads = (read: { mock: { calls: [GraphQuery, ...unknown[]][] } }) =>
    waitFor(() => expect(read.mock.calls.some(([{ paths }]) => paths.includes('lot-0.ts'))).toBe(true));
  const notices = () => ui.queryAllByText(/^Link lot-0\.ts → lot-1\.ts/).map(row => row.textContent);
  const notice = 'Link lot-0.ts → lot-1.ts ' + (change === 'refused' ? 'can’t be verified now.' : 'is no longer in the verified graph.');

  // The street of lot-12 has a sample of its own, so the original one is read again.
  first.mockClear();
  await visit('lot-12.ts');
  await rereads(first);
  expect(notices()).toEqual([]);
  const lost = change === 'refused' ? vi.fn(async (_query: GraphQuery): Promise<RepositoryGraph> => { throw new Error('graph_unavailable'); })
    : reading('two', false);
  view.rerender(squad({ readMap, readGraph: lost }));
  await rereads(lost);
  await ui.findByText(notice);
  expect(walk.dataset.road).toBe(JSON.stringify(['path', 'project', 'lot-12.ts']));

  // A read that has not finished says nothing new, on this street or the next.
  const held = pending();
  view.rerender(squad({ readMap, readGraph: held }));
  await rereads(held);
  expect(notices()).toEqual([notice]);
  await visit('lot-2.ts');
  expect(notices()).toEqual([notice]);

  // Stopping ends the return. Reaching the door by another walk is no return.
  await visit('lot-12.ts');
  fireEvent.click(ui.getByRole('button', { name: 'Return to lot-0.ts' }));
  fireEvent.click(ui.getByRole('button', { name: 'Stop walking' }));
  expect(ui.getByRole('button', { name: 'Return to lot-0.ts' })).toBeTruthy();
  await visit('lot-0.ts');
  expect(notices()).toEqual([notice]);
  expect(ui.queryByRole('button', { name: 'Return to lot-0.ts' })).toBeNull();

  // A verified reading takes the notice away, and a pending one does not bring it back.
  await visit('lot-12.ts');
  const recovered = reading('three', true);
  view.rerender(squad({ readMap, readGraph: recovered }));
  await waitFor(() => expect(notices()).toEqual([]));
  const again = pending();
  view.rerender(squad({ readMap, readGraph: again }));
  await rereads(again);
  expect(notices()).toEqual([]);

  view.rerender(squad({ readMap, readGraph: reading('four', false) }));
  await ui.findByText('Link lot-0.ts → lot-1.ts is no longer in the verified graph.');
  fireEvent.click(ui.getByRole('button', { name: 'Return to lot-0.ts' }));
  runFrames(3);
  expect(walk.dataset.road).toBe(origin);
  expect(position.mock.lastCall![0]).toEqual(pose);
  expect(notices()).toEqual([]);
});

it('keeps reciprocal static calls on a single selectable route independent of pedestrian traffic', async () => {
  const readMap = async () => projectMap([entry('utils.spec.ts'), entry('utils.ts')]);
  const edge = { source: 'spec', target: 'impl', kind: 'calls', authority: 'name_resolved' };
  const readGraph: ProjectWork['readGraph'] = async ({ checkoutId, head }) => ({
    checkoutId, head, generation: 'static', state: 'partial', observedAt: 10,
    nodes: [{ id: 'spec', path: 'utils.spec.ts', kind: 'symbol' }, { id: 'impl', path: 'utils.ts', kind: 'symbol' }],
    edges: [...Array.from({ length: 157 }, (_, i) => ({ ...edge, id: 'call-' + i })),
      { ...edge, id: 'return', source: 'impl', target: 'spec' }],
    coverage: { filesIndexed: 2, filesListed: 2, truncated: false, unresolved: 0, limitations: [] },
  });
  render(squad({ readMap, readGraph }));
  const walk = await openWalk();
  const ui = within(walk);
  await ui.findByRole('option', { name: 'utils.spec.ts' });
  chooseFootpath(walk, 'utils.spec.ts');
  walkTo(walk, 'ArrowUp');
  fireEvent.click(await ui.findByText('utils.ts · Code link'));
  expect(ui.getByText('calls · name_resolved · 157 edges')).toBeTruthy();
  expect(ui.getByText('0 agent journeys · 0 inferred crossings')).toBeTruthy();
  const forward = ui.getByRole('button', { name: 'Trace outgoing pipe utils.spec.ts → utils.ts' });
  const reverse = ui.getByRole('button', { name: 'Trace incoming pipe utils.ts → utils.spec.ts' });
  fireEvent.click(forward);
  expect(forward.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(reverse);
  expect(forward.getAttribute('aria-pressed')).toBe('false');
  expect(reverse.getAttribute('aria-pressed')).toBe('true');
  expect(ui.getByText(/Direction only, no execution implied/)).toBeTruthy();
});

it('tells the current gate about a request with no known agent, and about requests nobody could read', async () => {
  const place = { id: 'here', label: 'Here', group: 'env' };
  const view = (requests: Squad['requests'], coverage: Partial<Squad['coverage']> = {}) => <SquadView
    model={{ ...live, requests, coverage: { ...live.coverage, ...coverage } }} selectedId={null} onSelect={vi.fn()}
    projectWork={{ startOnFoot: true, readMap: async () => projectMap([entry('main.ts')]) }}
    projectTravel={{ title: 'Here', picker: null, currentId: place.id, places: [place], visit: vi.fn() }} />;
  const town = () => mounted.sites.find(site => site.project?.id === place.id)?.town;
  const request = { owner: { environmentId: 'env', projectId: 'here', threadId: 'thread', requestId: 'one' }, implicated: null,
    kind: 'approval', reason: null, response: { type: 'live' } } as const;
  const { rerender } = render(view([request]));
  await waitFor(() => expect(town()).toMatchObject({ branch: 'main', agents: 0, requests: 1 }));
  rerender(view([request], { requests: 'partial', actors: 'partial' }));
  await waitFor(() => expect(town()).toMatchObject({ requests: 1, moreRequests: true }));
  expect(town()).not.toHaveProperty('agents');
  rerender(view([], { requests: 'unavailable' }));
  await waitFor(() => expect(town()).toEqual({ branch: 'main', coverage: 'Surveyed', agents: 0 }));
});

it('carries a neighbour’s partial roster and every request to its own gate', async () => {
  const places = ['here', 'away'].map(id => ({ id, label: id, group: 'env' }));
  const ask = (requestId: string, actorId?: string) => ({ owner: { environmentId: 'env', projectId: 'away', threadId: 'thread', requestId },
    implicated: actorId ? { actorId, precision: 'exact' as const } : null, kind: 'approval', reason: null, response: { type: 'live' as const } });
  const read = vi.fn(async () => ({ state: 'ready' as const, revision: 1, squad: { ...live, actors: [active], requests: [ask('one', active.id), ask('two')],
    coverage: { ...live.coverage, actors: 'partial' as const, requests: 'partial' as const } } }));
  render(<SquadView model={live} selectedId={null} onSelect={vi.fn()} projectTravel={{ title: 'Here', picker: null, currentId: 'here', places, visit: vi.fn(),
    readRegion: async id => projectMap([entry('main.ts')], 0, { checkoutId: id + '-tree', branch: 'main' }), readRegionSquad: read }} />);
  const walk = await openWalk();
  chooseFootpath(walk, 'Project · away');
  fireEvent.click(within(walk).getByRole('button', { name: 'Walk to gate' }));
  runFrames(270);
  await act(async () => { fireEvent.click(within(walk).getByText('Walk into away')); });
  runFrames(240);
  await waitFor(() => expect(mounted.sites.find(site => site.project?.id === 'away')?.town).toEqual({ branch: 'main', coverage: 'Surveyed',
    agents: 1, moreAgents: true, requests: 2, moreRequests: true }));
});

it('takes the walker to the square of a project the user visits, and names it, but not when the host moves by itself', async () => {
  const places = ['home', 'away'].map(id => ({ id, label: id, group: 'visited' }));
  const page = (id: string) => projectMap([{ ...entry(id + '.ts'), parcel: 0 }], 0, { checkoutId: id + '-tree', branch: 'main' });
  const readers = new Map(places.map(({ id }) => [id, async () => page(id)]));
  const view = (id: string, more: Partial<ProjectTravel> = {}, work: Partial<ProjectWork> = {}) => <SquadView model={{ ...live, scope: id }} selectedId={null}
    onSelect={vi.fn()} projectWork={{ readMap: readers.get(id)!, startOnFoot: true, ...work }}
    projectTravel={{ title: id, places, currentId: id, visit: vi.fn(), picker: null, readRegion: async other => page(other), ...more }} />;
  const ui = render(view('home'));
  const walk = await standingWalk();
  await within(walk).findByRole('option', { name: 'home.ts' });
  chooseFootpath(walk, 'home.ts');
  walkTo(walk, 'ArrowUp');
  expect(walk.dataset.zone).toBe('Gate');
  const heading = () => walk.querySelector('.td-walk-sign strong, .td-walk-sign [aria-hidden]')!.textContent;
  const settle = () => waitFor(() => { runFrames(5); expect(walk.dataset.follow).toBeUndefined(); });

  // The host opened the other project by itself, as with a link. Nobody asked the walker to move.
  ui.rerender(view('away'));
  await within(walk).findByRole('option', { name: 'away.ts' });
  await settle();
  expect(walk.dataset.zone).toBe('Gate');
  expect(heading()).toContain('home.ts');

  ui.rerender(view('home'));
  await settle();
  expect(heading()).toContain('home.ts');

  const trip = {};
  ui.rerender(view('away', { visited: trip }));
  await waitFor(() => { runFrames(5); expect(walk.dataset.zone).toBe('Market square'); });
  await settle();
  expect(heading()).toContain('Project · away');
  // One trip moves the walker once. What they do next is theirs.
  await within(walk).findByRole('option', { name: 'away.ts' });
  chooseFootpath(walk, 'away.ts');
  walkTo(walk, 'ArrowUp');
  ui.rerender(view('away', { visited: trip, title: 'away again' }));
  await settle();
  expect(walk.dataset.zone).toBe('Gate');
  expect(heading()).toContain('away.ts');
  expect(screen.getByRole('group', { name: 'Walk Bramblewick' })).toBe(walk);
});

it('takes a visitor back to the door they left open, however long it takes to find', async () => {
  const places = ['home', 'away'].map(id => ({ id, label: id, group: 'visited' }));
  const page = (id: string) => projectMap([{ ...entry(id + '.ts'), ordinal: 0, parcel: 0 }], 0, { checkoutId: id + '-tree', branch: 'main' });
  const rememberGate = vi.fn();
  let find: (() => void) | undefined;
  const readers = new Map(places.map(({ id }) => [id, async ({ locate }: MapQuery) => {
    if (locate) await new Promise<void>(resolve => { find = resolve; });
    return page(id);
  }]));
  const view = (id: string, more: Partial<ProjectTravel> = {}, work: Partial<ProjectWork> = {}) => <SquadView model={{ ...live, scope: id }} selectedId={null}
    onSelect={vi.fn()} projectWork={{ readMap: readers.get(id)!, startOnFoot: true, rememberGate, ...work }}
    projectTravel={{ title: id, places, currentId: id, visit: vi.fn(), picker: null, readRegion: async other => page(other), ...more }} />;
  const ui = render(view('home'));
  const walk = await standingWalk();
  const heading = () => walk.querySelector('.td-walk-sign strong, .td-walk-sign [aria-hidden]')!.textContent;
  await within(walk).findByRole('option', { name: 'home.ts' });
  chooseFootpath(walk, 'home.ts');
  walkTo(walk, 'ArrowUp');
  const gate = rememberGate.mock.lastCall![0];
  ui.rerender(view('away', { visited: {} }));
  await waitFor(() => { runFrames(5); expect(walk.dataset.zone).toBe('Market square'); });

  ui.rerender(view('home', { visited: {} }, { returnGate: () => gate }));
  await waitFor(() => { runFrames(5); expect(find).toBeDefined(); });
  for (let i = 0; i < 5; i++) { await act(async () => {}); runFrames(20); }
  // The square would be the wrong way while the door is still looked up.
  expect(heading()).toContain('Project · away');
  await act(async () => find!());
  await waitFor(() => { runFrames(5); expect(walk.dataset.zone).toBe('Gate'); });
  await waitFor(() => { runFrames(5); expect(walk.dataset.follow).toBeUndefined(); });
  expect(heading()).toContain('home.ts');
});

const checkoutFiles = ['lib/readText.ts', 'src/readPages.test.ts', 'src/readPages.ts'];
/** Answers a search and a lookup as the survey does: any part of a path, whatever its case. */
const searchable = vi.fn(async ({ locate, search }: MapQuery) => {
  if (locate) return checkoutFiles.includes(locate) ? located(locate) : projectMap([entry('src', true)]);
  return search ? projectMap(checkoutFiles.filter(path => path.toLowerCase().includes(search.toLowerCase())).map(path => entry(path)))
    : projectMap([entry('src', true)]);
});

it('names a trip to a file as one, ends it at the door, and never calls it following', async () => {
  const { walk } = await findFile(searchable, 'src/readPages.ts');
  const ui = within(walk);
  await waitFor(() => expect(walk.dataset.follow).toBe('walking'));
  expect(ui.getByText('Going to src/readPages.ts')).toBeTruthy();
  fireEvent.click(ui.getByRole('button', { name: 'Stop' }));
  fireEvent.click(ui.getByRole('button', { name: 'Go to src/readPages.ts' }));
  await waitFor(() => { runFrames(3); expect(walk.dataset.zone).toBe('Gate'); });
  expect(ui.getByText('Selected file')).toBeTruthy();
  fireEvent.click(ui.getByRole('button', { name: 'Return to square' }));
  expect(walk.textContent).not.toMatch(/Follow|Go to src|Going to/);
  expect(walk.dataset.follow).toBeUndefined();
});

it('offers files while a name is typed, and walks to the only match', async () => {
  render(squad({ readMap: searchable, startOnFoot: true }));
  const walk = await standingWalk(), ui = within(walk);
  const field = await openFileSearch(walk);
  fireEvent.change(field, { target: { value: 'readp' } });
  const offers = async (...names: string[]) => waitFor(() => expect(ui.getByText('Find file').closest('details')!
    .querySelectorAll('form div button')).toHaveLength(names.length));
  await offers('src/readPages.ts', 'src/readPages.test.ts');
  // The shorter of two names that start alike comes first.
  expect(ui.getAllByRole('button', { name: /^src\/readPages/ }).map(({ textContent }) => textContent)).toEqual(['src/readPages.ts', 'src/readPages.test.ts']);
  fireEvent.change(field, { target: { value: 'readTe' } });
  await offers('lib/readText.ts');
  fireEvent.click(ui.getByRole('button', { name: 'Walk to file' }));
  await waitFor(() => { runFrames(3); expect(walk.dataset.zone).toBe('Gate'); });
  expect(ui.getByTitle(JSON.stringify(['path', 'project', 'lib/readText.ts']))).toBeTruthy();
});

it('says at once that a file is not in this checkout, and offers the nearest ones', async () => {
  const { walk, search } = await findFile(searchable, 'src/readPage.tsx');
  const ui = within(walk);
  await ui.findByText('No file at this path in the checkout.');
  expect(ui.queryByText(/^Following/)).toBeNull();
  await ui.findByText('Nearest files');
  fireEvent.click(ui.getByRole('button', { name: 'src/readPages.ts' }));
  await waitFor(() => { runFrames(3); expect(walk.dataset.zone).toBe('Gate'); });
  expect(ui.queryByText('Nearest files')).toBeNull();
  // Nothing in the checkout is like this one, and the form says so before anyone sets out.
  fireEvent.click(ui.getByRole('button', { name: 'Return to square' }));
  fireEvent.change(await openFileSearch(walk), { target: { value: 'qqq.rs' } });
  await ui.findByText('“qqq.rs” is not in this checkout.');
  expect(ui.queryByText('Nearest files')).toBeNull();
  await search('qqq.rs');
  await ui.findByText('No file at this path in the checkout.');
  expect(walk.dataset.zone).toBe('Market square');
});
