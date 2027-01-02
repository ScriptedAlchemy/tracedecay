import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { type ComponentProps, useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Actor, OpenIssues, ToolObservation } from '../model.ts';
import { SquadView } from '../SquadView.tsx';
import { addresses, coastalRoute } from './coastalRoutes.ts';
import { Village } from './Village.tsx';
import { mountWorld } from './world.ts';
import './CoastalWalk.tsx';

const scene = vi.hoisted(() => ({
  streets: vi.fn(() => ({ seed: 12, renderer: {}, wake() {}, release() {} })),
  visit: vi.fn(),
  presence: vi.fn(),
  update: vi.fn(),
  reset: vi.fn(),
  zoom: vi.fn(),
  viewpoint: vi.fn(),
  restore: vi.fn(),
  close: vi.fn(),
}));
vi.mock('./world.ts', () => ({ mountWorld: vi.fn(() => scene) }));

vi.mock('./coastalScene.ts', () => ({
  *raiseCoast() {},
  coastalScene: () => ({
    updateDistrict: () => addresses.map(coastalRoute),
    room() {}, position() {}, cast() {}, signs() {}, attend() {}, moor() {}, close() {},
  }),
}));

afterEach(() => vi.unstubAllGlobals());

it('follows roster selection across streets, keeps both calls and returns to the same street', async () => {
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  const streets = ['Lead', 'Scout'].map((id, place) => [
    {
      place,
      actor: {
        id,
        name: id,
        link: 'root' as const,
        provider: 'codex',
        parentId: null,
        status: 'running',
        startedAt: null,
        endedAt: null,
      },
      active: ['Read', 'Build'].map((label) => ({
        id: label,
        actorId: id,
        kind: 'tool',
        label,
        status: 'running',
      })),
      requests: place,
    },
  ]);
  const user = userEvent.setup();
  const props = {
    streets,
    onSelect: vi.fn(),
    onUnavailable: vi.fn(),
    stale: false,
    discriminators: new Map<string, string>(),
    omissions: '0 omitted',
  };
  const { container, rerender, unmount } = render(<Village {...props} selectedId={null} />);
  await waitFor(() =>
    expect(scene.update).toHaveBeenCalledWith(streets, null, false, true, false, new Map(), null, undefined),
  );
  // The map has no pages. The list of streets in Explore says which one the map is on, and moves it.
  const street = (number: number) => screen.getByRole('button', { name: new RegExp(`^Street ${number},`) });
  const onStreet = async (number: number) => {
    await user.click(screen.getByRole('button', { name: 'Explore' }));
    expect(street(number).getAttribute('aria-current')).toBe('location');
    expect(screen.queryByRole('button', { name: /(Previous|Next) street/ })).toBeNull();
  };
  rerender(<Village {...props} selectedId="Scout" />);
  expect(screen.queryByText('Read · Build')).toBeNull();
  expect(screen.getByText('Needs you', { selector: '.td-town-caption span' })).toBeTruthy();
  await onStreet(2);
  await user.click(screen.getByRole('button', { name: 'Close Explore' }));
  await user.click(screen.getByRole('button', { name: 'Reset view' }));
  expect(props.onSelect).toHaveBeenCalledWith('Scout');
  rerender(<Village {...props} selectedId={null} />);
  await onStreet(2);
  await user.click(street(1));
  await onStreet(1);
  await user.click(screen.getByRole('button', { name: 'Close Explore' }));
  await user.click(screen.getByRole('button', { name: 'Delegation links' }));
  expect(scene.update).toHaveBeenLastCalledWith(streets, null, true, true, false, new Map(), null, undefined);
  fireEvent(container.querySelector('canvas')!, new Event('webglcontextlost'));
  expect(props.onUnavailable).toHaveBeenCalledOnce();
  unmount();
  expect(scene.close).toHaveBeenCalledOnce();
});

it('follows a linked agent and clears the destination when the last link is removed', async () => {
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  const actor = {
    id: 'actor',
    name: 'Basil',
    provider: 'codex',
    link: 'root' as const,
    parentId: null,
    status: 'idle',
    startedAt: null,
    endedAt: null,
  };
  const work = [{ kind: 'issue' as const, id: 'garden', key: '#7', scope: 'orchard', title: 'Dry well' }];
  const row = { place: 0, actor: { ...actor, work }, active: [], requests: 0 };
  const props = {
    selectedId: null,
    onSelect: vi.fn(),
    onUnavailable: vi.fn(),
    stale: false,
    discriminators: new Map<string, string>(),
    omissions: '0 omitted',
  };
  const { container, rerender } = render(<Village {...props} streets={[[row]]} />);
  await waitFor(() => expect(container.querySelector('.td-town')?.getAttribute('data-ready')).toBe('true'));
  fireEvent.click(container.querySelector('.td-town-work')!);
  expect(screen.getByText('Dry well')).toBeTruthy();
  fireEvent.click(container.querySelector('.td-town-caption button')!);
  expect(props.onSelect).toHaveBeenCalledWith('actor');
  fireEvent.click(container.querySelector('.td-town-work')!);
  screen.getByRole('button', { name: 'Basil' }).focus();
  rerender(<Village {...props} streets={[[{ ...row, actor }]]} />);
  expect(screen.queryByText('Dry well')).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Reset view' }));
});

function ControlledVillage(props: ComponentProps<typeof Village>) {
  const [selectedId, setSelectedId] = useState(props.selectedId);
  const toggle = (id: string) => setSelectedId((current) => current === id ? null : id);
  return (
    <>
      <button type="button" aria-pressed={selectedId === 'Basil'} onClick={() => toggle('Basil')}>
        Select Basil in roster
      </button>
      <Village {...props} selectedId={selectedId} onSelect={toggle} />
    </>
  );
}

