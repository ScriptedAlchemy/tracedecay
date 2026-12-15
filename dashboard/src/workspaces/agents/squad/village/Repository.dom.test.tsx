import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Actor, GraphQuery, MapQuery, ProjectWork, RepositoryEntry, RepositoryGraph, RepositorySurvey } from '../model.ts';
import { homeFor } from './history.ts';
import { Repository, useSurvey } from './Repository.tsx';

const renderer = () => ({ paint: vi.fn(), focus: vi.fn(), turn: vi.fn(), close: vi.fn(),
  roam: vi.fn((enabled: boolean) => enabled), overview: vi.fn(), cast: vi.fn(), step: vi.fn(),
  walk: vi.fn((plots: { key: string }[]) => plots.map(({ key }) => ({ path: key, length: 1 }))), save: vi.fn(), stop: vi.fn(), control: vi.fn(), nudge: vi.fn(), look: vi.fn(), reset: vi.fn() });

const gl = vi.hoisted(() => ({ estate: vi.fn() }));
vi.mock('./estate.ts', () => ({ estate: (...args: unknown[]) => gl.estate(...args) }));

const AGENTS = 'dashboard/src/workspaces/agents/';
const FILES = [
  'AgentAuthorityRegister.tsx', 'AgentFailureContext.tsx', 'AgentInspector.tsx', 'AgentTelemetryRegister.tsx',
  'AgentToolActivity.dom.test.tsx', 'AgentToolActivity.tsx', 'AgentsPage.dom.test.tsx',
  'AgentsPage.topology.dom.test.tsx', 'AgentsPage.transport.dom.test.tsx', 'AgentsPage.tsx',
  'AgentsPage.usage.dom.test.tsx', 'AgentsPage.views.dom.test.tsx', 'DelegationTimeline.tsx',
  'DelegationTopology.tsx', 'SubagentTree.dom.test.tsx', 'SubagentTree.tsx', 'activity.ts',
  'agentInspector.ts', 'agentsView.tsx', 'authorityRegister.ts', 'delegationRenderers.test.ts',
  'delegationRings.tsx', 'delegationTimeline.ts', 'delegationTopology.test.ts', 'delegationTopology.ts',
  'failure.ts', 'sessionUsage.tsx', 'squad/SquadView.css', 'squad/SquadView.dom.test.tsx',
  'squad/SquadView.tsx', 'squad/labels.test.ts', 'squad/layout.test.ts', 'squad/layout.ts',
  'squad/model.ts', 'squad/standalone.test.ts', 'squad/standalone.ts', 'squad/village/Doorstep.tsx',
  'squad/village/Orchard.tsx', 'squad/village/PlaybackBar.tsx', 'squad/village/Repository.css',
  'squad/village/Repository.tsx', 'squad/village/StreetGuide.css', 'squad/village/StreetGuide.tsx',
  'squad/village/Village.css', 'squad/village/Village.dom.test.tsx', 'squad/village/Village.tsx',
  'squad/village/activity.ts', 'squad/village/architecture.test.ts', 'squad/village/architecture.ts',
  'squad/village/atlas.ts', 'squad/village/crafts.test.ts', 'squad/village/crafts.ts',
  'squad/village/creatures.ts', 'squad/village/estate.ts', 'squad/village/fileStreet.ts',
  'squad/village/geography.ts', 'squad/village/history.test.ts', 'squad/village/history.ts',
  'squad/village/journeys.ts', 'squad/village/landscape.ts', 'squad/village/models.ts',
  'squad/village/overgrowth.ts', 'squad/village/paint.ts', 'squad/village/parcels.ts',
  'squad/village/playback.test.ts', 'squad/village/playback.ts', 'squad/village/region.ts',
  'squad/village/residents.test.ts', 'squad/village/residents.ts', 'squad/village/signals.ts',
  'squad/village/town.ts', 'squad/village/usePlotZoom.ts', 'squad/village/useWatch.ts',
  'squad/village/wear.ts', 'squad/village/work.test.ts', 'squad/village/work.ts',
  'squad/village/workshops.ts', 'squad/village/world.ts', 'subagentTree.test.ts', 'subagentTree.ts',
  'usage.test.ts', 'usage.ts',
].map((path) => AGENTS + path);
const SQUAD = AGENTS + 'squad';
const VILLAGE = SQUAD + '/village';

function foldersOf(files: readonly string[]) {
  const folders = new Set<string>();
  for (const file of files) {
    const parts = file.split('/');
    for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join('/'));
  }
  return folders;
}
function survey(files: readonly string[], query: MapQuery): RepositorySurvey {
  const folders = foldersOf(files);
  const prefix = query.directory ? query.directory + '/' : '';
  const inside = files.filter((file) => file.startsWith(prefix));
  const entry = (path: string): RepositoryEntry => ({
    path,
    folder: folders.has(path),
    files: folders.has(path) ? files.filter((file) => file.startsWith(path + '/')).length : 1,
    changed: 0,
    extension: folders.has(path) ? '' : path.split('.').at(-1)!,
  });
  const needle = query.search?.toLowerCase();
  const paths = query.branches
    ? []
    : needle
      ? [...folders, ...files].filter((path) => path.toLowerCase().includes(needle)).sort()
      : query.filesOnly
        ? [...inside].sort()
        : [...new Set(inside.map((file) => prefix + file.slice(prefix.length).split('/')[0]))].sort();
  return {
    checkoutId: 'main',
    branch: 'main',
    head: 'abc123',
    baseline: null,
    shallow: false,
    count: inside.length,
    total: query.branches ? 1 : paths.length,
    partial: false,
    observedAt: 1_765_600_000_000,
    tips: query.branches
      ? [{ name: 'main', checkoutId: 'main', worktree: null, current: true, primary: true, prunable: false, at: null, ahead: 0, behind: 0 }]
      : [],
    entries: paths.slice(query.offset, query.offset + 12).map(entry),
    largest: [...folders]
      .filter((path) => path.startsWith(prefix) && path !== query.directory)
      .map(entry)
      .sort((a, b) => b.files - a.files || a.path.localeCompare(b.path))
      .slice(0, 12),
    changes: [],
  };
}
const listing = (directory: string) =>
  [
    ...new Set(
      FILES.filter((file) => file.startsWith(directory + '/')).map(
        (file) => directory + '/' + file.slice(directory.length + 1).split('/')[0],
      ),
    ),
  ].sort();

const graphReader = async ({ paths, checkoutId, head }: GraphQuery): Promise<RepositoryGraph> => ({
  checkoutId, head, generation: 'fixture-graph', observedAt: 100, state: 'partial',
  nodes: paths.map(path => ({ id: path, path, kind: 'file' })),
  edges: paths.slice(1).map((path, index) => ({ id: 'fixture-edge-' + index, source: paths[index]!, target: path,
    kind: 'imports', authority: 'module_resolved' })),
  coverage: { filesListed: paths.length, filesIndexed: paths.length, unresolved: 0, truncated: false, limitations: [] },
});

