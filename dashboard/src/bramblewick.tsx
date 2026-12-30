import type { LandClaim } from './workspaces/agents/squad/village/landClaims.ts';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LocalReplay } from './workspaces/agents/squad/LocalReplay.tsx';
import { SquadView } from './workspaces/agents/squad/SquadView.tsx';
import { fileAddress } from './workspaces/agents/squad/village/coastalDistrict.ts';
import { locateStreet } from './workspaces/agents/squad/village/threadTravel.ts';
import type {
  FileGate, MapQuery, PlaceResult, ProjectTravel, ProjectWork, RepositoryGraph, RepositorySurvey, Squad, TravelPlace,
} from './workspaces/agents/squad/model.ts';

type Address = { projectId: string; checkoutId: string };
type Checkout = Address & { label: string; within?: string; path?: string };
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
  async function readPage(input: MapQuery, signal: AbortSignal) {
    const prior = cursors.get(cursorKey(input, input.offset));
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
    return { survey, next };
  }
  const readMap: NonNullable<ProjectWork['readMap']> = async (input, signal) => {
    const held = !!cursors.get(cursorKey(input, input.offset));
    if (input.offset && !held) throw new Error('stale');
    try {
      return (await readPage(input, signal)).survey;
    } catch (error) {
      if (!input.offset || !(error instanceof Error) || error.message !== 'stale') throw error;
    }
    // The checkout changed after this page's cursor was issued, and a cursor only pages within its own
    // generation. The saved one can never succeed, so a retry would fail the same way. Page forward from
    // the first page, which needs none, to the same address.
    let at = 0;
    let { survey, next } = await readPage({ ...input, offset: 0 }, signal);
    while (next && at < input.offset && next.offset > at) {
      at = next.offset;
      ({ survey, next } = await readPage({ ...input, offset: at }, signal));
    }
    if (at !== input.offset) throw new Error('stale');
    return survey;
  };
  const readGraph: NonNullable<ProjectWork['readGraph']> = async (input, signal) => {
    if (input.checkoutId !== checkoutId || (input.projectId !== undefined && input.projectId !== projectId))
      throw new Error('unavailable');
    const { paths, head, generation, reviewUnused } = input;
    return read<RepositoryGraph>('routes', { paths, head, generation, ...(reviewUnused === true && { reviewUnused }) }, signal);
  };
  const readPlaces: NonNullable<ProjectWork['readPlaces']> = async (input, signal) => {
    if (input.checkoutId !== checkoutId) throw new Error('unavailable');
    try {
      return await read<PlaceResult>('places', input, signal);
    } catch (error) {
      if (error instanceof Error && error.message === 'deadline-exceeded') return { state: 'unavailable', cause: 'timeout' };
      throw error;
    }
  };
  const readLand = async (input: { readonly more?: boolean }, signal: AbortSignal) => {
    const { gate, land, settled } = await read<LandClaim>('land', input, signal);
    return { gate, land, settled };
  };
  return { readMap, readGraph, readPlaces, readLand };
}

type DestinationPicker = NonNullable<ProjectTravel['walkPicker']>;

