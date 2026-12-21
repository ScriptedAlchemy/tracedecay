import { expect, it } from 'vitest';
import type { Actor, LinkedWork } from '../model.ts';
import { operatorLabels, operatorVisit } from './operatorVisit.ts';

const lead: Actor = {
  id: 'lead', threadId: 'a', name: 'Lead', link: 'root', parentId: null, provider: 'sample',
  status: 'running', startedAt: null, endedAt: null,
};
const scout: Actor = { ...lead, id: 'scout', threadId: 'b', parentId: 'lead', link: 'linked' };
const resolve = (activity: unknown, work: LinkedWork[] = [], presence?: unknown) =>
  operatorVisit({ ...lead, work }, [lead, scout], 'a', activity, presence);

it('keeps the operator on the owning thread even when inspecting a child or a missing target', () => {
  expect(resolve({ kind: 'subagent', targetThreadId: 'b' })).toEqual({
    actorId: 'lead', state: 'subagent', targetActorId: 'scout',
  });
  expect(resolve({ kind: 'subagent', targetThreadId: 'elsewhere' })).toEqual({
    actorId: 'lead', state: 'subagent',
  });
  expect(operatorVisit(scout, [lead, scout], 'a', undefined, 'focused')).toBeUndefined();
  expect(operatorVisit({ ...lead, threadId: '' }, [lead], '', undefined, 'composing')).toBeUndefined();
});

it('uses the scoped presence signal for focus and composing', () => {
  expect(resolve(undefined, [], 'focused')).toEqual({ actorId: 'lead', state: 'focused' });
  expect(resolve(undefined, [], 'composing')).toEqual({ actorId: 'lead', state: 'composing' });
  expect(resolve({ kind: 'focused' }, [], 'composing')).toEqual({ actorId: 'lead', state: 'composing' });
  expect(resolve({ kind: 'composing' }, [], 'focused')).toEqual({ actorId: 'lead', state: 'focused' });
  expect(resolve({ kind: 'file', path: 'src/active.ts' }, [], 'composing'))
    .toEqual({ actorId: 'lead', state: 'composing' });
  expect(resolve({ kind: 'file', path: 'src/active.ts' }, [], 'focused'))
    .toEqual({ actorId: 'lead', state: 'file', path: 'src/active.ts' });
  for (const kind of ['focused', 'composing']) expect(resolve({ kind })).toBeUndefined();
});

it.each(['sent', 'approved'] as const)('keeps %s feedback visible during composing', kind => {
  expect(resolve({ kind }, [], 'composing')).toEqual({ actorId: 'lead', state: kind });
});

it('only takes the operator to a unique work item linked to the current thread', () => {
  const item: LinkedWork = { kind: 'pr', id: 'one', key: '#7', title: null, scope: 'one', snapshot: null };
  const issue: LinkedWork = { kind: 'issue', id: 'ticket', key: '#7', title: null, scope: 'one' };
  const work = [item, issue];
  expect(resolve({ kind: 'issue', number: 7 }, work)?.destinationId).toBe('ticket');
  expect(resolve({ kind: 'pr', number: 7 }, work)?.destinationId).toBe('one');
  expect(resolve({ kind: 'pr', number: 7 }, [...work, { ...item, id: 'two', scope: 'two' }])?.destinationId)
    .toBeUndefined();
  for (const number of [0, -1, 7.5, '7', 8, Infinity])
    expect(resolve({ kind: 'pr', number }, work)?.destinationId).toBeUndefined();
});

it('shows only recognized activity and discards raw contents', () => {
  for (const kind of Object.keys(operatorLabels))
    expect(resolve({ kind, text: 'draft', path: '/Users/me/private', output: 'private' }))
      .toEqual(kind === 'focused' || kind === 'composing' ? undefined : { actorId: 'lead', state: kind });
  expect(resolve({ kind: 'file', path: 'src/active.ts' })?.path).toBe('src/active.ts');
  for (const path of ['../foreign', '/private', '.git/config', 'folder/../foreign'])
    expect(resolve({ kind: 'file', path })?.path).toBeUndefined();
  for (const kind of ['constructor', '__proto__', 'running', null])
    expect(resolve({ kind })).toBeUndefined();
  for (const activity of [undefined, null, 'composing', {}])
    expect(resolve(activity)).toBeUndefined();
});
