import { expect, it } from 'vitest';
import { assignDistricts } from './residents.ts';
import { profileStyle, type BuildingProfile } from './buildingProfile.ts';
import { currentHomes, fileWorkshop, homeFor, neighbors, observations } from './history.ts';
import type { Actor, FileObservation } from '../model.ts';

const file = (path: string, id = path): FileObservation => ({
  id,
  path,
  kind: 'file_change',
  status: 'completed',
  at: '2026-12-10T10:00:00Z',
  checkoutId: 'tree',
});
const actor = (files: FileObservation[], id = 'a'): Actor => ({
  id,
  files,
  name: id,
  provider: 'T3',
  parentId: null,
  link: 'root',
  startedAt: null,
  endedAt: null,
  status: 'idle',
  checkout: { id: 'tree', name: 'Mill', branch: 'main' },
});
it('builds only on distinct completed paths and areas, in observation order', () => {
  const x = file('apps/web/home.tsx', 'a');
  const attempt = { ...file('plugin/t3/test.ts'), status: 'failed' };
  const checkpoint = { ...file('crates/model/lib.rs'), kind: 'checkpoint' as const };
  const history = [attempt, checkpoint, { ...file('x.rs'), checkoutId: 'other' }];
  expect(homeFor(actor(history)).stage).toBe(0);
  history.push(x, x, { ...x, id: 'b' });
  expect(observations(actor(history))).toHaveLength(4);
  expect(homeFor(actor(history))).toMatchObject({ stage: 1, style: 'cottage', area: 'apps/web' });
  history.push(file('apps/web/view.css'));
  expect(homeFor(actor(history)).stage).toBe(2);
  history.unshift({ ...file('apps/server/query.ts'), at: '2026-12-10T11:00:00Z' });
  expect(homeFor(actor(history))).toMatchObject({ stage: 3, style: 'cottage' });
});
it('shows overlap only for recorded changes in the same known checkout', () => {
  const path = 'src/lib.rs';
  const owner = actor([file(path)]);
  const peer = actor([file(path)], 'b');
  expect(
    neighbors(owner, path, [
      owner,
      peer,
      actor([{ ...file(path), checkoutId: null }], 'c'),
      actor([{ ...file(path), kind: 'checkpoint' }], 'd'),
    ]),
  ).toEqual([peer]);
});

it('moves a shared home through a refactor, keeping old observations and a reused name separate', () => {
  const before = file('packages/web/screen.tsx', 'original');
  const owner = actor([before]);
  const moved = {
    ...file('packages/docs/manual.md', 'moved'),
    action: 'rename',
    previousPath: before.path,
    at: '2026-12-11T10:00:00Z',
  };
  const refactor = actor([moved], 'refactor');
  const fresh = actor([{ ...before, id: 'new', action: 'add', at: '2026-12-12T10:00:00Z' }], 'newcomer');
  const other = { ...actor([before], 'other'), checkout: { ...owner.checkout!, branch: 'other' } };
  const homes = currentHomes([refactor, fresh, other, owner]);
  expect(homes.get(owner.id)).toMatchObject({ area: 'packages/docs', style: 'cottage', stage: 1 });
  expect(homes.get('refactor')?.paths).toEqual(new Set([moved.path]));
  expect(homes.get('other')?.area).toBe('packages/web');
  expect(homes.get('newcomer')?.area).toBe('packages/web');
  expect(neighbors(owner, moved.path, [owner, refactor, fresh, other], homes)).toEqual([refactor]);
  expect(neighbors(fresh, before.path, [owner, refactor, fresh, other], homes)).toEqual([]);
  expect(homeFor(actor([before, moved]))).toMatchObject({ stage: 1, area: 'packages/docs' });
  expect(
    homeFor(
      actor([before, moved, { ...moved, id: 'deleted', at: '2026-12-12T10:00:00Z', action: 'delete' }]),
    ),
  ).toMatchObject({ stage: 0 });
  expect(observations(owner)[0]?.path).toBe(before.path);
  const removed = currentHomes([owner, refactor, fresh], {
    checkoutId: 'tree',
    branch: 'main',
    changes: [{ from: moved.path, to: null }],
  });
  expect(removed.get('a')?.stage).toBe(0);
  expect(removed.get('newcomer')?.stage).toBe(1);
});
it('replans an existing district after its first edit and Git move without relocating a neighbor', () => {
  const original = actor([]);
  const adjacent = actor([file('crates/api/lib.rs')], 'neighbor');
  const start = assignDistricts([original, adjacent], new Map());
  const changed = actor([file('src/ui/theme.ts')]);
  const next = assignDistricts([changed, adjacent], start);
  expect(next.get('a')?.area).toBe('src/ui');
  const homes = currentHomes([changed, adjacent], {
    checkoutId: 'tree',
    branch: 'main',
    changes: [{ from: 'src/ui/theme.ts', to: 'src/design/colors.ts' }],
  });
  const moved = assignDistricts([adjacent, changed], next, homes);
  expect(moved.get('a')?.area).toBe('src/design');
  expect(moved.get('neighbor')).toEqual(start.get('neighbor'));
  expect(assignDistricts([adjacent, changed], moved, homes)).toBe(moved);
});

it('gives each file its own workshop even in mixed-language streets', () => {
  expect(
    [
      'dashboard/guide.md',
      'dashboard/view.tsx',
      'dashboard/view.test.tsx',
      'dashboard/atlas.ts',
      'crates/graph/src/lib.rs',
      'crates/graph/Cargo.toml',
    ].map(fileWorkshop),
  ).toEqual(['library', 'glasshouse', 'observatory', 'mill', 'forge', 'library']);
  expect(fileWorkshop('tests/api/main.rs')).toBe('observatory');
});

it('gives every agent a cottage and no file one, so a home is never taken for a file', () => {
  const paths = ['Cargo.toml', 'LICENSE', 'Makefile', '.gitignore', 'a/b/c', 'notes', 'src/x.ts', 'docs/guide.md', 'x.rs', 'ui/app.tsx',
    'tests/a.test.ts', 'data.bin', ''];
  for (const path of paths) expect(fileWorkshop(path), path).not.toBe('cottage');
  // Whatever an agent edits first, and before it has edited anything.
  for (const path of paths.filter(Boolean)) expect(homeFor(actor([file(path)])).style, path).toBe('cottage');
  expect(homeFor(actor([])).style).toBe('cottage');
  // A building shaped by what its file declares is no cottage either, even when it declares nothing.
  const nothing = { types: 0, classes: 0, methods: 0, functions: 0, fields: 0, loops: 0, branches: 0, awaits: 0, imports: 0, writes: 0, calls: 0 };
  for (let shape = 0; shape < 12; shape++) {
    expect(profileStyle({ ...nothing, shape } as BuildingProfile)).not.toBe('cottage');
    expect(profileStyle({ ...nothing, loops: shape, imports: 3, shape } as BuildingProfile)).not.toBe('cottage');
  }
});