export function WalkPicker({ current, places, query, gates, home, location, walk, read, withdraw }: {
  current: Address;
  places: TravelPlace[];
  query: Query;
  gates: Map<string, FileGate>;
  home: RepositorySurvey | undefined;
  location: Parameters<DestinationPicker>[2];
  walk: Parameters<DestinationPicker>[0];
  read: NonNullable<ProjectWork['readMap']>;
  withdraw: () => void;
}) {
  const pending = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => () => pending.current?.abort(), [location, current, read, query, gates]);
  async function choose(id: string) {
    pending.current?.abort();
    const place = places.find(row => row.id === id);
    if (!place) return;
    if (id !== current.checkoutId) return walk(place);
    const { signal } = pending.current = new AbortController();
    const gate = gates.get(id);
    let destination: Parameters<typeof walk>[1];
    try {
      const projects = await query<Address[]>('projects', {}, signal);
      signal.throwIfAborted();
      if (!projects.some(row => row.projectId === current.projectId && row.checkoutId === id)) throw new Error('denied');
      const root = !home || !gate ? await read({ directory: '', branches: false, offset: 0 }, signal) : undefined;
      signal.throwIfAborted();
      const origin = home ?? root;
      if (!origin || origin.source || origin.checkoutId !== id ||
          (root && (root.checkoutId !== id || root.head !== origin.head || root.branch !== origin.branch))) throw new Error('stale');
      if (gate) {
        const path = fileAddress(id, gate.path);
        const index = origin.entries.findIndex(entry => entry.path === gate.path && !entry.folder);
        const previous = origin.entries[index];
        const pageOffset = home ? location.offset : 0;
        const saved = gate.street ?? (previous && {
          ordinal: pageOffset + index, parcel: previous.parcel, directoryRevision: origin.directoryRevision,
        });
        if (gate.checkoutId !== id || gate.head !== origin.head || gate.branch !== origin.branch ||
            (previous?.ordinal !== undefined && previous.ordinal !== pageOffset + index) ||
            gate.route.path !== path || gate.pose.path !== path) throw new Error('stale');
        const street = await locateStreet(gate.path, origin, read, signal);
        const entry = street?.page.entries.find(row => row.path === gate.path);
        if (!street || street.page.source || !entry || (saved && (entry.ordinal !== saved.ordinal ||
            entry.parcel !== saved.parcel || street.page.directoryRevision !== saved.directoryRevision))) throw new Error('stale');
        if (saved) destination = { ...street, gate };
      }
    } catch {
      if (!signal.aborted) {
        gates.delete(id);
        withdraw();
      }
      return;
    } finally {
      if (pending.current?.signal === signal) pending.current = undefined;
    }
    if (!signal.aborted && gates.get(id) === gate) walk(place, destination);
  }
  return <select aria-label="Walk to checkout" value="" onChange={event => void choose(event.currentTarget.value)}>
    <option value="" disabled>Walk to checkout</option>
    {places.map(place => <option key={place.id} value={place.id}>
      {place.id === current.checkoutId ? 'Return to ' + place.label : place.label}
    </option>)}
  </select>;
}

function CheckoutWorld({ projects: opened, current: id, query, gates, close, source }: Options) {
  // Repositories come and go inside a folder while its streets stay open.
  const [projects, setProjects] = useState(opened);
  const { travel, work, model } = useMemo(() => {
    const withdraw = () => close(id, true);
    const readers = new Map(projects.map(row => [row.checkoutId, checkoutReaders(row, query, withdraw)]));
    const places = projects.map(({ label, checkoutId, within, path }): TravelPlace => ({
      id: checkoutId, label, group: 'Local checkouts', generation: checkoutId,
      ...(within && { within, project: rootOf(projects, within) }), ...(path !== undefined && { path }),
    }));
    const selected = projects.find(row => row.checkoutId === id)!;
    const travel: ProjectTravel = {
      places, currentId: id, title: selected.label, visit: key => close(key, false),
      picker: <select aria-label="Open checkout in source browser" value={id}
        onChange={event => close(event.currentTarget.value, false)}>
        {places.map(place => <option key={place.id} value={place.id}>{place.label}</option>)}
      </select>,
      walkPicker: (walk, home, location) => <WalkPicker current={selected} places={places} query={query} gates={gates}
        home={home} location={location} walk={walk} read={readers.get(id)!.readMap} withdraw={withdraw} />,
      readRegion: (key, input, signal) => readers.get(key)!.readMap(input, signal),
      readRegionGraph: (key, input, signal) => readers.get(key)!.readGraph(input, signal),
      readLand: (key, input, signal) => readers.get(key)!.readLand(input, signal),
      regionPlaces: key => readers.get(key)!.readPlaces,
    };
    const { readMap, readGraph, readPlaces } = readers.get(id)!;
    const work: ProjectWork = {
      readMap, readGraph, readPlaces, startOnFoot: true,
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
        if (signal.aborted) return;
        const kept = (row: Checkout) => listed.some(other => row.projectId === other.projectId && row.checkoutId === other.checkoutId);
        // Losing a grant ends the visit. Losing a repository inside a folder takes only its own streets away.
        if (projects.some(row => (!row.within || row.checkoutId === id) && !kept(row))) return close(id, true);
        const members = (rows: Checkout[]) => JSON.stringify(rows.filter(row => row.within).map(row => row.checkoutId).sort());
        if (members(projects) !== members(listed)) setProjects(listed);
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

/** The granted checkout or folder that a member belongs to. */
function rootOf(projects: readonly Checkout[], id: string): string {
  const within = projects.find(row => row.checkoutId === id)?.within;
  return within ? rootOf(projects, within) : id;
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
