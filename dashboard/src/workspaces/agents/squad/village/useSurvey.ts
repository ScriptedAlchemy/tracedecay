import { useEffect, useMemo, useRef, useState } from 'react';
import type { Checkout, MapQuery, ProjectWork, RepositoryEntry, RepositorySurvey } from '../model.ts';

export interface Plot {
  key: string;
  label: string;
  entry?: RepositoryEntry;
}

const root: MapQuery = { directory: '', offset: 0, branches: false };
type SurveyReader = { read: NonNullable<ProjectWork['readMap']> };
type SurveyResult = { reader: SurveyReader; value: RepositorySurvey };
export function useSurvey(read: ProjectWork['readMap'], files: string, checkout?: Checkout, actorId?: string,
  /** The walk goes on from another surface, and its streets wait for the first answer. */
  resumed = false) {
  const reader = useMemo<SurveyReader | undefined>(() => read ? { read } : undefined,
    [read, actorId, checkout?.id, checkout?.branch, checkout?.digest]);
  const [query, go] = useState(root);
  const eager = useRef(resumed);
  const adopted = useRef<MapQuery | null>(null);
  const cancel = useRef<() => void>(undefined);
  const [revision, refresh] = useState(0);
  const [data, save] = useState<SurveyResult & { query: MapQuery }>();
  const [rootData, saveRoot] = useState<SurveyResult>();
  const [project, saveProject] = useState<{ reader: SurveyReader; id: string; branch: string | null }>();
  const [status, setStatus] = useState<{ reader: SurveyReader; query: MapQuery; state: 'busy' | 'error' }>();
  function accept(reader: SurveyReader, next: MapQuery, value: RepositorySurvey) {
    setStatus(undefined);
    eager.current = false;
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
    setStatus(undefined);
    if (!reader) return;
    const activeReader = reader;
    let active: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout>;
    function schedule(delay: number) {
      clearTimeout(timer);
      if (document.hidden) return;
      timer = setTimeout(async () => {
        active?.abort();
        const controller = (active = new AbortController());
        setStatus({ reader: activeReader, query, state: 'busy' });
        try {
          const value = await activeReader.read(query, controller.signal);
          if (!controller.signal.aborted) accept(activeReader, query, value);
        } catch {
          if (!controller.signal.aborted) {
            eager.current = false;
            save(undefined);
            saveRoot(undefined);
            setStatus({ reader: activeReader, query, state: 'error' });
          }
        } finally {
          if (!controller.signal.aborted) schedule(120000);
        }
      }, delay);
    }
    const show = () => schedule(0);
    document.addEventListener('visibilitychange', show);
    schedule(adopted.current === query ? 120000 : eager.current ? 0 : 300);
    adopted.current = null;
    cancel.current = () => {
      active?.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', show);
      cancel.current = undefined;
    };
    return cancel.current;
  }, [reader, query, revision, files]);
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
