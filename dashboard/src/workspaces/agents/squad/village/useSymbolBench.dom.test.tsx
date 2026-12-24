import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { Actor } from '../model.ts';
import type { InteriorView } from './program.ts';
import type { ResidentPost } from './residentTravel.ts';
import { useSymbolBench } from './useSymbolBench.ts';

const bench = { path: 'src/a.ts', digest: 'one', name: 'load', line: 1, endLine: 3 };
const post = (at: number, reason = 'Last edit', id = 'agent', actor: Partial<Actor> = {}) => ({ row: { actor: { id, ...actor } },
  visit: { key: 'door', path: 'src/a.ts', scope: 's', at, reason } }) as unknown as ResidentPost;
const house = (digest: string) => ({ file: { path: 'src/a.ts', digest }, definitions: [] }) as unknown as InteriorView;

/** Applies a change and waits for the reads that it starts, and for those that their answers start. */
async function settled(change: () => void) {
  act(change);
  for (let i = 0; i < 3; i++) await act(async () => { await new Promise(done => setTimeout(done)); });
}

it('reads one edit once at its door, and trusts the building only while its bytes are known', async () => {
  const read = vi.fn(async () => bench), room = vi.fn(), places = vi.fn(async () => ({ state: 'stale' as const }));
  const { result, rerender } = renderHook(({ posts, gate }: { posts: ResidentPost[]; gate: string | undefined }) =>
    useSymbolBench(posts, gate, read, room, places), { initialProps: { posts: [post(1)], gate: undefined as string | undefined } });
  expect(read).not.toHaveBeenCalled();
  rerender({ posts: [post(1)], gate: 'door' });
  await waitFor(() => expect(result.current.benches[0]?.name).toBe('load'));
  rerender({ posts: [post(1)], gate: undefined });
  rerender({ posts: [post(1)], gate: 'door' });
  expect(result.current.benches[0]?.name).toBe('load');
  expect(read).toHaveBeenCalledTimes(1);
  expect(result.current.attending).toEqual([]);
  act(() => result.current.show(house('one')));
  expect(result.current.attending[0]?.actorId).toBe('agent');
  act(() => result.current.show());
  expect(result.current.attending).toEqual([]);
  const roomView = (digest: string) => ({ definition: bench, path: bench.path, digest }) as unknown as InteriorView;
  // Other bytes ask for a new proof once. This one still speaks for the old bytes.
  await settled(() => result.current.show(roomView('two')));
  expect(result.current.attending).toEqual([]);
  expect(read).toHaveBeenCalledTimes(2);
  act(() => result.current.show(roomView('one')));
  expect(result.current.attending[0]?.actorId).toBe('agent');
  act(() => { void result.current.readPlaces!({ checkoutId: 'c', head: 'h', path: 'src/a.ts' }, new AbortController().signal); });
  expect(result.current.attending).toEqual([]);
  act(() => result.current.show(house('two')));
  expect(result.current.attending).toEqual([]);
  act(() => result.current.show(house('one')));
  rerender({ posts: [post(2, 'Editing now')], gate: 'door' });
  expect(result.current.benches).toEqual([]);
  expect(read).toHaveBeenCalledTimes(2);
});

it('proves an edit again when the open building has new bytes', async () => {
  let current = bench;
  const read = vi.fn(async () => current);
  const { result, rerender } = renderHook((posts: ResidentPost[]) =>
    useSymbolBench(posts, 'door', read, vi.fn(), undefined), { initialProps: [post(1)] });
  await settled(() => result.current.show(house('one')));
  expect(result.current.attending[0]?.line).toBe(1);
  // Someone else's edit moved the declaration down.
  current = { ...bench, digest: 'two', line: 5, endLine: 7 };
  await settled(() => result.current.show(house('two')));
  expect(result.current.attending).toEqual([{ ...current, actorId: 'agent' }]);
  await settled(() => rerender([post(1)]));
  expect(read).toHaveBeenCalledTimes(2);
});

it('proves an edit when its pending turn completes, and reads a proven one no more', async () => {
  let done = false;
  const read = vi.fn(async () => done ? bench : undefined);
  const startedAt = '2026-12-24T00:00:00Z', running = { status: 'running', startedAt };
  const { result, rerender } = renderHook((posts: ResidentPost[]) =>
    useSymbolBench(posts, 'door', read, vi.fn(), undefined), { initialProps: [post(1, 'Last edit', 'agent', running)] });
  await settled(() => result.current.show(house('one')));
  const before = read.mock.calls.length;
  await settled(() => rerender([post(1, 'Last edit', 'agent', { ...running, status: 'waiting' })]));
  expect(result.current.attending).toEqual([]);
  expect(read).toHaveBeenCalledTimes(before);
  done = true;
  const ended = (at: string) => post(1, 'Last edit', 'agent',
    { status: null, startedAt: null, lastRun: { status: 'completed', at } });
  await settled(() => rerender([ended('2026-12-24T00:00:09Z')]));
  expect(result.current.attending[0]?.actorId).toBe('agent');
  expect(read).toHaveBeenCalledTimes(before + 1);
  await settled(() => rerender([ended('2026-12-24T00:00:19Z')]));
  expect(read).toHaveBeenCalledTimes(before + 1);
});

