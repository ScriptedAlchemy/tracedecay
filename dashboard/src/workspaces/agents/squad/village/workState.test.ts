import { expect, it } from 'vitest';
import type { Actor, Operation, ToolObservation } from '../model.ts';
import type { Resident } from './residents.ts';
import { districtPlaces } from './coastalDistrict.ts';
import { searchSigns } from './searchSigns.ts';
import { callText, placed, searchMatches, workLines, workOf } from './workState.ts';

const checkout = { id: 'work', name: 'repo', branch: 'main' };
function person(actor: Partial<Actor> = {}, active: Operation[] = [], requests = 0): Resident {
  return { place: 0, requests, active, actor: { id: 'one', threadId: 'thread', name: 'Agent', provider: 'claudeAgent',
    parentId: null, link: 'root', status: 'running', startedAt: null, endedAt: null, checkout, ...actor } };
}
// The kinds and labels that `toolActivity` and `readThread` give to items recorded in real threads.
const op = (kind: string, label = kind, path?: string): Operation => ({ id: kind + label, actorId: 'one', kind, label, status: 'running',
  ...(path && { target: { path, checkoutId: 'work', at: '2026-12-22T00:00:00Z' } }) });

it.each([
  ['editing', person({}, [op('file_change', 'Editing files', 'src/a.ts')]), 'Editing a.ts'],
  ['editing', person({}, [op('file_change', 'Editing files')]), 'Editing'],
  ['reading', person({}, [op('file_search', 'Looking through code', 'src/a.ts')]), 'Reading a.ts'],
  ['searching', person({}, [op('file_search', 'Searching files')]), 'Searching files'],
  ['web', person({}, [op('web_search')]), 'Searching the web'],
  ['testing', person({}, [op('test')]), 'Running tests'],
  ['command', person({}, [op('command')]), 'Running a command'],
  ['messaging', person({}, [op('message')]), 'Sending a message'],
  ['thinking', person({}, [op('thinking')]), 'Thinking'],
  ['working', person({}, [op('tool_call', 'Tool call')]), 'Tool call'],
  ['working', person(), 'Working'],
  ['delegating', person({}, [op('subagent', 'Review a'), op('subagent', 'Review b')]), 'Waiting for 2 agents'],
  ['asking', person({ status: 'waiting' }, [], 1), 'Needs you'],
  ['blocked', person({ status: 'waiting' }), 'Waiting'],
  ['failed', person({ status: 'failed' }), 'Failed'],
  ['interrupted', person({ status: 'interrupted' }), 'Paused'],
  ['interrupted', person({ status: null, lastRun: { status: 'cancelled', at: '2026-12-22T00:00:00Z' } }), 'Paused'],
  ['failed', person({ status: null, lastRun: { status: 'failed', at: '2026-12-22T00:00:00Z' } }), 'Failed'],
  ['finished', person({ status: null, quiet: true, lastRun: { status: 'completed', at: '2026-12-22T00:00:00Z' } }), 'Done'],
] as const)('shows %s from its own evidence', (kind, row, line) => {
  expect(workOf(row)).toBe(kind);
  expect(workLines(row, kind)).toEqual([line]);
});

it('says nothing without evidence, and keeps a present state ahead of an older ending', () => {
  const ended = { lastRun: { status: 'failed', at: '2026-12-22T00:00:00Z' } } as const;
  for (const row of [person({ status: null }), person({ status: null, settled: true, ...ended }), person({ status: 'failed', retained: true }),
    { ...person({ status: 'failed' }), recorded: ['test'] as const }]) expect(workOf(row)).toBeUndefined();
  expect(workOf(person({ status: null, ...ended }, [op('test')]))).toBe('testing');
  expect(workOf(person({ status: 'running', ...ended }))).toBe('working');
});

it('names every overlapping call and lets a parent’s own work outrank its waiting', () => {
  const row = person({}, [op('subagent', 'Review'), op('file_change', 'Editing files', 'src/a.ts'), op('test')]);
  expect(workOf(row)).toBe('testing');
  expect(workLines(row, 'testing')).toEqual(['Editing a.ts', 'Running tests', 'Waiting for 1 agent']);
  // The calls behind a request wait with it. Only the request is news.
  expect(workLines({ ...row, requests: 2, wants: 'Wants to edit a.ts' }, 'asking')).toEqual(['Needs you', 'Wants to edit a.ts', '2 requests']);
});

