import { useEffect, useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import { LocalReplay } from './workspaces/agents/squad/LocalReplay.tsx';
import { SquadView } from './workspaces/agents/squad/SquadView.tsx';
import type {
  FileGate, MapQuery, PlaceResult, ProjectTravel, ProjectWork, RepositoryGraph, RepositorySurvey, Squad,
} from './workspaces/agents/squad/model.ts';

type Address = { projectId: string; checkoutId: string };
type Checkout = Address & { label: string };
type Query = <T>(method: string, input: object, signal: AbortSignal) => Promise<T>;
type Cursor = { offset: number; continuation: string } | null;
type Directory = Exclude<RepositorySurvey, { source: 'indexed' }> & {
  previous: Cursor;
  current: Cursor;
  next: Cursor;
  generation: string;
};
type Selection = Address & { path: string; head: string | null };
type Options = {
  projects: Checkout[];
  current: string;
  source?: Selection;
  query: Query;
  close: (id: string, withdrawn: boolean) => void;
  gates: Map<string, FileGate>;
};

function cursorKey({ directory, search, branches, filesOnly }: MapQuery, offset: number) {
  return JSON.stringify([directory, search ?? '', branches, filesOnly ?? false, offset]);
}

export function checkoutReaders({ projectId, checkoutId }: Address, query: Query, withdraw: () => void) {
  const cursors = new Map<string, { continuation: string; generation: string; head: string | null }>();
  async function read<T>(method: string, input: object, signal: AbortSignal): Promise<T> {
    try {
      const result = await query<Address & T>(method, { ...input, projectId, checkoutId }, signal);
      signal.throwIfAborted();
      if (result.projectId !== projectId || result.checkoutId !== checkoutId) throw new Error('denied');
      return result;
    } catch (error) {
      if (!signal.aborted && error instanceof Error && error.message === 'denied') withdraw();
      throw error;
    }
  }
  const readMap: NonNullable<ProjectWork['readMap']> = async (input, signal) => {
    const prior = cursors.get(cursorKey(input, input.offset));
    if (input.offset && !prior) throw new Error('stale');
    const { previous, current, next, generation, ...survey } = await read<Directory>('directory',
      { ...input, continuation: prior?.continuation }, signal);
    if (prior && (generation !== prior.generation || survey.head !== prior.head)) throw new Error('stale');
    for (const cursor of [previous, current, next]) {
      if (!cursor) continue;
      const key = cursorKey(input, cursor.offset);
      cursors.delete(key);
      if (cursors.size >= 256) cursors.delete(cursors.keys().next().value!);
      cursors.set(key, { continuation: cursor.continuation, generation, head: survey.head });
    }
    return survey;
  };
  const readGraph: NonNullable<ProjectWork['readGraph']> = async (input, signal) => {
    if (input.checkoutId !== checkoutId || (input.projectId && input.projectId !== projectId) ||
        input.reviewUnused) throw new Error('unavailable');
    const { paths, head, generation } = input;
    return read<RepositoryGraph>('routes', { paths, head, generation }, signal);
  };
  const readPlaces: NonNullable<ProjectWork['readPlaces']> = async (input, signal) => {
    if (input.checkoutId !== checkoutId) throw new Error('unavailable');
    return read<PlaceResult>('places', input, signal);
  };
  return { readMap, readGraph, readPlaces };
}

function CheckoutWorld({ projects, current: id, query, gates, close, source }: Options) {
  const { travel, work, model } = useMemo(() => {
    const withdraw = () => close(id, true);
    const readers = new Map(projects.map(row => [row.checkoutId, checkoutReaders(row, query, withdraw)]));
    const places = projects.map(({ label, checkoutId }) => ({
      id: checkoutId, label, group: 'Local checkouts', generation: checkoutId,
    }));
    const selected = projects.find(row => row.checkoutId === id)!;
    const travel: ProjectTravel = {
      places, currentId: id, title: selected.label, visit: key => close(key, false),
      picker: <select aria-label="Open checkout in source browser" value={id}
        onChange={event => close(event.currentTarget.value, false)}>
        {places.map(place => <option key={place.id} value={place.id}>{place.label}</option>)}
      </select>,
      walkPicker: walk => <select aria-label="Walk to checkout" value="" onChange={event => {
        const place = places.find(place => place.id === event.currentTarget.value);
        if (place) walk(place);
      }}>
        <option value="" disabled>Walk to checkout</option>
        {places.map(place => <option key={place.id} value={place.id}>
          {place.id === id ? 'Return to ' + place.label : place.label}
        </option>)}
      </select>,
      readRegion: (key, input, signal) => readers.get(key)!.readMap(input, signal),
      readRegionGraph: (key, input, signal) => readers.get(key)!.readGraph(input, signal),
      regionPlaces: key => readers.get(key)!.readPlaces,
    };
    const work: ProjectWork = {
      ...readers.get(id)!, startOnFoot: true,
      startFile: source?.checkoutId === id && source.projectId === selected.projectId ? source.path : undefined,
      returnGate: key => gates.get(key),
      rememberGate: gate => gates.set(gate.checkoutId, gate),
    };
    const model: Squad = {
      scope: JSON.stringify(['standalone', selected.projectId, id]),
      actors: [], requests: [], operations: [],
      coverage: {
        actors: 'unavailable', requests: 'unavailable', operations: 'unavailable', stale: false,
        reasons: ['The local checkout does not supply live agents or requests.'],
      },
    };
    return { travel, work, model };
  }, [projects, id, query, close, gates, source]);

  useEffect(() => {
    let active: AbortController | undefined;
    async function verify() {
      active?.abort();
      if (document.hidden) return;
      const { signal } = active = new AbortController();
      try {
        const listed = await query<Checkout[]>('projects', {}, signal);
        if (!signal.aborted && projects.some(row => !listed.some(other =>
          row.projectId === other.projectId && row.checkoutId === other.checkoutId))) close(id, true);
      } catch {
        if (!signal.aborted) close(id, true);
      }
    }
    window.addEventListener('focus', verify);
    document.addEventListener('visibilitychange', verify);
    return () => {
      active?.abort();
      window.removeEventListener('focus', verify);
      document.removeEventListener('visibilitychange', verify);
    };
  }, [id, projects, query, close]);

  return <>
    <button className="leave-world" type="button" onClick={() => close(id, false)}>Back to source</button>
    <LocalReplay enabled returnLabel="Return to checkout">
      <SquadView model={model} selectedId={null} onSelect={() => {}}
        projectTravel={travel} projectWork={work} />
    </LocalReplay>
  </>;
}

export function openWorld(dialog: HTMLDialogElement, options: Options) {
  const root = createRoot(dialog);
  function close(id: string, withdrawn: boolean) {
    root.unmount();
    dialog.close();
    options.close(id, withdrawn);
  }
  dialog.oncancel = event => {
    event.preventDefault();
    if (!dialog.querySelector('.td-squad')?.contains(document.activeElement)) close(options.current, false);
  };
  dialog.showModal();
  root.render(<CheckoutWorld {...options} close={close} />);
}