it('asks again when the turn completed while the first read was on its way', async () => {
  const replies: ((value?: typeof bench) => void)[] = [];
  const read = vi.fn(() => new Promise<typeof bench | undefined>(settle => replies.push(settle)));
  const { result, rerender } = renderHook((posts: ResidentPost[]) =>
    useSymbolBench(posts, 'door', read, vi.fn(), undefined), { initialProps: [post(1)] });
  rerender([post(1, 'Last edit', 'agent', { lastRun: { status: 'completed', at: '2026-12-24T00:00:09Z' } })]);
  expect(replies).toHaveLength(1);
  await settled(() => replies[0]!());
  expect(replies).toHaveLength(2);
  await settled(() => replies[1]!(bench));
  expect(result.current.benches[0]?.actorId).toBe('agent');
});

it('keeps the editors already in the room ahead of a newcomer, also after the file is read again', async () => {
  const places = vi.fn(async () => ({ state: 'stale' as const }));
  const editors = [post(1, 'Last edit', 'b'), post(2, 'Last edit', 'c')], late = post(9, 'Last edit', 'a');
  const { result, rerender } = renderHook((posts: ResidentPost[]) =>
    useSymbolBench(posts, 'door', async () => bench, vi.fn(), places), { initialProps: editors });
  const present = () => result.current.attending.map(({ actorId }) => actorId);
  await settled(() => result.current.show(house('one')));
  expect(present()).toEqual(['c', 'b']);
  await settled(() => rerender([...editors, late]));
  expect(present()).toEqual(['c', 'b', 'a']);
  act(() => { void result.current.readPlaces!({ checkoutId: 'c', head: 'h', path: 'src/a.ts' }, new AbortController().signal); });
  expect(present()).toEqual([]);
  act(() => result.current.show(house('one')));
  expect(present()).toEqual(['c', 'b', 'a']);
  await settled(() => rerender([editors[0]!, late]));
  expect(present()).toEqual(['b', 'a']);
  // The one that left comes back behind those who stayed.
  await settled(() => rerender([...editors, late]));
  expect(present()).toEqual(['b', 'a', 'c']);
});

it('holds a proof for each editor, never for a reader, and withdraws only the one that departs', async () => {
  const read = vi.fn(async () => bench);
  const reader = post(3, 'Last read', 'a');
  const first = post(1, 'Last edit', 'b');
  const latest = post(2, 'Last edit', 'c');
  const { result, rerender } = renderHook((posts: ResidentPost[]) =>
    useSymbolBench(posts, 'door', read, vi.fn(), undefined), { initialProps: [reader, first, latest] });
  const present = () => result.current.attending.map(({ actorId }) => actorId);
  act(() => result.current.show(house('one')));
  await waitFor(() => expect(present()).toEqual(['c', 'b']));
  const before = result.current.attending;
  rerender([latest, reader, first]);
  expect(result.current.attending).toBe(before);
  rerender([reader, first]);
  expect(present()).toEqual(['b']);
  expect(read).toHaveBeenCalledTimes(2);
  rerender([reader]);
  expect(present()).toEqual([]);
  expect(read).toHaveBeenCalledTimes(2);
});

it('puts the editors of the open declaration first and drops those with other bytes', async () => {
  const other = { ...bench, name: 'save', line: 5, endLine: 9 };
  const read = vi.fn(async (actor: { id: string }) =>
    actor.id === 'c' ? other : actor.id === 'd' ? { ...bench, digest: 'two' } : bench);
  const { result } = renderHook(() => useSymbolBench([post(1, 'Last edit', 'b'), post(2, 'Last edit', 'c'),
    post(3, 'Last edit', 'd')], 'door', read, vi.fn(), undefined));
  const present = () => result.current.attending.map(({ actorId }) => actorId);
  act(() => result.current.show(house('one')));
  await waitFor(() => expect(present()).toEqual(['c', 'b']));
  act(() => result.current.show({ definition: bench, path: bench.path, digest: 'one' } as unknown as InteriorView));
  expect(present()).toEqual(['b', 'c']);
});

it('reads three editors at a time, survives a failed read and cancels only a departed one', async () => {
  const pending = new Map<string, { signal: AbortSignal; settle: (value?: typeof bench) => void; fail: () => void }>();
  const read = vi.fn((actor: { id: string }, _path: string, signal: AbortSignal) =>
    new Promise<typeof bench | undefined>((settle, fail) => pending.set(actor.id, { signal, settle, fail })));
  const editors = ['a', 'b', 'c', 'd', 'e'].map(id => post(1, 'Last edit', id));
  const { result, rerender, unmount } = renderHook((posts: ResidentPost[]) =>
    useSymbolBench(posts, 'door', read, vi.fn(), undefined), { initialProps: editors });
  expect([...pending.keys()]).toEqual(['a', 'b', 'c']);
  await act(async () => pending.get('a')!.fail());
  expect([...pending.keys()]).toEqual(['a', 'b', 'c', 'd']);
  rerender(editors.filter(({ row }) => row.actor.id !== 'b'));
  expect(pending.get('b')!.signal.aborted).toBe(true);
  expect(pending.get('c')!.signal.aborted).toBe(false);
  await act(async () => { pending.get('b')!.settle(bench); pending.get('c')!.settle(bench); });
  expect(result.current.benches.map(({ actorId }) => actorId)).toEqual(['c']);
  expect(read).toHaveBeenCalledTimes(5);
  unmount();
  expect(pending.get('e')!.signal.aborted).toBe(true);
});
