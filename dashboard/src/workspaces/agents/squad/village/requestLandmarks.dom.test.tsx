import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import type { Actor, AttentionRequest, Squad } from '../model.ts';
import { SquadView } from '../SquadView.tsx';
import { mountWorld } from './world.ts';

vi.mock('./CoastalWalk.tsx', () => ({ default: () => null }));
vi.mock('./world.ts', () => ({
  mountWorld: vi.fn(() => ({ update: vi.fn(), reset: vi.fn(), presence: vi.fn(), close: vi.fn() })),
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
      count + ' pending requests? at ' + waiting + "'s door") });
    expect(pin(1)).toBeNull();

    rerender(village([second, old, arriving]));
    expect(pin(2)).toBeTruthy();
    rerender(village([arriving, old]));
    const button = pin(1)!;
    button.focus();
    await user.keyboard('{Enter}');
    let drawer = within(screen.getByRole('region', { name: 'Attention' }));
    expect(document.activeElement).toBe(drawer.getByRole('button', {
      name: 'Open request', description: /thread-arriving.*question-1/,
    }));
    await user.keyboard('{Enter}');
    expect(open).toHaveBeenCalledExactlyOnceWith(arriving.owner);
    await user.keyboard('{Escape}');

    draw(false);
    rerender(village([arriving]));
    const shortcut = screen.getByRole('button', { name: 'Requests' });
    shortcut.focus();
    await user.keyboard('r');
    drawer = within(screen.getByRole('region', { name: 'Attention' }));
    expect(document.activeElement).toBe(drawer.getByRole('button', {
      name: 'Open request', description: /thread-arriving.*question-1/,
    }));
    rerender(village([]));
    expect(document.activeElement).toBe(drawer.getByRole('heading', { name: 'Attention' }));
    await user.keyboard('{Escape}');
    expect(document.activeElement).toBe(shortcut);
    fireEvent.keyDown(shortcut, { key: 'r' });
    expect(screen.queryByRole('region', { name: 'Attention' })).toBeNull();
    expect(select).not.toHaveBeenCalled();
    expect(inspect).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});
