import { actorLabel, type ProjectWork } from '../model.ts';
import type { ChangeWitness } from './ChangeRoom.tsx';
import type { Resident } from './residents.ts';

/** Collects what every agent in one checkout recorded about a file. An agent elsewhere proves nothing here. */
export function changeWitness(people: readonly Resident[], discriminators: ReadonlyMap<string, string>, checkoutId: string,
  path: string, work: ProjectWork | undefined): ChangeWitness {
  const attempts = people.flatMap(({ actor }) => [...actor.files ?? [], ...actor.refusals ?? []]
    .filter(file => file.checkoutId === checkoutId && (file.path === path || file.previousPath === path))
    .map(file => ({ who: actorLabel(actor, discriminators), file })))
    .sort((a, b) => a.file.at.localeCompare(b.file.at));
  const running = people.filter(({ active }) => active.some(({ target }) =>
    target?.checkoutId === checkoutId && target.path === path)).map(({ actor }) => actorLabel(actor, discriminators));
  const testRuns = people.reduce((sum, { actor }) => sum + (actor.tools ?? [])
    .filter(tool => tool.kind === 'test' && tool.status === 'completed' && tool.checkoutId === checkoutId).length, 0);
  const here = new Set(work?.linkedHere);
  const pulls = new Map(people.flatMap(({ actor }) => actor.work ?? [])
    .flatMap(item => item.kind === 'pr' && here.has(item.id) ? [[item.id, item] as const] : []));
  return { attempts, running, testRuns, pulls: [...pulls.values()],
    ...(work?.readChecks && { readChecks: work.readChecks }), ...(work?.readEdits && { readEdits: work.readEdits }) };
}