it('keeps a newer roster selection when Explore finishes reading issues', async () => {
  const props = villageFixture();
  const user = userEvent.setup();
  let finish!: (page: OpenIssues) => void;
  const pending = new Promise<OpenIssues>((resolve) => { finish = resolve; });
  const readIssues = vi.fn(() => pending);
  render(<ControlledVillage {...props} selectedId="Rowan" projectWork={{ readIssues }} />);
  await user.click(screen.getByText('Explore'));
  await user.click(screen.getByRole('button', { name: 'Explore open issues' }));
  expect(readIssues).toHaveBeenCalledOnce();
  const roster = screen.getByRole('button', { name: 'Select Basil in roster' });
  await user.click(roster);
  expect(screen.getByText('Basil · Codex')).toBeTruthy();

  await act(async () => {
    finish({
      issues: [{ kind: 'issue', id: 'garden', key: '#7', scope: 'town', title: 'Dry well' }],
      partial: false,
      observedAt: '2026-12-11T00:00:00Z',
    });
  });
  expect(roster.getAttribute('aria-pressed')).toBe('true');
  expect(document.activeElement).toBe(roster);
  expect(screen.getByText('Basil · Codex')).toBeTruthy();
  expect(screen.queryByText('town · Issue #7')).toBeNull();
  await user.click(screen.getByText('Explore'));
  expect(screen.getByRole('option', { name: /Dry well/ })).toBeTruthy();
  expect(readIssues).toHaveBeenCalledOnce();
});

it('moves keyboard focus to each caption heading from a resident to work and back', async () => {
  const props = villageFixture();
  const user = userEvent.setup();
  const row = props.streets[0]![0]!;
  const work = [{ kind: 'pr' as const, id: 'dock', key: '#7', scope: 'town', title: 'Dock', snapshot: null }];
  const streets = [[{ ...row, actor: { ...row.actor, work } }]];
  render(<ControlledVillage {...props} streets={streets} selectedId="Rowan" />);
  screen.getByRole('button', { name: 'PR #7 · town' }).focus();
  await user.keyboard('{Enter}');
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'town · PR #7' }));
  screen.getByRole('button', { name: 'Rowan' }).focus();
  await user.keyboard('{Enter}');
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Rowan · Codex' }));
  await user.keyboard('{Escape}');
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Reset view' }));

  const show = vi.mocked(mountWorld).mock.calls.at(-1)![1];
  act(() => show({ level: 'home', detailed: 1, residents: 1, tags: [{ key: 'work:dock', x: 200, y: 90 }] }));
  screen.getByRole('button', { name: 'PR #7 · town' }).focus();
  await user.keyboard('{Enter}');
  act(() => show({ level: 'home', detailed: 1, residents: 1, tags: [] }));
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'town · PR #7' }));
});

it('hands focus to a resident followed through a shared file', async () => {
  const props = villageFixture();
  const checkout = { id: 'mill', name: 'Mill', branch: 'main' };
  const streets = props.streets.map(rows => rows.map(row => {
    const files = row.actor.files.map(file => ({ ...file, checkoutId: checkout.id, path: 'shared.ts' }));
    return { ...row, actor: { ...row.actor, checkout, files } };
  }));
  const user = userEvent.setup();
  render(<ControlledVillage {...props} streets={streets} selectedId="Rowan" />);
  screen.getByRole('button', { name: 'Basil' }).focus();
  await user.keyboard('{Enter}');
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Basil · Codex' }));
});

function villageFixture() {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  const rows = ['Rowan', 'Basil'].map((id, i) => ({
    place: i,
    actor: {
      id,
      threadId: 'thread-' + id,
      name: id,
      link: 'root' as const,
      parentId: null,
      provider: 'codex',
      status: 'running',
      startedAt: null,
      endedAt: null,
      files: [
        {
          id: 'first',
          path: id + '.ts',
          checkoutId: null,
          status: 'completed',
          kind: 'file_change' as const,
          at: '2026-12-10T10:00:0' + i + '.000Z',
        },
      ],
    },
    active: i ? [] : [{ id: 'test', kind: 'test', label: 'Unit tests', actorId: id, status: 'running' }],
    requests: 0,
  }));
  return {
    streets: [rows],
    onSelect: vi.fn(),
    onUnavailable: vi.fn(),
    selectedId: null,
    stale: false,
    discriminators: new Map<string, string>(),
    omissions: '0 omitted',
  };
}

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

