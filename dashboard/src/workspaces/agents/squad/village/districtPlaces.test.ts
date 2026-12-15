import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RepositorySurvey } from '../model.ts';
import { worldMap } from './worldmap.ts';

let districtPlaces: typeof import('./districtPlaces.ts').districtPlaces;
const storage = new Map<string, string>();
async function reopen() {
  vi.resetModules();
  ({ districtPlaces } = await import('./districtPlaces.ts'));
}
beforeEach(async () => {
  storage.clear();
  vi.stubGlobal('window', { localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, data: string) => storage.set(key, data),
  } });
  await reopen();
});
afterEach(() => vi.unstubAllGlobals());

function view(paths: string[], overrides: Partial<Omit<RepositorySurvey, 'source'>> = {}) {
  const entries = paths.map(path => ({ path, folder: false, files: 1, changed: 0, extension: '.ts' }));
  const survey: RepositorySurvey = {
    checkoutId: 'private-checkout', branch: 'main', head: 'private-revision', baseline: null,
    shallow: false, count: paths.length, total: paths.length, partial: false, observedAt: 1000,
    tips: [], entries, largest: [], changes: [], ...overrides,
  };
  const world = worldMap(entries, survey, undefined);
  return (snapshot?: 'saved' | 'historical', scope = 'private-project') =>
    districtPlaces(scope, survey, world, snapshot);
}

it('retains addresses through insertion, a cold reopen, and a smaller view', async () => {
  const original = ['bravo', 'charlie', 'delta'];
  const first = view(original)();
  const expanded = view(['alpha', ...original, 'echo', 'foxtrot', 'golf']);
  const grown = expanded();
  for (const [path, home] of first) expect(grown.get(path)).toBe(home);
  expect(grown.get('golf')).toBe(6);
  expect(view(['golf'])().get('golf')).toBeLessThan(6);
  expect(storage.size).toBe(1);
  expect(JSON.stringify([...storage])).not.toMatch(/private-|bravo|charlie|delta|golf|main/);
  await reopen();
  expect(expanded()).toEqual(grown);
});

it('returns only visible places and restores both pages after a temporary collision', () => {
  const first = view(['g', 'h', 'i', 'j', 'k', 'l']);
  const second = view(['a', 'b', 'c', 'd']);
  const start = first(), other = second();
  const combined = view(['g', 'a', 'h', 'b']);
  const mixed = combined();
  expect(new Set(mixed.values()).size).toBe(4);
  expect(mixed).toEqual(combined());
  expect(view(['j'])()).toEqual(new Map([['j', start.get('j')]]));
  view(['g/deep.ts', 'h/deep.ts'])();
  expect(first()).toEqual(start);
  expect(second()).toEqual(other);
});

it('moves an exact address on a sparse survey, preserves neighbors and forgets confirmed deletions', () => {
  const original = view(['b', 'c', 'd', 'e'])();
  const changes = [{ from: 'd', to: 'a' }, { from: 'e', to: null }, { from: 'b/child', to: 'x/child' }];
  view([], { changes, observedAt: 2000 })();
  const after = view(['a', 'b', 'c'], { changes, observedAt: 3000 })();
  expect(after.get('a')).toBe(original.get('d'));
  expect(after.get('b')).toBe(original.get('b'));
  expect(after.get('c')).toBe(original.get('c'));
  expect(view(['f'], { observedAt: 3500 })().get('f')).toBe(original.get('e'));
  expect(view(['e'], { observedAt: 4000 })().get('e')).not.toBe(original.get('e'));
});

it.each(['b', null])('updates a working move from the same HEAD on a sparse page (z → a, then z → %s)', async to => {
  const original = view(['m', 'n', 'z'])();
  const moved = view(['a'], { observedAt: 2000, changes: [{ from: 'z', to: 'a' }] })();
  expect(moved.get('a')).toBe(original.get('z'));
  await reopen();
  view(['m'], { observedAt: 3000, changes: [{ from: 'z', to }] })();
  await reopen();
  // The first newcomer takes the slot only if the file was deleted.
  const after = view(['aa', 'b', 'n'], { observedAt: 4000 })();
  expect(after.get(to ?? 'aa')).toBe(original.get('z'));
  expect(after.get('n')).toBe(original.get('n'));
});

