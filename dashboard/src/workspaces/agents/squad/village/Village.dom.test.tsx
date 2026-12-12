import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { Village } from './Village.tsx';

const scene = vi.hoisted(() => ({
  update: vi.fn(),
  reset: vi.fn(),
  zoom: vi.fn(),
  close: vi.fn(),
}));
vi.mock('./scene.ts', () => ({ mountVillage: () => scene }));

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
  const props = { streets, onSelect: vi.fn(), onUnavailable: vi.fn(), stale: false, discriminators: new Map<string, string>() };
  const { container, rerender, unmount } = render(<Village {...props} selectedId={null} />);
  await waitFor(() => expect(scene.update).toHaveBeenCalledWith(streets[0], null, false, true, false));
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
  expect(scene.update).toHaveBeenLastCalledWith(streets[0], null, true, true, false);
  fireEvent(container.querySelector('canvas')!, new Event('webglcontextlost'));
  expect(props.onUnavailable).toHaveBeenCalledOnce();
  unmount();
  expect(scene.close).toHaveBeenCalledOnce();
});