it('keeps the mounted village through a WebGL reset and falls back on permanent loss', async () => {
  const props = villageFixture();
  const { container, unmount } = render(<Village {...props} />);
  await waitFor(() => expect(container.querySelector('.td-town')?.getAttribute('data-ready')).toBe('true'));
  const canvas = container.querySelector('canvas')!;
  const lose = () => fireEvent(canvas, new Event('webglcontextlost', { cancelable: true }));
  vi.useFakeTimers();
  try {
    expect(lose()).toBe(false);
    await tick(250);
    fireEvent(canvas, new Event('webglcontextrestored'));
    await tick(2000);
    expect(props.onUnavailable).not.toHaveBeenCalled();
    expect(container.querySelector('canvas')).toBe(canvas);
    lose();
    await tick(2000);
    expect(props.onUnavailable).toHaveBeenCalledOnce();
    fireEvent(canvas, new Event('webglcontextrestored'));
    lose();
    unmount();
    await tick(2000);
    expect(props.onUnavailable).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('keeps the same Overlook and walker through on-foot roster inspection and map overview', async () => {
  const props = villageFixture();
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  const model = {
    scope: 'garden', actors: props.streets.flat().map(row => row.actor), requests: [], operations: [],
    coverage: { actors: 'complete', operations: 'complete', requests: 'complete', stale: false, reasons: [] } as const,
  };
  const { container } = render(<SquadView model={model} selectedId={null} onSelect={props.onSelect}
    projectWork={{ startOnFoot: true }} />);
  const walk = await screen.findByRole('group', { name: 'Walk Bramblewick' });
  const canvas = container.querySelector('canvas');
  await waitFor(() => expect(walk.getAttribute('aria-disabled')).toBeNull());
  const overlook = within(walk).getByRole('button', { name: 'Overlook' });
  fireEvent.click(overlook);
  expect(overlook.getAttribute('aria-pressed')).toBe('true');
  expect(screen.queryByRole('toolbar', { name: 'Squad display' })).toBeNull();
  expect(screen.queryByRole('region', { name: 'Squad map' })).toBeNull();
  const agents = screen.getByRole('button', { name: 'Agents' });
  fireEvent.click(agents);
  expect(screen.getByRole('region', { name: 'Agent roster' })).toBeTruthy();
  expect(container.querySelector('canvas')).toBe(canvas);
  click('Close details');
  expect(document.activeElement).toBe(agents);
  expect(screen.getByRole('group', { name: 'Walk Bramblewick' })).toBe(walk);
  expect(overlook.getAttribute('aria-pressed')).toBe('true');
  click('Map overview');
  expect(screen.getByText('Map', { selector: '.td-town-title span' })).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Walk Bramblewick' }));
  click('Agents');
  expect(screen.getByRole('region', { name: 'Agent roster' })).toBeTruthy();
  expect(container.querySelector('canvas')).toBe(canvas);
});

async function openReplay() {
  const button = screen.getByRole('button', { name: 'Replay' });
  await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false));
  fireEvent.click(button);
}

it('holds live shots, follows a new request once and yields the camera without changing selection', async () => {
  const props = villageFixture();
  const { container, rerender } = render(<Village {...props} />);
  const watch = screen.getByRole('button', { name: 'Watch' });
  await waitFor(() => expect(watch.hasAttribute('disabled')).toBe(false));
  vi.useFakeTimers();
  try {
    fireEvent.click(watch);
    expect(screen.getByText('Rowan · Unit tests')).toBeTruthy();
    const pending = props.streets[0]!.map((row, i) => ({ ...row, requests: i }));
    rerender(<Village {...props} streets={[pending]} />);
    await act(async () => vi.advanceTimersByTimeAsync(4999));
    expect(screen.getByText('Rowan · Unit tests')).toBeTruthy();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(screen.getByText('Basil · Needs you')).toBeTruthy();
    expect(scene.update.mock.calls.at(-1)?.[1]).toBe('Basil');
    rerender(<Village {...props} streets={[pending.slice().reverse()]} />);
    expect(vi.getTimerCount()).toBe(0);
    expect(props.onSelect).not.toHaveBeenCalled();
    fireEvent.wheel(container.querySelector('canvas')!);
    expect(watch.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(watch);
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(watch.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(watch);
    rerender(<Village {...props} stale />);
    expect(watch.getAttribute('aria-pressed')).toBe('false');
    expect(watch.hasAttribute('disabled')).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it('stays with whoever needs you until nobody does, and then returns to the work', async () => {
  const props = villageFixture();
  const [lead, child] = props.streets[0]!;
  const waiting = (ids: string[]) => ({ ...child!, requests: ids.length, requestIds: ids });
  const view = (ids: string[]) => <Village {...props} streets={[[lead!], [waiting(ids)]]} />;
  const { rerender } = render(view(['one', 'two']));
  const watch = screen.getByRole('button', { name: 'Watch' });
  await waitFor(() => expect(watch.hasAttribute('disabled')).toBe(false));
  vi.useFakeTimers();
  try {
    fireEvent.click(watch);
    expect(screen.getByText('Basil · Needs you')).toBeTruthy();
    await tick(5000);
    await tick(5000);
    expect(screen.getByText('Basil · Needs you')).toBeTruthy();
    rerender(view(['two']));
    await tick(5000);
    expect(screen.getByText('Basil · Needs you')).toBeTruthy();
    rerender(view([]));
    await tick(5000);
    expect(screen.getByText('Rowan · Unit tests')).toBeTruthy();
    rerender(view(['three']));
    await tick(5000);
    expect(screen.getByText('Basil · Needs you')).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it('watches every request before any call, and never a stopped agent’s own calls', async () => {
  const props = villageFixture();
  const [lead, child] = props.streets[0]!;
  const build = { ...lead!.active[0]!, id: 'build', label: 'Build' };
  const working = { ...lead!, active: [lead!.active[0]!, build] };
  const waiting = { ...child!, requests: 1, requestIds: ['one'] };
  const { rerender } = render(<Village {...props} streets={[[working], [waiting]]} />);
  const watch = screen.getByRole('button', { name: 'Watch' });
  await waitFor(() => expect(watch.hasAttribute('disabled')).toBe(false));
  vi.useFakeTimers();
  try {
    fireEvent.click(watch);
    expect(screen.getByText('Basil · Needs you')).toBeTruthy();
    await tick(5000);
    expect(screen.getByText('Basil · Needs you')).toBeTruthy();
    const another = { ...working, requests: 1, requestIds: ['two'] };
    const resolved = { ...waiting, requestIds: ['three'] };
    rerender(<Village {...props} streets={[[another], [resolved]]} />);
    rerender(<Village {...props} streets={[[child!], [another]]} />);
    await tick(5000);
    expect(screen.getByText('Rowan · Needs you')).toBeTruthy();
    await tick(5000);
    expect(screen.getByText('Rowan · Needs you')).toBeTruthy();
    rerender(<Village {...props} streets={[[child!], [working]]} />);
    await tick(5000);
    expect(screen.getByText('Rowan · Unit tests')).toBeTruthy();
    await tick(5000);
    expect(screen.getByText('Rowan · Build')).toBeTruthy();
    expect(vi.getTimerCount()).toBe(0);
    expect(props.onSelect).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('replays only observed files, groups timestamps, pins the window and invalidates removed sources', async () => {
  const props = villageFixture();
  const first = props.streets[0]![0]!;
  const row = props.streets[0]![1]!;
  row.requests = 1;
  row.actor.files.push({ ...row.actor.files[0]!, path: 'also.ts', status: 'failed' });
  const { rerender } = render(<Village {...props} selectedId="Basil" />);
  await waitFor(() => expect(screen.getAllByText('Needs you')).not.toHaveLength(0));
  await openReplay();
  expect(screen.queryByText('Needs you')).toBeNull();
  expect(screen.queryByText('Basil.ts')).toBeNull();
  expect(screen.getByText('Rowan.ts')).toBeTruthy();
  const [streets, id, , freeze, , destinations] = scene.update.mock.calls.at(-1)!;
  expect(id).toBe('Rowan');
  expect(freeze).toBe(true);
  expect(destinations.size).toBe(0);
  expect(streets.flat().map((row: { actor: { id: string } }) => row.actor.id)).toEqual(['Rowan']);
  expect(streets[0][0]).toMatchObject({ active: [], requests: 0, recorded: ['file_change'] });
  fireEvent.click(screen.getByRole('button', { name: 'Next step' }));
  expect(screen.getByText('Basil.ts')).toBeTruthy();
  expect(screen.getByText('also.ts')).toBeTruthy();
  const further = {
    ...row,
    actor: {
      ...row.actor,
      files: [
        ...row.actor.files,
        { ...row.actor.files[0]!, id: 'new', path: 'new.ts', at: '2026-12-11T10:00:00Z' },
      ],
    },
  };
  rerender(<Village {...props} selectedId="Basil" streets={[[first, further]]} />);
  expect(screen.getByText('Replay · 2 of 2')).toBeTruthy();
  expect(screen.queryByText('new.ts')).toBeNull();
  rerender(<Village {...props} selectedId="Basil" streets={[[first]]} />);
  expect(screen.queryByText('Basil.ts')).toBeNull();
  expect(screen.queryByText('Back to live')).toBeNull();
  expect(props.onSelect).not.toHaveBeenCalled();
});

function tool(kind: ToolObservation['kind'], at: string, details: Partial<ToolObservation> = {}): ToolObservation {
  return { id: kind, at, kind, status: 'completed', checkoutId: null, ...details };
}

it('can pause on either street at one instant and return to the live selection after new work', async () => {
  vi.stubGlobal('innerWidth', 390);
  const props = { ...villageFixture(), selectedId: 'Rowan' };
  const streets = props.streets[0]!.map(row => {
    const file = { ...row.actor.files[0]!, checkoutId: row.actor.id, at: '2026-12-10T10:00:00Z' };
    const test = tool('test', file.at, { checkoutId: file.checkoutId, status: 'failed', exitCode: 1 });
    return [{ ...row, actor: { ...row.actor, files: [file], tools: [test] } }];
  });
  const { rerender } = render(<Village {...props} streets={streets} />);
  await openReplay();
  expect(screen.getAllByRole('listitem')).toHaveLength(4);
  expect(screen.getByRole('list').textContent).toContain('Basil · Test command · Failed · Exit code 1');
  expect(screen.getByRole('list').textContent).toContain('Rowan · File change · Done');
  expect(scene.update.mock.lastCall?.[0]).toHaveLength(2);
  expect(scene.update.mock.lastCall?.[1]).toBe('Rowan');
  click('Play');
  click('Focus Basil in replay');
  expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy();
  expect(scene.update.mock.lastCall?.[1]).toBe('Basil');
  const lead = streets[0]![0]!;
  const arrived = {
    ...lead, requests: 1, actor: { ...lead.actor, tools: [...lead.actor.tools, tool('message', '2026-12-10T10:00:10Z')] },
  };
  rerender(<Village {...props} streets={[streets[1]!, [arrived]]} />);
  expect(screen.getByText('Replay · 1 of 1')).toBeTruthy();
  expect(screen.queryByText('Needs you')).toBeNull();
  expect(scene.update.mock.lastCall?.[1]).toBe('Basil');
  click('Focus Rowan in replay');
  expect(scene.update.mock.lastCall?.[1]).toBe('Rowan');
  click('Focus Basil in replay');
  click('Back to live');
  expect(screen.getAllByText('Needs you')).not.toHaveLength(0);
  expect(scene.update.mock.lastCall?.[1]).toBe('Rowan');
  expect(props.onSelect).not.toHaveBeenCalled();
  await openReplay();
  expect(screen.getByText('Replay · 1 of 2')).toBeTruthy();
  click('Next step');
  expect(screen.getByRole('listitem').textContent).toContain('Rowan · Message');
});

it('plays mixed history, pauses at the current frame, and stops after the final caption', async () => {
  const props = villageFixture();
  const [rowan, basil] = props.streets[0]!;
  const failed = tool('test', basil!.actor.files[0]!.at, { status: 'failed', exitCode: 3 });
  const stopped = tool('message', '2026-12-10T10:00:40.000Z', { status: 'cancelled' });
  render(<Village {...props} streets={[[{ ...rowan!, actor: { ...rowan!.actor, tools: [stopped, failed] } }, basil!]]} />);
  await openReplay();
  const slider = screen.getByRole<HTMLInputElement>('slider', { name: 'Replay position' });
  expect(slider.getAttribute('aria-valuetext')).toBe('1 of 3');
  expect(screen.queryByText('Basil.ts')).toBeNull();
  vi.useFakeTimers();
  try {
    click('Play');
    expect(scene.update.mock.calls.at(-1)?.[3]).toBe(false);
    await tick(1000);
    click('Pause');
    expect(scene.update.mock.calls.at(-1)?.[3]).toBe(true);
    await tick(5000);
    expect(slider.value).toBe('0');
    click('Play');
    await tick(1399);
    expect(slider.value).toBe('0');
    await tick(1);
    expect(slider.value).toBe('1');
    const captions = within(screen.getByRole('list')).getAllByRole('listitem').map((item) => item.textContent);
    expect(captions).toEqual(expect.arrayContaining([
      'Rowan · Test command · Failed · Exit code 3',
      expect.stringContaining('Basil.ts'),
    ]));
    expect(captions).toHaveLength(2);
    await tick(4799);
    expect(slider.value).toBe('1');
    await tick(1);
    expect(slider.value).toBe('2');
    expect(screen.getByRole('listitem').textContent).toBe('Rowan · Message · Stopped');
    await tick(2400);
    expect(slider.value).toBe('2');
    expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy();
    expect(vi.getTimerCount()).toBe(0);
    click('Play');
    expect(slider.value).toBe('0');
    click('Back to live');
    expect(screen.queryByRole('slider', { name: 'Replay position' })).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    expect(props.onSelect).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('offers replay for tools alone and preserves recorded outcomes with reduced motion', async () => {
  const props = villageFixture();
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const row = props.streets[0]![0]!;
  const result = tool('test', '2026-12-10T10:00:00Z', { exitCode: 0 });
  const search = tool('web_search', result.at, { status: 'interrupted' });
  render(<Village {...props} streets={[[{ ...row, actor: { ...row.actor, files: [], tools: [result, search] } }]]} />);
  await openReplay();
  expect(screen.getByRole('slider', { name: 'Replay position' }).hasAttribute('disabled')).toBe(true);
  expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
    'Rowan · Test command · Done · Exit code 0',
    'Rowan · Web search · Stopped',
  ]);
  vi.useFakeTimers();
  try {
    click('Play');
    const [streets, , , freeze, , , , frame] = scene.update.mock.calls.at(-1)!;
    expect(freeze).toBe(true);
    expect(frame.reducedMotion).toBe(true);
    expect(streets[0][0]).toMatchObject({ recorded: ['test', 'web_search'], active: [], requests: 0 });
    expect(streets[0][0].home.stage).toBe(0);
    await tick(2400);
    expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it('stops on a user seek and exits replay for corrected evidence', async () => {
  const props = villageFixture();
  const [rowan, basil] = props.streets[0]!;
  const result = tool('command', '2026-12-10T10:00:12Z', { exitCode: 1, status: 'failed' });
  const rows = [[{ ...rowan!, actor: { ...rowan!.actor, tools: [result] } }, basil!]];
  const { rerender } = render(<Village {...props} streets={rows} />);
  await openReplay();
  vi.useFakeTimers();
  try {
    click('Play');
    const slider = screen.getByRole<HTMLInputElement>('slider', { name: 'Replay position' });
    fireEvent.change(slider, { target: { value: '1' } });
    expect(slider.value).toBe('1');
    expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy();
    await tick(4800);
    expect(slider.value).toBe('1');
    click('Previous step');
    expect(slider.value).toBe('0');
    click('Play');
    const corrected = { ...result, exitCode: 2 };
    rerender(<Village {...props} streets={[[{ ...rowan!, actor: { ...rowan!.actor, tools: [corrected] } }, basil!]]} />);
    expect(screen.queryByRole('slider', { name: 'Replay position' })).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    click('Replay');
    click('Next step');
    click('Next step');
    expect(screen.getByRole('listitem').textContent).toBe('Rowan · Command · Failed · Exit code 2');
  } finally {
    vi.useRealTimers();
  }
});

it('stops advancing in a hidden document and leaves replay when data is stale', async () => {
  const props = villageFixture();
  const { rerender } = render(<Village {...props} />);
  await openReplay();
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  vi.useFakeTimers();
  try {
    click('Play');
    hidden.mockReturnValue(true);
    fireEvent(document, new Event('visibilitychange'));
    expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy();
    await tick(4800);
    expect(screen.getByText('Replay · 1 of 2')).toBeTruthy();
    expect(vi.getTimerCount()).toBe(0);
    hidden.mockReturnValue(false);
    fireEvent(document, new Event('visibilitychange'));
    expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy();
    click('Play');
    rerender(<Village {...props} stale />);
    expect(screen.queryByRole('slider', { name: 'Replay position' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Replay' }).hasAttribute('disabled')).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    hidden.mockRestore();
    vi.useRealTimers();
  }
});

it('locates the operator independently of agent selection and clears it on replay, stale or missing evidence', async () => {
  const props = villageFixture();
  const renderVisit = (actorId: string, state: 'focused' | 'composing', stale = false) =>
    <Village {...props} stale={stale} projectWork={{ readIssues: vi.fn(), operator: { actorId, state } }} />;
  const { rerender } = render(renderVisit('Rowan', 'focused'));
  await waitFor(() => expect(scene.presence).toHaveBeenLastCalledWith({ actorId: 'Rowan', state: 'focused' }));
  expect(screen.getByText('You’re here · Rowan')).toBeTruthy();
  rerender(renderVisit('Basil', 'composing'));
  expect(scene.presence).toHaveBeenLastCalledWith({ actorId: 'Basil', state: 'composing' });
  expect(props.onSelect).not.toHaveBeenCalled();
  click('Explore');
  fireEvent.click(screen.getByText('Visit your T3 thread'));
  expect(props.onSelect).toHaveBeenCalledWith('Basil');
  rerender(renderVisit('Basil', 'focused', true));
  expect(scene.presence).toHaveBeenLastCalledWith();
  expect(screen.queryByText('Visit your T3 thread')).toBeNull();
  rerender(renderVisit('absent', 'composing'));
  expect(screen.queryByText('Visit your T3 thread')).toBeNull();
  rerender(renderVisit('Rowan', 'focused'));
  await openReplay();
  expect(screen.queryByText('Visit your T3 thread')).toBeNull();
  expect(scene.presence).toHaveBeenLastCalledWith();
});

it('moves the operator to a visited child without taking over the camera or changing the active thread', async () => {
  const props = villageFixture();
  const operator = { actorId: 'Rowan', state: 'subagent' as const, targetActorId: 'Basil' };
  const panel = <Village {...props} selectedId="Rowan" projectWork={{ readIssues: vi.fn(), operator }} />;
  render(panel);
  await waitFor(() => expect(scene.presence).toHaveBeenLastCalledWith(operator));
  expect(props.onSelect).not.toHaveBeenCalled();
  expect(scene.update.mock.lastCall?.[1]).toBe('Rowan');
  click('Explore');
  fireEvent.click(screen.getByText('Visit your T3 thread'));
  expect(props.onSelect).toHaveBeenCalledWith('Basil');
});

it('marks the host-reported operator in a large roster without changing the selected resident or camera', async () => {
  const props = villageFixture();
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  const streets = [
    ...props.streets,
    ...Array.from({ length: 24 }, (_, index) => [{
      ...props.streets[0]![0]!,
      district: `district-${index}`,
      actor: {
        ...props.streets[0]![0]!.actor,
        id: `actor-${index}`,
        name: `Resident ${index}`,
        files: [],
      },
    }]),
  ];
  const readIssues = vi.fn();
  const renderVisit = (actorId?: string, state: 'focused' | 'composing' = 'focused', stale = false) =>
    <Village {...props} streets={streets} selectedId="Basil" stale={stale}
      projectWork={{ readIssues, ...(actorId && { operator: { actorId, state } }) }} />;
  const { rerender } = render(renderVisit('Rowan', 'focused'));
  await waitFor(() => expect(scene.presence).toHaveBeenLastCalledWith({ actorId: 'Rowan', state: 'focused' }));
  expect(screen.getByText('You’re here · Rowan')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /You’re here/ })).toBeNull();
  const updates = scene.update.mock.calls.length;
  const zoom = screen.getByRole('button', { name: 'Zoom in' });
  zoom.focus();
  rerender(renderVisit('actor-23', 'composing'));
  expect(scene.presence).toHaveBeenLastCalledWith({ actorId: 'actor-23', state: 'composing' });
  expect(screen.getByText(/You’re composing · Resident 23/)).toBeTruthy();
  expect(document.activeElement).toBe(zoom);
  expect(scene.update).toHaveBeenCalledTimes(updates);
  expect(props.onSelect).not.toHaveBeenCalled();
  rerender(renderVisit());
  expect(screen.queryByText(/You’re (here|composing)/)).toBeNull();
  rerender(renderVisit('actor-23', 'focused', true));
  expect(screen.queryByText(/You’re (here|composing)/)).toBeNull();
  rerender(renderVisit('absent', 'composing'));
  expect(screen.queryByText(/You’re (here|composing)/)).toBeNull();
  rerender(renderVisit('Rowan', 'focused'));
  await openReplay();
  expect(screen.queryByText(/You’re (here|composing)/)).toBeNull();
  expect(scene.presence.mock.lastCall?.[0]).toBeUndefined();
});

it('suppresses the operator marker while the document or village is hidden and restores only the latest host signal', async () => {
  const props = villageFixture();
  const readIssues = vi.fn();
  let intersect: (visible: boolean) => void = () => {};
  vi.stubGlobal('IntersectionObserver', class {
    constructor(notify: IntersectionObserverCallback) {
      intersect = (isIntersecting) => {
        const entry = { isIntersecting } as IntersectionObserverEntry;
        act(() => notify([entry], {} as IntersectionObserver));
      };
    }
    observe() {}
    disconnect() {}
  });
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const renderVisit = (state: 'focused' | 'composing') =>
    <Village {...props} projectWork={{ readIssues, operator: { actorId: 'Rowan', state } }} />;
  try {
    const { rerender } = render(renderVisit('composing'));
    intersect(true);
    await waitFor(() => expect(scene.presence).toHaveBeenLastCalledWith({ actorId: 'Rowan', state: 'composing' }));
    hidden.mockReturnValue(true);
    fireEvent(document, new Event('visibilitychange'));
    expect(screen.queryByText(/You’re composing/)).toBeNull();
    expect(scene.presence.mock.lastCall?.[0]).toBeUndefined();
    rerender(renderVisit('focused'));
    expect(screen.queryByText(/You’re here/)).toBeNull();
    intersect(false);
    hidden.mockReturnValue(false);
    fireEvent(document, new Event('visibilitychange'));
    expect(screen.queryByText(/You’re here/)).toBeNull();
    intersect(true);
    expect(screen.getByText('You’re here · Rowan')).toBeTruthy();
    expect(scene.presence).toHaveBeenLastCalledWith({ actorId: 'Rowan', state: 'focused' });
  } finally {
    hidden.mockRestore();
  }
});

it('travels between observed stack layers and separately lists issues linked to the thread', async () => {
  const props = villageFixture();
  const stack = { base: 'main', partial: true, layers: [{ id: 'left', position: 1 }, { id: 'right', position: 3 }] };
  const snapshot = {
    state: 'open' as const, draft: false, checks: 'passing' as const, review: null, syncedAt: '2026-12-11T00:00:00Z',
  };
  const work = [
    { id: 'left', kind: 'pr' as const, scope: 'town', key: '#3', title: 'Bridge', stack,
      snapshot: { ...snapshot, headBranch: 'foundation', baseBranch: 'main' } },
    { id: 'right', kind: 'pr' as const, scope: 'town', key: '#5', title: 'Railings', stack, snapshot },
    { id: 'garden', kind: 'issue' as const, scope: 'town', key: '#8', title: 'Paving' },
  ];
  const first = props.streets[0]![0]!;
  const actor = { ...first.actor, work, checkout: { id: 'town', name: 'Town', branch: 'planning' } };
  const projectWork = { readIssues: vi.fn(), operator: { actorId: actor.id, state: 'focused' as const } };
  const { container } = render(<Village {...props} projectWork={projectWork} streets={[[{ ...first, actor }]]} />);
  await waitFor(() => expect(container.querySelector('.td-town')?.getAttribute('data-ready')).toBe('true'));
  fireEvent.click(container.querySelector('.td-town-work')!);
  const caption = () => container.querySelector('.td-town-destination')!;
  expect(caption().textContent).toContain('foundation → main');
  expect(caption().textContent).toContain('Thread branch · planning');
  expect(caption().textContent).toContain('bottom to top · partial');
  const layers = within(screen.getByRole('group', { name: 'Stack layers' }));
  expect(layers.getAllByRole('button').length).toBe(2);
  fireEvent.click(layers.getByText('3 · PR #5'));
  expect(caption().textContent).toContain('Railings');
  expect(scene.presence).toHaveBeenLastCalledWith({ actorId: actor.id, state: 'pr', destinationId: 'right' });
  expect(caption().textContent).not.toContain('foundation');
  fireEvent.click(screen.getByText(/Also linked in these threads/));
  fireEvent.click(within(caption() as HTMLElement).getByText('Issue #8 · town'));
  expect(caption().textContent).toContain('Paving');
  expect(scene.presence).toHaveBeenLastCalledWith({ actorId: actor.id, state: 'issue', destinationId: 'garden' });
  expect(screen.queryByRole('group', { name: 'Stack layers' })).toBeNull();
});

it.each([false, true])('updates an open issue as residents arrive (partial list %s)', async partial => {
  const props = villageFixture();
  const issue = { id: 'paving', key: '#8', title: 'Paving', scope: 'town', kind: 'issue' as const };
  const readIssues = vi.fn(async () => ({
    issues: [issue], partial, observedAt: '2026-12-11T00:00:00Z',
  }));
  const projectWork = { readIssues };
  const { container, rerender } = render(<Village {...props} projectWork={projectWork} partialRoster />);
  await waitFor(() => expect(container.querySelector('.td-town')?.getAttribute('data-ready')).toBe('true'));
  click('Explore');
  click('Explore open issues');
  const caption = () => container.querySelector('.td-town-destination')?.textContent;
  await waitFor(() => expect(caption()).toContain('No agent among those loaded is linked to it'));
  click('Explore');
  const picker = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Visit issue or pull request' });
  expect(picker.value).toBe(issue.id);
  expect(picker.selectedOptions[0]?.parentElement?.getAttribute('label')).toBe('Orchard · No agent among those loaded is linked to it');
  click('Close Explore');
  const issuePanel = container.querySelector('.td-town-destination');
  rerender(<Village {...props} projectWork={projectWork} stale />);
  expect(caption()).toContain('Out of date');
  expect(caption()).toContain('No agent among those loaded is linked to it');
  rerender(<Village {...props} projectWork={projectWork} />);
  expect(caption()).toContain('No agent here is linked to it');
  expect(caption()?.includes('More may exist')).toBe(partial);
  const streets = props.streets.map(rows => rows.map(row => ({
    ...row, actor: { ...row.actor, work: row.actor.id === 'Basil' ? [issue] : [] },
  })));
  rerender(<Village {...props} projectWork={projectWork} streets={streets} />);
  expect(caption()).toContain('Paving');
  expect(container.querySelector('.td-town-destination')).toBe(issuePanel);
  expect(caption()).not.toContain('Out of date');
  expect(caption()).toContain('Linked to an agent here');
  expect(caption()).toContain('Basil');
  click('Explore');
  expect(screen.getByRole('region', { name: 'Explore' }).textContent?.includes('More may exist')).toBe(partial);
  expect(readIssues).toHaveBeenCalledOnce();
});

it('keeps a checkpoint with unknown checkout separate from earlier edits at the same path', async () => {
  const props = villageFixture();
  const [row, neighbor] = props.streets[0]!;
  const checkout = { id: 'tree', name: 'Town', branch: 'main' };
  const edit = { ...row!.actor.files[0]!, checkoutId: checkout.id };
  const checkpoint = { ...edit, id: 'snapshot', kind: 'checkpoint' as const, checkoutId: null, at: '2026-12-10T10:01:00Z' };
  const actor = { ...row!.actor, checkout, files: [edit, checkpoint] };
  const other = { ...neighbor!.actor, checkout, files: [{ ...edit, id: 'other' }] };
  const view = (files: Actor['files']) => (
    <Village {...props} streets={[[{ ...row!, actor: { ...actor, files } }, { ...neighbor!, actor: other }]]}
      selectedId={actor.id} inspect={vi.fn()} />
  );
  const { rerender } = render(view([edit]));
  expect(await screen.findByText('Same path in this checkout')).toBeTruthy();
  rerender(view(actor.files));
  const slider = screen.getByRole('slider', { name: 'House history' });
  expect(screen.queryByText('Same path in this checkout')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Inspect current file' })).toBeNull();
  expect(screen.getByText('The checkout for this record could not be verified.')).toBeTruthy();
  fireEvent.change(slider, { target: { value: '1' } });
  expect(screen.getByRole('button', { name: 'Inspect current file' })).toBeTruthy();
  expect(screen.queryByText('The checkout for this record could not be verified.')).toBeNull();
});

it('inspects the file at a resident’s house and withdraws both file and evidence once they are stale', async () => {
  const props = villageFixture();
  const row = props.streets[0]![0]!;
  const checkout = { id: 'checkout', digest: 'current', name: 'Town', branch: 'main' };
  const actor = { ...row.actor, checkout, files: row.actor.files.map(file => ({ ...file, checkoutId: checkout.id })) };
  const inspect = vi.fn();
  const view = (stale: boolean) => <Village {...props} streets={[[{ ...row, actor }]]} selectedId={actor.id} inspect={inspect} stale={stale}
    renderEvidence={resident => <span>Evidence for {resident.name}</span>} projectWork={{ readIssues: vi.fn() }} />;
  const { container, rerender } = render(view(false));
  await waitFor(() => expect(container.querySelector('.td-town')?.getAttribute('data-ready')).toBe('true'));
  fireEvent.click(screen.getByRole('button', { name: 'Inspect current file' }));
  expect(inspect).toHaveBeenCalledExactlyOnceWith(actor, actor.files[0]!.path);
  expect(screen.getByText(`Evidence for ${actor.name}`)).toBeTruthy();
  rerender(view(true));
  expect(screen.queryByText(`Evidence for ${actor.name}`)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Inspect current file' })).toBeNull();
});

it('shows scope on same-number work links until each kind has just one destination', async () => {
  const props = villageFixture();
  const row = props.streets[0]![0]!;
  const pr = (host: string) => ({
    id: host, kind: 'pr' as const, key: '#7', scope: 'crew/mill', title: null, snapshot: null,
    linkKey: { host, repository: 'crew/mill', number: 7 },
  });
  const issue = (repo: string) => ({
    id: repo, kind: 'issue' as const, key: '#7', scope: 'crew/' + repo, title: null,
  });
  const projectWork = {
    readIssues: vi.fn(),
    operator: { actorId: row.actor.id, state: 'pr' as const, destinationId: 'github.com' },
  };
  const panel = (both: boolean, selectedId: string | null = row.actor.id) => {
    const work = [pr('github.com'), issue('yard')];
    if (both) work.push(pr('gitlab.com'), issue('mill'));
    const actor = { ...row.actor, work };
    return <Village {...props} selectedId={selectedId} projectWork={projectWork} streets={[[{ ...row, actor }]]} />;
  };
  const { container, rerender } = render(panel(true));
  await waitFor(() => expect(container.querySelector('.td-town')?.getAttribute('data-ready')).toBe('true'));
  const link = (name: string) => screen.getByRole('button', { name }).textContent;
  for (const name of [
    'PR #7 · github.com/crew/mill', 'PR #7 · gitlab.com/crew/mill',
    'Issue #7 · crew/yard', 'Issue #7 · crew/mill',
  ]) {
    expect(link(name)).toBe(name);
  }
  const operator = () => screen.getByText(/reviewing a pull request/).textContent;
  expect(operator()).toContain('#7 · github.com');
  rerender(panel(false));
  expect(operator()).toBe('You’re reviewing a pull request · #7');
  expect(link('PR #7 · github.com/crew/mill')).toBe('PR #7');
  expect(link('Issue #7 · crew/yard')).toBe('Issue #7');

  rerender(panel(true, null));
  const show = vi.mocked(mountWorld).mock.calls.at(-1)![1];
  const tags = ['github.com', 'yard', 'gitlab.com', 'mill'].map((id, i) => ({ key: 'work:' + id, x: 100 * i, y: 100 }));
  act(() => show({ level: 'home', detailed: 1, residents: 1, tags }));
  expect(link('PR #7 · github.com/crew/mill')).toBe('PR #7 github.com');
  expect(link('PR #7 · gitlab.com/crew/mill')).toBe('PR #7 gitlab.com');
  expect(link('Issue #7 · crew/yard')).toBe('Issue #7 yard');
  expect(link('Issue #7 · crew/mill')).toBe('Issue #7 mill');
  rerender(panel(false, null));
  expect(link('PR #7 · github.com/crew/mill')).toBe('PR #7');
  expect(link('Issue #7 · crew/yard')).toBe('Issue #7');
});

it('opens on the current thread’s street and lets the operator move away through roster refreshes', async () => {
  const props = villageFixture();
  const streets = props.streets[0]!.map(row => [row]);
  const projectWork = { currentActorId: 'Basil' };
  const view = render(<Village {...props} streets={streets} projectWork={projectWork} />);
  await waitFor(() => expect(scene.visit).toHaveBeenCalledWith(1));
  // The operator moves away through the list of streets. The map has no pager.
  click('Explore');
  expect(screen.getByRole('button', { name: /^Street 2,/ }).getAttribute('aria-current')).toBe('location');
  fireEvent.click(screen.getByRole('button', { name: /^Street 1,/ }));
  view.rerender(<Village {...props} streets={[...streets]} projectWork={{ ...projectWork }} />);
  click('Explore');
  expect(screen.getByRole('button', { name: /^Street 1,/ }).getAttribute('aria-current')).toBe('location');
  expect(scene.visit).toHaveBeenLastCalledWith(0, false);
  expect(props.onSelect).not.toHaveBeenCalled();
});

it('turns the map to whoever has waited longest, when it opens and when a request arrives, until the user looks elsewhere', async () => {
  const props = villageFixture();
  const [rowan, basil] = props.streets[0]!;
  const juniper = { ...basil!, actor: { ...basil!.actor, id: 'Juniper', name: 'Juniper', threadId: 'thread-Juniper' } };
  const asks = (row: typeof basil, asked: string) => ({ ...row!, requests: 1, requestIds: [asked], asked, wants: 'Wants to edit readPages.ts' });
  const view = (...rows: (typeof basil)[]) => <ControlledVillage {...props} streets={rows.map(row => [row!])} />;
  scene.visit.mockClear();
  const { unmount } = render(view(rowan, asks(basil, '2026-12-22T00:05:00Z'), asks(juniper, '2026-12-22T00:01:00Z')));
  await waitFor(() => expect(scene.visit).toHaveBeenLastCalledWith(2));
  expect(scene.visit).toHaveBeenCalledOnce();
  unmount();

  scene.visit.mockClear();
  const calm = render(view(rowan, basil, juniper));
  await waitFor(() => expect(calm.container.querySelector('.td-town')?.getAttribute('data-ready')).toBe('true'));
  expect(scene.visit).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: /^Needs you/ })).toBeNull();
  calm.rerender(view(rowan, asks(basil, '2026-12-22T00:05:00Z'), juniper));
  expect(scene.visit).toHaveBeenLastCalledWith(1);
  // Whoever is looking around keeps their view. The control says who waits, and brings each into view in turn.
  fireEvent.pointerDown(calm.container.querySelector('.td-town-viewport')!);
  calm.rerender(view(rowan, asks(basil, '2026-12-22T00:05:00Z'), asks(juniper, '2026-12-22T00:01:00Z')));
  expect(scene.visit).toHaveBeenCalledOnce();
  click('Needs you: Juniper');
  expect(scene.update.mock.lastCall?.[1]).toBe('Juniper');
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Juniper · Codex' }));
  expect(screen.getByText('Needs you · Wants to edit readPages.ts')).toBeTruthy();
  click('Needs you: Basil');
  expect(scene.update.mock.lastCall?.[1]).toBe('Basil');
  // Saved evidence cannot tell who still waits.
  calm.rerender(<Village {...props} streets={[[asks(basil, '2026-12-22T00:05:00Z')]]} stale />);
  expect(screen.queryByRole('button', { name: /^Needs you/ })).toBeNull();
});

it('finds the agent that needs you from a walk, without walking to it', async () => {
  const props = villageFixture();
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  const actors = props.streets.flat().map(row => row.actor);
  const owner = { environmentId: 'env', projectId: 'garden', threadId: 'thread-Basil', requestId: 'request-1' };
  function World() {
    const [selectedId, select] = useState<string | null>(null);
    return <SquadView selectedId={selectedId} onSelect={id => select(current => current === id ? null : id)} onInspectFile={vi.fn()}
      projectWork={{ startOnFoot: true }} model={{ scope: 'garden', actors, operations: [],
        requests: [{ owner, implicated: { actorId: 'Basil', precision: 'exact' }, kind: 'file-change', reason: null,
          target: { kind: 'file', path: 'src/readPages.ts' }, response: { type: 'live' } }],
        coverage: { actors: 'complete', operations: 'complete', requests: 'complete', stale: false, reasons: [] } }} />;
  }
  render(<World />);
  const walk = await screen.findByRole('group', { name: 'Walk Bramblewick' });
  await waitFor(() => expect(walk.getAttribute('aria-disabled')).toBeNull());
  const control = within(walk).getByRole('button', { name: 'Needs you: Basil' });
  expect(control.getAttribute('aria-description')).toBe('Wants to edit readPages.ts');
  fireEvent.click(control);
  expect(screen.getByText('Map', { selector: '.td-town-title span' })).toBeTruthy();
  expect(scene.update.mock.lastCall?.[1]).toBe('Basil');
  expect(screen.getByText('Needs you · Wants to edit readPages.ts')).toBeTruthy();
});

it('keeps the way down to the streets while the roster is read again, and withholds only its agents', async () => {
  const props = villageFixture();
  const { container, rerender } = render(<Village {...props} />);
  await waitFor(() => expect(container.querySelector('.td-town')?.getAttribute('data-ready')).toBe('true'));
  rerender(<Village {...props} stale />);
  const walk = screen.getByRole('button', { name: 'Walk Bramblewick' });
  expect(screen.getByRole('button', { name: 'Watch' }).hasAttribute('disabled')).toBe(true);
  fireEvent.click(walk);
  expect(await screen.findByRole('group', { name: 'Walk Bramblewick' })).toBeTruthy();
});
