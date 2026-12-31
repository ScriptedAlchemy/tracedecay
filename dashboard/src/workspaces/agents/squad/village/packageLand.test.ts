import { expect, it } from 'vitest';
import { bandRows, districtSurvey, inStreetOrder, neighbourhood, parcelLand, streetDoors, type DistrictSurvey } from '../../../../../scripts/bramblewick-index/districts.mjs';
import { brush } from './paint.ts';

const files = (folder: string, count: number, type = '.txt') =>
  Array.from({ length: count }, (_, i) => folder + '/f' + i + type);
const row = (survey: DistrictSurvey, path: string) => Math.floor(parcelLand(survey.parcels.get(path)!).slot / streetDoors);
/** Rows of the streets inside a folder. */
const rowsIn = (survey: DistrictSurvey, folder: string) =>
  [...new Set([...survey.parcels.keys()].filter(path => path.startsWith(folder + '/')).map(path => row(survey, path)))]
    .sort((a, b) => a - b);

/** Every row between a folder's first and last street belongs to that folder. */
function contiguous(survey: DistrictSurvey, folder: string) {
  const rows = rowsIn(survey, folder);
  const strangers = [...survey.parcels.keys()].filter(path => !path.startsWith(folder + '/'))
    .map(path => row(survey, path)).filter(at => at >= rows[0]! && at <= rows.at(-1)!);
  expect(strangers, folder).toEqual([]);
  return rows;
}
function clear(survey: DistrictSurvey) {
  const lots = [...survey.parcels.values()].map(parcel => parcelLand(parcel).slot);
  expect(new Set(lots).size).toBe(lots.length);
  // No door stands inside a square.
  for (const [path, parcel] of survey.parcels) {
    const { slot, square } = parcelLand(parcel);
    if (square && (slot % 2 ? 1 : -1) === square.side)
      expect(Math.floor(slot % streetDoors / 2), path).toBeGreaterThanOrEqual(square.lots);
  }
}
function unmoved(before: DistrictSurvey, after: DistrictSurvey) {
  for (const [path, parcel] of before.parcels) if (after.parcels.has(path)) expect(after.parcels.get(path), path).toBe(parcel);
}

/** A seeded monorepo with uneven packages, nested folders and mixed languages. */
function repository(seed: number) {
  const random = brush(seed);
  const types = ['Cargo.toml', 'package.json', 'go.mod', 'pyproject.toml', 'App.csproj', 'pom.xml'];
  const roots = Array.from({ length: 2 + Math.floor(random() * 9) }, (_, i) =>
    ['libs/', 'services/', ''][Math.floor(random() * 3)]! + 'p' + i);
  const paths = ['README', ...files('docs', Math.floor(random() * 30) + 1)];
  for (const root of roots) {
    paths.push(root + '/' + types[Math.floor(random() * types.length)]!);
    let folder = root;
    for (let depth = Math.floor(random() * 5); depth >= 0; depth--) {
      paths.push(...files(folder, 1 + Math.floor(random() ** 3 * 90)));
      folder = (random() < .6 ? folder : root) + '/d' + depth;
    }
  }
  return { roots, paths };
}

it.each(Array.from({ length: 24 }, (_, i) => i))('gives each package and folder its own run of rows (seed %i)', seed => {
  const { roots, paths } = repository(seed);
  const survey = districtSurvey(paths);
  clear(survey);
  expect(districtSurvey([...paths].reverse()).parcels).toEqual(survey.parcels);
  const folders = new Set(paths.flatMap(path => {
    const parts = path.split('/').slice(0, -1);
    return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
  }));
  for (const root of roots) {
    const rows = contiguous(survey, root);
    // A creek never divides a package that fits between two of them.
    if (rows.at(-1)! - rows[0]! < bandRows / 2) expect(Math.floor(rows[0]! / bandRows)).toBe(Math.floor(rows.at(-1)! / bandRows));
    for (const folder of folders) if (folder.startsWith(root + '/')) contiguous(survey, folder);
    // Its square stands on its first street and its doors all announce it.
    const own = [...survey.parcels].filter(([path]) => path.startsWith(root + '/') && row(survey, path) === rows[0]);
    expect(own.every(([, parcel]) => parcelLand(parcel).square)).toBe(true);
  }
  // The checkout itself and the documentation, a top folder without a manifest, have squares too.
  contiguous(survey, 'docs');
  expect([...survey.streets.values()].filter(street => street.square)).toHaveLength(roots.length + 2);
});

