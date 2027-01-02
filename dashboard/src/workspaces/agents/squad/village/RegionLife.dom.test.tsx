import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NavigationRefusal, type Actor, type ProjectTravel, type RegionSquad, type RepositorySurvey, type Squad } from '../model.ts';
import { gateAddress } from './coastalDistrict.ts';
import { lifeInterval, RegionAgents, squadRoster, useRegionLife } from './RegionLife.tsx';
import { useRegionWalk } from './RegionWalk.tsx';
import { useResidentPosts } from './useResidentPosts.ts';
import { districtPlaces } from './coastalDistrict.ts';
import type { Resident } from './residents.ts';

// Fixture evidence. Both projects hold src/main.ts in checkouts of their own.
const path = 'src/main.ts';
const orchard = { id: 'orchard', label: 'Orchard', group: 'env', generation: '1' };
const quarry = { id: 'quarry', label: 'Quarry', group: 'env', generation: '1' };
const home = { id: 'home', label: 'Home', group: 'env', generation: '1' };

function survey(id: string): RepositorySurvey {
  const entries = [path, 'src/view.ts'].map((path, parcel) =>
    ({ path, parcel, folder: false, files: 1, changed: 0, extension: '.ts' }));
  return { checkoutId: id + '-tree', branch: 'main', head: 'head', baseline: null, shallow: false, count: 2, total: 2,
    partial: false, observedAt: 1, tips: [], largest: [], changes: [], entries };
}
function actor(project: string, id: string, patch: Partial<Actor> = {}): Actor {
  return { id: JSON.stringify(['thread', id]), threadId: id, name: id, provider: 'codex', parentId: null, link: 'root',
    status: 'running', startedAt: null, endedAt: null, checkout: { id: project + '-tree', name: project, branch: 'main' },
    files: [{ id: 'edit-' + id, kind: 'file_change', path, status: 'completed', at: '2026-12-14T00:00:01Z', checkoutId: project + '-tree' }],
    ...patch };
}
function squad(actors: Actor[], patch: Partial<Squad> = {}): Squad {
  return { scope: 'fixture', actors, operations: [], requests: [], ...patch,
    coverage: { actors: 'complete', operations: 'partial', requests: 'complete', stale: false, reasons: [] } };
}

type Reader = NonNullable<ProjectTravel['readRegionSquad']>;
function mount(readRegionSquad: Reader, places = [home, orchard, quarry], body = document.body) {
  const town = { current: body };
  const readRegion = vi.fn(async (id: string) => survey(id));
  return renderHook(({ places, enabled, readRegionSquad }) => {
    const travel: ProjectTravel = { title: 'Home', picker: null, currentId: home.id, places, readRegion, readRegionSquad };
    const region = useRegionWalk('scope', travel);
    return { region, life: useRegionLife(readRegionSquad, region, enabled, town) };
  }, { initialProps: { places, enabled: true, readRegionSquad } });
}
const flush = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('stands agents of two projects at their own doors when both hold the same file', async () => {
  const read = vi.fn<Reader>(async id => ({ state: 'ready', revision: 1, squad: squad([actor(id, id + '-agent')]) }));
  const { result } = mount(read);
  await act(() => result.current.region.enter(orchard));
  await act(() => result.current.region.enter(quarry));
  await flush();
  const { posts } = result.current.life;
  expect(posts.map(({ row, visit }) => [row.actor.name, visit.key])).toEqual(['orchard', 'quarry'].map(id =>
    [id + '-agent', JSON.stringify(['path', id + '-tree', path])]));
  expect(new Set(posts.map(({ visit }) => visit.scope))).toHaveLength(2);
});

it('resumes a neighboring roster only when the town document becomes visible', async () => {
  const frame = document.body.appendChild(document.createElement('iframe'));
  const doc = frame.contentDocument!;
  const hidden = vi.spyOn(doc, 'hidden', 'get').mockReturnValue(true);
  const read = vi.fn<Reader>(async () => ({ state: 'unavailable' }));
  const { result, unmount } = mount(read, [home, orchard], doc.body);
  try {
    await act(() => result.current.region.enter(orchard));
    await flush();
    expect(read).not.toHaveBeenCalled();
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    await flush();
    expect(read).not.toHaveBeenCalled();
    doc.dispatchEvent(new Event('visibilitychange'));
    await flush();
    expect(read).toHaveBeenCalledTimes(1);
  } finally {
    unmount();
    hidden.mockRestore();
    frame.remove();
  }
});

