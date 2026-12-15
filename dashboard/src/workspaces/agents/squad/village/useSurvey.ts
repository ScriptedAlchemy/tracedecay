import { useEffect, useRef, useState } from 'react';
import type { MapQuery, ProjectWork, RepositoryEntry, RepositorySurvey } from '../model.ts';

export interface Plot {
  key: string;
  label: string;
  entry?: RepositoryEntry;
}

const root: MapQuery = { directory: '', offset: 0, branches: false };
type MapRead = NonNullable<ProjectWork['readMap']>;
type SurveyResult = { read: MapRead; value: RepositorySurvey };
export function useSurvey(read: ProjectWork['readMap'], stale: boolean, files: string) {
  const [query, go] = useState(root);
  const adopted = useRef<MapQuery | null>(null);
  const cancel = useRef<() => void>(undefined);
  const [revision, refresh] = useState(0);
  const [data, save] = useState<SurveyResult & { query: MapQuery }>();
  const [rootData, saveRoot] = useState<SurveyResult>();
  const [project, saveProject] = useState<{ read: MapRead; id: string; branch: string | null }>();
  const [status, setStatus] = useState<{ read: MapRead; query: MapQuery; state: 'busy' | 'error' }>();
  function accept(reader: MapRead, next: MapQuery, value: RepositorySurvey) {
    setStatus(undefined);
    save({ read: reader, query: next, value });
    if (!next.branches && !next.search) {
      saveRoot({ read: reader, value });
      if (!next.directory && !next.offset && !next.filesOnly)
        saveProject({ read: reader, id: value.checkoutId, branch: value.branch });
    }
  }
  useEffect(() => {
    // Switching back before the next read starts must not revive an old checkout.
    save(undefined);
    saveRoot(undefined);
    saveProject(undefined);
  }, [read, stale]);
  useEffect(() => {
    setStatus(undefined);
    if (!read || stale) return;
    const reader = read;
    let active: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout>;
    function schedule(delay: number) {
      clearTimeout(timer);
      if (document.hidden) return;
      timer = setTimeout(async () => {
        active?.abort();
        const controller = (active = new AbortController());
        setStatus({ read: reader, query, state: 'busy' });
        try {
          const value = await reader(query, controller.signal);
          if (!controller.signal.aborted) accept(reader, query, value);
        } catch {
          if (!controller.signal.aborted) {
            save(undefined);
            saveRoot(undefined);
            setStatus({ read: reader, query, state: 'error' });
          }
        } finally {
          if (!controller.signal.aborted) schedule(120000);
        }
      }, delay);
    }
    const show = () => schedule(0);
    document.addEventListener('visibilitychange', show);
    schedule(adopted.current === query ? 120000 : 300);
    adopted.current = null;
    cancel.current = () => {
      active?.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', show);
      cancel.current = undefined;
    };
    return cancel.current;
  }, [read, stale, query, revision, files]);
  const current = !stale && status?.read === read && status?.query === query ? status.state : undefined;
  return {
    query,
    go,
    nearby: read && !stale ? {
      read,
      adopt(next: MapQuery, value: RepositorySurvey) {
        // A refresh can settle in the same batch, before the query effect cleans up.
        cancel.current?.();
        adopted.current = next;
        accept(read, next, value);
        if (next === query) refresh((r) => r + 1);
        else go(next);
      },
    } : undefined,
    rootData: !stale && rootData?.read === read ? rootData?.value : undefined,
    projectCheckout: !stale && project?.read === read ? project : undefined,
    reset: () => go(root),
    refresh: () => refresh((r) => r + 1),
    busy: current === 'busy',
    error: current === 'error',
    value: !stale && data?.read === read && data?.query === query ? data.value : undefined,
  };
}