function Harness({ read, stale = false, snapshot, scope = 'tracedecay', inspect, readGraph = graphReader }: {
  read: (query: MapQuery, signal: AbortSignal) => Promise<RepositorySurvey>;
  stale?: boolean; snapshot?: 'historical'; scope?: string; inspect?: (path: string) => void;
  readGraph?: ProjectWork['readGraph'];
}) {
  const state = useSurvey(read, stale, 'files');
  return <Repository survey={state} scope={scope} people={[]} visit={vi.fn()} stale={stale} {...(snapshot && { snapshot })} inspect={inspect} readGraph={readGraph} />;
}
const reader = (files: () => readonly string[] = () => FILES) =>
  vi.fn(async (query: MapQuery, _signal: AbortSignal) => survey(files(), query));
const wait = { timeout: 4000 };

function plots(container: HTMLElement) {
  return [...container.querySelectorAll<HTMLButtonElement>('.td-estate-map button[data-plot]')];
}
const titles = (container: HTMLElement) => plots(container).map((button) => button.title);
const plot = (container: HTMLElement, title: string) => {
  const found = plots(container).find((button) => button.title === title);
  if (!found) throw new Error('no plot ' + title + ' in ' + titles(container).join(', '));
  return found;
};
const where = (container: HTMLElement) => container.querySelector('.td-estate header strong')!.textContent;
const draft = () => (screen.getByRole('searchbox') as HTMLInputElement).value;
const street = () => (screen.getByRole('combobox', { name: 'Repository street' }) as HTMLSelectElement).value;

const at = (container: HTMLElement, directory: string) =>
  waitFor(() => {
    expect(where(container)).toBe(directory);
    expect(screen.getByRole('status').textContent).not.toMatch(/Reading repository/);
    expect(plots(container).length).toBeGreaterThan(0);
  }, wait);

async function root(read = reader()) {
  const view = render(<Harness read={read} />);
  await waitFor(() => expect(titles(view.container)).toContain(VILLAGE), wait);
  return view;
}

beforeEach(() => {
  // jsdom cannot create a WebGL context.
  gl.estate.mockReset();
  gl.estate.mockImplementation(() => {
    throw new Error('WebGL unavailable');
  });
});
afterEach(() => vi.unstubAllGlobals());

it('descends the nested tree page by page and returns through each level to its page', async () => {
  const user = userEvent.setup();
  const { container } = await root();
  expect(where(container)).toBe('Project root');
  expect(container.querySelector<HTMLDivElement>('.td-estate-map')!.getAttribute('data-flat')).toBe('true');

  await user.click(plot(container, SQUAD));
  await at(container, SQUAD);
  const squad = listing(SQUAD);
  const inSquad = Math.floor(squad.indexOf(VILLAGE) / 4) * 4;
  await user.selectOptions(screen.getByRole('combobox', { name: 'Repository street' }), String(inSquad));
  await user.click(plot(container, VILLAGE));
  await at(container, VILLAGE);

  const village = listing(VILLAGE);
  await user.selectOptions(screen.getByRole('combobox', { name: 'Repository street' }), '20');
  await waitFor(() => expect(titles(container)).toEqual(village.slice(20, 24)), wait);
  expect(street()).toBe('20');

  await user.click(screen.getByRole('button', { name: '↑ Up' }));
  await at(container, SQUAD);
  await waitFor(() => expect(titles(container)).toContain(VILLAGE), wait);
  expect(street()).toBe(String(inSquad));

  await user.click(screen.getByRole('button', { name: '↑ Up' }));
  await at(container, 'Project root');
  await waitFor(() => expect(titles(container)).toContain(VILLAGE), wait);
  expect(container.querySelector<HTMLDivElement>('.td-estate-map')!.getAttribute('data-overview')).toBe('true');
});

it('keeps keyboard focus inside the map when drilling in and returns it to the folder it came from', async () => {
  const user = userEvent.setup();
  const { container } = await root();
  const map = container.querySelector<HTMLDivElement>('.td-estate-map')!;

  plot(container, VILLAGE).focus();
  await user.keyboard('{Enter}');
  await at(container, VILLAGE);
  await waitFor(() => expect(titles(container).length).toBe(4), wait);
  await waitFor(() => expect(document.activeElement).toBe(plots(container)[0]), wait);

  await user.keyboard('{Escape}');
  await at(container, 'Project root');
  await waitFor(() => expect(titles(container)).toContain(VILLAGE), wait);
  await waitFor(() => expect(document.activeElement).toBe(plot(container, VILLAGE)), wait);
  expect(map.contains(document.activeElement)).toBe(true);
});

it('does not pull focus out of the Up button while it is stepping out level by level', async () => {
  const user = userEvent.setup();
  const { container } = await root();
  await user.click(plot(container, SQUAD));
  await at(container, SQUAD);
  const squad = listing(SQUAD);
  const page = Math.floor(squad.indexOf(VILLAGE) / 4) * 4;
  await user.selectOptions(screen.getByRole('combobox', { name: 'Repository street' }), String(page));
  await user.click(plot(container, VILLAGE));
  await at(container, VILLAGE);
  const up = screen.getByRole('button', { name: '↑ Up' });
  up.focus();
  await user.keyboard('{Enter}');
  await at(container, SQUAD);
  await waitFor(() => expect(titles(container).length).toBeGreaterThan(0), wait);
  expect(document.activeElement).toBe(screen.getByRole('button', { name: '↑ Up' }));
});

it('moves with the keyboard: + selects then enters, − and Backspace step back out', async () => {
  const user = userEvent.setup();
  const { container } = await root();
  plot(container, SQUAD).focus();
  await user.keyboard('+');
  expect(plot(container, SQUAD).getAttribute('aria-pressed')).toBe('true');
  await user.keyboard('+');
  await at(container, SQUAD);
  await waitFor(() => expect(map(container).contains(document.activeElement)).toBe(true), wait);
  await user.keyboard('{Backspace}');
  await at(container, 'Project root');
});
const map = (container: HTMLElement) => container.querySelector<HTMLDivElement>('.td-estate-map')!;

