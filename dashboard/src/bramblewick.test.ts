import { expect, it, vi } from 'vitest';
import { checkoutReaders } from './bramblewick.tsx';
import { locateStreet } from './workspaces/agents/squad/village/threadTravel.ts';

const address = { projectId: 'root', checkoutId: 'quiet' };
const signal = new AbortController().signal;
const root = { directory: '', branches: false, offset: 0 };

function directory() {
  let generation = 'first';
  let head = 'revision';
  // Pages of a changed checkout can break at other rows than the old ones did.
  let shift = 0;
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
      previous: cursor(offset - 12), current: cursor(offset), next: cursor(offset + 12 + shift),
    };
  });
  const { readMap } = checkoutReaders(address, query as Parameters<typeof checkoutReaders>[1], vi.fn());
  return { readMap, query, changeHead: () => head = 'new', changeGeneration: () => generation = 'second', shorten: () => shift = 1 };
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

it.each(['changeHead', 'changeGeneration'] as const)('pages forward from the first page to the same address after %s', async change => {
  const reader = directory();
  await reader.readMap(root, signal);
  reader[change]();
  // The cursor saved for page 12 belongs to the old generation. A second request has to succeed too.
  for (const attempt of [1, 2]) {
    reader.query.mockClear();
    const page = await reader.readMap({ ...root, offset: 12 }, signal);
    expect(page.entries[0]?.ordinal, 'attempt ' + attempt).toBe(12);
    if (attempt === 1) expect(reader.query.mock.calls.map(([, input]) => (input as { offset: number }).offset)).toEqual([12, 0, 12]);
  }
});

it('stays refused when the pages of the new generation no longer reach the address', async () => {
  const reader = directory();
  await reader.readMap(root, signal);
  await reader.readMap({ ...root, offset: 12 }, signal);
  reader.changeGeneration();
  reader.shorten();
  await expect(reader.readMap({ ...root, offset: 12 }, signal)).rejects.toThrow('stale');
});

it.each(['projectId', 'checkoutId'])('refuses every answer that names another %s, and withdraws the reader', async field => {
  const withdraw = vi.fn();
  const query = vi.fn().mockResolvedValue({ ...address, [field]: 'other', entries: [], previous: null, current: null, next: null });
  const reader = checkoutReaders(address, query, withdraw);
  const input = { ...address, head: 'revision', path: 'main.ts' };
  const reads = [() => reader.readMap(root, signal), () => reader.readPlaces(input, signal),
    () => reader.readGraph({ ...input, paths: ['main.ts'] }, signal), () => reader.readLand({}, signal)];
  for (const [index, read] of reads.entries()) {
    await expect(read()).rejects.toThrow('denied');
    expect(withdraw).toHaveBeenCalledTimes(index + 1);
  }
  query.mockResolvedValue({ ...address, state: 'ready' });
  await expect(reader.readPlaces(input, signal)).resolves.toMatchObject(address);
  expect(withdraw).toHaveBeenCalledTimes(reads.length);
});

it('ignores results after cancellation and refuses to ask for another address', async () => {
  const withdraw = vi.fn();
  const query = vi.fn().mockResolvedValue({ ...address, checkoutId: 'other' });
  const reader = checkoutReaders(address, query, withdraw);
  const input = { ...address, head: 'revision', path: 'main.ts' };
  const controller = new AbortController();
  const pending = reader.readMap(root, controller.signal);
  controller.abort();
  await expect(pending).rejects.toThrow();
  expect(withdraw).not.toHaveBeenCalled();
  await expect(reader.readGraph({ ...input, paths: ['main.ts'], projectId: 'foreign' }, signal))
    .rejects.toThrow('unavailable');
  const review = { ...input, paths: ['main.ts'], reviewUnused: true };
  await expect(reader.readGraph({ ...review, checkoutId: 'other' }, signal)).rejects.toThrow('unavailable');
  await expect(reader.readGraph({ ...review, projectId: 'foreign' }, signal)).rejects.toThrow('unavailable');
  expect(query).toHaveBeenCalledOnce();
});
