import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import type { Actor, AttentionRequest, Squad } from '../model.ts';
import { SquadView } from '../SquadView.tsx';
import { mountWorld } from './world.ts';

vi.mock('./CoastalWalk.tsx', () => ({ default: () => null }));
vi.mock('./world.ts', () => ({
  mountWorld: vi.fn(() => ({ update: vi.fn(), visit: vi.fn(), reset: vi.fn(), presence: vi.fn(), close: vi.fn() })),
}));

function resident(id: string): Actor {
  return { id, name: id, link: 'root', provider: 'codex', parentId: null, status: 'idle', startedAt: null, endedAt: null };
}

function request(actorId: string, threadId: string): AttentionRequest {
  return {
    owner: { environmentId: 'remote', projectId: 'project', threadId, requestId: 'question-1' },
    implicated: { actorId, precision: 'ancestor' },
    kind: 'Question', reason: threadId, response: { type: 'live' },
  };
}

it('opens the exact request of a folded street without visiting it, and leads with that street when several wait', async () => {
  vi.stubGlobal('IntersectionObserver', class {});
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
  try {
    const user = userEvent.setup();
    const actors = Array.from({ length: 50 }, (_, i) => resident('resident-' + (i + 1)));
    // Residents five to eight live on the second street.
    const elsewhere = request('resident-1', 'thread-elsewhere');
    const waiting = request('resident-7', 'thread-waiting');
    const later = request('resident-8', 'thread-later');
    const open = vi.fn().mockResolvedValue(undefined);
    const select = vi.fn();
    const village = (requests: AttentionRequest[], stale = false) => <SquadView onSelect={select} selectedId={null}
      onInspectFile={vi.fn()} onOpenRequest={open} model={{ scope: 'project', actors, operations: [], requests,
        coverage: { actors: 'complete', operations: 'complete', requests: 'complete', stale, reasons: [] } }} />;
    vi.mocked(mountWorld).mockClear();
    const { rerender } = render(village([elsewhere, waiting]));
    await waitFor(() => expect(mountWorld).toHaveBeenCalled());
    const show = vi.mocked(mountWorld).mock.lastCall![1];
    act(() => show({ tags: [{ key: 'street:1', x: 180, y: 210 }], level: 'street', detailed: 10, residents: 50 }));
    const route = (name: RegExp) => screen.queryByRole('button', { name });

    expect(route(/^Visit street 2, 1 request needs you$/)).toBeTruthy();
    route(/^resident-7 needs you in street 2$/)!.focus();
    await user.keyboard('{Enter}');
    const target = (thread: string) => within(screen.getByRole('region', { name: 'Needs you' }))
      .getByRole('button', { name: 'Open request', description: new RegExp('^resident-\\d+ Needs your answer ' + thread + '$') });
    expect(document.activeElement).toBe(target('thread-waiting'));
    await user.keyboard('{Enter}');
    expect(open).toHaveBeenCalledExactlyOnceWith(waiting.owner);
    await user.keyboard('{Escape}');

    rerender(village([elsewhere, later, waiting]));
    await user.click(route(/^2 requests need you in street 2, starting with resident-7$/)!);
    expect(document.activeElement).toBe(target('thread-waiting'));
    // Both residents of the street come before the request that was observed first.
    expect(within(screen.getByRole('region', { name: 'Needs you' })).getAllByRole('button', { name: 'Open request' }))
      .toEqual(['thread-waiting', 'thread-later', 'thread-elsewhere'].map(target));
    await user.keyboard('{Escape}');

    // A neighborhood is pinned at its first street and still opens work from its second.
    rerender(village([waiting]));
    act(() => show({ tags: [{ key: 'street:0', x: 180, y: 210 }], level: 'district', detailed: 10, residents: 50 }));
    await user.click(route(/^resident-7 needs you in the neighborhood of 50 agents$/)!);
    expect(document.activeElement).toBe(target('thread-waiting'));
    await user.keyboard('{Escape}');
    act(() => show({ tags: [{ key: 'street:1', x: 180, y: 210 }], level: 'street', detailed: 10, residents: 50 }));

    rerender(village([elsewhere, waiting], true));
    expect(route(/in street 2/)).toBeNull();
    rerender(village([elsewhere]));
    expect(route(/in street 2/)).toBeNull();
    expect(route(/^Visit street 2$/)).toBeTruthy();
    expect(select).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('opens the exact observed request from the map and reaches offscreen work from the keyboard', async () => {
  vi.stubGlobal('IntersectionObserver', class {});
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
  try {
    const user = userEvent.setup();
    const actors = Array.from({ length: 200 }, (_, i) => resident('resident-' + (i + 1)));
    const selected = actors[0]!.id;
    const waiting = actors.at(-1)!.id;
    const old = request(selected, 'thread-old');
    const arriving = request(waiting, 'thread-arriving');
    const second = request(waiting, 'thread-second');
    const model: Squad = { scope: 'project', actors, operations: [], requests: [old],
      coverage: { actors: 'complete', operations: 'complete', requests: 'complete', stale: false, reasons: [] } };
    const open = vi.fn().mockResolvedValue(undefined);
    const select = vi.fn();
    const inspect = vi.fn();
    function village(requests: AttentionRequest[]) {
      return <SquadView model={{ ...model, requests }} selectedId={selected}
        onSelect={select} onInspectFile={inspect} onOpenRequest={open} />;
    }
    const { rerender } = render(village([old]));
    await waitFor(() => expect(mountWorld).toHaveBeenCalled());
    const show = vi.mocked(mountWorld).mock.lastCall![1];
    const draw = (visible: boolean) => act(() => show({ tags: visible
      ? [{ key: 'request:' + waiting, x: 180, y: 210 }] : [],
      level: 'district', detailed: 10, residents: 200 }));
    draw(true);
    const pin = (count: number) => screen.queryByRole('button', { name: new RegExp(
      '^' + waiting + ' needs you: ' + (count > 1 ? count + ' requests' : 'Needs your answer') + '$') });
    expect(pin(1)).toBeNull();

    rerender(village([second, old, arriving]));
    expect(pin(2)).toBeTruthy();
    rerender(village([arriving, old]));
    const button = pin(1)!;
    button.focus();
    await user.keyboard('{Enter}');
    let drawer = within(screen.getByRole('region', { name: 'Needs you' }));
    expect(document.activeElement).toBe(drawer.getByRole('button', {
      name: 'Open request', description: /^resident-200 Needs your answer thread-arriving$/,
    }));
    await user.keyboard('{Enter}');
    expect(open).toHaveBeenCalledExactlyOnceWith(arriving.owner);
    await user.keyboard('{Escape}');

    draw(false);
    rerender(village([arriving]));
    const shortcut = screen.getByRole('button', { name: 'Requests' });
    shortcut.focus();
    await user.keyboard('r');
    drawer = within(screen.getByRole('region', { name: 'Needs you' }));
    expect(document.activeElement).toBe(drawer.getByRole('button', {
      name: 'Open request', description: /^resident-200 Needs your answer thread-arriving$/,
    }));
    rerender(village([]));
    expect(document.activeElement).toBe(drawer.getByRole('heading', { name: 'Needs you' }));
    await user.keyboard('{Escape}');
    expect(document.activeElement).toBe(shortcut);
    fireEvent.keyDown(shortcut, { key: 'r' });
    expect(screen.queryByRole('region', { name: 'Needs you' })).toBeNull();
    expect(select).not.toHaveBeenCalled();
    expect(inspect).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});