it('never lets an older directory response replace the one the user moved to', async () => {
  const pending: { query: MapQuery; signal: AbortSignal; resolve: () => void }[] = [];
  const read = vi.fn(
    (query: MapQuery, signal: AbortSignal) =>
      query.directory === ''
        ? Promise.resolve(survey(FILES, query))
        : new Promise<RepositorySurvey>((resolve) =>
            pending.push({ query, signal, resolve: () => resolve(survey(FILES, query)) }),
          ),
  );
  const user = userEvent.setup();
  const { container } = await root(read);

  await user.click(plot(container, AGENTS.slice(0, -1)));
  await waitFor(() => expect(pending.length).toBe(1), wait);
  await user.click(screen.getByRole('button', { name: '↑ Up' }));
  await at(container, 'Project root');
  await waitFor(() => expect(titles(container)).toContain(VILLAGE), wait);
  expect(pending[0]!.signal.aborted).toBe(true);

  await user.click(plot(container, SQUAD));
  await waitFor(() => expect(pending.length).toBe(2), wait);
  await act(async () => pending[1]!.resolve());
  await waitFor(() => expect(titles(container).length).toBeGreaterThan(0), wait);
  await act(async () => pending[0]!.resolve());
  expect(where(container)).toBe(SQUAD);
  expect(titles(container).every((title) => title.startsWith(SQUAD + '/'))).toBe(true);
});

it('shows a failed read, then goes back to the level it came from', async () => {
  const user = userEvent.setup();
  let fail = false;
  const read = vi.fn(async (query: MapQuery) => {
    if (fail && query.directory) throw new Error('git failed');
    return survey(FILES, query);
  });
  const { container } = await root(read);
  fail = true;
  await user.click(plot(container, SQUAD));
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Repository map unavailable'), wait);
  fail = false;
  await user.click(screen.getByRole('button', { name: '↑ Up' }));
  await at(container, 'Project root');
  await waitFor(() => expect(titles(container)).toContain(VILLAGE), wait);
});

it('clears the search box when a result folder is entered and restores it on the way back', async () => {
  const user = userEvent.setup();
  const { container } = await root();
  await user.type(screen.getByRole('searchbox'), 'squad{Enter}');
  await at(container, 'Results for “squad”');
  await waitFor(() => expect(titles(container)[0]).toBe(SQUAD), wait);

  await user.click(plot(container, SQUAD));
  await at(container, SQUAD);
  expect(draft()).toBe('');

  await user.click(screen.getByRole('button', { name: '↑ Up' }));
  await at(container, 'Results for “squad”');
  expect(draft()).toBe('squad');
});

it('keeps a selection through a refresh but forgets it once the file has left the street', async () => {
  const user = userEvent.setup();
  let files = FILES;
  const read = reader(() => files);
  const { container } = await root(read);
  const refresh = async () => {
    const calls = read.mock.calls.length;
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(read.mock.calls.length).toBe(calls + 1), wait);
    await waitFor(() => expect(screen.getByRole('status').textContent).not.toMatch(/Refreshing/), wait);
  };
  await user.click(plot(container, VILLAGE));
  await at(container, VILLAGE);
  const first = VILLAGE + '/Doorstep.tsx';
  await waitFor(() => expect(titles(container)[0]).toBe(first), wait);
  await user.click(plot(container, first));
  expect(plot(container, first).getAttribute('aria-pressed')).toBe('true');

  await refresh();
  expect(plot(container, first).getAttribute('aria-pressed')).toBe('true');

  files = FILES.filter((file) => file !== first);
  await refresh();
  await waitFor(() => expect(titles(container)).not.toContain(first), wait);
  files = FILES;
  await refresh();
  await waitFor(() => expect(titles(container)).toContain(first), wait);
  expect(plot(container, first).getAttribute('aria-pressed')).toBe('false');
});

it('offers every ancestor as a breadcrumb and lands on the way you came', async () => {
  const user = userEvent.setup();
  const { container } = await root();
  await user.click(plot(container, VILLAGE));
  await at(container, VILLAGE);
  const path = screen.getByRole('navigation', { name: 'Path' });
  expect([...path.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'))).toEqual(
    ['dashboard', 'dashboard/src', 'dashboard/src/workspaces', AGENTS.slice(0, -1), SQUAD].map((p) => 'Open ' + p),
  );
  await user.click(screen.getByRole('button', { name: 'Open dashboard/src' }));
  await at(container, 'dashboard/src');
  await waitFor(() => expect(titles(container)).toEqual(['dashboard/src/workspaces']), wait);
  await waitFor(() => expect(document.activeElement).toBe(plot(container, 'dashboard/src/workspaces')), wait);
});

it('still navigates when WebGL is unavailable', async () => {
  const user = userEvent.setup();
  const { container } = await root();
  await waitFor(() => expect(map(container).getAttribute('data-flat')).toBe('true'), wait);
  await user.click(plot(container, SQUAD));
  await at(container, SQUAD);
  await user.click(plot(container, SQUAD + '/SquadView.css'));
  expect(plot(container, SQUAD + '/SquadView.css').getAttribute('aria-pressed')).toBe('true');
  expect(screen.queryByRole('button', { name: 'Inspect file' })).toBeNull();
  expect(screen.getByText('Open this checkout in a thread workspace to inspect the file.')).toBeTruthy();
  expect(plots(container).every((button) => !button.hasAttribute('inert') && button.getAttribute('aria-hidden') !== 'true')).toBe(true);
  await user.keyboard('{Escape}');
  await user.click(screen.getByRole('button', { name: '↑ Up' }));
  await at(container, 'Project root');
});

it('paints the survey, focuses the selection and drops it when the directory changes', async () => {
  const api = renderer();
  gl.estate.mockReturnValue(api);
  const user = userEvent.setup();
  const { container, unmount } = await root();
  await waitFor(() => expect(api.paint).toHaveBeenCalled(), wait);
  expect(map(container).getAttribute('data-flat')).toBe('false');
  await user.click(plot(container, VILLAGE));
  await at(container, VILLAGE);
  await waitFor(() => expect(titles(container).length).toBe(4), wait);
  await user.click(plot(container, VILLAGE + '/Doorstep.tsx'));
  expect(api.focus).toHaveBeenLastCalledWith(VILLAGE + '/Doorstep.tsx');
  expect(plots(container).filter((button) => button.hasAttribute('inert')).length).toBe(3);
  await user.click(screen.getByRole('button', { name: '↑ Up' }));
  await at(container, 'Project root');
  expect(api.focus).toHaveBeenLastCalledWith(null);
  unmount();
  expect(api.close).toHaveBeenCalledOnce();
});

it('turns around a focused workshop without another survey and removes the controls on exit', async () => {
  const api = renderer();
  gl.estate.mockReturnValue(api);
  const user = userEvent.setup();
  const read = reader();
  const { container } = await root(read);
  const target = plot(container, SQUAD);
  target.focus();
  await user.keyboard('{+}');
  const before = read.mock.calls.length;
  await user.keyboard('{ArrowRight}');
  expect(api.turn).toHaveBeenLastCalledWith(1);
  await user.click(screen.getByRole('button', { name: 'Rotate left' }));
  expect(api.turn).toHaveBeenLastCalledWith(-1);
  expect(target.getAttribute('aria-pressed')).toBe('true');
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('group', { name: 'Look around the building' })).toBeNull();
  expect(document.activeElement).toBe(target);
  expect(read).toHaveBeenCalledTimes(before);
});