it('starts each large folder of a huge package on its own avenue and keeps small ones together', () => {
  const survey = districtSurvey(['package.json', ...files('src', 20), ...files('src/alpha', 300), ...files('src/beta/deep', 400),
    ...files('src/gamma', 5), ...files('src/omega', 260)]);
  clear(survey);
  for (const folder of ['src/alpha', 'src/beta', 'src/omega']) expect(contiguous(survey, folder)[0]! % bandRows, folder).toBe(0);
  const gamma = contiguous(survey, 'src/gamma')[0]!, deep = contiguous(survey, 'src/beta').at(-1)!;
  // Only spare frontage of the large folder lies between them.
  expect(gamma - deep).toBeLessThan(2 * bandRows);
});

it.each([3, 11, 19])('never moves a door through growth, new packages, removal and resizing (seed %i)', seed => {
  const { roots, paths } = repository(seed);
  const first = districtSurvey(paths);
  const target = roots[0]!;
  // One file fits its folder; a neighbour that outgrows its land continues in an annex.
  const small = districtSurvey([...paths, target + '/new'], { previous: first });
  unmoved(first, small);
  for (const root of roots) contiguous(small, root);
  const grown = districtSurvey([...paths, target + '/new', ...files(target + '/huge', 700), 'aaa/Cargo.toml', ...files('aaa/src', 40)],
    { previous: small });
  unmoved(small, grown);
  clear(grown);
  for (const root of [...roots.slice(1), 'aaa']) contiguous(grown, root);
  const shrunk = districtSurvey(paths.filter(path => !path.startsWith(target + '/')), { previous: grown });
  unmoved(grown, shrunk);
  clear(shrunk);
  // A manifest that arrives in an occupied folder does not claim or move its street.
  const marked = districtSurvey([...paths, 'docs/package.json'], { previous: first });
  unmoved(first, marked);
  clear(marked);
});

it('keeps the plan when a survey is read again and replays recorded history to the same doors', () => {
  const { paths } = repository(5);
  const first = districtSurvey(paths);
  expect(districtSurvey([...paths].reverse(), { previous: first })).toEqual(first);
  const later = [...paths, 'libs/late/go.mod', ...files('libs/late/cmd', 20)];
  const replayed = districtSurvey(later, { history: [paths, later] });
  unmoved(first, replayed);
  clear(replayed);
});

it('uses top folders where a repository has no manifest, and sizes the square by the package', () => {
  const survey = districtSurvey(['Makefile', ...files('kernel', 300, '.c'), ...files('drivers/net', 40, '.c'), 'lib/one.c']);
  const square = (path: string) => parcelLand(survey.parcels.get(path)!).square?.lots;
  for (const folder of ['kernel', 'drivers', 'lib']) contiguous(survey, folder);
  // drivers holds no file itself, so its square stands on the first street inside it.
  expect([square('kernel/f0.c'), square('drivers/net/f0.c'), square('lib/one.c')]).toEqual([3, 2, 1]);
  const single = districtSurvey(['main.go']);
  expect(single.parcels.size).toBe(1);
  // The only file faces the square across the street.
  const { slot, square: civic } = parcelLand(single.parcels.get('main.go')!);
  expect(civic).toEqual({ lots: 1, side: slot % 2 ? -1 : 1 });
});

