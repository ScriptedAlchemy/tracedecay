import { expect, it } from 'vitest';
import type { Resident } from './residents.ts';
import { agentChoice, chosenAgent, walkToGroups } from './walkTo.ts';

const person = (id: string, name: string, requests: number, status: string | null) =>
  ({ name, row: { actor: { id, status }, requests, active: [] } as unknown as Resident });
const file = (path: string) => ({ key: JSON.stringify(['path', 'checkout', path]), label: path.split('/').at(-1)!, entry: { path } });
const people = [person('b', 'Builder', 0, 'running'), person('r', 'Reviewer', 2, 'waiting'), person('q', 'Quiet', 0, 'completed'),
  person('a', 'Auditor', 1, 'running')];
const places = [file('src/zeta.ts'), file('README.md'), file('src/alpha10.ts'), file('src/alpha9.ts'), file('app/index.ts'),
  { key: 'harbor', label: 'Harbor' }];
const name = (place: { label: string }) => place.label;

it('lists the agents that need someone, then those at work, then doors by folder', () => {
  expect(walkToGroups(people, places, name).map(group => [group.label, group.options.map(option => option.label)])).toEqual([
    ['Needs you', ['Auditor', 'Reviewer']],
    ['Working', ['Builder']],
    ['Village', ['Harbor']],
    ['Project folder', ['README.md']],
    ['app', ['index.ts']],
    ['src', ['alpha9.ts', 'alpha10.ts', 'zeta.ts']],
  ]);
});

it('filters every group and drops the empty ones', () => {
  expect(walkToGroups(people, places, name, ' ALPHA ').map(group => [group.label, group.options.map(option => option.label)]))
    .toEqual([['src', ['alpha9.ts', 'alpha10.ts']]]);
  expect(walkToGroups(people, places, name, 'rev')).toEqual([{ label: 'Needs you', options: [{ value: agentChoice('r'), label: 'Reviewer' }] }]);
  expect(walkToGroups(people, places, name, 'nothing here')).toEqual([]);
});

it('tells an agent from a door, whatever the door is called', () => {
  expect(chosenAgent(agentChoice('thread:1'))).toBe('thread:1');
  for (const key of ['harbor', JSON.stringify(['path', 'checkout', 'agent']), JSON.stringify(['agent']), '["agent",1]', ''])
    expect(chosenAgent(key)).toBeUndefined();
});