it('crosses only a connected bridge and restores keyboard focus to the new address', async () => {
  const api = renderer();
  gl.estate.mockImplementation((_canvas, _seed, roads) => {
    roads([[SQUAD, VILLAGE], ['dashboard', 'dashboard/src']]);
    return api;
  });
  const user = userEvent.setup();
  const read = reader();
  const { container } = await root(read);
  plot(container, SQUAD).focus();
  await user.keyboard('{+}');
  expect(screen.getAllByRole('button', { name: /Follow connection to/ })).toHaveLength(1);
  const before = read.mock.calls.length;
  await user.click(screen.getByRole('button', { name: 'Follow connection to village' }));
  expect(api.focus).toHaveBeenLastCalledWith(VILLAGE);
  expect(document.activeElement).toBe(plot(container, VILLAGE));
  await user.click(screen.getByRole('button', { name: 'Follow connection to squad' }));
  expect(document.activeElement).toBe(plot(container, SQUAD));
  expect(read).toHaveBeenCalledTimes(before);
});

it('falls back to the flat view, with every plot reachable, when the WebGL context is lost', async () => {
  const api = renderer();
  gl.estate.mockReturnValue(api);
  const user = userEvent.setup();
  const { container } = await root();
  await waitFor(() => expect(api.paint).toHaveBeenCalled(), wait);
  plot(container, VILLAGE).focus();
  await user.keyboard('{+}');
  screen.getByRole('button', { name: 'Rotate left' }).focus();
  fireEvent(container.querySelector('canvas')!, new Event('webglcontextlost'));
  await waitFor(() => expect(map(container).getAttribute('data-flat')).toBe('true'));
  expect(api.close).toHaveBeenCalled();
  expect(document.activeElement).toBe(plot(container, VILLAGE));
  await user.click(plot(container, SQUAD));
  await at(container, SQUAD);
});

async function startKeyboardWalk() {
  const api = renderer();
  api.walk.mockImplementation(() => [{ path: 'b', length: 1, near: 0.2, far: 0.8 }]);
  gl.estate.mockReturnValue(api);
  const user = userEvent.setup();
  const { container } = render(<Harness read={reader(() => ['a/index.ts', 'b/index.ts'])} />);
  (await screen.findByRole('button', { name: 'Walk' }, wait)).focus();
  const status = screen.getByRole('status');
  expect(status.textContent).not.toMatch(/flat|list/i);
  await user.keyboard('{Enter}');
  expect(document.activeElement).toBe(screen.getByRole('group', { name: 'Walk the repository' }));
  return { api, user, container, status };
}

it.each([false, true])('hands Walk controls to a keyboard-operable flat plot on WebGL loss (reduced motion %s)', async reduced => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: reduced && query === '(prefers-reduced-motion: reduce)', addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }));
  const { api, user, container, status } = await startKeyboardWalk();
  if (!reduced) await user.tab();
  const control = reduced ? screen.getByRole('group', { name: 'Walk the repository' })
    : screen.getByRole('button', { name: 'Previous road or step left' });
  expect(document.activeElement).toBe(control);
  const frame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValueOnce(41);
  const cancel = vi.spyOn(window, 'cancelAnimationFrame');
  try {
    fireEvent.keyDown(control, { key: 'ArrowUp' });
    expect(api.step.mock.lastCall![0].distance).toBeGreaterThan(0);
    api.step.mockClear();
    fireEvent(container.querySelector('canvas')!, new Event('webglcontextlost'));
    expect(cancel).toHaveBeenCalledWith(41);
  } finally {
    frame.mockRestore();
    cancel.mockRestore();
  }
  expect(api.close).toHaveBeenCalledOnce();
  expect(map(container).dataset.flat).toBe('true');
  expect(screen.getByRole('status')).toBe(status);
  expect(status.textContent).toMatch(/3D view unavailable.*flat view/i);
  const folder = plot(container, 'b');
  expect(document.activeElement).toBe(folder);
  expect(folder.closest('[inert], [aria-hidden="true"]')).toBeNull();
  expect(fireEvent.keyDown(folder, { key: 'ArrowUp', repeat: true })).toBe(true);
  fireEvent.keyUp(folder, { key: 'ArrowUp' });
  await user.keyboard('{Enter}');
  await at(container, folder.title);
  expect(api.step).not.toHaveBeenCalled();
  expect(api.control).not.toHaveBeenCalled();
});

it('leaves keyboard focus in search when WebGL is lost during Walk', async () => {
  const { user, container } = await startKeyboardWalk();
  const search = screen.getByRole('searchbox');
  await user.click(search);
  fireEvent(container.querySelector('canvas')!, new Event('webglcontextlost'));
  expect(map(container).dataset.flat).toBe('true');
  expect(document.activeElement).toBe(search);
  await user.keyboard('index');
  expect(draft()).toBe('index');
});

it('walks from the largest districts through later streets without losing the keyboard', async () => {
  const files = Array.from({ length: 18 }, (_, i) => 'dir-' + String(i).padStart(2, '0') + '/main.ts');
  const read = reader(() => files);
  const api = {
    ...renderer(),
    walk: (plots: { key: string }[]) => plots.map(({ key }) => ({ path: key, length: 1 })),
  };
  gl.estate.mockReturnValue(api);
  const user = userEvent.setup();
  const { container } = render(<Harness read={async (q, signal) => {
    const page = await read(q, signal);
    return { ...page, largest: page.largest.slice(0, 6) };
  }} />);
  await user.click(await screen.findByRole('button', { name: 'Walk' }, wait));
  await user.click(screen.getByRole('button', { name: 'All streets' }));
  const onStreet = (keys: string[]) => waitFor(() => {
    const walk = screen.getByRole('group', { name: 'Walk the repository' });
    expect(document.activeElement).toBe(walk);
    expect(keys).toContain(container.querySelector('.td-walk-sign strong')?.getAttribute('title'));
  }, wait);
  await onStreet(['dir-00', 'dir-01', 'dir-02', 'dir-03']);
  await user.selectOptions(screen.getByRole('combobox', { name: 'Repository street' }), '12');
  await onStreet(['dir-12', 'dir-13', 'dir-14', 'dir-15']);
  await user.click(screen.getByRole('button', { name: /Next ›/ }));
  await onStreet(['dir-16', 'dir-17']);
  await user.keyboard('{Escape}');
  await waitFor(() => expect(titles(container)).toEqual(['dir-16', 'dir-17']), wait);
});