/** The survey as storage returns it: every path is known only by its key. */
const key = (path: string) => 'k:' + path;
const stored = (survey: DistrictSurvey) => {
  const named = <T,>(rows: ReadonlyMap<string, T>) => new Map([...rows].map(([path, value]) => [key(path), value]));
  return { ...survey, keyed: true as const, parcels: named(survey.parcels), streets: named(survey.streets) };
};

it.each([2, 7, 13])('keeps the lot of every departed path until it returns, in memory and through storage (seed %i)', seed => {
  const { roots, paths } = repository(seed);
  const first = districtSurvey(paths, { key });
  const branch = [...paths.filter(path => !path.startsWith(roots[0]! + '/')).filter((_, i) => i % 5),
    ...files(roots[1]! + '/branch', 60), roots[1] + '/one-more', 'new/go.mod', ...files('new/cmd', 20)];
  const away = districtSurvey(branch, { previous: first, key });
  unmoved(first, away);
  const lots = [...away.parcels.values(), ...away.gone.values()].map(parcel => parcelLand(parcel).slot);
  expect(new Set(lots).size, 'nothing is built on a reserved lot').toBe(lots.length);
  expect(districtSurvey(branch, { previous: stored(first), key }).parcels).toEqual(away.parcels);
  // An empty or partial listing between the two changes nothing either.
  const partial = districtSurvey(branch.slice(0, 5), { previous: stored(away), key });
  for (const previous of [away, stored(away), partial, districtSurvey([], { previous: partial, key })]) {
    const back = districtSurvey(paths, { previous, key });
    expect(back.parcels.size).toBe(first.parcels.size);
    unmoved(first, back);
    clear(back);
    unmoved(away, districtSurvey(branch, { previous: back, key }));
  }
});

it('gives up the lots gone longest at its limit, and builds on them before the town grows', () => {
  const steady = ['package.json', ...files('src', 40)];
  const round = (i: number) => [...steady, ...files('build' + i, 30), 'src/note' + i];
  let survey = districtSurvey(round(0)), previous = survey;
  const seen = new Map(survey.parcels), rows: number[] = [];
  for (let i = 1; i <= 120; i++) {
    survey = districtSurvey(round(i), { previous });
    unmoved(previous, survey);
    clear(survey);
    expect(survey.gone.size + survey.parcels.size).toBeLessThanOrEqual(2 * survey.peak);
    previous = survey;
    rows.push(survey.next);
    if (i === 1) for (const [path, parcel] of survey.parcels) seen.set(path, parcel);
  }
  expect(rows.at(-1)).toBe(rows[39]);
  // The latest departure still has its place. The first gave it up long ago.
  expect(survey.gone.has('build119/f0.txt')).toBe(true);
  expect(survey.gone.has('build1/f0.txt')).toBe(false);
  for (const path of steady) expect(survey.parcels.get(path)).toBe(seen.get(path));
});

/** The folder that owns each occupied row. Lots belong to files, so this is every street. */
function streetsOf(survey: DistrictSurvey) {
  const owners = new Map<number, Set<string>>();
  for (const path of survey.parcels.keys()) {
    const at = row(survey, path), folder = path.slice(0, Math.max(0, path.lastIndexOf('/')));
    owners.set(at, (owners.get(at) ?? new Set()).add(folder));
  }
  return owners;
}

it.each(Array.from({ length: 12 }, (_, i) => i))('gives lots to files only, and every folder one entrance on a street with files (seed %i)', seed => {
  const { paths } = repository(seed);
  const survey = districtSurvey(paths);
  expect([...survey.parcels.keys()].sort()).toEqual([...new Set(paths)].sort());
  const owners = streetsOf(survey);
  for (const folders of owners.values()) expect(folders.size).toBe(1);
  for (const [folder, gate] of survey.entrances) {
    expect(owners.get(gate.row), folder).toEqual(new Set([gate.path]));
    expect((gate.path + '/').startsWith(folder && folder + '/'), folder).toBe(true);
    // It is the first street of everything inside the folder.
    const inside = [...survey.parcels.keys()].filter(path => path.startsWith(folder && folder + '/') &&
      (path.slice(folder ? folder.length + 1 : 0).includes('/') || folder === gate.path));
    if (folder) expect(gate.row).toBe(Math.min(...inside.map(path => row(survey, path)), ...rowsIn(survey, folder)));
  }
});

