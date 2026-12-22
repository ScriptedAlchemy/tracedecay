import type { RepositorySurvey } from '../model.ts';
import type { Resident } from './residents.ts';

/** What a project's gate reports. An absent field was not read, which differs from zero. */
export type TownFacts = {
  readonly branch?: string;
  readonly coverage?: string;
  readonly agents?: number;
  readonly requests?: number;
};

/** `people` is undefined until a live roster has been read. Retained agents have left the project. */
export function townFacts(survey: Pick<RepositorySurvey, 'branch' | 'partial' | 'total'> | undefined,
  people: readonly Pick<Resident, 'actor' | 'requests'>[] | undefined, unattributed = 0): TownFacts | undefined {
  if (!survey && !people) return;
  const here = people?.filter(({ actor }) => !actor.retained);
  return {
    ...(survey && { branch: survey.branch || 'Detached', coverage: survey.partial ? 'Partly surveyed' : 'Surveyed' }),
    ...(here && { agents: here.length, requests: here.reduce((sum, row) => sum + row.requests, unattributed) }),
  };
}
