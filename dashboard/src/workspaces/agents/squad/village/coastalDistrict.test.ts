import { expect, it } from 'vitest';
import type { RepositoryEntry, RepositorySurvey } from '../model.ts';
import { coastalDistrict, coastalPage } from './coastalDistrict.ts';

function entry(path: string, files = 1, folder = true, extension = ''): RepositoryEntry {
  return { path, files, folder, extension, changed: 0 };
}

function survey(entries: RepositoryEntry[], largest: RepositoryEntry[] = []): RepositorySurvey {
  return {
    checkoutId: 'here', branch: 'main', head: 'head', baseline: null, shallow: false,
    count: entries.length, total: entries.length, partial: false, observedAt: 1,
    entries, largest, tips: [], changes: [],
  };
}

it('keeps the largest folders, honors their styles before spilling and breaks ties by path', () => {
  const docs = entry('docs', 200), guides = entry('guides', 200);
  const tests = entry('tests', 165), assets = entry('assets', 160);
  const generated = entry('generated', 145), scripts = entry('scripts', 35, true, '.ts');
  const largest = [guides, scripts, entry('fixtures', 12), docs, tests, assets, generated, entry('ignored.md', 500, false)];
  const expected = { library: docs, observatory: tests, glasshouse: assets, forge: generated, mill: scripts, cottage: guides };
  expect(coastalDistrict(survey([], largest), true)).toEqual(expected);
  expect(coastalDistrict(survey([], [...largest].reverse()), true)).toEqual(expected);
});

it('uses each 12-entry read for two physical pages and retains the remaining page', () => {
  const entries = Array.from({ length: 13 }, (_, i) => entry('files/program-' + i + '.ts', 1, false, '.ts'));
  const pages = [0, 1, 2].map(coastalPage);
  expect(pages).toEqual([{ offset: 0, first: 0 }, { offset: 0, first: 6 }, { offset: 12, first: 0 }]);
  const districts = pages.map(({ offset, first }) =>
    coastalDistrict(survey(entries.slice(offset, offset + 12)), false, first));
  expect(districts.map(district => district.mill?.path))
    .toEqual(['files/program-0.ts', 'files/program-6.ts', 'files/program-12.ts']);
  expect(Object.values(districts[0]!)).toHaveLength(6);
  expect(Object.values(districts[1]!)).toHaveLength(6);
  expect(Object.values(districts[2]!)).toHaveLength(1);
  expect(new Set(districts.flatMap(district => Object.values(district)))).toEqual(new Set(entries));
});
