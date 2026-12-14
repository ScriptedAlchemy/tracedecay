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
  return <Repository survey={state} scope={scope} people={[]} visit={vi.fn()} stale={stale} snapshot={snapshot} inspect={inspect} readGraph={readGraph} />;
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
    expect(screen.getByRole('status').textContent).not.toMatch(/Reading Git/);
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
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Git map unavailable'), wait);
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
  fireEvent(container.querySelector('canvas')!, new Event('webglcontextlost'));
  await waitFor(() => expect(map(container).getAttribute('data-flat')).toBe('true'));
  expect(api.close).toHaveBeenCalled();
  await user.click(plot(container, SQUAD));
  await at(container, SQUAD);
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
  await user.click(plot(container, file));
  expect(plots(container).every(button => !button.hasAttribute('inert'))).toBe(true);
  const afterEntry = read.mock.calls.length;
  await user.click(screen.getByRole('button', { name: 'Inspect file' }));
  expect(inspect).toHaveBeenCalledExactlyOnceWith(file);
  expect(read).toHaveBeenCalledTimes(afterEntry);
  await user.click(screen.getByRole('button', { name: '↑ Up' }));
  await at(container, 'Project root');
  expect(api.paint.mock.lastCall?.[3]).toEqual(origin);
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