it('tracks a working move first observed at its destination without persisting either path', async () => {
  const changes = [{ from: 'private-source', to: 'private-destination' }];
  const first = view(['m', 'n', 'private-destination'], { changes })();
  expect(JSON.stringify([...storage])).not.toContain('private-');
  await reopen();
  const after = view(['a', 'b'], { observedAt: 3000, changes: [{ from: 'private-source', to: 'b' }] })();
  expect(after.get('b')).toBe(first.get('private-destination'));
});

it('keeps the first destination reserved when the HEAD path was ambiguously reused', () => {
  const original = view(['m', 'z'])();
  view(['a'], { observedAt: 2000, changes: [{ from: 'z', to: 'a' }] })();
  const reused = view(['b', 'z'], { observedAt: 3000, changes: [{ from: 'z', to: 'b', before: null }] })();
  expect([...reused.values()]).not.toContain(original.get('z'));
  expect(view(['a'], { observedAt: 4000 })().get('a')).toBe(original.get('z'));
});

it('does not infer a working move from competing destinations', () => {
  const original = view(['m', 'z'])();
  view(['a'], { observedAt: 2000, changes: [{ from: 'z', to: 'a' }] })();
  const ambiguous = view(['b', 'c'], { observedAt: 3000, changes: [
    { from: 'z', to: 'b' }, { from: 'z', to: 'c', before: 1000 },
  ] })();
  expect([...ambiguous.values()]).not.toContain(original.get('z'));
});

it('does not carry working move evidence across HEADs', () => {
  const original = view(['m', 'z'])();
  view(['a'], { observedAt: 2000, changes: [{ from: 'z', to: 'a' }] })();
  const other = view(['b'], { head: 'other', observedAt: 3000, changes: [{ from: 'z', to: 'b' }] })();
  expect(other.get('b')).not.toBe(original.get('z'));
});

it('forgets a working source after conflicting evidence on a sparse page', () => {
  const original = view(['m', 'z'])();
  view(['a'], { observedAt: 2000, changes: [{ from: 'z', to: 'a' }] })();
  view([], { observedAt: 3000, changes: [{ from: 'z', to: 'b', before: null }] })();
  const after = view(['c'], { observedAt: 4000, changes: [{ from: 'z', to: 'c' }] })();
  expect(after.get('c')).not.toBe(original.get('z'));
  expect(view(['a'], { observedAt: 5000 })().get('a')).toBe(original.get('z'));
});

it('uses the move that matches the old observation and never moves the replacement twice', async () => {
  const original = view(['b', 'c', 'z'])();
  const changes = [{ from: 'z', to: 'new', before: 8000 }, { from: 'z', to: 'old', before: 3000 }];
  const current = view(['new', 'old', 'z'], { head: 'next', observedAt: 10000, changes });
  const moved = current();
  expect(moved.get('old')).toBe(original.get('z'));
  expect(moved.get('z')).not.toBe(moved.get('old'));
  expect(current()).toEqual(moved);
  await reopen();
  expect(current()).toEqual(moved);
});

it.each([null, 1000, 0])('does not transfer a reused name without an earlier observation (%s)', before => {
  const original = view(['b', 'c', 'z'])();
  const after = view(['a', 'z'], { observedAt: 5000, changes: [{ from: 'z', to: 'a', before }] })();
  expect(after.get('z')).toBe(original.get('z'));
  expect(after.get('a')).not.toBe(original.get('z'));
});

