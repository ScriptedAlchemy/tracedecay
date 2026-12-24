import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { InteriorView } from './program.ts';
import type { ResidentPost } from './residentTravel.ts';
import { useSymbolBench } from './useSymbolBench.ts';

const bench = { path: 'src/a.ts', digest: 'one', name: 'load', line: 1, endLine: 3 };
const post = (at: number, reason = 'Last edit', id = 'agent') => ({ row: { actor: { id } },
  visit: { key: 'door', path: 'src/a.ts', scope: 's', at, reason } }) as unknown as ResidentPost;
const house = (digest: string) => ({ file: { path: 'src/a.ts', digest }, definitions: [] }) as unknown as InteriorView;

it('reads one edit once at its door, and trusts the building only while its bytes are known', async () => {
  const read = vi.fn(async () => bench), room = vi.fn(), places = vi.fn(async () => ({ state: 'stale' as const }));
  const { result, rerender } = renderHook(({ posts, gate }: { posts: ResidentPost[]; gate: string | undefined }) =>
    useSymbolBench(posts, gate, read, room, places), { initialProps: { posts: [post(1)], gate: undefined as string | undefined } });
  expect(read).not.toHaveBeenCalled();
  rerender({ posts: [post(1)], gate: 'door' });
  await waitFor(() => expect(result.current.bench?.name).toBe('load'));
  rerender({ posts: [post(1)], gate: undefined });
  rerender({ posts: [post(1)], gate: 'door' });
  expect(result.current.bench?.name).toBe('load');
  expect(read).toHaveBeenCalledTimes(1);
  expect(result.current.attending).toBeUndefined();
  act(() => result.current.show(house('one')));
  expect(result.current.attending?.actorId).toBe('agent');
  act(() => result.current.show());
  expect(result.current.attending).toBeUndefined();
  const roomView = (digest: string) => ({ definition: bench, path: bench.path, digest }) as unknown as InteriorView;
  act(() => result.current.show(roomView('two')));
  expect(result.current.attending).toBeUndefined();
  act(() => result.current.show(roomView('one')));
  expect(result.current.attending?.actorId).toBe('agent');
  act(() => { void result.current.readPlaces!({ checkoutId: 'c', head: 'h', path: 'src/a.ts' }, new AbortController().signal); });
  expect(result.current.attending).toBeUndefined();
  act(() => result.current.show(house('two')));
  expect(result.current.attending).toBeUndefined();
  act(() => result.current.show(house('one')));
  rerender({ posts: [post(2, 'Editing now')], gate: 'door' });
  expect(result.current.bench).toBeUndefined();
  expect(read).toHaveBeenCalledTimes(1);
});

it('keeps a reader from hiding an editor and withdraws a departed editor’s proof', async () => {
  const read = vi.fn(async () => bench);
  const reader = post(3, 'Last read', 'a');
  const first = post(1, 'Last edit', 'b');
  const latest = post(2, 'Last edit', 'c');
  const { result, rerender } = renderHook((posts: ResidentPost[]) =>
    useSymbolBench(posts, 'door', read, vi.fn(), undefined), { initialProps: [reader, first, latest] });
  act(() => result.current.show(house('one')));
  await waitFor(() => expect(result.current.attending?.actorId).toBe('c'));
  rerender([latest, reader, first]);
  expect(read).toHaveBeenCalledTimes(1);
  rerender([reader, first]);
  expect(result.current.attending).toBeUndefined();
  await waitFor(() => expect(result.current.attending?.actorId).toBe('b'));
  rerender([reader]);
  expect(result.current.attending).toBeUndefined();
  expect(read).toHaveBeenCalledTimes(2);
});
