import { useEffect, useMemo, useRef, useState } from 'react';
import { SupersededReadError, type Checkout, type MapQuery, type ProjectWork, type RepositoryEntry, type RepositorySurvey } from '../model.ts';
import type { Gateway } from './quarter.ts';

export interface Plot {
  key: string;
  label: string;
  entry?: RepositoryEntry;
  /** Set on a folder's gate. */
  gateway?: Gateway;
}

const settleDelay = 300;
const root: MapQuery = { directory: '', offset: 0, branches: false };
type SurveyReader = { read: NonNullable<ProjectWork['readMap']> };
type SurveyResult = { reader: SurveyReader; value: RepositorySurvey };
export function useSurvey(read: ProjectWork['readMap'], files: string, checkout?: Checkout, actorId?: string) {
  // How many file events had been seen when each page was asked for, and when the page on show was.
  const events = useRef(0);
  const [askedAt] = useState(() => new WeakMap<RepositorySurvey, number>());
  const answered = useRef(0);
  const reader = useMemo<SurveyReader | undefined>(() => read ? {
    async read(query, signal) {
      const at = events.current;
      const value = await read(query, signal);
      askedAt.set(value, at);
      return value;
    },
  } : undefined,
    [read, actorId, checkout?.id, checkout?.branch, checkout?.digest]);
  const [query, go] = useState(root);
  const adopted = useRef<MapQuery | null>(null);
  const moved = useRef<{ reader: SurveyReader | undefined; at: number }>(undefined);
  const cancel = useRef<() => void>(undefined);
  const touch = useRef<() => void>(undefined);
  const [revision, refresh] = useState(0);
  const [data, save] = useState<SurveyResult & { query: MapQuery }>();
  const [rootData, saveRoot] = useState<SurveyResult>();
  const [project, saveProject] = useState<{ reader: SurveyReader; id: string; branch: string | null }>();
  const [status, setStatus] = useState<{ reader: SurveyReader; query: MapQuery; state: 'busy' | 'error' }>();
  function accept(reader: SurveyReader, next: MapQuery, value: RepositorySurvey) {
    answered.current = askedAt.get(value) ?? -1;
    // A page from before the latest file event is shown, but another read of it is already due.
    setStatus(answered.current === events.current ? undefined : { reader, query: next, state: 'busy' });
    save({ reader, query: next, value });
    if (!next.branches && !next.search) {
      saveRoot({ reader, value });
      if (!next.directory && !next.offset && !next.filesOnly)
        saveProject({ reader, id: value.checkoutId, branch: value.branch });
    }
  }
  useEffect(() => {
    // Re-establish root authority before reading paths from a new checkout.
    go(root);
    save(undefined);
    saveRoot(undefined);
    saveProject(undefined);
  }, [reader]);
  useEffect(() => {
    // An adopted page can be older than the latest file event. It is read again soon, not in two minutes.
    const adoption = adopted.current === query, current = adoption && answered.current === events.current;
    adopted.current = null;
    // Read a single step at once and settle after quick ones. A new checkout settles first, because it returns to the root.
    const last = moved.current, now = performance.now();
    moved.current = { reader, at: now };
    const step = !adoption && !!last && last.reader === reader && now - last.at >= settleDelay;
    setStatus(adoption && !current && reader ? { reader, query, state: 'busy' } : undefined);
    if (!reader) return;
    const activeReader = reader;
    let active: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout>;
    let reading = false, soon = false;
    function schedule(delay: number) {
      clearTimeout(timer);
      soon = delay <= settleDelay;
      if (document.hidden) return;
      timer = setTimeout(async () => {
        active?.abort();
        const controller = (active = new AbortController());
        const at = events.current;
        reading = true;
        soon = false;
        setStatus({ reader: activeReader, query, state: 'busy' });
        try {
          const value = await activeReader.read(query, controller.signal);
          if (!controller.signal.aborted) accept(activeReader, query, value);
        } catch (error) {
          if (controller.signal.aborted) return;
          answered.current = error instanceof SupersededReadError ? -1 : at;
          if (answered.current >= 0) {
            save(undefined);
            saveRoot(undefined);
            setStatus({ reader: activeReader, query, state: 'error' });
          }
        } finally {
          if (!controller.signal.aborted) {
            reading = false;
            schedule(answered.current === events.current ? 120000 : settleDelay);
          }
        }
      }, delay);
    }
    const show = () => schedule(0);
    document.addEventListener('visibilitychange', show);
    schedule(current ? 120000 : step ? 0 : settleDelay);
    // A busy project changes files faster than a large survey is read. Finish the read under way, then read again.
    touch.current = () => { if (!reading && !soon) schedule(settleDelay); };
    cancel.current = () => {
      active?.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', show);
      cancel.current = undefined;
      touch.current = undefined;
    };
    return cancel.current;
  }, [reader, query, revision]);
  useEffect(() => {
    events.current++;
    touch.current?.();
  }, [files]);
  const current = status?.reader === reader && status?.query === query ? status.state : undefined;
  return {
    query,
    go,
    nearby: reader ? {
      reader,
      adopt(next: MapQuery, value: RepositorySurvey) {
        // A refresh can settle in the same batch, before the query effect cleans up.
        cancel.current?.();
        adopted.current = next;
        accept(reader, next, value);
        if (next === query) refresh((r) => r + 1);
        else go(next);
      },
    } : undefined,
    rootData: rootData?.reader === reader ? rootData?.value : undefined,
    projectCheckout: project?.reader === reader ? project : undefined,
    refresh: () => refresh((r) => r + 1),
    busy: current === 'busy',
    error: current === 'error',
    value: data?.reader === reader && data?.query === query ? data.value : undefined,
  };
}