it('isolates checkout, project, branch, returning HEAD and read-only snapshots', () => {
  const first = view(['b', 'c', 'd'])();
  const deletion = { changes: [{ from: 'd', to: null }, { from: 'b', to: null }], observedAt: 2000 };
  for (const snapshot of ['saved', 'historical'] as const) view(['c'], deletion)(snapshot);
  expect(view(['d'])().get('d')).toBe(first.get('d'));
  expect(view(['d'])(undefined, 'other').get('d')).toBe(0);
  expect(view(['d'], { checkoutId: 'linked' })().get('d')).toBe(0);
  expect(view(['d'], { branch: 'feature' })().get('d')).toBe(0);
  expect(view(['c'], { ...deletion, head: 'next' })().get('c')).toBe(first.get('c'));
  expect(view(['d'], { head: 'next', observedAt: 3000 })().get('d')).toBe(0);
  expect(view(['d'], { observedAt: 4000 })().get('d')).toBe(first.get('d'));
});

it('keeps working in memory when storage is malformed, blocked or full', async () => {
  const first = view(['b', 'c', 'd']);
  first();
  const key = [...storage.keys()][0]!;
  for (const bad of ['{', '[null]', 'x'.repeat(1_000_000)]) {
    storage.set(key, bad);
    await reopen();
    expect(view(['d'])().get('d')).toBe(0);
  }
  vi.stubGlobal('window', { localStorage: {
    getItem() { throw new Error('blocked'); },
    setItem() { throw new Error('quota'); },
  } });
  await reopen();
  const original = first();
  expect(view(['d'])().get('d')).toBe(original.get('d'));
});

it('keeps a replacement out of a moved file’s home when the destination is off-screen', () => {
  const first = view(['a', 'b'])();
  const changes = [{ from: 'a', to: 'z', before: 3000 }];
  const reused = view(['a'], { changes, observedAt: 5000 })();
  const together = view(['a', 'b', 'z'], { changes, observedAt: 6000 })();
  expect(together.get('z')).toBe(first.get('a'));
  expect(together.get('b')).toBe(first.get('b'));
  expect(reused.get('a')).toBe(together.get('a'));
});

it('keeps the most recent pages and checkouts under storage pressure', async () => {
  for (let checkout = 0; checkout < 10; checkout++) {
    for (let page = 0; page < 52; page++) {
      const paths = Array.from({ length: 6 }, (_, i) => page + '/item-' + i);
      const changes = paths.map(to => ({ from: 'former/' + to, to }));
      view(paths, { checkoutId: String(checkout), observedAt: 1_700_000_000_000 + page, changes })();
    }
  }
  expect(JSON.stringify([...storage]).length).toBeLessThan(128 * 1024);
  await reopen();
  const observedAt = 1_700_000_000_100;
  expect(view(['51/item-5'], { checkoutId: '9', observedAt })().get('51/item-5')).toBe(5);
  expect(view(['51/item-5'], { checkoutId: '0', observedAt })().get('51/item-5')).toBe(0);
  expect(view(['0/item-5'], { checkoutId: '9', observedAt })().get('0/item-5')).toBe(0);
});

it('keeps priority for a confirmed move when a different page borrowed its slot', () => {
  const home = view(['a', 'b', 'c', 'd', 'e', 'f'])();
  view(['other'])();
  const combined = view(['other', 'z'], { changes: [{ from: 'a', to: 'z' }], observedAt: 2000 })();
  expect(combined.get('z')).toBe(home.get('a'));
});

it('ignores older live responses and conflicting evidence for a current largest entry', () => {
  const home = view(['b', 'c', 'd'], { observedAt: 4000 })();
  const changes = [{ from: 'd', to: 'a' }];
  view(['a'], { observedAt: 3000, changes })();
  const largest = [{ path: 'd', folder: true, files: 8, changed: 1, extension: '.ts' }];
  const page = view(['a'], { observedAt: 5000, largest, changes })();
  expect([...page.keys()]).toEqual(['a']);
  expect(page.get('a')).not.toBe(home.get('d'));
  expect(view(['d'], { observedAt: 6000 })().get('d')).toBe(home.get('d'));
});