it('keeps street characters in the surveyed checkout, branch and workshop as evidence changes', async () => {
  const cast = vi.fn();
  gl.estate.mockReturnValue({ ...renderer(), cast });
  const query = { directory: '', offset: 0, branches: false };
  const value = survey(['gate.ts', 'shop/a.ts', 'side.ts'], query);
  const state = { query, go: vi.fn(), rootData: value, reset: vi.fn(), refresh: vi.fn(), busy: false, error: false, value };
  function resident(id: string, path: string, checkout = 'main', branch = 'main') {
    const actor: Actor = {
      id, threadId: 'thread-' + id, name: id, provider: 'test', link: 'root', parentId: null,
      status: null, startedAt: null, endedAt: null, checkout: { id: checkout, branch, name: checkout },
      files: [{ id, path, kind: 'file_change', status: 'completed', at: '2026-12-01T12:30:00Z', checkoutId: checkout }],
    };
    return { actor, place: 0, requests: 0, active: [], home: homeFor(actor) };
  }
  const other = [
    resident('other', 'shop/a.ts', 'other'), resident('branch', 'shop/a.ts', 'main', 'other'),
    resident('prefix', 'shopping/a.ts'),
  ];
  const panel = (people: typeof other, travellerId: string) =>
    <Repository survey={state} scope="project" stale={false} people={people} travellerId={travellerId}
      departure="main" visit={vi.fn()} readGraph={graphReader} />;
  const { rerender, container } = render(panel([
    ...other, resident('lead', 'gate.ts'), resident('keeper', 'shop/a.ts'),
  ], 'lead'));
  await screen.findByRole('button', { name: /fox · thread-keeper/ });
  expect(cast.mock.lastCall?.[0].map((p: { threadId: string }) => p.threadId)).toEqual(['thread-lead', 'thread-keeper']);
  rerender(<Repository survey={state} scope="project" stale={false}
    people={[resident('lead', 'gate.ts'), resident('keeper', 'shop/a.ts')]} travellerId="keeper"
    operator={{ actorId: 'lead', state: 'repository' }} departure="main" visit={vi.fn()} readGraph={graphReader} />);
  expect(container.querySelector('[data-character="traveller"]')?.textContent).toBe('You · lead');
  expect(cast.mock.lastCall?.[0][0]).toMatchObject({ threadId: 'thread-lead', action: 'repository' });
  rerender(panel(other, 'other'));
  expect(cast).toHaveBeenLastCalledWith([], []);
  expect(container.querySelector('[data-character]')).toBeNull();
  expect(screen.getByRole('group', { name: 'Walk the repository' })).toBeTruthy();
});

it('holds a walk offline without exposing the old road or resuming it in another checkout', async () => {
  const api = {
    ...renderer(),
    walk: (plots: { key: string }[]) => plots.map(({ key }) => ({ path: key, length: 1 })),
  };
  gl.estate.mockReturnValue(api);
  const query = { directory: '', offset: 0, branches: false };
  const data = survey(['one.ts', 'two.ts'], query);
  const panel = (stale: boolean, checkoutId = 'main') => {
    const value = !stale ? { ...data, checkoutId } : undefined;
    const survey = { query, go: vi.fn(), rootData: value, reset: vi.fn(), refresh: vi.fn(), busy: false, error: false, value };
    return <Repository survey={survey} scope="project" stale={stale} people={[]} visit={vi.fn()} readGraph={graphReader} />;
  };
  const { rerender, container } = render(panel(false));
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Walk' }));
  await user.keyboard('{ArrowRight}');
  const sign = () => container.querySelector('.td-walk-sign strong')?.getAttribute('title');
  const target = sign();
  expect(target).toBeTruthy();
  rerender(panel(true));
  expect(sign()).toBeUndefined();
  expect(screen.getByText(/Walk paused until/)).toBeTruthy();
  rerender(panel(false));
  await waitFor(() => expect(sign()).toBe(target));
  rerender(panel(true));
  rerender(panel(false, 'other'));
  expect(sign()).toBeUndefined();
  expect(await screen.findByRole('button', { name: 'Walk' })).toBeTruthy();
});

it('free roams into a folder, inspects its exact file and restores the parent pose without another source query', async () => {
  const api = renderer();
  const origin = { x: 2, y: 1, z: 4, bearing: 0.7, tilt: 0.1 };
  api.save.mockReturnValue(origin);
  gl.estate.mockReturnValue(api);
  const read = reader(), inspect = vi.fn();
  const user = userEvent.setup();
  const { container } = render(<Harness read={read} inspect={inspect} />);
  await at(container, 'Project root');
  await user.click(screen.getByRole('button', { name: /^Free roam$/ }));
  expect(map(container).getAttribute('data-roaming')).toBe('true');
  expect(api.roam).toHaveBeenLastCalledWith(true);
  expect(document.activeElement).toBe(map(container));
  for (const key of 'wasdWASD') {
    expect(fireEvent.keyDown(map(container), { key })).toBe(true);
    expect(fireEvent.keyUp(map(container), { key })).toBe(true);
  }
  expect(fireEvent.keyDown(map(container), { key: 'ArrowLeft', metaKey: true })).toBe(true);
  expect(api.control).not.toHaveBeenCalled();
  await user.keyboard('{ArrowUp>}');
  expect(api.control).toHaveBeenLastCalledWith('forward', true);
  await user.keyboard('{/ArrowUp}');
  expect(api.control).toHaveBeenLastCalledWith('forward', false);
  await user.keyboard('{ArrowLeft}');
  expect(api.control.mock.calls.slice(-2)).toEqual([['turn-left', true], ['turn-left', false]]);
  const before = read.mock.calls.length;
  fireEvent.wheel(map(container), { deltaY: -100, clientX: 20, clientY: 20 });
  expect(read).toHaveBeenCalledTimes(before);
  await user.click(plot(container, VILLAGE));
  await at(container, VILLAGE);
  const file = VILLAGE + '/Doorstep.tsx';
  expect(api.reset).toHaveBeenCalledWith(undefined, origin.bearing, origin.tilt);
  await user.click(plot(container, file));
  expect(plots(container).every(button => !button.hasAttribute('inert'))).toBe(true);
  const afterEntry = read.mock.calls.length;
  await user.click(screen.getByRole('button', { name: 'Inspect file' }));
  expect(inspect).toHaveBeenCalledExactlyOnceWith(file);
  expect(read).toHaveBeenCalledTimes(afterEntry);
  await user.click(screen.getByRole('button', { name: '↑ Up' }));
  await at(container, 'Project root');
  await waitFor(() => expect(api.paint.mock.lastCall?.[3]).toEqual(origin), wait);
  expect(map(container).getAttribute('data-roaming')).toBe('true');
  screen.getByRole('button', { name: 'Walk forward' }).focus();
  await user.keyboard('{Escape}');
  expect(map(container).getAttribute('data-roaming')).toBe('false');
  expect(api.roam).toHaveBeenLastCalledWith(false);
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Free roam' }));
});

