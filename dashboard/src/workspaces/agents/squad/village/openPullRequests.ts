import { useEffect, useRef, type RefObject } from 'react';
import type { OpenPullRequests, ProjectWork, PullRequest } from '../model.ts';
import { useScopedState } from '../scopedState.ts';

export interface HarborList {
  readonly pullRequests: readonly PullRequest[];
  /** `failed` keeps the last list. Only `complete` proves that a missing pull request is no longer open. */
  readonly state: 'unread' | 'complete' | 'incomplete' | 'failed' | 'unsupported';
}
const unread: HarborList = { pullRequests: [], state: 'unread' };
// The host caches its list, so this rarely reaches the code host.
const interval = 5 * 60_000, retryInterval = 60_000;

export function nextHarborList(before: HarborList, page: OpenPullRequests | undefined): HarborList {
  if (!page) return { ...before, state: 'failed' };
  if (page.state === 'unsupported') return { pullRequests: [], state: 'unsupported' };
  if (!page.incomplete) return { pullRequests: page.pullRequests, state: 'complete' };
  const listed = new Set(page.pullRequests.map(item => item.id));
  return { pullRequests: [...page.pullRequests, ...before.pullRequests.filter(item => !listed.has(item.id))], state: 'incomplete' };
}

export function useOpenPullRequests(read: ProjectWork['readPullRequests'], scope: string, town?: RefObject<HTMLElement | null>) {
  const [list, save] = useScopedState(scope, () => unread);
  const latest = useRef(read);
  useEffect(() => { latest.current = read; });
  const available = !!read;
  useEffect(() => {
    if (!available) {
      save(unread);
      return;
    }
    const doc = town?.current?.ownerDocument ?? document;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let due = 0, busy = false;
    async function refresh() {
      clearTimeout(timer);
      if (busy || signal.aborted || doc.hidden || !latest.current) return;
      const wait = due - Date.now();
      if (wait > 0) {
        timer = setTimeout(refresh, wait);
        return;
      }
      busy = true;
      const page = await latest.current(signal).catch(() => undefined);
      busy = false;
      if (signal.aborted) return;
      save(before => nextHarborList(before, page));
      if (page?.state === 'unsupported') return;
      due = Date.now() + (page ? interval : retryInterval);
      void refresh();
    }
    const resume = () => void refresh();
    doc.addEventListener('visibilitychange', resume);
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
      doc.removeEventListener('visibilitychange', resume);
    };
  }, [available, scope, town]);
  return list;
}

export function harborNotice({ state, pullRequests }: HarborList) {
  if (state === 'failed') return pullRequests.length
    ? 'Open pull requests could not be read again. Showing the last list.' : 'Open pull requests could not be read.';
  return state === 'incomplete' ? 'Some open pull requests could not be listed.' : undefined;
}