const found: ToolObservation = { id: 'search', kind: 'file_search', status: 'completed', at: '2026-12-22T00:00:02Z', checkoutId: 'work',
  fileAccess: { kind: 'search', paths: ['src/a.ts', 'src/b.ts', 'src/gone.ts'] } };
const edit = { id: 'edit', kind: 'file_change', path: 'src/a.ts', status: 'completed', at: '2026-12-22T00:00:01Z', checkoutId: 'work' } as const;
const survey = { checkoutId: 'work', head: 'tip', branch: 'main', total: 3, observedAt: 1, count: 3, shallow: false, baseline: null,
  partial: false, changes: [], tips: [], largest: [], entries: ['src/a.ts', 'src/b.ts', 'src/c.ts']
    .map((path, ordinal) => ({ path, folder: false, ordinal, extension: '.ts', changed: 0, files: 1 })) };

it('marks the files of the latest search and only while no later work replaces it', () => {
  const searched = person({ tools: [found], files: [edit] });
  expect(searchMatches(searched)).toEqual(found.fileAccess!.paths);
  const sites = districtPlaces([], survey, 0);
  expect(searchSigns([searched, person({ id: 'two', tools: [found] })], sites, survey).map(({ path, actors }) => [path, actors]))
    .toEqual([['src/a.ts', ['one', 'two']], ['src/b.ts', ['one', 'two']]]);
  for (const row of [
    person({ tools: [found, { ...found, id: 'later', kind: 'test', at: '2026-12-22T00:00:03Z', fileAccess: undefined! }] }),
    person({ tools: [found], files: [{ ...edit, at: '2026-12-22T00:00:03Z' }] }),
    person({ tools: [{ ...found, status: 'failed' }] }), person({ tools: [{ ...found, checkoutId: 'other' }] }),
    person({ tools: [{ ...found, fileAccess: { kind: 'search', paths: ['src/a.ts'] } }] }),
    person({ tools: [found], retained: true }), person({ tools: [found], historyIncomplete: true }), person({ tools: [found] }, [op('file_change', 'Editing files', 'src/b.ts')]),
  ]) expect(searchMatches(row)).toBeUndefined();
  expect(searchSigns([person({ tools: [found], checkout: { ...checkout, branch: 'other' } })], sites, survey)).toEqual([]);
  expect(searchSigns([searched], sites, undefined)).toEqual([]);
  // A search that matches a whole street does not fill it with posts.
  const paths = Array.from({ length: 30 }, (_, i) => `src/m${i}.ts`), entries = paths.map((path, ordinal) => ({ ...survey.entries[0]!, path, ordinal }));
  const wide = person({ tools: [{ ...found, fileAccess: { kind: 'search', paths } }] }), many = { ...survey, total: 30, count: 30, entries };
  const doors = districtPlaces([], many, 0);
  expect(doors.length).toBeGreaterThan(24);
  expect(searchSigns([wide], doors, many)).toHaveLength(24);
});

it('says on a card which file an unfinished edit is for, and that it is not finished', () => {
  const edit = (path?: string, more?: number) => callText({ id: 'edit', actorId: 'one', kind: 'file_change', label: 'Editing files', status: 'running',
    ...(path && { target: { path, checkoutId: null, at: '2026-12-14T00:00:01Z', ...(more && { more }) } }) });
  expect(edit('src/readPages.ts')).toBe('Editing src/readPages.ts · not finished');
  expect(edit('src/readPages.ts', 2)).toBe('Editing src/readPages.ts and 2 more · not finished');
  expect(edit()).toBe('Editing files · not finished');
});

it('calls work placed only at the one file of a checkout that is proven', () => {
  const target = { path: 'src/a.ts', checkoutId: 'work', at: '2026-12-14T00:00:01Z' };
  const at = (change: object) => placed(person({}, [{ ...op('file_change'), target: { ...target, ...change } }]), 'editing');
  expect(at({})).toBe(true);
  expect(at({ checkoutId: null })).toBe(false);
  expect(at({ more: 1 })).toBe(false);
});