it('releases hold controls on cancellation and pauses walking on blur, replay and offline data', async () => {
  const api = renderer();
  gl.estate.mockReturnValue(api);
  const read = reader(), user = userEvent.setup();
  const view = render(<Harness read={read} />);
  await at(view.container, 'Project root');
  await user.click(screen.getByRole('button', { name: /^Free roam$/ }));
  const forward = screen.getByRole('button', { name: 'Walk forward' });
  Object.defineProperty(forward, 'setPointerCapture', { value: vi.fn(), configurable: true });
  fireEvent.pointerDown(forward, { pointerId: 1, button: 0 });
  expect(api.control).toHaveBeenLastCalledWith('forward', true);
  fireEvent.pointerCancel(forward, { pointerId: 1 });
  expect(api.control).toHaveBeenLastCalledWith('forward', false);
  fireEvent.click(forward, { detail: 0 });
  expect(api.nudge).toHaveBeenCalledExactlyOnceWith('forward');
  fireEvent.click(forward, { detail: 1 });
  expect(api.nudge).toHaveBeenCalledOnce();
  await user.keyboard('{ArrowUp>}');
  expect(api.control).toHaveBeenLastCalledWith('forward', true);
  api.stop.mockClear();
  await user.click(screen.getByRole('searchbox'));
  expect(api.stop).toHaveBeenCalledOnce();
  api.control.mockClear();
  await user.keyboard('{/ArrowUp}wasd{ArrowLeft}');
  expect(api.control).not.toHaveBeenCalled();
  view.rerender(<Harness read={read} snapshot="historical" />);
  expect(map(view.container).getAttribute('data-roaming')).toBe('false');
  expect(api.roam).toHaveBeenLastCalledWith(false);
  expect(screen.queryByRole('button', { name: /^Free roam$/ })).toBeNull();
  view.rerender(<Harness read={read} />);
  expect(map(view.container).getAttribute('data-roaming')).toBe('true');
  view.rerender(<Harness read={read} stale />);
  expect(map(view.container).getAttribute('data-roaming')).toBe('false');
  expect(api.roam).toHaveBeenLastCalledWith(false);
  expect(screen.getByRole('button', { name: /^Free roam$/ }).hasAttribute('disabled')).toBe(true);
});

it('drops saved traversal origins when the project scope changes', async () => {
  const api = renderer();
  api.save.mockReturnValue({ x: 2, y: 1, z: 4, bearing: 0.7, tilt: 0.1 });
  gl.estate.mockReturnValue(api);
  const read = reader(), user = userEvent.setup();
  const view = render(<Harness read={read} />);
  await at(view.container, 'Project root');
  await user.click(screen.getByRole('button', { name: /^Free roam$/ }));
  await user.click(plot(view.container, VILLAGE));
  await at(view.container, VILLAGE);
  view.rerender(<Harness read={read} scope="another-environment/project" />);
  await waitFor(() => expect(map(view.container).getAttribute('data-roaming')).toBe('false'));
  api.paint.mockClear();
  await user.click(screen.getByRole('button', { name: '↑ Up' }));
  await at(view.container, SQUAD);
  expect(api.paint.mock.calls.every(call => call[3] == null)).toBe(true);
});

it('keeps looking with one finger when another releases or cancels a movement control', async () => {
  const api = renderer();
  gl.estate.mockReturnValue(api);
  const user = userEvent.setup();
  const { container } = await root();
  await user.click(screen.getByRole('button', { name: /^Free roam$/ }));
  const surface = map(container), forward = screen.getByRole('button', { name: 'Walk forward' });
  for (const element of [surface, forward])
    Object.defineProperty(element, 'setPointerCapture', { value: vi.fn(), configurable: true });
  function pointer(element: HTMLElement, kind: string, id: number, x = 0) {
    const event = new MouseEvent(kind, { bubbles: true, button: 0, clientX: x, clientY: 20 });
    Object.defineProperty(event, 'pointerId', { value: id });
    fireEvent(element, event);
  }
  pointer(surface, 'pointerdown', 1, 30);
  pointer(forward, 'pointerdown', 2);
  pointer(forward, 'pointerup', 2);
  pointer(forward, 'lostpointercapture', 2);
  pointer(surface, 'pointermove', 1, 50);
  expect(api.look).toHaveBeenLastCalledWith(20, 0);
  pointer(forward, 'pointerdown', 2);
  pointer(forward, 'pointercancel', 2);
  pointer(surface, 'pointermove', 1, 60);
  expect(api.look).toHaveBeenLastCalledWith(10, 0);
  pointer(surface, 'pointerup', 1, 60);
  api.look.mockClear();
  pointer(surface, 'pointermove', 1, 80);
  expect(api.look).not.toHaveBeenCalled();
});

it('preserves initial guided departure and clears both modes on real scope changes with the same checkout ID', async () => {
  const api = renderer();
  gl.estate.mockReturnValue(api);
  const query = { directory: '', offset: 0, branches: false };
  const value = survey(['one.ts', 'two.ts'], query);
  const state = { query, go: vi.fn(), rootData: value, reset: vi.fn(), refresh: vi.fn(), busy: false, error: false, value };
  const panel = (scope: string) => <Repository survey={state} scope={scope} departure="main" stale={false} people={[]} visit={vi.fn()} readGraph={graphReader} />;
  const user = userEvent.setup();
  const view = render(panel('project-a'));
  const guided = await screen.findByRole('group', { name: 'Walk the repository' });
  expect(api.walk).toHaveBeenCalled();
  expect(fireEvent.keyDown(guided, { key: 'w' })).toBe(true);
  expect(api.control).not.toHaveBeenCalled();
  view.rerender(panel('project-b'));
  await waitFor(() => expect(screen.queryByRole('group', { name: 'Walk the repository' })).toBeNull());
  await user.click(screen.getByRole('button', { name: 'Free roam' }));
  expect(map(view.container).getAttribute('data-roaming')).toBe('true');
  await user.click(screen.getByRole('button', { name: 'Walk' }));
  expect(screen.getByRole('group', { name: 'Walk the repository' })).toBeTruthy();
  expect(map(view.container).getAttribute('data-roaming')).toBe('false');
  await user.click(screen.getByRole('button', { name: 'Map overview' }));
  await user.click(screen.getByRole('button', { name: 'Free roam' }));
  expect(map(view.container).getAttribute('data-roaming')).toBe('true');
  view.rerender(panel('project-c'));
  await waitFor(() => expect(map(view.container).getAttribute('data-roaming')).toBe('false'));
  expect(screen.queryByRole('group', { name: 'Walk the repository' })).toBeNull();
});

