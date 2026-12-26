import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import { merge, openRecord, parse, portion, rounds } from '../worldTour/record.mjs';
import { route } from '../worldTour/film.mjs';

const paths = ['README.md', 'src/a.ts', 'src/b.ts', 'src/deep/c.ts', 'src/deep/d.ts', 'test/e.ts', 'test/f.ts'];
const world = { project: 'alder', revision: 'abc', files: paths.length, release: 'one' };
const visit = (path: string, extra: Record<string, unknown> = {}) => ({
  path, how: 'arrow key', ms: 5, place: [paths.indexOf(path), 0, 0], room: { state: 'room', ms: 7 }, problems: [], ...extra,
});

test('machines divide every file once and keep neighbours together', () => {
  const shares = [0, 1, 2].map(index => portion(paths, { index, count: 3, stretch: 2 }));
  assert.deepEqual(shares.flat(2).sort(), [...paths].sort());
  assert.deepEqual(portion(paths, { stretch: 2 }), [['README.md', 'src/a.ts'], ['src/deep/d.ts', 'test/e.ts'], ['src/b.ts', 'src/deep/c.ts'], ['test/f.ts']]);
  for (const shard of [{ index: 3, count: 3 }, { index: -1, count: 3 }, { index: NaN, count: 1 }])
    assert.throws(() => portion(paths, shard), /shard/);
});

test('a stopped tour continues after its last whole line and refuses another world', async (t: TestContext) => {
  const directory = await mkdtemp(join(tmpdir(), 'td-tour-record-'));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'alder.jsonl');
  const first = await openRecord(file, world);
  await first.append(visit('src/a.ts'));
  await writeFile(file, await readFile(file, 'utf8') + '{"path":"src/b.t');
  const again = await openRecord(file, world);
  assert.deepEqual(again.rows.map((row: { path: string }) => row.path), ['src/a.ts']);
  await again.append(visit('src/b.ts'));
  assert.deepEqual(parse(await readFile(file, 'utf8')).rows.map((row: { path: string }) => row.path), ['src/a.ts', 'src/b.ts']);
  await assert.rejects(openRecord(file, { ...world, revision: 'def' }), /another world: revision/);
});

test('a file whose visit breaks is tried once more and never dropped', () => {
  const tour = rounds([['a', 'b'], ['c']], ['a']);
  assert.equal(tour.next(), 'b');
  tour.take('b');
  // Another player walked onto c from the street and the page broke there.
  tour.take('c');
  assert.equal(tour.next(), undefined);
  assert.equal(tour.again('c'), true);
  assert.equal(tour.next(), 'c');
  tour.take('c');
  assert.equal(tour.again('c'), false);
  assert.equal(tour.left, 0);
});

test('joined records name what was missed, moved, shared or wrong', () => {
  const header = { format: 'bramblewick.tour/1', ...world };
  const report = merge([
    { header, rows: [visit('README.md'), visit('src/a.ts'), { path: 'src/b.ts', unreachable: 'lookup' }, { path: 'test/e.ts', unreachable: 'missing' }] },
    { header, rows: [visit('src/a.ts', { place: [9, 0, 0] }), visit('src/b.ts', { problems: ['wrong sign'] }), visit('src/deep/c.ts', { place: [0, 0, 0] })] },
  ], paths);
  assert.equal(report.reached, 4);
  assert.deepEqual(report.unreachable, { missing: 1 });
  assert.equal(report.unvisited, 2);
  assert.deepEqual(report.problemExamples, { 'wrong sign': ['src/b.ts'] });
  assert.deepEqual(report.moved.map((row: { path: string }) => row.path), ['src/a.ts']);
  assert.deepEqual(report.sharedPlaces, [['README.md', 'src/deep/c.ts']]);
  assert.throws(() => merge([{ header, rows: [] }, { header: { ...header, release: 'two' }, rows: [] }]), /another world: release/);
});

test('a film visits different neighbourhoods', () => {
  const files = ['apps/web', 'apps/server', 'packages/api', 'docs/guide'].flatMap(folder =>
    ['a', 'b', 'c', 'deep/er/d'].map(name => `${folder}/${name}.${folder.startsWith('docs') ? 'md' : 'ts'}`));
  assert.deepEqual(route(files, 6), ['apps/server/deep/er/d.ts', 'apps/web/deep/er/d.ts', 'packages/api/deep/er/d.ts']);
});
