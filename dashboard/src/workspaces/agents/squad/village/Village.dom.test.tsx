import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { Village } from './Village.tsx';

const scene = vi.hoisted(() => ({
  visit: vi.fn(),
  update: vi.fn(),
  reset: vi.fn(),
  zoom: vi.fn(),
  close: vi.fn(),
}));
vi.mock('./world.ts', () => ({ mountWorld: () => scene }));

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
  };
  const { container, rerender, unmount } = render(<Village {...props} selectedId={null} />);
  await waitFor(() =>
    expect(scene.update).toHaveBeenCalledWith(streets, null, false, true, false, new Map(), null),
  );
  rerender(<Village {...props} selectedId="Scout" />);
  expect(screen.getByText('Street 2 of 2')).toBeTruthy();
  expect(screen.getByText('Read · Build')).toBeTruthy();
  expect(screen.getByText(/1 pending request/)).toBeTruthy();
  await user.click(screen.getByRole('button', { name: 'Reset view' }));
  expect(props.onSelect).toHaveBeenCalledWith('Scout');
  rerender(<Village {...props} selectedId={null} />);
  expect(screen.getByText('Street 2 of 2')).toBeTruthy();
  await user.click(screen.getByRole('button', { name: 'Previous street' }));
  expect(screen.getByText('Street 1 of 2')).toBeTruthy();
  await user.click(screen.getByRole('button', { name: 'Delegation links' }));
  expect(scene.update).toHaveBeenLastCalledWith(streets, null, true, true, false, new Map(), null);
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
  };
  const { container, rerender } = render(<Village {...props} streets={[[row]]} />);
  await waitFor(() => expect(container.querySelector('.td-town')?.getAttribute('data-ready')).toBe('true'));
  fireEvent.click(container.querySelector('.td-town-work')!);
  expect(screen.getByText('Dry well')).toBeTruthy();
  fireEvent.click(container.querySelector('.td-town-caption button')!);
  expect(props.onSelect).toHaveBeenCalledWith('actor');
  fireEvent.click(container.querySelector('.td-town-work')!);
  rerender(<Village {...props} streets={[[{ ...row, actor }]]} />);
  expect(screen.queryByText('Dry well')).toBeNull();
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
  };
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
    expect(screen.getByText('Basil · Needs attention')).toBeTruthy();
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

it('replays only observed files, groups timestamps, pins the window and invalidates removed sources', async () => {
  const props = villageFixture();
  const first = props.streets[0]![0]!;
  const row = props.streets[0]![1]!;
  row.requests = 1;
  row.actor.files.push({ ...row.actor.files[0]!, path: 'also.ts', status: 'failed' });
  const { rerender } = render(<Village {...props} selectedId="Basil" />);
  await waitFor(() => expect(screen.getByText(/1 pending request/)).toBeTruthy());
  fireEvent.click(screen.getByRole('button', { name: 'Replay' }));
  expect(screen.queryByText(/pending request/)).toBeNull();
  expect(screen.queryByText('Basil.ts')).toBeNull();
  expect(screen.getByText('Rowan.ts')).toBeTruthy();
  const [streets, id, , freeze, , destinations] = scene.update.mock.calls.at(-1)!;
  expect(id).toBe('Rowan');
  expect(freeze).toBe(true);
  expect(destinations.size).toBe(0);
  expect(streets.flat()[1].actor.files).toEqual([]);
  expect(streets.flat()[1].requests).toBe(0);
  expect(streets[0][0].active).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: 'Next observation' }));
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
  expect(screen.getByText('File replay · 2 of 2')).toBeTruthy();
  expect(screen.queryByText('new.ts')).toBeNull();
  rerender(<Village {...props} selectedId="Basil" streets={[[first]]} />);
  expect(screen.queryByText('Basil.ts')).toBeNull();
  expect(screen.queryByText('Back to live')).toBeNull();
  expect(props.onSelect).not.toHaveBeenCalled();
});
