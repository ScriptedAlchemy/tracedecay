import { useEffect, useRef, type RefObject } from 'react';
import { useScopedState } from '../scopedState.ts';

type Page = { readonly state: string };
export interface ListReading<P extends Page, L> {
  readonly unread: L;
  /** The list after an answer. Without one the read failed. */
  readonly next: (before: L, page: P | undefined) => L;
  readonly interval: number;
  /** The wait after an answer that needs another read. It doubles up to `interval`. */
  readonly retryInterval: number;
  readonly retry: (page: P | undefined) => boolean;
}

/** Keeps a list that the host reads slowly or in part. It never holds up the map, and a new scope starts unread. */
export function useHostList<P extends Page, L>(read: ((signal: AbortSignal) => Promise<P>) | undefined, scope: string,
  reading: ListReading<P, L>, town?: RefObject<HTMLElement | null>) {
  const [list, save] = useScopedState(scope, () => reading.unread);
  const latest = useRef(read);
  useEffect(() => { latest.current = read; });
  const available = !!read;
  useEffect(() => {
    const { unread, next, interval, retryInterval, retry } = reading;
    if (!available) {
      save(() => unread);
      return;
    }
    const doc = town?.current?.ownerDocument ?? document;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let due = 0, busy = false, wait = retryInterval;
    async function refresh() {
      clearTimeout(timer);
      if (busy || signal.aborted || doc.hidden || !latest.current) return;
      const early = due - Date.now();
      if (early > 0) {
        timer = setTimeout(refresh, early);
        return;
      }
      busy = true;
      const page = await latest.current(signal).catch(() => undefined);
      busy = false;
      if (signal.aborted) return;
      save(before => next(before, page));
      if (page?.state === 'unsupported') return;
      const again = retry(page);
      due = Date.now() + (again ? wait : interval);
      wait = again ? Math.min(interval, wait * 2) : retryInterval;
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
  }, [available, scope, town, reading]);
  return list;
}