it('walks a folder before its subfolders, and makes one gate of a chain or a folder of folders', () => {
  const survey = districtSurvey(['README', 'package.json', ...files('src/main/java/com/example', 14), ...files('src/main/java/com/example/util', 3),
    ...files('src/test/java/com/example', 2), 'packages/api/package.json', ...files('packages/api/src', 30), 'packages/web/package.json', ...files('packages/web/src', 30)]);
  const gate = (path: string) => survey.entrances.get(path)!.path;
  for (const path of ['src', 'src/main', 'src/main/java', 'src/main/java/com']) expect(gate(path)).toBe('src/main/java/com/example');
  expect(gate('packages')).toBe('packages/api');
  expect([...new Set([...survey.entrances.values()])].sort((a, b) => a.row - b.row).map(({ path }) => path)).toEqual(['', 'src/main/java/com/example',
    'src/main/java/com/example/util', 'src/test/java/com/example', 'packages/api', 'packages/api/src', 'packages/web', 'packages/web/src']);
  const example = neighbourhood(survey, 'src/main/java/com/example')!;
  expect(example.begins).toEqual(['src', 'src/main', 'src/main/java', 'src/main/java/com', 'src/main/java/com/example']);
  // Its fingerpost also names the folders beside it that have no parent street of their own.
  expect(example.ways.map(({ path }) => path)).toEqual(['src/main/java/com/example/util', 'src/test']);
  expect(neighbourhood(survey, 'packages/api')).toMatchObject({ begins: ['packages', 'packages/api'], district: 'packages/api', civic: true,
    previous: { path: 'src/test/java/com/example' }, next: { path: 'packages/api/src' } });
  expect(neighbourhood(survey, '')!.ways.map(({ path }) => path)).toEqual(['src', 'packages']);
  expect(neighbourhood(survey, 'packages')).toBeUndefined();
});

it('stands hidden files and folders after the ones a visitor looks for', () => {
  const survey = districtSurvey(['.gitignore', 'README', 'src/a', 'src/.env', 'src/.cache/x', 'src/lib/y', '.github/ci/z', '.github/w', 'zeta/v', 'package.json']);
  expect([...new Set(survey.entrances.values())].sort((a, b) => a.row - b.row).map(({ path }) => path))
    .toEqual(['', 'src', 'src/lib', 'src/.cache', 'zeta', '.github', '.github/ci']);
});

it('lists a folder in the order its doors stand, so the first page belongs to the lane at its gate', () => {
  const names = Array.from({ length: 40 }, (_, i) => 'src/' + (i % 2 ? 'Zed' : 'alpha') + i);
  const survey = districtSurvey([...names, 'src/lib/x']);
  const listed = inStreetOrder(survey, [{ path: 'src/lib', folder: true }, ...names.map(path => ({ path, folder: false }))]);
  const rows = listed.map(({ path, folder }) => folder ? survey.entrances.get(path)!.row : row(survey, path));
  expect(rows).toEqual([...rows].sort((a, b) => a - b));
  expect(rows[0]).toBe(survey.entrances.get('src')!.row);
  expect(listed.at(-1)!.path).toBe('src/lib');
});

