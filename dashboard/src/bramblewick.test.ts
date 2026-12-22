import { expect, it, vi } from 'vitest';
import { checkoutReaders } from './bramblewick.tsx';
import { locateStreet } from './workspaces/agents/squad/village/threadTravel.ts';

const address = { projectId: 'root', checkoutId: 'quiet' };
const signal = new AbortController().signal;
const root = { directory: '', branches: false, offset: 0 };

function directory() {
  let generation = 'first';
  let head = 'revision';
  const cursor = (offset: number) => offset > 0 && offset < 60
    ? { offset, continuation: generation + '-' + offset } : null;
  const query = vi.fn(async (_method: string, request: object) => {
    const input = request as { offset: number; locate?: string; continuation?: string };
    const offset = input.locate ? 24 : input.offset;
    const entries = Array.from({ length: 12 }, (_, index) => ({
      path: 'src' + (index + offset) + '.ts', ordinal: index + offset, folder: false,
    }));
    return {
      ...address, head, generation, entries, branch: 'main', largest: [], total: 60,
      previous: cursor(offset - 12), current: cursor(offset), next: cursor(offset + 12),
    };
  });
  const { readMap } = checkoutReaders(address, query as Parameters<typeof checkoutReaders>[1], vi.fn());
  return { readMap, query, changeHead: () => head = 'new', changeGeneration: () => generation = 'second' };
}

it('keeps adopted streets refreshable and paginates backward and forward from a distant file', async () => {
  const { readMap, query } = directory();
  const survey = await readMap(root, signal);
  expect(survey).not.toHaveProperty('generation');
  const adopted = await locateStreet('src25.ts', survey, readMap, signal);
  expect(adopted?.query.offset).toBe(24);
  for (const offset of [24, 12, 0, 12, 24, 36, 48, 36, 24]) {
    const page = await readMap({ ...root, offset }, signal);
    expect(page.entries[0]?.ordinal).toBe(offset);
    expect(query.mock.lastCall?.[1]).toMatchObject({
      ...address, offset, continuation: offset ? 'first-' + offset : undefined,
    });
  }
  for (const filter of [{ branches: true }, { directory: 'next' }, { search: 'src' }, { filesOnly: true }])
    await expect(readMap({ ...root, ...filter, offset: 12 }, signal)).rejects.toThrow('stale');
});

it.each(['changeHead', 'changeGeneration'] as const)('rejects a stale cursor after %s', async change => {
  const reader = directory();
  await reader.readMap(root, signal);
  reader[change]();
  await expect(reader.readMap({ ...root, offset: 12 }, signal)).rejects.toThrow('stale');
});

it('withdraws a mismatched reader and ignores results after cancellation', async () => {
  const withdraw = vi.fn();
  const query = vi.fn().mockResolvedValue({ ...address, checkoutId: 'other' });
  const reader = checkoutReaders(address, query, withdraw);
  const input = { ...address, head: 'revision', path: 'main.ts' };
  await expect(reader.readPlaces(input, signal)).rejects.toThrow('denied');
  expect(withdraw).toHaveBeenCalledOnce();
  const controller = new AbortController();
  const pending = reader.readMap(root, controller.signal);
  controller.abort();
  await expect(pending).rejects.toThrow();
  expect(withdraw).toHaveBeenCalledOnce();
  await expect(reader.readGraph({ ...input, paths: ['main.ts'], projectId: 'foreign' }, signal))
    .rejects.toThrow('unavailable');
  expect(query).toHaveBeenCalledTimes(2);
});
