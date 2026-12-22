import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { InteriorView } from './program.ts';
import type { ResidentPost } from './residentTravel.ts';
import { useSymbolBench } from './useSymbolBench.ts';

const bench = { path: 'src/a.ts', digest: 'one', name: 'load', line: 1, endLine: 3 };
const post = (at: number, reason = 'Last edit') => ({ row: { actor: { id: 'agent' } },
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
  act(() => { void result.current.readPlaces!({ checkoutId: 'c', head: 'h', path: 'src/a.ts' }, new AbortController().signal); });
  expect(result.current.attending).toBeUndefined();
  act(() => result.current.show(house('two')));
  expect(result.current.attending).toBeUndefined();
  act(() => result.current.show(house('one')));
  rerender({ posts: [post(2, 'Editing now')], gate: 'door' });
  expect(result.current.bench).toBeUndefined();
  expect(read).toHaveBeenCalledTimes(1);
});
