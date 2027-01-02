import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { ChangedPlaceError, directoryFor, readPlace, readProgram, type Definition, type InteriorView, type SourceFile } from './program.ts';
import type { Journey, RoomAddress } from './threadTravel.ts';
import type { pickWorkshop } from './functionRoom.ts';
import { rerun } from './operationLabel.ts';
import type { Loading } from './interiors.ts';
import type { ChangedDeclaration, FileObservation, PlaceHit, PlaceResult, PlaceSourceSpan, ProjectWork, Reached } from '../model.ts';
import { indexRecording } from './recording.ts';
import { pause } from './useThreadTravel.ts';
import { bays, FileFront, FileAddress, RoomFloors, type PickDeclaration } from './FileFront.tsx';
import { ChangeRoom, type ChangeView, type ChangeWitness } from './ChangeRoom.tsx';
import type { ChangeBoard } from './changeBoard.ts';
import './Symbols.css';

// A busy checkout can run out of time on one read and answer the next.
const rereadDelay = 400;
const unchecked = 'This source could not be checked. Try again, or reopen the file.';
const timedOut = (result: PlaceResult) => result.state === 'unavailable' && result.cause === 'timeout';

type Address = { id: string; block: number; operation: number; frame?: number; distance?: number;
  /** The change this room was entered from. Back opens it again. */
  change?: ChangeView | undefined };
// A trip carries addresses only. The source is fetched from the occupied
// gate and checked again, even on a return journey to the same checkout.
type Workbench = RoomAddress & {
  analyzer: string;
  configuration: string;
  block?: string;
  operation?: string;
  distance?: number;
  /** The change that was open here. A return opens it again. */
  change?: ChangeView;
};
export type SymbolTrip = (Workbench | (PlaceHit & Pick<RoomAddress, 'checkoutId' | 'head'>)) & {
  back: Workbench[];
};
type Props = {
  arrival?: SymbolTrip | undefined;
  arrived?: (() => void) | undefined;
  travel?: ((trip: SymbolTrip) => void) | undefined;
  journey?: Journey | undefined;
  resume?: RoomAddress | undefined;
  path?: string | undefined;
  workspace?: boolean;
  allowLocalIndex?: boolean;
  revision?: string | null | undefined;
  show: (room?: InteriorView, status?: (value: Loading) => void) => void;
  pickStation?: (x: number, y: number) => ReturnType<typeof pickWorkshop>;
  pickDefinition?: PickDeclaration;
  inspect?: ProjectWork['inspectPath'];
  checkoutId?: string | undefined;
  observations?: readonly FileObservation[] | undefined;
  witness?: ((path: string) => ChangeWitness) | undefined;
  readPlaces?: ProjectWork['readPlaces'];
};

function qualifiedName(file: SourceFile, definition: Definition) {
  return [file.path, definition.owner, definition.name].filter(Boolean).join('::');
}

// A bare name selects every declaration with that name in the file,
// including a top-level function and a method.
function impactSymbol(file: SourceFile, definition: Definition) {
  const { id, name } = definition;
  if (!file.definitions.some(other => other.id !== id && other.name === name)) return name;
  return qualifiedName(file, definition);
}

