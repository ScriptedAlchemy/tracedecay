import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SquadView } from './SquadView.tsx';
import type { Actor, MapQuery, ProjectWork, RepositoryEntry, RepositorySurvey, Squad } from './model.ts';
import { addresses, coastalRoute } from './village/coastalRoutes.ts';

vi.mock('./village/world.ts', () => ({
  mountWorld: () => ({
    update() {}, reset() {}, presence() {}, visit() {}, close() {},
    streets: () => ({ seed: 12, renderer: {}, wake() {}, release() {} }),
    viewpoint: () => ({ x: 0, y: 0, z: 0, width: 10 }),
  }),
}));
vi.mock('./village/coastalScene.ts', () => ({
  coastalScene: () => ({
    roads: addresses.map(coastalRoute),
    step() {}, position() {}, cast() {}, moor() {}, updateDistrict() {}, close() {},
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

async function openWalk() {
  fireEvent.click(await screen.findByRole('button', { name: 'Walk Bramblewick' }));
  return screen.findByRole('group', { name: 'Walk Bramblewick' });
}

function chooseFootpath(walk: HTMLElement, path: string, address: string) {
  const picker = within(walk).getByRole('combobox', { name: 'Village footpath' });
  const option = within(picker).getByRole('option', { name: path }) as HTMLOptionElement;
  expect(option.value).toBe(address);
  fireEvent.change(picker, { target: { value: address } });
}

function walkTo(walk: HTMLElement, key: 'ArrowUp' | 'ArrowDown') {
  walk.focus();
  const now = window.performance.now();
  act(() => {
    fireEvent.keyDown(walk, { key });
    for (let step = 1; step < 130 && frames.size; step++) {
      const pending = [...frames.values()];
      frames.clear();
      pending.forEach(callback => callback(now + 80 * step));
    }
    fireEvent.keyUp(walk, { key });
  });
  expect(walk.dataset.zone).toBe(key === 'ArrowUp' ? 'Gate' : 'Market square');
}

it('takes a project with no residents into a real folder and back, and inspects the selected file', async () => {
  const readMap = vi.fn(async ({ directory, offset }: MapQuery) => projectMap(
    directory === 'docs' ? [entry('docs/guide.ts')] : [entry('docs', true), entry('main.ts')], offset));
  const inspectPath = vi.fn();
  const view = render(squad({ readIssues: vi.fn(), readMap, inspectPath }));
  const walk = await openWalk();
  await within(walk).findByRole('option', { name: 'docs' });

  chooseFootpath(walk, 'docs', 'library');
  walkTo(walk, 'ArrowUp');
  fireEvent.click(within(walk).getByRole('button', { name: 'Enter folder' }));
  await within(walk).findByRole('option', { name: 'docs/guide.ts' });
  expect(readMap.mock.calls.map(([query]) => query.directory)).toEqual(['', 'docs']);
  chooseFootpath(walk, 'docs/guide.ts', 'mill');
  walkTo(walk, 'ArrowUp');
  fireEvent.click(within(walk).getByRole('button', { name: 'Inspect file' }));
  expect(inspectPath).toHaveBeenCalledExactlyOnceWith('docs/guide.ts');
  const returned = within(walk).getByRole('button', { name: 'Inspect file' });
  returned.focus();
  fireEvent.keyDown(returned, { key: 'ArrowDown' });
  expect(document.activeElement).toBe(walk);
  fireEvent.keyUp(walk, { key: 'ArrowDown' });
  expect(within(walk).queryByRole('button', { name: 'Visit resident' })).toBeNull();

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

it('advances past both halves of a 12-entry survey without another read for the second half', async () => {
  const paths = Array.from({ length: 13 }, (_, i) => entry('sample-' + (i + 1) + '.ts'));
  const readMap = vi.fn(async ({ offset }: MapQuery) => projectMap(paths, offset));
  render(squad({ readIssues: vi.fn(), readMap }));
  const walk = await openWalk();
  await within(walk).findByRole('option', { name: 'sample-6.ts' });
  fireEvent.click(within(walk).getByRole('button', { name: 'Next page' }));
  expect(within(walk).getByRole('option', { name: 'sample-12.ts' })).toBeTruthy();
  expect(readMap.mock.calls.map(([query]) => query.offset)).toEqual([0]);
  fireEvent.click(within(walk).getByRole('button', { name: 'Next page' }));
  await within(walk).findByRole('option', { name: 'sample-13.ts' });
  expect(readMap.mock.calls.map(([query]) => query.offset)).toEqual([0, 12]);
  fireEvent.click(within(walk).getByRole('button', { name: 'Previous page' }));
  await within(walk).findByRole('option', { name: 'sample-12.ts' });
  expect(within(walk).queryByRole('option', { name: 'sample-13.ts' })).toBeNull();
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
  expect(within(walk).queryByRole('navigation', { name: 'Repository pages' })).toBeNull();
  chooseFootpath(walk, 'Workshop · Market square', 'workshop');
  walkTo(walk, 'ArrowUp');
  fireEvent.click(within(walk).getByRole('button', { name: 'Open source' }));
  expect(onInspectFile).toHaveBeenCalledWith(resident, 'src/own.ts', { x: 0, y: 0, z: 0, width: 10 });
  expect(inspectPath).not.toHaveBeenCalled();
  view.rerender(squad(projectWork, { ...model, coverage: { ...model.coverage, stale: true } }, resident.id));
  expect(screen.queryByRole('group', { name: 'Walk Bramblewick' })).toBeNull();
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
  chooseFootpath(walk, 'docs', 'library');
  walkTo(walk, 'ArrowUp');
  expect(within(walk).queryByRole('button', { name: 'Visit resident' })).toBeNull();
  walkTo(walk, 'ArrowDown');
  chooseFootpath(walk, 'guides', 'forge');
  walkTo(walk, 'ArrowUp');
  const gate = within(walk).getByRole('region', { name: 'Doorstep' });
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
  chooseFootpath(walk, 'docs', 'library');
  walkTo(walk, 'ArrowUp');
  if (state === 'stale') {
    expect(within(walk).getByText(/Graph changed/)).toBeTruthy();
    expect(within(walk).queryByText(/unresolved references/)).toBeNull();
  } else {
    fireEvent.click(within(walk).getByText(state === 'current' ? 'Graph coverage' : 'No verified link in this view'));
    expect(within(walk).getByText('docs/api.ts · 2')).toBeTruthy();
    fireEvent.click(within(walk).getByRole('button', { name: 'Inspect file docs/api.ts' }));
    expect(inspectFile).toHaveBeenCalledWith('docs/api.ts');
    expect(within(walk).getByText('2 of 640 listed files indexed · 3 unresolved references in this sample · Results truncated')).toBeTruthy();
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
  walkTo(walk, 'ArrowDown');
  const picker = within(walk).getByRole('combobox', { name: 'Village footpath' }) as HTMLSelectElement;
  expect(picker.selectedOptions[0]?.textContent).toBe('tests');
  walkTo(walk, 'ArrowUp');
  expect(within(walk).getByRole('status').textContent).toContain('tests');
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
  chooseFootpath(walk, 'file-0.ts', 'mill');
  walkTo(walk, 'ArrowUp');
  for (const [from, to] of [['file-0.ts', 'file-11.ts'], ['file-11.ts', 'file-0.ts']] as const) {
    fireEvent.click(within(walk).getByText(to + ' · Code link'));
    const sourceActions = within(walk).getAllByRole('button', { name: 'Inspect source file-11.ts' });
    const targetActions = within(walk).getAllByRole('button', { name: 'Inspect target file-0.ts' });
    expect([sourceActions.length, targetActions.length]).toEqual([1, 1]);
    fireEvent.click(sourceActions[0]!);
    fireEvent.click(targetActions[0]!);
    expect(inspectPath.mock.calls.splice(0)).toEqual([['file-11.ts'], ['file-0.ts']]);
    expect(within(walk).getByText('calls · name_resolved · 24 edges')).toBeTruthy();
    expect(within(walk).getByText('imports · module_resolved')).toBeTruthy();
    expect(within(walk).getByText('imports · name_resolved')).toBeTruthy();
    expect(within(walk).queryByText(/heuristic_candidate/)).toBeNull();
    fireEvent.click(within(walk).getByRole('button', { name: 'Guide me to ' + to }));
    expect(within(walk).getByRole('status').textContent).toContain(from);
    walkTo(walk, 'ArrowDown');
    const picker = within(walk).getByRole('combobox', { name: 'Village footpath' }) as HTMLSelectElement;
    expect(picker.selectedOptions[0]?.textContent).toBe(to);
    walkTo(walk, 'ArrowUp');
    fireEvent.click(within(walk).getByRole('button', { name: 'Inspect file' }));
    expect(inspectPath.mock.calls.splice(0)).toEqual([[to]]);
  }
  expect(readGraph).toHaveBeenCalledOnce();
  expect(readMap).toHaveBeenCalledOnce();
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
  chooseFootpath(walk, 'docs', 'library');
  walkTo(walk, 'ArrowUp');
  const link = await within(walk).findByText('tests · Code link');
  fireEvent.click(link);
  const gate = within(walk).getByRole('region', { name: 'Doorstep' });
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

it('distinguishes standalone build reachability from incoming references on the owning gate', async () => {
  const readMap = vi.fn(async () => projectMap([entry('docs', true), entry('tests', true)]));
  const readGraph = vi.fn<NonNullable<ProjectWork['readGraph']>>(async ({ checkoutId, head, reviewUnused }) => ({
    checkoutId, head, generation: 'checked', observedAt: 2, state: 'partial', nodes: [], edges: [],
    coverage: { filesIndexed: 2, filesListed: 127, truncated: true, unresolved: 0, limitations: ['Only the selected build roots were checked.'] },
    ...(reviewUnused && { unused: { limited: false,
      candidates: [{ id: 'fn', path: 'docs/helper.rs', name: 'draft', startLine: 3 }],
      unmounted: [{ path: 'docs/manual.rs', manifest: 'Cargo.toml', ecosystem: 'cargo', package: 'manual' }],
    } }),
  }));
  const inspectPath = vi.fn();
  render(squad({ readIssues: vi.fn(), readMap, readGraph, inspectPath }));
  const walk = await openWalk();
  fireEvent.click(await within(walk).findByRole('button', { name: 'Code warnings' }));
  const sign = '⚠ docs · 1 unused candidate · 1 unmounted file';
  await within(walk).findByRole('option', { name: sign });
  expect(within(walk).getByRole('option', { name: 'tests' })).toBeTruthy();
  chooseFootpath(walk, sign, 'library');
  walkTo(walk, 'ArrowUp');
  const gate = within(walk).getByRole('region', { name: 'Doorstep' });
  fireEvent.click(within(gate).getByText(/1 unused candidate · 1 unmounted file/));
  expect(gate.textContent).toContain('No indexed incoming references. External or dynamic callers may be missing.');
  expect(gate.textContent).toContain('No static path from a declared build root · cargo · manual · Cargo.toml');
  expect(gate.textContent).toContain('Only the selected build roots were checked.');
  expect(gate.textContent).not.toContain('Git-visible');
  fireEvent.click(within(gate).getByRole('button', { name: 'Inspect docs/manual.rs' }));
  fireEvent.click(within(gate).getByRole('button', { name: 'Inspect draft · docs/helper.rs:3' }));
  expect(inspectPath.mock.calls).toEqual([['docs/manual.rs'], ['docs/helper.rs']]);
  walkTo(walk, 'ArrowDown');
  fireEvent.click(within(walk).getByRole('button', { name: 'Code warnings' }));
  expect(within(walk).queryByRole('option', { name: sign })).toBeNull();
});