it('reads one neighbor at a time, reuses its revision and stops while hidden', async () => {
  let open = 0, most = 0;
  const read = vi.fn<Reader>(async (id, revision, signal) => {
    most = Math.max(most, ++open);
    // A changed set of streets cancels the read in flight, as the host client does.
    await new Promise<void>((resolve, reject) => {
      const done = (settle: () => void) => () => { open--; settle(); };
      const timer = setTimeout(done(resolve), 100);
      signal.addEventListener('abort', () => { clearTimeout(timer); done(() => reject(signal.reason))(); }, { once: true });
    });
    return revision === undefined ? { state: 'ready', revision: 7, squad: squad([actor(id, id)]) } : { state: 'unchanged' };
  });
  const { result } = mount(read);
  await act(() => result.current.region.enter(orchard));
  await act(() => result.current.region.enter(quarry));
  await flush(lifeInterval - 500);
  const first = read.mock.calls.length;
  expect(read.mock.calls.filter(([, revision]) => revision !== undefined)).toEqual([]);
  await flush(lifeInterval);
  expect(read.mock.calls.length - first).toBe(2);
  expect(read.mock.calls.slice(first).map(([id, revision]) => [id, revision]).sort()).toEqual([['orchard', 7], ['quarry', 7]]);
  expect(most).toBe(1);
  expect(result.current.life.posts).toHaveLength(2);
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  const before = read.mock.calls.length;
  await flush(lifeInterval * 5);
  expect(read.mock.calls.length).toBe(before);
  hidden.mockRestore();
});

it.each(['removal', 'generation', 'reader'] as const)('withdraws agents and a pending read on %s', async change => {
  let finish!: (reply: RegionSquad) => void;
  const ready = { state: 'ready', revision: 1, squad: squad([actor('quarry', 'late')]) } as const;
  const read = vi.fn<Reader>(async (id, revision) => id === 'quarry' && revision !== undefined
    ? new Promise(resolve => { finish = resolve; }) : { ...ready, squad: squad([actor(id, id)]) });
  const { result, rerender } = mount(read);
  await act(() => result.current.region.enter(quarry));
  await flush();
  expect(result.current.life.posts).toHaveLength(1);
  await flush(lifeInterval);
  const signal = read.mock.calls.at(-1)![2];
  expect(signal.aborted).toBe(false);
  const denied = vi.fn<Reader>(async () => ({ state: 'denied' }));
  rerender({ enabled: true, readRegionSquad: change === 'reader' ? denied : read,
    places: change === 'removal' ? [home, orchard] : change === 'generation' ? [home, orchard, { ...quarry, generation: '2' }]
      : [home, orchard, quarry] });
  expect(result.current.life.posts).toEqual([]);
  expect(signal.aborted).toBe(true);
  finish(ready);
  await flush();
  expect(result.current.life.posts).toEqual([]);
});

it('drops the project’s streets with its agents when T3 denies the read', async () => {
  let deny = false;
  const read = vi.fn<Reader>(async id => deny && id === 'quarry' ? { state: 'denied' }
    : { state: 'ready', revision: 1, squad: squad([actor(id, id)]) });
  const { result } = mount(read);
  await act(() => result.current.region.enter(orchard));
  await act(() => result.current.region.enter(quarry));
  await flush();
  deny = true;
  await flush(lifeInterval);
  expect([...result.current.life.projects.keys()]).toEqual(['orchard']);
  expect(result.current.region.sites.every(site => site.region?.project.id === 'orchard')).toBe(true);
});

it('hides live agents during replay and while observations are stale', async () => {
  let state: RegionSquad = { state: 'ready', revision: 1, squad: squad([actor('quarry', 'q')]) };
  const read = vi.fn<Reader>(async () => state);
  const { result, rerender } = mount(read);
  await act(() => result.current.region.enter(quarry));
  await flush();
  const props = { places: [home, orchard, quarry], readRegionSquad: read };
  rerender({ ...props, enabled: false });
  expect(result.current.life.posts).toEqual([]);
  expect(result.current.life.projects.size).toBe(0);
  rerender({ ...props, enabled: true });
  expect(result.current.life.posts).toHaveLength(1);
  state = { state: 'waiting' };
  await flush(lifeInterval);
  expect(result.current.life.posts).toEqual([]);
});