export function Symbols({ journey, resume: threadRoom, arrival, arrived, travel, path, workspace, allowLocalIndex, revision, show, pickDefinition, pickStation, inspect, checkoutId, observations, witness, readPlaces }: Props) {
  const [model, setModel] = useState<Loading>('ready');
  const [open, toggle] = useState(false);
  const resume = arrival ?? threadRoom;
  const [route, setRoute] = useState<Workbench[]>([]);
  const returning = useRef<RoomAddress | SymbolTrip | undefined>(undefined);
  const restored = useRef<RoomAddress | SymbolTrip | undefined>(undefined);
  const [directory, load] = useState<ReturnType<typeof directoryFor>>();
  const [trace, record] = useState<ReturnType<typeof indexRecording>>();
  const recording = trace?.recording;
  const [source, selectSource] = useState<string>();
  const [excerpt, setExcerpt] = useState<{
    span: PlaceSourceSpan; page?: Extract<PlaceResult, { state: 'source' }> | undefined; failedLine?: number;
  }>();
  const [results, found] = useState<Extract<PlaceResult, { state: 'search' }>>();
  const [term, setTerm] = useState('');
  const [searched, submitted] = useState('');
  const live = source !== undefined;
  const connected = !!readPlaces && !!checkoutId && revision !== undefined && !workspace;
  const door = connected && !!path;
  const offline = !!allowLocalIndex && !readPlaces && !workspace;
  const filePath = source ?? path;
  const [error, fail] = useState('');
  const [busy, reading] = useState(false);
  // A file whose read was lost, with the room and the way back that were asked for.
  const [lost, lose] = useState<{ path: string; hit?: PlaceHit | undefined; address?: RoomAddress | SymbolTrip | undefined }>();
  const [changing, openChange] = useState<ChangeView>();
  const [board, pin] = useState<ChangeBoard>();
  const pending = useRef<AbortController | null>(null);
  const [query, search] = useState('');
  const [local, here] = useState(false);
  const [limit, more] = useState(30);
  const [floor, setFloor] = useState(0);
  const [history, remember] = useState<Address[]>([]);
  const [distance, walk] = useState(1);
  const current = history.at(-1);
  const frame = current?.frame;
  const location = current && directory?.definitions.get(current.id);
  const definition = location?.definition;
  const file = location?.file;
  const symbol = useMemo(() => location && impactSymbol(location.file, location.definition), [location]);
  let update: FileObservation | undefined;
  if (live && checkoutId && file && observations) {
    for (const item of observations) {
      if (item.checkoutId !== checkoutId || item.path !== file.path || item.kind !== 'file_change') continue;
      if (!update || item.at >= update.at) update = item;
    }
  }
  const program = directory?.program;
  const canOpenRecording = !!program?.revision && (offline || (connected && live));
  const moduleBody = definition?.kind === 'module' && definition.name === '<module>' && definition.blocks.length > 0;
  const block = current && definition?.blocks[current.block];
  const operation = current && block?.operations[current.operation];
  const event = frame !== undefined ? recording?.events[frame] : undefined;
  const probes = event && definition ? trace?.probes.get(definition.id) : undefined;
  const observed = useMemo(() => {
    if (!recording || !event || frame === undefined || event.definition !== definition?.id) return;
    const seen = new Set<string>();
    for (let i = 0; i <= frame; i++) {
      const entry = recording.events[i]!;
      if (entry.invocation === event.invocation && entry.host === event.host) seen.add(entry.operation);
    }
    return seen;
  }, [recording, frame, event, definition]);
  const controls = useRef<HTMLElement>(null);
  const excerptOrigin = useRef<{ focus: HTMLElement | null; scrollTop: number } | undefined>(undefined);
  const fileHere = filePath ? directory?.files.get(filePath) : undefined;
  const matches = useMemo(() => {
    const needle = query.toLowerCase().trim();
    const results: { id: string; name: string; detail: string }[] = [];
    if (directory) for (const { file, definition: item } of directory.definitions.values()) {
      if (local && file.path !== filePath) continue;
      const name = [item.owner, item.name].filter(Boolean).join('.');
      if (needle && !name.toLowerCase().includes(needle) && !file.path.toLowerCase().includes(needle)) continue;
      results.push({ id: item.id, name, detail: file.path + ' · ' + item.kind + ' · L' + item.line });
    }
    return results;
  }, [directory, local, query, filePath]);
  const start = Math.min(floor, Math.max(0, Math.floor((matches.length - 1) / bays))) * bays;
  const house = useMemo(() => {
    if (!open || !fileHere || !directory) return;
    if (changing) return board && { file: fileHere, definitions: [], board };
    if (!local || results || (definition && block)) return;
    const definitions = definition ? [definition] : matches.slice(start, start + bays)
      .map(item => directory.definitions.get(item.id)!.definition);
    if (definition && fileHere === file) {
      for (const link of file.nativeCalls ?? []) {
        const peer = link.source === definition.id ? link.target : link.target === definition.id ? link.source : undefined;
        const neighbor = peer && directory.definitions.get(peer)?.definition;
        if (neighbor && !definitions.includes(neighbor)) definitions.push(neighbor);
        if (definitions.length === bays) break;
      }
    }
    if (!definitions.length && fileHere.definitions.length) return;
    return { file: fileHere, definitions };
  }, [open, local, fileHere, directory, results, definition, file, block, matches, start, changing, board]);

  useLayoutEffect(() => {
    const panel = controls.current;
    if (!open || !panel) return;
    if (!returning.current || ('back' in returning.current && document.activeElement === panel.closest('.td-walk')))
      panel.focus({ preventScroll: true });
    if (!current) { panel.scrollTop = 0; return; }
    if (frame !== undefined) {
      const player = panel.querySelector<HTMLElement>('.td-symbol-playback');
      const selected = panel.querySelector<HTMLElement>('ol button[aria-pressed="true"]');
      if (selected && player) {
        const list = selected.closest('ol')!;
        const row = selected.getBoundingClientRect();
        const rect = list.getBoundingClientRect();
        if (row.top < rect.top || row.bottom > rect.bottom)
          list.scrollTop += row.top - rect.top;
        const top = panel.querySelector('header')!.getBoundingClientRect().bottom;
        panel.scrollTop += player.getBoundingClientRect().top - top - 6;
      }
      return;
    }
    const action = panel.querySelector<HTMLElement>('[data-walk-call]') ?? panel.querySelector<HTMLElement>('[data-follow]');
    if (action) {
      const delta = action.getBoundingClientRect().bottom - panel.getBoundingClientRect().bottom;
      if (delta > 0) panel.scrollTop += delta + 12;
    } else if (!panel.querySelector('ol button[aria-pressed="true"]')) panel.scrollTop = 0;
  }, [open, current, frame]);
  useLayoutEffect(() => {
    const panel = controls.current;
    if (!open || !panel) return;
    const walk = panel.closest<HTMLElement>('.td-walk');
    return () => {
      if (panel.contains(panel.ownerDocument.activeElement)) walk?.focus({ preventScroll: true });
    };
  }, [open]);
  function step(next: number) {
    const clamped = Math.min(3, Math.max(0, next));
    if (clamped === 3 || clamped === 0) controls.current?.focus({ preventScroll: true });
    walk(clamped);
  }
  useLayoutEffect(() => {
    if (open && !changing && current && definition && block)
      show({ definition, path: file?.path, digest: file?.digest, block: current.block, operation: current.operation, observed, probes, distance }, setModel);
    else if (house) show(house, setModel);
    else {
      setModel('ready');
      show();
    }
  }, [open, current, definition, file, block, show, observed, probes, distance, house, changing]);
  useLayoutEffect(() => () => show(), [show]);

  function startRequest() {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    reading(true);
    fail('');
    return controller;
  }
  function finishRequest(controller: AbortController) {
    if (pending.current !== controller) return;
    pending.current = null;
    reading(false);
  }
  function cancelRequest() {
    pending.current?.abort();
    pending.current = null;
    reading(false);
    fail('');
  }
  function clearDirectory() {
    setRoute([]);
    remember([]);
    load(undefined);
    record(undefined);
    selectSource(undefined);
    setExcerpt(undefined);
    openChange(undefined);
    lose(undefined);
  }
  async function openFile(name: string, hit?: PlaceHit, address?: RoomAddress | SymbolTrip) {
    if (!readPlaces || !checkoutId || revision === undefined) return;
    const controller = startRequest();
    clearDirectory();
    // A change is found again by its declaration, so an edit made in the meantime does not lose it.
    const view = address && 'definition' in address && 'change' in address ? address.change : undefined;
    try {
      const index = await readPlace(readPlaces, {
        checkoutId, head: revision, path: name, ...(hit && { digest: hit.digest }), ...(address && !view && { digest: address.digest }),
      }, controller.signal);
      controller.signal.throwIfAborted();
      selectSource(name);
      load(index);
      here(true);
      setFloor(0);
      more(30);
      search('');
      const definitions = index.files.get(name)?.definitions;
      const match = address && 'name' in address ? address : hit;
      const wanted = address && 'definition' in address ? address.definition : match?.id;
      const choices = wanted === undefined ? undefined : definitions?.filter(d => d.id === wanted &&
        (!match || d.name === match.name && d.owner === match.owner && d.kind === match.kind && d.line === match.line));
      if (match && choices?.length !== 1) {
        found(undefined);
        search(match.name);
        fail('Choose a declaration. The search result has no unique address in this file.');
      }
      const room = choices?.length === 1 ? choices[0] : undefined;
      const bench = address && 'back' in address && 'definition' in address ? address : undefined;
      const body = bench?.block ? room?.blocks.findIndex(b => b.id === bench.block) ?? -1 : 0;
      const station = bench?.operation
        ? room?.blocks[body]?.operations.findIndex(op => op.id === bench.operation) ?? -1 : 0;
      if (view) {
        remember(room ? [{ id: room.id, block: Math.max(0, body), operation: Math.max(0, station) }] : []);
        setRoute(bench?.back ?? []);
        walk(bench?.distance ?? 1);
        openChange(index.files.get(name)?.digest === address!.digest ? view : { ...view, moved: true });
        return;
      }
      if (bench && (!room || body < 0 || station < 0 || bench.analyzer !== index.program.analyzer ||
          bench.configuration !== index.program.configuration)) {
        fail('The workbench address changed. Choose a declaration in this file.');
        return;
      }
      remember(room ? [{ id: room.id, block: body, operation: station }] : []);
      setRoute(address && 'back' in address ? address.back : []);
      walk(bench?.distance ?? 1);
    } catch (error) {
      if (controller.signal.aborted) return;
      fail(error instanceof Error && !(error instanceof SyntaxError) ? error.message.slice(0, 200) : 'File index unavailable.');
      // A changed file has no such room any more, so only an unanswered read is asked again with its address.
      if (!(error instanceof ChangedPlaceError)) lose({ path: name, hit, address });
    } finally {
      finishRequest(controller);
    }
  }
  async function find(offset = 0) {
    const text = term.trim();
    if (!readPlaces || !checkoutId || revision === undefined || !text) return;
    const controller = startRequest();
    if (!offset) found(undefined);
    submitted(text);
    try {
      const page = await readPlaces({ checkoutId, head: revision, search: text, offset }, controller.signal);
      controller.signal.throwIfAborted();
      if (page.state !== 'search' || page.checkoutId !== checkoutId || page.head !== revision) {
        fail(page.state === 'stale' ? 'Checkout changed. Refresh the directory.' :
          timedOut(page) ? 'The search took too long. Try again.' : 'Search unavailable for this checkout.');
        return;
      }
      found({ ...page, hits: offset && results ? [...results.hits, ...page.hits] : page.hits });
    } catch {
      if (!controller.signal.aborted) fail('Could not search the checkout.');
    } finally {
      finishRequest(controller);
    }
  }
  // An explicit walk or a resumed thread can reopen a room only at its gate.
  useEffect(() => {
    if (open || !connected || !resume || restored.current === resume || resume.checkoutId !== checkoutId ||
        resume.head !== revision || resume.path !== path) return;
    returning.current = restored.current = resume;
    toggle(true);
    if (arrival) arrived?.();
  }, [open, connected, resume, checkoutId, revision, path, arrival, arrived]);
  useEffect(() => {
    if (!open || !live || !journey || !checkoutId || revision === undefined || !file || !definition) return;
    journey.place({ path: file.path, checkoutId, head: revision, digest: file.digest, definition: definition.id });
  }, [open, live, journey, checkoutId, revision, file, definition]);
  useLayoutEffect(() => {
    // A reader or survey can be withdrawn without a change of path or HEAD.
    // Keep only a local index while moving between its own file doors.
    cancelRequest();
    if (!offline || live) {
      clearDirectory();
      found(undefined);
      setTerm('');
    }
    if (open && connected && path) {
      const address = returning.current;
      void openFile(path, undefined, address?.path === path && address.checkoutId === checkoutId &&
        address.head === revision ? address : undefined);
    }
    return () => pending.current?.abort();
  }, [open, path, checkoutId, revision, readPlaces, connected, offline]);
  const readingExcerpt = !!excerpt;
  useLayoutEffect(() => {
    const panel = controls.current;
    if (!panel) return;
    if (readingExcerpt) {
      panel.focus({ preventScroll: true });
      panel.scrollTop = 0;
    } else if (excerptOrigin.current) {
      const { focus, scrollTop } = excerptOrigin.current;
      excerptOrigin.current = undefined;
      (focus?.isConnected ? focus : panel).focus({ preventScroll: true });
      panel.scrollTop = scrollTop;
    }
  }, [readingExcerpt]);
  function close() {
    const panel = controls.current;
    if (panel?.contains(panel.ownerDocument.activeElement))
      panel.closest<HTMLElement>('.td-walk')?.focus({ preventScroll: true });
    returning.current = undefined;
    journey?.place(undefined);
    toggle(false);
  }
  async function readIndex(change: ChangeEvent<HTMLInputElement>) {
    const input = change.currentTarget.files?.[0];
    change.currentTarget.value = '';
    if (!input || !offline) return;
    const controller = startRequest();
    try {
      const snapshot = await readProgram(input, controller.signal);
      controller.signal.throwIfAborted();
      const index = directoryFor(snapshot);
      clearDirectory();
      found(undefined);
      load(index);
      search('');
      more(30);
      setFloor(0);
      here(!!path && index.files.has(path));
    } catch {
      if (!controller.signal.aborted)
        fail('Could not read this index. Choose a Bramblewick program file with unique addresses.');
    } finally {
      finishRequest(controller);
    }
  }
  async function recheckDirectory(signal: AbortSignal) {
    if (!connected || !fileHere || !directory?.generation) return false;
    try {
      const page = await readPlaces({ checkoutId, head: revision, path: fileHere.path, digest: fileHere.digest }, signal);
      return page.state === 'page' && page.checkoutId === checkoutId && page.head === revision &&
        page.offset === 0 && page.generation === directory.generation;
    } catch {
      return false;
    }
  }
  async function readExcerpt(span: PlaceSourceSpan, startLine = span.startLine) {
    if (!readPlaces || !checkoutId || revision === undefined) return;
    const controller = startRequest();
    const { signal } = controller;
    const endLine = Math.min(startLine + 99, span.endLine);
    const panel = controls.current;
    if (!excerpt && panel) {
      const { activeElement: active, defaultView } = panel.ownerDocument;
      excerptOrigin.current = { focus: defaultView && active instanceof defaultView.HTMLElement && panel.contains(active) ? active : null,
        scrollTop: panel.scrollTop };
    }
    setExcerpt({ span });
    const refuse = (message: string) => {
      setExcerpt({ span, failedLine: startLine });
      fail(message);
    };
    const read = async () => {
      const result = await readPlaces({ checkoutId, head: revision, path: span.path, digest: span.digest,
        source: true, startLine, endLine }, signal);
      signal.throwIfAborted();
      return result;
    };
    try {
      let result = await read();
      if (timedOut(result)) {
        await pause(rereadDelay, signal);
        signal.throwIfAborted();
        result = await read();
      }
      if (result.state === 'stale') {
        clearDirectory();
        journey?.place(undefined);
        fail('Source changed. Reopen the file before inspecting this span.');
      } else if (result.state === 'source' && result.checkoutId === checkoutId && result.head === revision &&
          result.path === span.path && result.digest === span.digest &&
          (result.eofLine === undefined
            ? result.startLine === startLine && result.endLine >= startLine && result.endLine <= endLine &&
              (result.nextLine === null || result.nextLine === result.endLine + 1 && result.nextLine <= endLine)
            : result.eofLine === startLine && startLine === endLine && result.startLine === startLine - 1 &&
              result.endLine === result.startLine && result.nextLine === null)) {
        setExcerpt({ span, page: result });
      } else {
        refuse(timedOut(result) ? 'Checking this source took too long. Try again.' : unchecked);
      }
    } catch {
      if (!signal.aborted) refuse(unchecked);
    } finally {
      finishRequest(controller);
    }
  }
  async function readRecording(change: ChangeEvent<HTMLInputElement>) {
    const input = change.currentTarget.files?.[0];
    change.currentTarget.value = '';
    if (!input || !directory || !canOpenRecording) return;
    const controller = startRequest();
    const { signal } = controller;
    record(undefined);
    remember(items => items.filter(item => item.frame === undefined));
    try {
      const text = await input.text();
      signal.throwIfAborted();
      const run = indexRecording(JSON.parse(text), directory.program);
      const valid = !live || await recheckDirectory(signal);
      signal.throwIfAborted();
      if (!valid) {
        clearDirectory();
        journey?.place(undefined);
        fail('Could not recheck this checkout. Reopen the file before loading a recording.');
        return;
      }
      record(run);
    } catch {
      if (!signal.aborted) fail('Recording rejected. Check the source digests, revision, analyzer and event identities.');
    } finally {
      finishRequest(controller);
    }
  }
  function enter(id: string, block = 0, operation = 0, replace = false, change?: ChangeView) {
    if (!directory?.definitions.has(id)) return;
    cancelRequest();
    walk(1);
    remember(items => {
      const previous = items.at(-1);
      const trail = items.slice(0, -1);
      if (!replace && previous) trail.push({ ...previous, distance });
      return [...trail, { id, block, operation, change: replace ? previous?.change : change }];
    });
  }
  function chooseStation(x: number, y: number) {
    if (!block || !current || !definition || frame !== undefined) return;
    const hit = pickStation?.(x, y);
    if (!hit) return;
    if ('operationId' in hit) {
      const i = block.operations.findIndex(op => op.id === hit.operationId);
      if (i < 0 || Math.abs(current.operation - i) > 1) return;
      enter(current.id, current.block, i, true);
    } else {
      if (!block.exits.some(exit => exit.kind === hit.kind && exit.to === hit.to)) return;
      const i = definition.blocks.findIndex(b => b.id === hit.to);
      if (i < 0) return;
      enter(current.id, i, 0, true);
    }
    controls.current?.focus({ preventScroll: true });
    controls.current?.querySelector<HTMLElement>('.td-operation-text')?.scrollIntoView?.({ block: 'nearest' });
  }
  async function seek(index: number) {
    const entry = recording?.events[index];
    const target = entry && directory?.definitions.get(entry.definition);
    if (!target || !entry) return;
    if (live) {
      const controller = startRequest();
      const { signal } = controller;
      try {
        const valid = await recheckDirectory(signal);
        if (signal.aborted) return;
        if (!valid) {
          clearDirectory();
          journey?.place(undefined);
          fail('Could not recheck this checkout. Reopen the file before replaying the recording.');
          return;
        }
      } finally {
        finishRequest(controller);
      }
    }
    const block = target.definition.blocks.findIndex(b => b.operations.some(op => op.id === entry.operation));
    const operation = target.definition.blocks[block]!.operations.findIndex(op => op.id === entry.operation);
    const address = { id: entry.definition, block, operation, frame: index };
    remember(items => [...(frame === undefined ? items : items.slice(0, -1)), address]);
  }
  function depart(trip: SymbolTrip) {
    if (!travel) return;
    close();
    travel(trip);
  }
  function back() {
    cancelRequest();
    if (excerpt) {
      setExcerpt(undefined);
      return;
    }
    if (changing) {
      openChange(undefined);
      controls.current?.focus({ preventScroll: true });
      return;
    }
    returning.current = undefined;
    const caller = route.at(-1);
    if (caller && history.length < 2 && !current?.change) {
      const trip = { ...caller, back: route.slice(0, -1) };
      if (travel && caller.path !== path) depart(trip);
      else void openFile(caller.path, undefined, trip);
      return;
    }
    if (!current) return close();
    if (history.length === 1) journey?.place(undefined);
    walk(history.at(-2)?.distance ?? 1);
    remember(items => items.slice(0, -1));
    openChange(current.change);
  }
  const target = operation?.target && directory?.definitions.get(operation.target);
  const place = live && checkoutId && revision !== undefined && frame === undefined && program &&
    { checkoutId, head: revision, analyzer: program.analyzer, configuration: program.configuration };
  const origin = travel && place;
  function station(address: Address | undefined): Workbench | undefined {
    if (!place || !address || address.frame !== undefined) return;
    const item = directory?.definitions.get(address.id);
    if (!item) return;
    const body = item.definition.blocks[address.block];
    const op = body?.operations[address.operation];
    return { ...place, path: item.file.path, digest: item.file.digest, definition: address.id,
      ...(body && { block: body.id }), ...(op && { operation: op.id }),
      distance: address === current ? distance : address.distance ?? 1 };
  }
  function transfer(to: Workbench, from?: Address) {
    const caller = station(from);
    depart({ ...to, back: caller && caller.path === path ? [...route, caller].slice(-32) : route });
  }
  function roomOf({ name, owner, line }: ChangedDeclaration) {
    const rooms = fileHere?.definitions.filter(item => item.name === name && item.line === line) ?? [];
    return rooms.length === 1 ? rooms[0] : rooms.find(item => item.owner === owner);
  }
  // Impact names a file, a name and a line. Walk only to the declaration that the checkout lists there.
  async function followReach(to: Reached, from: ChangedDeclaration, view: ChangeView, signal: AbortSignal) {
    const room = roomOf(from);
    if (!readPlaces || !checkoutId || revision === undefined || !room || !to.digest) return 'That file could not be verified.';
    const near = to.path === fileHere?.path && to.digest === fileHere.digest
      ? fileHere.definitions.filter(item => item.name === to.name && item.line === to.line) : [];
    if (near.length === 1) {
      openChange(undefined);
      enter(near[0]!.id, 0, 0, false, view);
      return undefined;
    }
    const page = await readPlaces({ checkoutId, head: revision, search: to.name }, signal);
    signal.throwIfAborted();
    const hit = page.state === 'search' && page.checkoutId === checkoutId && page.head === revision
      ? page.hits.find(item => item.path === to.path && item.digest === to.digest && item.line === to.line && item.name === to.name) : undefined;
    // Without an exact address the building still opens, and its directory asks which declaration is meant.
    const target = hit ?? { path: to.path, digest: to.digest, name: to.name, line: to.line, id: '', owner: '', kind: '' };
    const bench = station({ id: room.id, block: 0, operation: 0 });
    const trip = { ...target, checkoutId, head: revision,
      back: bench ? [...route, { ...bench, change: view }].slice(-32) : route };
    if (travel && to.path !== path) depart(trip);
    else await openFile(to.path, undefined, trip);
    return undefined;
  }
  const changeable = connected && live && !!fileHere && !!readPlaces && !!checkoutId && revision !== undefined;
  const remote = travel && file && file.path !== path && station(current);
  const callers = definition && directory?.callers.get(definition.id);
  const links = file?.nativeCalls?.filter(link => link.source === definition?.id || link.target === definition?.id);
  const addressFile = current ? file : local && !results ? fileHere : undefined;
  const sameHead = !!revision && program?.revision === revision;
  function diagnostic(file: SourceFile, evidence: SourceFile['diagnostics'][number]) {
    const { source, line, message } = evidence;
    return <small>{source} · L{line} · {message}{live && <button type="button"
      onClick={() => void readExcerpt({ path: file.path, digest: file.digest, startLine: line, endLine: line })}>
      Open diagnostic source
    </button>}</small>;
  }
  const nextSourceLine = excerpt?.page && (excerpt.page.nextLine ?? (excerpt.page.endLine < excerpt.span.endLine
    && excerpt.page.endLine === excerpt.page.startLine + 99 ? excerpt.page.endLine + 1 : null));
  const playback = recording && <div className="td-symbol-playback">
    <small title={recording.id}>Local recording · {recording.events.length} {recording.events.length === 1 ? 'event' : 'events'} ·
      {' '}{recording.probes.length} manual {recording.probes.length === 1 ? 'probe' : 'probes'}</small>
    {recording.events.length === 0
      ? <p>No events were recorded. The paths shown here may still be reachable.</p>
      : <>
          <button type="button" disabled={busy || !frame} onClick={() => void seek(frame! - 1)}>Previous event</button>
          <button type="button" disabled={busy || (frame ?? -1) + 1 >= recording.events.length}
            onClick={() => void seek((frame ?? -1) + 1)}>Next event</button>
        </>}
    {event && current && <>
      <button type="button" onClick={() => enter(current.id, current.block, current.operation, true)}>Structure</button>
      <p>{event.host} · {event.invocation} · {Number(event.at.toFixed(2))} ms {event.outcome}
        {event.state && ' · State ' + event.state}{event.asyncId && ' · Async ' + event.asyncId}</p>
      {definition && probes && observed && probes.size > observed.size && <details>
        <summary>{probes.size - observed.size} {probes.size - observed.size === 1 ? 'probe' : 'probes'} without an event in this invocation so far</summary>
        <small>Missing events do not establish that a path is unreachable.</small>
        {definition.blocks.map((b, i) => b.operations.map((op, j) =>
          probes.has(op.id) && !observed.has(op.id) && <button type="button" key={op.id}
            onClick={() => enter(definition.id, i, j)}>Inspect {op.kind} · L{op.line}</button>))}
      </details>}
    </>}
  </div>;
  return <>
    <button type="button" className="td-symbol-open" data-building-door={door ? true : undefined} aria-expanded={open}
      aria-keyshortcuts={door ? 'Enter' : undefined} onClick={() => {
      returning.current = undefined;
      here(!!path && !!fileHere);
      setFloor(0);
      search('');
      remember([]);
      toggle(true);
    }}>{door ? 'Enter building' : 'Symbols'}</button>
    {!excerpt && !changing && house && (!current || (!!links?.length && file === fileHere)) && model === 'ready' &&
      <FileFront house={house} pickDefinition={pickDefinition}
        choose={(id, body, op) => { if (id !== current?.id) enter(id, body, op); }} />}
    {open && !excerpt && !changing && block && pickStation && model === 'ready' && frame === undefined &&
      <div className="td-file-front td-workshop-floor" aria-hidden="true"
        onClick={event => chooseStation(event.clientX, event.clientY)} />}
    {open && <section className="td-symbols" aria-label="Symbol directory" tabIndex={-1} ref={controls}
      data-interior={changing ? 'change' : block ? 'function' : house ? 'file' : undefined}
      data-model={block || house ? model : undefined}
      onPointerDown={e => { returning.current = undefined; e.stopPropagation(); }} onKeyUp={e => e.stopPropagation()}
      onKeyDown={e => {
        e.stopPropagation();
        if (e.key === 'Escape') {
          e.preventDefault();
          if (!e.repeat) back();
          return;
        }
        if (excerpt || changing || !current || e.target instanceof HTMLSelectElement || e.target instanceof HTMLInputElement) return;
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.preventDefault();
          step(distance + (e.key === 'ArrowUp' ? 0.25 : -0.25));
        }
      }}>
      {excerpt && <>
        <header>
          <strong>Source</strong>
          <button type="button" onClick={back}>Back</button>
          <FileAddress path={excerpt.span.path} revision={revision ?? null} />
        </header>
        {busy && <p role="status">Verifying source…</p>}
        {error && <p role="alert">{error}</p>}
        {excerpt.failedLine !== undefined && <button type="button"
          onClick={() => void readExcerpt(excerpt.span, excerpt.failedLine)}>Try again</button>}
        {excerpt.page && <>
          <small>{excerpt.page.startLine === excerpt.page.endLine
            ? 'Verified line ' + excerpt.page.startLine
            : 'Verified lines ' + excerpt.page.startLine + '–' + excerpt.page.endLine}
            {excerpt.page.truncated && ' · Byte limit reached'}</small>
          <code className="td-source-excerpt">{excerpt.page.text}</code>
          {excerpt.page.eofLine !== undefined && <small>End of file · L{excerpt.page.eofLine}</small>}
          {nextSourceLine != null && <button type="button"
            onClick={() => void readExcerpt(excerpt.span, nextSourceLine)}>Next lines</button>}
        </>}
      </>}
      {changing && changeable && <ChangeRoom key={fileHere.path} path={fileHere.path} checkoutId={checkoutId} head={revision}
        digest={fileHere.digest} read={readPlaces} witness={witness?.(fileHere.path)} view={changing}
        symbolOf={row => { const room = roomOf(row); return room && impactSymbol(fileHere, room); }}
        enter={(row, view) => { const room = roomOf(row); if (room) { openChange(undefined); enter(room.id, 0, 0, false, view); } }}
        follow={followReach} travels={!!travel} inspect={inspect && (() => inspect(fileHere.path))} pin={pin} back={back} />}
      <div hidden={!!excerpt || !!changing}>
      <header>
        <strong>{definition?.name ?? 'Symbol directory'}</strong>
        {(current || route.length > 0) && <button type="button" onClick={back}>Back</button>}
        <button type="button" onClick={close}>Street</button>
        {addressFile && program && <FileAddress path={addressFile.path} revision={program.revision} />}
      </header>
      {changeable && !results && (!current || file === fileHere) && <button type="button" className="td-change-open" disabled={busy}
        onClick={() => openChange({ focus: definition && { name: definition.name, owner: definition.owner } })}>See what changed</button>}
      {model === 'loading' && <small role="status">Opening the building…</small>}
      {remote && definition ? <>
        <small>Reading source away from its building.</small>
        <button type="button" disabled={busy} onClick={() => transfer(remote, history.at(-2))}>
          Walk to {definition.name} in {remote.path}
        </button>
      </> : model === 'unavailable' && <small role="alert">Building model unavailable. You can still use the directory.</small>}
      {error && <p role="alert">{error}</p>}
      {busy && <p role="status">{connected ? 'Reading source index…' : 'Reading local file…'}</p>}
      {!current && <>
        {offline && <label>Open local index<input aria-label="Open local index" disabled={busy} type="file" accept=".json" onChange={e => void readIndex(e)} /></label>}
        {!program && workspace && <p>This workspace lists names only. Visit a Git checkout to explore declarations.</p>}
        {!program && !offline && !workspace && !connected && <p>Source analysis is unavailable for this checkout.</p>}
        {!program && offline && <p>From the TraceDecay dashboard directory, generate a local index for your checkout.
          <code>node scripts/bramblewick-index/index.ts /path/to/repo world.json --addon engine.node</code>
          Choose world.json here. Source expressions stay in this window.</p>}
        {program && directory && !results && <section aria-label="Indexed symbols" className="td-place-file">
          {live && fileHere && <>
            <small>{fileHere.status} · {fileHere.definitions.length} {fileHere.definitions.length === 1 ? 'declaration' : 'declarations'} · {fileHere.read === false ? 'Contents not read' : 'Verified on read'}</small>
            {!fileHere.definitions.length && <p>{fileHere.limitations.join(' ') || 'No declarations found in this file.'}</p>}
          </>}
          {house?.definitions.some(item => item.blocks.some(body => body.operations.length)) &&
            <small>Pick a sign or machine. Brass pipes show resolved calls. Steel pipes show possible calls.</small>}
          {house && !!matches.length && <RoomFloors count={matches.length} start={start} setFloor={setFloor} />}
          <ul data-look="row">{(house ? matches.slice(start, start + bays) : matches.slice(0, limit)).map(item => <li key={item.id}>
            <button type="button" aria-label={item.name + ' ' + item.detail} onClick={() => enter(item.id)}>
              {item.name} <small>{local ? item.detail.slice(filePath!.length + 3) : item.detail}</small>
            </button>
          </li>)}</ul>
          {!house && matches.length > limit && <button type="button" onClick={() => more(limit + 30)}>More symbols</button>}
          <label>Search definitions<input type="search" value={query} onChange={e => { search(e.target.value); setFloor(0); more(30); }}
            placeholder="Name, owner or file" /></label>
          {filePath && (fileHere ? <label><input type="checkbox" checked={local} onChange={e => here(e.target.checked)} /> Only {filePath} · {fileHere.status}</label>
            : <p>{filePath} is absent from this index.</p>)}
          <small>{matches.length} {matches.length === 1 ? 'match' : 'matches'}</small>
          {live && fileHere && <button type="button" disabled={busy}
            onClick={() => void openFile(fileHere.path)}>Refresh file</button>}
          <details><summary>Coverage and boundaries</summary>
            <p>{directory.files.size} {directory.files.size === 1 ? 'file' : 'files'} · {directory.definitions.size} {directory.definitions.size === 1 ? 'definition' : 'definitions'} · {program.analyzer}</p>
            <p>Loaded index only · {directory.coverage.withOperations} of {directory.definitions.size} definitions with operations · {directory.coverage.operations} operations</p>
            <p>Operation calls · {directory.coverage.resolved} resolved · {directory.coverage.candidates} possible · {directory.coverage.unresolved} unresolved</p>
            {!!fileHere?.nativeCalls?.length && <p>{fileHere.nativeCalls.length} native static call links in this file</p>}
            {fileHere?.limitations.map((reason, i) => <p key={i}>{reason}</p>)}
            <p>{program.configuration}</p>
            {program.limitations.map((reason, i) => <p key={i}>{reason}</p>)}
            {(['unsupported', 'partial', 'failed'] as const).map(status => {
              const omitted = program.files.filter(file => file.status === status);
              return <details key={status}><summary>{omitted.length} {status}</summary>
                {omitted.slice(0, limit).map(file => <div key={file.path}>{file.path} · {file.limitations.join(' ')}
                  {file.diagnostics.map((d, i) => <div key={i}>{diagnostic(file, d)}</div>)}</div>)}
                {omitted.length > limit && <button type="button" onClick={() => more(limit + 30)}>Show more files</button>}
              </details>;
            })}
          </details>
        </section>}
        {connected && <>
          <form className="td-place-search" onSubmit={e => { e.preventDefault(); void find(); }}>
            <label>Search this checkout<input type="search" placeholder="Function, method or symbol"
              value={term} maxLength={128} onChange={e => {
                cancelRequest();
                setTerm(e.target.value);
                found(undefined);
              }} /></label>
            <button type="submit" disabled={busy || !term.trim()}>Find</button>
          </form>
          {results && <section aria-label="Checkout matches">
            <small>{results.hits.length} {results.hits.length === 1 ? 'match' : 'matches'} for “{searched}” · Partial search</small>
            {results.limitations.map(reason => <small key={reason}>{reason}</small>)}
            <ul>{results.hits.map((hit, i) => {
              const label = [hit.owner, hit.name].filter(Boolean).join('.');
              return <li key={i}>
                <button type="button" disabled={busy} onClick={() => void openFile(hit.path, hit)}>
                  {label} <small>{hit.path} · {hit.kind} · L{hit.line}</small>
                </button>
                {travel && checkoutId && revision !== undefined && hit.path !== path &&
                  <button type="button" disabled={busy} aria-label={'Walk to ' + label + ' in ' + hit.path}
                    onClick={() => depart({ ...hit, checkoutId, head: revision, back: [] })}>Walk to building</button>}
              </li>;
            })}</ul>
            {results.next !== null && <button type="button" disabled={busy}
              onClick={() => void find(results.next!)}>More results</button>}
            <button type="button" onClick={() => { cancelRequest(); found(undefined); }}>Clear results</button>
          </section>}
          {!results && !program && path && !busy &&
            <button type="button" onClick={() => void (lost ? openFile(lost.path, lost.hit, lost.address) : openFile(path))}>Retry {lost?.path ?? path}</button>}
          {!path && !results && !program && !busy && <p>Find a declaration here, or walk to a file and open its directory.</p>}
        </>}
      </>}
      {current && definition && file && <>
        <small>{definition.owner && definition.owner + ' · '}{definition.kind}{definition.exported ? ' · Exported' : ''}</small>
        {definition.ownerExported && <small>Exported owner · {definition.visibility ?? 'Member visibility unknown'}</small>}
        <p>{file.path} · L{definition.line}–{definition.endLine}</p>
        {program && <details>
          <summary>Source address</summary>
          <small>{program.analyzer} · {program.configuration}</small>
          <code>Revision {program.revision ?? 'unknown'}</code>
          <code>File digest {file.digest}</code>
          <code>Declaration {definition.id}</code>
          {block && <code>Block {block.id}</code>}
          {operation && <code>Operation {operation.id}</code>}
          <small>A declaration address may persist across edits. The digest identifies the file contents.</small>
        </details>}
        {live && checkoutId && <>
          <code>{qualifiedName(file, definition)}</code>
          <small>Checkout {checkoutId.slice(0, 6)}</small>
          {update && <small>Agent activity · File {update.action ?? 'change'} · {update.status} · <time>{update.at}</time></small>}
        </>}
        {inspect && live && <>
          {!moduleBody && (symbol && symbol.length <= 256
            ? <button type="button" onClick={() => inspect(file.path, symbol)}>Inspect impact</button>
            : <small>This symbol is too long for impact analysis.</small>)}
          <button type="button" onClick={() => inspect(file.path)}>Inspect working file</button>
        </>}
        {inspect && !live && sameHead && file.path === path && <>
          <button type="button" onClick={() => inspect(file.path)}>Inspect working file</button>
          <small>Working file contents are unverified.</small>
        </>}
        {!!file.diagnostics.length && <details>
          <summary>{file.diagnostics.length} analysis {file.diagnostics.length === 1 ? 'diagnostic' : 'diagnostics'}</summary>
          {file.diagnostics.map((d, i) => <div key={i}>{diagnostic(file, d)}</div>)}
        </details>}
        {definition.limitations.map((reason, i) => <small key={i}>{reason}</small>)}
        {!!file.limitations.length && <details><summary>What this file's rooms leave out</summary>
          {file.limitations.map((reason, i) => <p key={i}>{reason}</p>)}
        </details>}
        {!block && <p>Declaration only · No operation interior is available.</p>}
        {!!links?.length && <section aria-label="Native call links">
          <strong>Static calls in this file</strong>
          <small>Brass pipes link visible declarations. These links do not show execution or statement order.</small>
          {links.slice(0, limit).map((link, i) => {
            const outgoing = link.source === definition.id;
            const peer = directory!.definitions.get(outgoing ? link.target : link.source)!.definition;
            return <button type="button" key={i} disabled={peer === definition} onClick={() => enter(peer.id)}>
              {peer === definition ? 'Recursive call' : (outgoing ? 'Calls ' : 'Called by ') +
                [peer.owner, peer.name].filter(Boolean).join('.') + ' · L' + peer.line}
              <small>{link.authority}{link.line && ' · Call at L' + link.line}</small>
            </button>;
          })}
          {links.length > limit && <button type="button" onClick={() => more(limit + 30)}>More call links</button>}
        </section>}
        {block && <>
        <label>Block<select value={current.block} onChange={e => enter(current.id, Number(e.target.value), 0, true)}>
          {definition.blocks.map((b, i) => <option key={b.id} value={i}>{i + 1} · {b.operations[0]?.kind ?? 'Exit'}</option>)}
        </select></label>
        <small>{event ? 'Recorded execution' : 'Static structure · Possible paths'}</small>
          {event && playback}
          {pickStation && model === 'ready' && frame === undefined &&
            <small>Select a workbench to inspect its operation or a marked door to follow a path.</small>}
          {operation && <code className="td-operation-text" aria-live="polite">{operation.text}</code>}
          {operation && live && <button type="button" onClick={() => void readExcerpt({
            path: file.path, digest: file.digest, startLine: operation.line, endLine: operation.endLine,
          })}>Open operation source</button>}
          <ol>{block.operations.map((op, i) => <li key={op.id}>
            <button type="button" aria-pressed={current.operation === i}
              onClick={() => enter(current.id, current.block, i, true)}>{op.kind} · L{op.line}{event && (observed?.has(op.id)
                ? ' · Observed' : probes?.has(op.id) ? ' · No event yet' : ' · No probe')}</button>
          </li>)}</ol>
          {operation?.role && <small>Holds · {operation.role}{operation.dependencies && ' · Runs again ' + rerun(operation)}</small>}
          {operation?.reference && <small>Reference · {operation.reference}</small>}
          {operation?.binding && <small>Binding · {operation.binding}
            {operation.binding === 'candidate' && ' · Overrides not enumerated'}
            {operation.externalModule && ' · External module ' + operation.externalModule}</small>}
          {operation?.target && !target && <small>Target outside the loaded index.</small>}
          {target && <button type="button" data-follow="" onClick={() => enter(target.definition.id)}>
            {operation?.binding === 'candidate' ? 'Inspect candidate' : 'Follow'} {target.definition.name}
          </button>}
          {origin && file.path === path && target && target.file.path !== path && operation?.binding === 'resolved' &&
            <button type="button" data-walk-call="" disabled={busy} onClick={() => transfer({
              ...origin, path: target.file.path, digest: target.file.digest, definition: target.definition.id,
            }, current)}>Walk to {target.definition.name} in {target.file.path}</button>}
          {block.exits.map((exit, i) => {
            const next = definition.blocks.findIndex(b => b.id === exit.to);
            return <button type="button" key={i} onClick={() => enter(current.id, next, 0, true)}>{exit.kind} → block {next + 1}</button>;
          })}
          {block.exits.length === 0 && <p>End of this path</p>}
        </>}
        {callers && <details><summary>{callers.length} resolved {callers.length === 1 ? 'call site' : 'call sites'}</summary>
          {callers.slice(0, limit).map(site => {
            const caller = directory!.definitions.get(site.id)!;
            const call = caller.definition.blocks[site.block]!.operations[site.operation]!;
            return <button type="button" key={JSON.stringify(site)} onClick={() => enter(site.id, site.block, site.operation)}>
              {caller.definition.name}{' '}
              <small>{caller.file.path} · L{call.line} · Block {site.block + 1} · Step {site.operation + 1}</small>
            </button>;
          })}
          {callers.length > limit && <button type="button" onClick={() => more(limit + 30)}>More callers</button>}
        </details>}
        {block && <div className="td-symbol-steps">
          <button type="button" disabled={distance >= 3} onClick={() => step(distance + 0.5)}>Step closer ↑</button>
          <button type="button" disabled={!distance} onClick={() => step(distance - 0.5)}>Step back ↓</button>
        </div>}
      </>}
      {program && <>
        <small>{live ? 'Checkout snapshot' : 'Local snapshot'} · {program.revision?.slice(0, 12) ?? 'No revision'} · {sameHead ? 'Matching HEAD' : 'Unverified checkout'}
          {program.dirty === true ? ' · Modified files' : program.dirty === null ? ' · Working changes unknown' : ''}
        </small>
        {canOpenRecording && <label>Open recording
          <input aria-label="Open recording" type="file" disabled={busy} accept=".json" onChange={e => void readRecording(e)} />
        </label>}
        {!event && playback}
      </>}
      </div>
    </section>}
  </>;
}
