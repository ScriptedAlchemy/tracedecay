import type { RepositorySurvey } from '../model.ts';
import type { Resident } from './residents.ts';

/** What a project's gate reports. An absent field was not read, which differs from zero. */
export type TownFacts = {
  readonly branch?: string;
  readonly coverage?: string;
  readonly agents?: number;
  readonly requests?: number;
  /** More may exist than the count says. */
  readonly moreAgents?: boolean;
  readonly moreRequests?: boolean;
};

export type TownRoster = {
  readonly people: readonly Pick<Resident, 'actor'>[];
  /** Every pending request, with or without a known agent. Absent when requests cannot be read. */
  readonly requests?: number | undefined;
  readonly partial?: boolean;
  readonly partialRequests?: boolean;
};

/** `roster` is undefined until a live one has been read. Retained agents have left the project. */
export function townFacts(survey: Pick<RepositorySurvey, 'branch' | 'head' | 'partial'> | undefined,
  roster?: TownRoster): TownFacts | undefined {
  if (!survey && !roster) return;
  const agents = roster?.people.filter(({ actor }) => !actor.retained).length;
  const requests = roster?.requests;
  // A cut-short reading that found nothing says nothing about the rest.
  return {
    ...(survey && { branch: survey.branch || (survey.head ? 'Detached' : 'No Git branch'),
      coverage: survey.partial ? 'Partly surveyed' : 'Surveyed' }),
    ...(agents !== undefined && (agents || !roster!.partial) &&
      { agents, ...(roster!.partial && { moreAgents: true }) }),
    ...(requests !== undefined && (requests || !roster!.partialRequests) &&
      { requests, ...(roster!.partialRequests && { moreRequests: true }) }),
  };
}