it.each([['shown', true], ['hidden', false]])('withdraws a denied neighbor while its agents are %s', async (_, enabled) => {
  let deny = false;
  const read = vi.fn<Reader>(async id => deny ? { state: 'denied' } : { state: 'ready', revision: 1, squad: squad([actor(id, id)]) });
  const { result, rerender } = mount(read);
  // The agents can be hidden before the first read of a neighbor as well as after it.
  rerender({ places: [home, orchard, quarry], readRegionSquad: read, enabled });
  await act(() => result.current.region.enter(quarry));
  await flush();
  expect(result.current.region.sites.length).toBeGreaterThan(0);
  deny = true;
  await flush(lifeInterval);
  expect(result.current.region.sites).toEqual([]);
  expect(result.current.life.projects.size).toBe(0);
});

it('shows a working child beside its idle parent, each call apart and the pending request in place', async () => {
  const lead = actor('quarry', 'lead', { status: 'completed', files: [] });
  const child = actor('quarry', 'child', { parentId: lead.id, link: 'linked' });
  const owner = { environmentId: 'env', projectId: 'quarry', threadId: 'child', requestId: 'r1' };
  const model = squad([lead, child], {
    operations: [
      { id: 'd', actorId: lead.id, kind: 'subagent', label: 'Delegation', status: 'pending' },
      { id: 't', actorId: child.id, kind: 'test', label: 'Running tests', status: 'running' },
      { id: 's', actorId: child.id, kind: 'file_search', label: 'Searching files', status: 'running' },
    ],
    requests: [{ owner, implicated: { actorId: child.id, precision: 'exact' }, kind: 'approval', reason: 'Run the build', response: { type: 'live' } }],
  });
  const { result } = mount(async () => ({ state: 'ready', revision: 1, squad: model }));
  await act(() => result.current.region.enter(quarry));
  await flush();
  const { life } = result.current;
  const walk = vi.fn(), open = vi.fn();
  const view = render(<RegionAgents life={life} project={quarry} door={gateAddress('quarry')} walk={walk} open={open} />);
  const parent = within(screen.getByRole('group', { name: 'lead' }));
  parent.getByText('lead · Done');
  expect(parent.queryByText(/Running/)).toBeNull();
  const worker = within(screen.getByRole('group', { name: 'child' }));
  // Its calls wait for the answer, so the card leads with the request alone.
  worker.getByText('child · Needs you');
  expect(worker.queryByText(/Running tests|Searching files/)).toBeNull();
  worker.getByText('Needs your answer · Run the build');
  worker.getByRole('button', { name: 'Walk to ' + path }).click();
  expect(walk).toHaveBeenCalledWith(life.posts[0]!.visit.key);
  view.rerender(<RegionAgents life={life} project={quarry} door={life.posts[0]!.visit.key} walk={walk} open={open} />);
  expect(screen.queryByRole('group', { name: 'lead' })).toBeNull();
  screen.getByRole('button', { name: 'Open workspace · Quarry' }).click();
  expect(open).toHaveBeenCalledWith('quarry');
});

it('starts a walk from home for evidence that arrives, but not for evidence a street brings with it', () => {
  const page = survey('home');
  const sites = districtPlaces([], page, 0);
  const row = (at?: string): Resident => ({ actor: actor('home', 'a', at ? { files: [{ ...actor('home', 'a').files![0]!, at }] } : { files: [] }),
    active: [], requests: 0, place: 0 });
  const homes = new Map([[row().actor.id, 'forge']]);
  const { result, rerender } = renderHook(({ people, survey }) => useResidentPosts(people, sites, survey, 'scope', homes),
    { initialProps: { people: [row('2026-12-14T00:00:01Z')], survey: page as RepositorySurvey | undefined } });
  expect(result.current[0]!.visit.home).toBeUndefined();
  rerender({ people: [row('2026-12-14T00:00:05Z')], survey: page });
  expect(result.current[0]!.visit.home).toBe('forge');
  rerender({ people: [row('2026-12-14T00:00:05Z')], survey: page });
  expect(result.current[0]!.visit.home).toBeUndefined();
  rerender({ people: [row('2026-12-14T00:00:05Z')], survey: undefined });
  expect(result.current).toEqual([]);
});

