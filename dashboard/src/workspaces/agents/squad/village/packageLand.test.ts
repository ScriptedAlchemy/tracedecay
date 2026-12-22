import { expect, it } from 'vitest';
import { bandRows, districtSurvey, parcelLand, streetDoors, type DistrictSurvey } from '../../../../../scripts/bramblewick-index/districts.mjs';
import { brush } from './paint.ts';

const files = (folder: string, count: number, type = '.txt') =>
  Array.from({ length: count }, (_, i) => folder + '/f' + i + type);
const row = (survey: DistrictSurvey, path: string) => Math.floor(parcelLand(survey.parcels.get(path)!).slot / streetDoors);
/** Rows of the streets inside a folder. The folder's own building stands on its parent's street. */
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
  expect([square('kernel/f0.c'), square('drivers/net'), square('lib/one.c')]).toEqual([3, 2, 1]);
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
  expect(survey.gone.has('build119')).toBe(true);
  expect(survey.gone.has('build1')).toBe(false);
  for (const path of steady) expect(survey.parcels.get(path)).toBe(seen.get(path));
});

it('loads a survey saved before departures were kept, without moving a door', () => {
  const { paths } = repository(9);
  const first = districtSurvey(paths);
  const { parcels, next } = stored(first);
  const streets = new Map([...stored(first).streets].map(([id, { runs: _runs, wide: _wide, ...street }]) => [id, street]));
  const loaded = districtSurvey(paths, { previous: { keyed: true, parcels, streets, next }, key });
  expect(loaded.parcels).toEqual(first.parcels);
  const away = districtSurvey(paths.slice(0, 9), { previous: { keyed: true, parcels, streets, next }, key });
  expect(districtSurvey(paths, { previous: away, key }).parcels).toEqual(new Map(first.parcels));
});
