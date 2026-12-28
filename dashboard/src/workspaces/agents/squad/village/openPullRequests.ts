import type { RefObject } from 'react';
import type { OpenPullRequests, ProjectWork, PullRequest } from '../model.ts';
import { useHostList, type ListReading } from './hostList.ts';

export interface HarborList {
  readonly pullRequests: readonly PullRequest[];
  /** `failed` keeps the last list. Only `complete` proves that a missing pull request is no longer open. */
  readonly state: 'unread' | 'complete' | 'incomplete' | 'failed' | 'unsupported';
}
const unread: HarborList = { pullRequests: [], state: 'unread' };

export function nextHarborList(before: HarborList, page: OpenPullRequests | undefined): HarborList {
  if (!page) return { ...before, state: 'failed' };
  if (page.state === 'unsupported') return { pullRequests: [], state: 'unsupported' };
  if (!page.incomplete) return { pullRequests: page.pullRequests, state: 'complete' };
  const listed = new Set(page.pullRequests.map(item => item.id));
  return { pullRequests: [...page.pullRequests, ...before.pullRequests.filter(item => !listed.has(item.id))], state: 'incomplete' };
}

const reading: ListReading<OpenPullRequests, HarborList> = {
  // The host caches its list, so this rarely reaches the code host.
  unread, next: nextHarborList, interval: 5 * 60_000, retryInterval: 60_000, retry: page => !page,
};
export const useOpenPullRequests = (read: ProjectWork['readPullRequests'], scope: string, town?: RefObject<HTMLElement | null>) =>
  useHostList(read, scope, reading, town);

export function harborNotice({ state, pullRequests }: HarborList) {
  if (state === 'failed') return pullRequests.length
    ? 'Open pull requests could not be read again. Showing the last list.' : 'Open pull requests could not be read.';
  return state === 'incomplete' ? 'Some open pull requests could not be listed.' : undefined;
}