it('keeps a neighbourhood for a folder that empties and returns', () => {
  const paths = ['package.json', ...files('src', 9), ...files('lib/a/one', 4), ...files('lib/b', 5), ...files('tools', 3)];
  const first = districtSurvey(paths, { key });
  const away = districtSurvey(paths.filter(path => !path.startsWith('lib/a/')), { previous: stored(first), key });
  expect(away.entrances.has('lib/a')).toBe(false);
  // The gate stays where it stood, over a lane that is empty for now.
  expect(first.entrances.get('lib')!.path).toBe('lib/a/one');
  expect(away.entrances.get('lib')).toEqual({ path: 'lib', row: first.entrances.get('lib')!.row });
  const back = districtSurvey(paths, { previous: stored(away), key });
  unmoved(first, back);
  expect(back.entrances.get('lib/a')).toEqual(first.entrances.get('lib/a'));
  expect(back.entrances.get('lib')).toEqual(first.entrances.get('lib'));
});

it('never moves a gate when a folder gains its first file, loses its last one, or its lane empties', () => {
  const paths = ['package.json', ...files('libs/one', 30), ...files('libs/two', 30), ...files('src', 20), ...files('src/deep', 20)];
  const first = districtSurvey(paths, { key }), at = (survey: DistrictSurvey, folder: string) => survey.entrances.get(folder)!;
  expect(at(first, 'libs').path).toBe('libs/one');
  const filled = districtSurvey([...paths, 'libs/README'], { previous: stored(first), key });
  expect(at(filled, 'libs')).toEqual(at(first, 'libs'));
  // Its own files stand elsewhere. A post on that lane keeps them on the road from door to door.
  const post = row(filled, 'libs/README');
  expect(post).not.toBe(at(first, 'libs').row);
  expect(neighbourhood(filled, 'libs')).toMatchObject({ row: post, post: true, begins: ['libs'], ways: [{ path: 'libs/one' }, { path: 'libs/two' }] });
  const stops = [...filled.entrances.values()].filter(({ row }) => row < post).sort((a, b) => b.row - a.row);
  expect(neighbourhood(filled, stops[0]!.path)!.next).toEqual({ path: 'libs', row: post, post: true });
  expect(neighbourhood(filled, 'libs/one')!.begins).toEqual(['libs', 'libs/one']);
  // The folder it shared the gate with leaves, then everything beside its subfolder does.
  const emptied = districtSurvey(paths.filter(path => !path.startsWith('libs/one/') && !/^src\/f/.test(path)), { previous: stored(filled), key });
  expect(at(emptied, 'libs')).toEqual({ path: 'libs', row: at(first, 'libs').row });
  expect(at(emptied, 'src')).toEqual(at(first, 'src'));
  expect(neighbourhood(emptied, 'src')).toMatchObject({ row: at(first, 'src').row, ways: [{ path: 'src/deep' }] });
  const back = districtSurvey(paths, { previous: stored(emptied), key });
  expect([...back.entrances].sort()).toEqual([...first.entrances].sort());
  // However many files come and go, nothing else is built on a lane with a gate.
  let survey = emptied;
  for (let i = 0; i < 60; i++) survey = districtSurvey(['package.json', ...files('libs/two', 30), ...files('src/deep', 20), ...files('run' + i, 40)], { previous: survey, key });
  expect(survey.gone.has(key('libs/one/f0.txt'))).toBe(false);
  expect(at(survey, 'libs')).toEqual(at(emptied, 'libs'));
  expect(streetsOf(survey).get(at(survey, 'libs').row)).toBeUndefined();
});

it('gives up the same lots in whatever order the files that left were listed', () => {
  const rounds = Array.from({ length: 12 }, (_, i) => [...files('src', 6), ...files('src/run' + i % 5, 9), ...files('a' + i, 7)]);
  const replay = (order: (paths: string[]) => string[]) =>
    rounds.reduce<DistrictSurvey | undefined>((previous, paths) => districtSurvey(order([...paths]), { ...(previous && { previous }), key }), undefined)!;
  const plain = replay(paths => paths.sort()), turned = replay(paths => paths.sort().reverse());
  expect([...turned.parcels].sort()).toEqual([...plain.parcels].sort());
  expect([...turned.gone]).toEqual([...plain.gone]);
  expect(districtSurvey(rounds[0]!, { history: rounds.map(paths => paths.reverse()), key }).gone).toEqual(districtSurvey(rounds[0]!, { history: rounds, key }).gone);
});