it('clears old graph roads across project changes and ignores a late reply for the previous project', async () => {
  const query = { directory: '', offset: 0, branches: false };
  const value = survey(['one.ts', 'two.ts'], query);
  const state = { query, go: vi.fn(), rootData: value, reset: vi.fn(), refresh: vi.fn(), busy: false, error: false, value };
  const pending: { query: GraphQuery; signal: AbortSignal; resolve: (graph: RepositoryGraph) => void }[] = [];
  const readGraph: NonNullable<ProjectWork['readGraph']> = (query, signal) =>
    new Promise(resolve => pending.push({ query, signal, resolve }));
  const panel = (scope: string) => <Repository survey={state} scope={scope} stale={false} people={[]} visit={vi.fn()} readGraph={readGraph} />;
  async function reply(index: number, kind: string) {
    const request = pending[index]!;
    const graph = await graphReader(request.query);
    await act(async () => request.resolve({ ...graph, edges: graph.edges.map(edge => ({ ...edge, kind })) }));
  }
  const view = render(panel('project-a'));
  await waitFor(() => expect(pending).toHaveLength(1));
  await reply(0, 'first-project relation');
  expect(screen.getByText('first-project relation')).toBeTruthy();
  view.rerender(panel('project-b'));
  await waitFor(() => expect(pending).toHaveLength(2));
  expect(screen.queryByText('first-project relation')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Walk' })).toBeNull();
  view.rerender(panel('project-c'));
  await waitFor(() => expect(pending).toHaveLength(3));
  expect(pending[1]!.signal.aborted).toBe(true);
  await reply(2, 'current-project relation');
  await reply(1, 'retired-project relation');
  expect(screen.getByText('current-project relation')).toBeTruthy();
  expect(screen.queryByText('retired-project relation')).toBeNull();
});

it('keeps the occupied district and heading while loading nearby streets without graph roads', async () => {
  const files = Array.from({ length: 17 }, (_, i) => String(i).padStart(2, '0') + '.ts');
  const api = renderer();
  const pose = { x: 3, y: 1, z: 4, bearing: 1.1, tilt: 0.17 };
  api.save.mockReturnValue(pose);
  gl.estate.mockReturnValue({ ...api, location: () => ({ path: '02.ts', pose }) });
  const read = reader(() => files);
  const user = userEvent.setup();
  const { container } = render(<Harness read={read} readGraph={async q => ({ ...await graphReader(q), edges: [] })} />);
  await at(container, 'Project root');
  await user.click(screen.getByRole('button', { name: 'Free roam' }));
  const next = () => user.click(screen.getByRole('button', { name: /Next ›/ }));
  api.paint.mockClear();
  await next();
  await waitFor(() => expect(street()).toBe('4'));
  expect(titles(container)).toEqual(['04.ts', '05.ts', '06.ts', '07.ts', '02.ts']);
  expect(api.paint.mock.calls[0]?.[3]).toEqual(pose);
  expect(document.activeElement).toBe(map(container));
  await next();
  expect(read).toHaveBeenCalledTimes(1);
  api.paint.mockClear();
  await next();
  await waitFor(() => expect(street()).toBe('12'), wait);
  expect(titles(container)).toEqual(['12.ts', '13.ts', '14.ts', '15.ts', '02.ts']);
  expect(api.paint.mock.calls[0]?.[3]).toEqual(pose);
  expect(map(container).dataset.roaming).toBe('true');
  expect(read).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('button', { name: 'Walk' })).toBeNull();
  const picker = screen.getByRole('combobox', { name: 'Travel to gate' });
  expect(fireEvent.keyDown(picker, { key: 'ArrowDown' })).toBe(true);
  fireEvent.keyUp(picker, { key: 'ArrowDown' });
  expect(api.control).not.toHaveBeenCalled();
  await user.selectOptions(picker, '14.ts');
  expect(api.reset).toHaveBeenCalledWith('14.ts');
  expect(document.activeElement).toBe(map(container));
  await user.keyboard('{Escape}');
  expect(titles(container)).toEqual(['12.ts', '13.ts', '14.ts', '15.ts']);
});

it.each(['exit', 'WebGL loss'])('keeps the street, rejects a different checkout and cancels a pending read on %s', async reason => {
  const files = Array.from({ length: 16 }, (_, i) => String(i).padStart(2, '0') + '.ts');
  const api = renderer();
  const pose = { x: 1, y: 1, z: 3, bearing: 0.7, tilt: 0.1 };
  api.save.mockReturnValue(pose);
  gl.estate.mockReturnValue({ ...api, location: () => ({ path: '09.ts', pose }) });
  const pending: { signal: AbortSignal; reply: (s: RepositorySurvey) => void; query: MapQuery }[] = [];
  const user = userEvent.setup();
  const { container } = render(<Harness read={(query, signal) => query.offset === 12
    ? new Promise(reply => pending.push({ query, signal, reply }))
    : Promise.resolve(survey(files, query))} />);
  await at(container, 'Project root');
  await user.selectOptions(screen.getByRole('combobox', { name: 'Repository street' }), '8');
  await user.click(screen.getByRole('button', { name: 'Free roam' }));
  const next = () => user.click(screen.getByRole('button', { name: /Next ›/ }));
  await next();
  await waitFor(() => expect(pending).toHaveLength(1));
  expect(street()).toBe('8');
  const result = survey(files, pending[0]!.query);
  await act(async () => pending[0]!.reply({ ...result, checkoutId: 'another' }));
  expect(street()).toBe('8');
  expect(screen.getByRole('status').textContent).toMatch(/street unavailable/i);
  await next();
  await waitFor(() => expect(pending).toHaveLength(2));
  if (reason === 'exit') {
    await user.click(screen.getByRole('button', { name: 'Overview' }));
  } else {
    screen.getByRole('button', { name: 'Walk forward' }).focus();
    await user.keyboard('{ArrowUp>}');
    expect(api.control).toHaveBeenLastCalledWith('forward', true);
    fireEvent(container.querySelector('canvas')!, new Event('webglcontextlost'));
    expect(document.activeElement).toBe(plot(container, '08.ts'));
    api.control.mockClear();
    await user.keyboard('{/ArrowUp}{ArrowUp}');
    expect(api.control).not.toHaveBeenCalled();
  }
  expect(pending[1]!.signal.aborted).toBe(true);
  await act(async () => pending[1]!.reply(result));
  expect(street()).toBe('8');
  expect(titles(container)).toEqual(files.slice(8, 12));
});