it('counts every pending request once for the gate and keeps an unread roster unknown', () => {
  const owner = { environmentId: 'e', projectId: 'orchard', threadId: 't', requestId: 'r' };
  const ask = (requestId: string): Squad['requests'][number] => ({ owner: { ...owner, requestId }, implicated: null, kind: 'approval', reason: null, response: { type: 'live' } });
  const { coverage } = squad([]);
  const read = (patch: Partial<Squad['coverage']>, requests = [ask('one'), ask('one'), ask('two')]) =>
    squadRoster({ squad: { ...squad([], { requests }), coverage: { ...coverage, ...patch } }, people: [] });
  expect(read({})).toMatchObject({ requests: 2, partial: false, partialRequests: false });
  const known = { ...ask('three'), implicated: { actorId: 'agent', precision: 'exact' as const } };
  expect(read({}, [ask('one'), known, known])).toMatchObject({ requests: 2 });
  expect(read({ actors: 'partial', requests: 'partial' })).toMatchObject({ requests: 2, partial: true, partialRequests: true });
  expect(read({ requests: 'unavailable' }, [])!.requests).toBeUndefined();
  expect(read({ actors: 'unavailable' })).toBeUndefined();
});

it('opens another project’s file and request over the world where the host can', async () => {
  vi.useRealTimers();
  const checkout = { id: 'quarry-tree', name: 'quarry', branch: 'main', digest: 'a'.repeat(64) };
  const worker = actor('quarry', 'worker', { checkout });
  const owner = { environmentId: 'env', projectId: 'quarry', threadId: 'worker', requestId: 'r1' };
  const model = squad([worker], { requests: [{ owner, implicated: { actorId: worker.id, precision: 'exact' }, kind: 'approval',
    reason: null, response: { type: 'live' } }] });
  const { result } = mount(async () => ({ state: 'ready', revision: 1, squad: model }));
  await act(() => result.current.region.enter(quarry));
  await act(async () => {});
  const openSource = vi.fn(async () => {}), openRequest = vi.fn<() => Promise<void>>(async () => { throw new Error('gone'); });
  const site = result.current.region.sites.find(site => site.region?.entry.path === 'src/view.ts')!;
  const agents = (door: string, entry = site.region!.entry) => <RegionAgents life={result.current.life} project={quarry} door={door}
    entry={entry} walk={vi.fn()} open={vi.fn()} openSource={openSource} openRequest={openRequest} />;
  // Nobody stands at this door. A thread in the same checkout can still show its file.
  const view = render(agents(site.key));
  fireEvent.click(screen.getByRole('button', { name: 'Open src/view.ts' }));
  await act(async () => {});
  expect(openSource).toHaveBeenCalledWith('quarry', worker, 'src/view.ts');
  expect(screen.queryByRole('button', { name: /Open workspace/ })).toBeNull();
  view.rerender(agents(gateAddress('quarry'), undefined));
  fireEvent.click(screen.getByRole('button', { name: 'Open request' }));
  await act(async () => {});
  expect(openRequest).toHaveBeenCalledWith(owner);
  expect(screen.getByRole('alert').textContent).toMatch(/could not open it/);
  expect(screen.getByRole('alert').textContent).not.toContain('gone');
  openRequest.mockRejectedValueOnce(new NavigationRefusal('permission-denied'));
  fireEvent.click(screen.getByRole('button', { name: 'Open request' }));
  await act(async () => {});
  expect(screen.getByRole('alert').textContent).toMatch(/do not have permission/);
  // A second choice replaces one that is still opening, and the first one's late failure says nothing.
  let fail!: (error: Error) => void;
  openRequest.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; })).mockImplementationOnce(async () => {});
  fireEvent.click(screen.getByRole('button', { name: 'Open request' }));
  screen.getByText('Opening in T3…');
  fireEvent.click(screen.getByRole('button', { name: 'Open request' }));
  await act(async () => fail(new NavigationRefusal('inactive')));
  expect(openRequest).toHaveBeenCalledTimes(4);
  expect(screen.queryByRole('alert')).toBeNull();
});