it('raises the new streets of a project that grew, and leaves the ground it stood on', () => {
  const folders = Array.from({ length: 12 }, (_, i) => 'src/m' + i);
  let survey = districtSurvey(['package.json', 'src/m0/f0.txt']);
  const raised = ({ hills, parcels }: DistrictSurvey) => [...parcels.values()].filter(parcel => {
    const cell = Math.floor(parcelLand(parcel).slot / streetDoors / bandRows);
    return hills.some(([from, to]) => cell >= from && cell < to);
  }).length;
  for (let size = 1; size < 420; size = Math.ceil(size * 1.3)) {
    const { hills, next } = survey;
    survey = districtSurvey(['package.json', ...folders.flatMap(folder => files(folder, size))], { previous: survey });
    expect(survey.hills.slice(0, hills.length)).toEqual(hills);
    for (const [from] of survey.hills.slice(hills.length)) expect(from * bandRows).toBeGreaterThanOrEqual(next);
  }
  expect(raised(survey) / survey.parcels.size).toBeGreaterThan(.6);
  // A survey reply holds 256 hills.
  let previous = survey;
  for (let i = 0; i < 330; i++) previous = districtSurvey([...previous.parcels.keys(), 'p' + i + '/go.mod', ...files('p' + i, 260)].slice(-9000), { previous });
  expect(previous.hills.length).toBeLessThan(256);
});

it('leaves the survey that it extends as it was', () => {
  const second = districtSurvey(['old/f0.txt', ...files('x', 9)], { previous: districtSurvey(files('old', 10)) });
  const before = structuredClone(second);
  // The folder leaves and, in the same survey, its nine files that left earlier give their lots back to it.
  const third = districtSurvey(files('y', 10), { previous: second });
  expect(third.closed.get('old/')?.free).toHaveLength(9);
  expect(second).toEqual(before);
});

it('raises one hill under each large part of a codebase and never reshapes ground that is built on', () => {
  const paths = ['package.json', ...files('a-small', 20), ...files('web/src', 200), ...files('web/src/deep/er/still', 160), ...files('api', 180), ...files('notes', 8),
    ...files('huge', 900)];
  const first = districtSurvey(paths);
  const cellOf = (survey: DistrictSurvey, path: string) => Math.floor(row(survey, path) / bandRows);
  const over = (survey: DistrictSurvey, path: string) => survey.hills.filter(([from, to]) => cellOf(survey, path) >= from && cellOf(survey, path) < to);
  expect(first.hills).toHaveLength(3);
  // A folder past the size of one hill still raises its own long street.
  expect(over(first, 'huge/f0.txt')[0]![2]).toBe(12);
  // Size decides. Depth adds nothing, and the bigger part stands higher.
  expect(over(first, 'web/src/deep/er/still/f0.txt')).toEqual(over(first, 'web/src/f0.txt'));
  expect(over(first, 'web/src/f0.txt')[0]![2]).toBeGreaterThan(over(first, 'api/f0.txt')[0]![2]);
  expect(over(first, 'a-small/f0.txt')).toEqual([]);
  // A small folder that grows large and a large one that empties both leave the ground as it was.
  const grown = districtSurvey([...paths, ...files('a-small', 900)], { previous: stored(first), key });
  expect(grown.hills.slice(0, 3)).toEqual(first.hills);
  for (const path of paths) expect(over(grown, path), path).toEqual(over(first, path));
  const shrunk = districtSurvey(paths.filter(path => !path.startsWith('api/')), { previous: grown, key });
  expect(shrunk.hills).toEqual(grown.hills);
  // A large package that arrives later stands on new ground, so it can have a hill.
  const later = districtSurvey([...paths, 'data/go.mod', ...files('data/cmd', 700)], { previous: first });
  expect(over(later, 'data/cmd/f0.txt')).toHaveLength(1);
});