it('keeps Walk focused during graph verification and resumes a held arrow only for the same active road', async () => {
  const api = renderer();
  gl.estate.mockReturnValue(api);
  const query = { directory: '', offset: 0, branches: false };
  const census = survey(['a.ts', 'b.ts'], query);
  const queue: { query: GraphQuery; reply: (graph: RepositoryGraph) => void }[] = [];
  const readGraph: NonNullable<ProjectWork['readGraph']> = q => new Promise(reply => queue.push({ query: q, reply }));
  const panel = (observedAt: number, head = census.head) => {
    const value = { ...census, observedAt, head };
    const state = { query, go: vi.fn(), rootData: value, reset: vi.fn(), refresh: vi.fn(), busy: false, error: false, value };
    return <Repository survey={state} scope="refresh" people={[]} visit={vi.fn()} stale={false}
      readGraph={readGraph} departure="main" />;
  };
  async function finish(generation = 'same') {
    const request = queue.shift()!;
    const graph = await graphReader(request.query);
    await act(async () => request.reply({ ...graph, generation }));
  }
  const view = render(panel(1));
  await finish();
  const walk = await screen.findByRole('group', { name: 'Walk the repository' });
  const frame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 41);
  const cancel = vi.spyOn(window, 'cancelAnimationFrame');
  try {
    fireEvent.keyDown(walk, { key: 'ArrowUp' });
    const pose = api.step.mock.lastCall![0];
    expect(pose.distance).toBeGreaterThan(0);
    view.rerender(panel(2));
    expect(document.activeElement).toBe(walk);
    expect(cancel).toHaveBeenCalledWith(41);
    expect(api.overview).not.toHaveBeenCalled();
    frame.mockClear();
    await finish();
    expect(document.activeElement).toBe(walk);
    expect(api.step.mock.lastCall![0]).toEqual(pose);
    expect(frame).toHaveBeenCalled();
    view.rerender(panel(3));
    fireEvent.blur(window);
    frame.mockClear();
    await finish();
    expect(frame).not.toHaveBeenCalled();
    fireEvent.keyDown(walk, { key: 'ArrowUp' });
    view.rerender(panel(4));
    frame.mockClear();
    await finish('replacement');
    expect(frame).not.toHaveBeenCalled();
    fireEvent.keyDown(walk, { key: 'ArrowUp' });
    view.rerender(panel(5, 'different'));
    await finish();
    expect(screen.queryByRole('group', { name: 'Walk the repository' })).toBeNull();
  } finally {
    frame.mockRestore();
    cancel.mockRestore();
  }
});

it('continues from a guided gate into a neighboring street without losing the viewing direction', async () => {
  const api = renderer();
  const pose = { x: 2, y: 1, z: 3, bearing: 0.83, tilt: 0 };
  api.step.mockReturnValue(pose.bearing);
  gl.estate.mockReturnValue({ ...api,
    walk: () => [{ path: 'b.ts', length: 0.002, near: 0, far: 0.001 }],
    location: () => ({ path: 'b.ts', pose }),
  });
  const files = ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts', 'f.ts'];
  const graph = vi.fn(graphReader);
  const { container } = render(<Harness read={reader(() => files)} readGraph={graph} />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Walk' }));
  await user.keyboard('{ArrowUp}');
  await user.click(screen.getByRole('button', { name: 'Free roam' }));
  expect(api.reset).toHaveBeenCalledWith('b.ts', pose.bearing, undefined);
  expect(document.activeElement).toBe(map(container));
  await user.click(screen.getByRole('button', { name: /Next ›/ }));
  expect(graph.mock.lastCall?.[0].paths).toEqual(['e.ts', 'f.ts', 'b.ts']);
  expect(titles(container)).toEqual(['e.ts', 'f.ts', 'b.ts']);
  expect(api.paint.mock.calls.some(call => call[3] === pose)).toBe(true);
});

it('returns to the retained gate after visiting a folder from the neighboring street', async () => {
  const api = renderer();
  const pose = { x: 1, y: 1, z: 4, bearing: 0.43, tilt: 0.13 };
  api.save.mockReturnValue(pose);
  gl.estate.mockReturnValue({ ...api, location: () => ({ path: 'b', pose }) });
  const files = ['a', 'b', 'c', 'd', 'e', 'f'].map(dir => dir + '/index.ts');
  const user = userEvent.setup();
  const { container } = render(<Harness read={reader(() => files)} />);
  await at(container, 'Project root');
  await user.click(screen.getByRole('button', { name: 'Free roam' }));
  await user.click(screen.getByRole('button', { name: 'All streets' }));
  await user.click(screen.getByRole('button', { name: /Next ›/ }));
  expect(titles(container)).toEqual(['e', 'f', 'b']);
  await user.click(plot(container, 'b'));
  await at(container, 'b');
  expect(titles(container)).toEqual(['b/index.ts']);
  await user.click(screen.getByRole('button', { name: '↑ Up' }));
  await at(container, 'Project root');
  expect(titles(container)).toEqual(['e', 'f', 'b']);
  await waitFor(() => expect(api.paint.mock.lastCall?.[3]).toEqual(pose), wait);
  expect(document.activeElement).toBe(map(container));
});

it('opts into a single review for the street and inspects only current warnings at the owning building', async () => {
  const read = reader(() => ['keep.ts', 'review.ts']);
  const inspect = vi.fn();
  const readGraph = vi.fn<NonNullable<ProjectWork['readGraph']>>(async query => ({
    ...await graphReader(query), nodes: [], edges: [],
    unused: { limited: true, candidates: [
      { id: 'review', path: 'review.ts', name: 'legacyHelper', startLine: 17 },
      { id: 'other', path: 'other.ts', name: 'foreignHelper', startLine: 2 },
    ] },
  }));
  const props = { read, inspect, readGraph };
  const view = render(<Harness {...props} />);
  await waitFor(() => expect(readGraph).toHaveBeenCalledOnce());
  expect(readGraph.mock.calls[0]![0].reviewUnused).toBeUndefined();
  expect(view.container.querySelector('mark')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Code warnings' }));
  await waitFor(() => expect(view.container.querySelectorAll('mark')).toHaveLength(1));
  expect(readGraph).toHaveBeenCalledTimes(2);
  expect(readGraph.mock.calls[1]![0]).toMatchObject({ reviewUnused: true, paths: ['keep.ts', 'review.ts'] });
  const marked = view.container.querySelector('mark')!.closest('button')!;
  expect(marked.title).toBe('review.ts');
  fireEvent.click(marked);
  fireEvent.click(screen.getByText(/⚠ 1 unused candidate/));
  expect(screen.getByText(/64 files, 512 KiB max/).textContent).toContain('Mount status is unknown');
  expect(screen.queryByText(/foreignHelper/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Inspect legacyHelper · review.ts:17' }));
  expect(inspect).toHaveBeenCalledExactlyOnceWith('review.ts');
  view.rerender(<Harness {...props} stale />);
  expect(view.container.querySelector('mark')).toBeNull();
  expect(screen.queryByText(/legacyHelper/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Code warnings' })).toBeNull();
});
