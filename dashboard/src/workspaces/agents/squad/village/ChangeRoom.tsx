import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { BoatReport, ChangedDeclaration, FileChange, FileReach, ProjectWork, Reached } from '../model.ts';
import { changeStages, checkedCommits, shortId, type CheckedPull, type StageEvidence } from './changeStages.ts';
import type { ChangeBoard } from './changeBoard.ts';
import { FileAddress } from './FileFront.tsx';
import './ChangeRoom.css';

/** What the squad knows about one file, apart from the content the worker compares. */
export type ChangeWitness = Pick<StageEvidence, 'attempts' | 'running' | 'testRuns'> &
  Pick<ProjectWork, 'readChecks' | 'readEdits'> & { readonly pulls: readonly CheckedPull['item'][] };
export type ChangeFocus = Pick<ChangedDeclaration, 'name' | 'owner'>;
/** What the reader was looking at. Back restores it. */
export interface ChangeView {
  readonly focus?: ChangeFocus | undefined;
  readonly against?: FileChange['comparison'] | undefined;
  readonly side?: Side;
  readonly hunk?: number;
  /** The change that `hunk` counts within. */
  readonly revision?: string | undefined;
  /** The file has other content than when the reader left. */
  readonly moved?: true;
}

type Props = {
  path: string;
  checkoutId: string;
  head: string | null;
  /** Digest of the file whose rooms are open. Reach is read for these bytes only. */
  digest: string;
  read: NonNullable<ProjectWork['readPlaces']>;
  witness?: ChangeWitness | undefined;
  view?: ChangeView | undefined;
  /** The symbol to ask about, when this declaration has a room in the open file. */
  symbolOf: (row: ChangedDeclaration) => string | undefined;
  enter: (row: ChangedDeclaration, view: ChangeView) => void;
  follow: (to: Reached, from: ChangedDeclaration, view: ChangeView, signal: AbortSignal) => Promise<string | undefined>;
  travels: boolean;
  inspect?: (() => void) | undefined;
  pin: (board: ChangeBoard | undefined) => void;
  back: () => void;
};

const recheckEvery = 4000;
// A hidden page still notices that access ended, at the pace a browser allows it.
const hiddenRecheckEvery = 30_000;
const checksEvery = 10_000;
const withdrawn = 'This change can no longer be checked, so its lines were cleared.';
const shapes: Record<Exclude<FileChange['shape'], 'text'>, string> = {
  binary: 'Binary file. Only its size and identity are compared.',
  large: 'Larger than 1 MiB. Only its size and identity are compared.',
  filtered: 'Git stores a filtered form of this file, so its lines are not compared.',
  special: 'A link, folder or submodule. It has no lines to compare.',
};
const verbs = { added: 'Added', removed: 'Removed', changed: 'Changed' } as const;
const standings = { yes: 'Yes', no: 'No', unknown: 'Unknown' } as const;
type Side = 'both' | 'before' | 'after';
const sides: readonly [Side, string][] = [['before', 'Before'], ['both', 'Change'], ['after', 'After']];
const same = (a: ChangeFocus, b: ChangeFocus) => a.name === b.name && a.owner === b.owner;
const bytes = (size: number) => size < 1024 ? size + ' B' : (size / 1024).toFixed(size < 10240 ? 1 : 0) + ' KiB';

function inDeclaration(row: FileChange['rows'][number], { change, line, endLine }: ChangedDeclaration) {
  const at = change === 'removed' ? row.old : row.new;
  return row.kind !== ' ' && at !== undefined && line <= at && at <= endLine;
}

export function ChangeRoom({ path, checkoutId, head, digest, read, witness, view, symbolOf, enter, follow, travels, inspect, pin, back }: Props) {
  const [against, compare] = useState(view?.against);
  const [change, setChange] = useState<FileChange>();
  const [error, fail] = useState('');
  const [busy, reading] = useState(true);
  const [outdated, setOutdated] = useState(false);
  /** Access is not confirmed since the page was hidden, so nothing from the file may show. */
  const [veiled, veil] = useState(false);
  const [attempt, retry] = useState(0);
  const [side, look] = useState<Side>(view?.side ?? 'both');
  const [hunk, turn] = useState(0);
  const [moved, setMoved] = useState(view?.moved);
  const resume = useRef(view);
  const [chosen, choose] = useState<ChangedDeclaration>();
  const [reach, setReach] = useState<FileReach>();
  const [pulls, setPulls] = useState<readonly CheckedPull[]>([]);
  const [edits, setEdits] = useState<StageEvidence['edits']>();
  const actions = useRef<{ controller: AbortController; declaration: ChangedDeclaration | undefined } | null>(null);
  const heading = useRef<HTMLElement>(null);
  const body = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const panel = heading.current?.closest<HTMLElement>('.td-symbols');
    panel?.focus({ preventScroll: true });
    if (panel) panel.scrollTop = 0;
    return () => { actions.current?.controller.abort(); };
  }, []);

  // Read once, then ask only whether that answer still holds. A new answer never replaces lines being read.
  useLayoutEffect(() => {
    const doc = heading.current!.ownerDocument;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let shown: FileChange | undefined;
    let missed = 0;
    let running = false, again = false;
    const address = { checkoutId, head, path, change: true as const };
    // A page or caller asked for against the last answer must not bring it back.
    actions.current?.controller.abort();
    const clear = (message: string) => {
      actions.current?.controller.abort();
      shown = undefined;
      setChange(undefined);
      setReach(undefined);
      setEdits(undefined);
      setPulls([]);
      fail(message);
    };
    setChange(undefined);
    setReach(undefined);
    choose(undefined);
    setOutdated(false);
    turn(0);
    fail('');
    reading(true);
    const updateCheckpoint = (checkpoint: FileChange['checkpoint']) => {
      if (!shown || (shown.checkpoint?.observationId === checkpoint?.observationId &&
        shown.checkpoint?.capturedAt === checkpoint?.capturedAt)) return;
      shown = { ...shown, checkpoint };
      setChange(current => current && { ...current, checkpoint });
    };
    async function check() {
      if (running) {
        again = true;
        return;
      }
      running = true;
      again = false;
      let confirmed = true;
      try {
        const result = await read({ ...address, ...(against && { against }), ...(shown && { known: shown.revision }) }, signal);
        if (signal.aborted) return;
        if (result.state === 'change' && result.checkoutId === checkoutId && result.head === head && result.path === path) {
          missed = 0;
          if (shown) setOutdated(true);
          else {
            const at = resume.current;
            resume.current = undefined;
            const kept = at?.revision === result.revision ? at.hunk ?? 0 : 0;
            const full = kept ? await through(result, kept) : result;
            if (signal.aborted) return;
            shown = full;
            setChange(full);
            const wanted = view?.focus && full.declarations?.find(row => same(row, view.focus!));
            if (wanted) choose(wanted);
            if (at?.revision === result.revision && at.hunk !== undefined) turn(Math.min(kept, full.rows.at(-1)?.hunk ?? 0));
            else if (wanted) turn(full.rows.find(row => inDeclaration(row, wanted))?.hunk ?? 0);
          }
        } else if (result.state === 'unchanged' && shown && result.revision === shown.revision &&
          result.checkoutId === checkoutId && result.head === head && result.path === path) {
          missed = 0;
          updateCheckpoint(result.checkpoint);
          setOutdated(false);
        } else if (result.state === 'stale') {
          if (shown) setOutdated(true);
          else return clear('The file changed while it was being read. Try again.');
        } else if (result.state === 'unavailable' && result.cause === 'timeout') {
          if (!shown) return clear('Comparing this file took too long. Try again.');
          if (++missed > 1) return clear(withdrawn);
          updateCheckpoint(null);
          confirmed = false;
        } else return clear(shown ? withdrawn : 'This file’s change could not be read from the checkout.');
      } catch {
        if (!signal.aborted) clear(shown ? withdrawn : 'This file’s change could not be read from the checkout.');
        return;
      } finally {
        running = false;
        if (!signal.aborted) reading(false);
      }
      if (signal.aborted) return;
      // An answer asked for before the page was shown again does not count.
      if (again) return void check();
      if (doc.hidden) veil(true);
      else if (confirmed) veil(false);
      schedule();
    }
    // A later hunk can sit on a later page of the same answer.
    async function through(first: FileChange, hunk: number) {
      let full = first;
      while (full.next !== null && (full.rows.at(-1)?.hunk ?? 0) <= hunk) {
        const page = await read({ ...address, ...(against && { against }), revision: full.revision, offset: full.next }, signal);
        if (page.state !== 'change' || page.revision !== full.revision || page.offset !== full.next || !page.rows.length) break;
        full = { ...full, rows: [...full.rows, ...page.rows], next: page.next };
      }
      return full;
    }
    function schedule() {
      clearTimeout(timer);
      if (!signal.aborted && shown) timer = setTimeout(() => void check(), doc.hidden ? hiddenRecheckEvery : recheckEvery);
    }
    function seen() {
      if (doc.hidden) {
        veil(true);
        schedule();
      } else if (shown || running) {
        clearTimeout(timer);
        void check();
      }
    }
    doc.addEventListener('visibilitychange', seen);
    void check();
    return () => {
      controller.abort();
      clearTimeout(timer);
      doc.removeEventListener('visibilitychange', seen);
    };
  }, [read, path, checkoutId, head, against, attempt]);

  const revision = change?.revision;
  const linked = JSON.stringify(witness?.pulls.map(item => [item.id, item.snapshot?.syncedAt]));
  const readChecks = witness?.readChecks, readEdits = witness?.readEdits;
  const latest = useRef(witness);
  useLayoutEffect(() => { latest.current = witness; });
  // A check can start failing while its commit stays the same, so read the reports again while they are shown.
  useEffect(() => {
    if (!change || !witness) return;
    const doc = heading.current!.ownerDocument;
    const controller = new AbortController();
    const { signal } = controller;
    const holds = checkedCommits(change);
    const touched = new Map<string, boolean | null>();
    async function touches(report: BoatReport | undefined) {
      if (report?.state !== 'observed' || !report.headSha || !holds.has(report.headSha)) return undefined;
      const query = { proposal: report.headSha, base: report.checksBase };
      const key = JSON.stringify(query);
      if (!touched.has(key)) {
        const result = await read({ checkoutId, head, path, ...query }, signal).catch(() => undefined);
        if (result?.state !== 'proposal' || result.proposal !== report.headSha) return null;
        touched.set(key, result.touches);
      }
      return touched.get(key);
    }
    const place = (item: CheckedPull['item'], next: (old: CheckedPull) => CheckedPull) =>
      setPulls(rows => rows.map(old => old.item.id === item.id ? next(old) : old));
    // Each pull request keeps its own time, so a slow one does not hold back the rest.
    const loops = witness.pulls.map(item => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let running = false, again = false;
      async function sync() {
        clearTimeout(timer);
        const reads = latest.current?.readChecks;
        if (!reads || doc.hidden) return;
        if (running) {
          again = true;
          return;
        }
        running = true;
        again = false;
        // An unread check stays unknown, even when an earlier read passed.
        const report = await reads(item, signal).catch(() => undefined);
        const row = { item, report, touches: await touches(report) };
        running = false;
        if (signal.aborted) return;
        // An answer asked for before the page was shown again does not count.
        if (again) return void sync();
        place(item, () => row);
        if (!doc.hidden) timer = setTimeout(() => void sync(), checksEvery);
      }
      return { item, sync, stop: () => clearTimeout(timer) };
    });
    // The last answer may be old by the time the page is shown again.
    const shown = () => {
      if (doc.hidden || !latest.current?.readChecks) return;
      for (const { item, sync } of loops) {
        place(item, old => ({ ...old, reading: true }));
        void sync();
      }
    };
    setPulls(witness.pulls.map(item => ({ item, report: undefined, ...(readChecks && { reading: true }) })));
    doc.addEventListener('visibilitychange', shown);
    for (const { sync } of loops) void sync();
    return () => {
      controller.abort();
      for (const { stop } of loops) stop();
      doc.removeEventListener('visibilitychange', shown);
    };
  }, [revision, linked, !readChecks]);
  const recorded = witness?.attempts.length ?? 0;
  useEffect(() => {
    if (!revision || !readEdits || !recorded) return;
    const controller = new AbortController();
    const { signal } = controller;
    readEdits(path, signal).then(value => { if (!signal.aborted) setEdits(value); }, () => { /* Unread edits prove nothing. */ });
    return () => controller.abort();
  }, [revision, path, recorded, !readEdits]);

  const stages = useMemo(() => change && changeStages({
    change, outdated, pulls, edits, attempts: witness?.attempts ?? [], running: witness?.running ?? [], testRuns: witness?.testRuns ?? 0,
  }), [change, outdated, pulls, edits, witness]);
  const rows = useMemo(() => change?.rows.filter(row => row.hunk === hunk &&
    (side === 'both' || row.kind === ' ' || row.kind === (side === 'before' ? '-' : '+'))) ?? [], [change, hunk, side]);
  const name = path.split('/').at(-1)!;
  const endings = change?.shape === 'text' && change.endings && !change.hunks;
  const notice = !change ? undefined : change.shape !== 'text' ? shapes[change.shape].split('.')[0]
    : endings ? 'Only line endings differ' : !change.hunks ? 'No changed lines' : undefined;
  const shown: ChangeBoard | undefined = veiled || !change || !stages ? undefined : {
    title: chosen ? chosen.name + ' · ' + name : name,
    page: change.hunks > 1 ? `${hunk + 1} of ${change.hunks}` : side === 'both' ? '' : side === 'before' ? 'Before' : 'After',
    added: change.added, removed: change.removed, rows, ...(notice && { notice }),
    stages: stages.map(({ key, standing }) => ({ key, standing })),
  };
  // Agent records refresh often. Redraw the board only when what it shows changes.
  const signature = shown && JSON.stringify(shown);
  useLayoutEffect(() => pin(signature ? JSON.parse(signature) as ChangeBoard : undefined), [pin, signature]);
  useLayoutEffect(() => () => pin(undefined), [pin]);

  // A hidden element loses focus. Give it back with the lines.
  useLayoutEffect(() => {
    const doc = heading.current!.ownerDocument;
    const held = veiled && doc.activeElement;
    if (!doc.defaultView || !(held instanceof doc.defaultView.HTMLElement) || !body.current?.contains(held)) return;
    return () => { if (held.isConnected && doc.activeElement === doc.body) held.focus({ preventScroll: true }); };
  }, [veiled]);

  const here = (row = chosen): ChangeView => ({ focus: row && { name: row.name, owner: row.owner }, against, side, hunk, revision });
  function again() {
    setMoved(undefined);
    retry(attempt + 1);
  }
  function act(declaration?: ChangedDeclaration) {
    actions.current?.controller.abort();
    const controller = new AbortController();
    actions.current = { controller, declaration };
    reading(true);
    fail('');
    return controller.signal;
  }
  async function more() {
    if (change?.next == null) return;
    const signal = act();
    try {
      const page = await read({ checkoutId, head, path, change: true, ...(against && { against }),
        revision: change.revision, offset: change.next }, signal);
      if (signal.aborted) return;
      if (page.state === 'change' && page.revision === change.revision && page.offset === change.next)
        setChange(current => current?.revision === page.revision && current.next === page.offset
          ? { ...current, rows: [...current.rows, ...page.rows], next: page.next }
          : current);
      else if (page.state === 'stale') setOutdated(true);
      else fail('More lines could not be read. Try again.');
    } catch {
      if (!signal.aborted) fail('More lines could not be read. Try again.');
    } finally {
      if (!signal.aborted) reading(false);
    }
  }
  function select(row: ChangedDeclaration) {
    const action = actions.current;
    if (action?.declaration && action.declaration !== row) {
      action.controller.abort();
      actions.current = null;
      reading(false);
    }
    choose(row);
    setReach(undefined);
    const at = change?.rows.find(line => inDeclaration(line, row));
    if (at) turn(at.hunk);
  }
  async function findReach(row: ChangedDeclaration) {
    const symbol = symbolOf(row);
    if (!symbol) return;
    const signal = act(row);
    try {
      const result = await read({ checkoutId, head, path, digest, reach: symbol }, signal);
      if (signal.aborted) return;
      if (result.state === 'reach' && result.digest === digest && result.symbol === symbol) setReach(result);
      else if (result.state === 'stale') setOutdated(true);
      else fail('Callers and tests could not be read. Try again.');
    } catch {
      if (!signal.aborted) fail('Callers and tests could not be read. Try again.');
    } finally {
      if (!signal.aborted) reading(false);
    }
  }
  async function go(to: Reached, from: ChangedDeclaration) {
    const signal = act(from);
    const problem = await follow(to, from, here(from), signal).catch(() => 'That place could not be found. Try again.');
    if (signal.aborted) return;
    reading(false);
    if (problem) fail(problem);
  }
  const loaded = change?.rows.at(-1)?.hunk ?? 0;
  const partial = change?.next != null && hunk >= loaded;
  const roomy = chosen && chosen.change !== 'removed' ? symbolOf(chosen) : undefined;
  const lines = side === 'before' ? 'Lines before this change' : side === 'after' ? 'Lines after this change' : 'Changed lines';

  return <div className="td-change">
    <header ref={heading}>
      <strong>What changed</strong>
      <button type="button" onClick={back}>Back</button>
      <FileAddress path={path} revision={head} />
    </header>
    {busy && <p role="status">{change ? 'Checking…' : 'Comparing the file…'}</p>}
    {error && <p role="alert">{error}</p>}
    {!change && !busy && <button type="button" onClick={again}>Try again</button>}
    {outdated && <p role="status" className="td-change-outdated">This file or its branch changed while it was open. You are reading the earlier lines.
      <button type="button" onClick={again}>Show the current change</button></p>}
    {moved && change && !outdated && <p role="status" className="td-change-outdated">This file changed while you were away. These are its current lines.</p>}
    {veiled && change && <p role="status">Checking that you can still read this file…</p>}
    {change && stages && <div ref={body} style={veiled ? { visibility: 'hidden' } : undefined}>
      {change.commit && (change.dirty !== false || change.comparison === 'working') && <div className="td-change-sides" role="group" aria-label="Compare">
        <button type="button" aria-pressed={change.comparison === 'working'} onClick={() => compare('working')}>Working file</button>
        <button type="button" aria-pressed={change.comparison === 'commit'} onClick={() => compare('commit')}>Last commit</button>
      </div>}
      <small>{change.comparison === 'working'
        ? change.conflict ? 'Our side of the merge to the working file' : head ? 'HEAD to the working file' : 'Working file, before any commit'
        : `Commit ${shortId(change.commit!.oid)} · ${new Date(change.commit!.at).toLocaleString()}`}
        {change.added !== null && ` · +${change.added} −${change.removed}`}</small>
      {change.before && change.after && change.before.path !== change.after.path &&
        <small>Renamed from <code>{change.before.path}</code></small>}
      {!change.before && <small>New file{change.comparison === 'commit' ? ' in this commit' : ' since HEAD'}</small>}
      {!change.after && <small>File removed</small>}
      {change.shape !== 'text' && <>
        <p>{shapes[change.shape]}</p>
        <small>{change.before ? bytes(change.before.size) : 'No file'} → {change.after ? bytes(change.after.size) : 'no file'}
          {change.after?.blob && ' · Blob ' + shortId(change.after.blob)}</small>
      </>}
      {change.endings && <small>{endings ? 'Only line endings or the final newline differ.' : 'Line endings also differ.'}</small>}
      {change.shape === 'text' && change.hunks > 0 && <>
        <div className="td-change-sides" role="group" aria-label="Side">
          {sides.map(([value, label]) => <button type="button" key={value} aria-pressed={side === value}
            onClick={() => look(value)}>{label}</button>)}
        </div>
        {change.hunks > 1 && <div className="td-change-steps">
          <button type="button" disabled={!hunk} onClick={() => turn(hunk - 1)}>Previous change</button>
          <span aria-live="polite">{hunk + 1} of {change.hunks}</span>
          <button type="button" disabled={hunk >= loaded} onClick={() => turn(hunk + 1)}>Next change</button>
        </div>}
        <ol className="td-change-lines" aria-label={lines} tabIndex={0}>
          {rows.map((row, i) => <li key={i} data-kind={row.kind === '+' ? 'added' : row.kind === '-' ? 'removed' : undefined}>
            <span>{row.kind === '-' ? row.old : row.new}</span>
            <b aria-label={row.kind === '+' ? 'Added' : row.kind === '-' ? 'Removed' : undefined}>{row.kind === '-' ? '−' : row.kind}</b>
            <code>{row.text}{row.cut && <em> … line cut</em>}</code>
          </li>)}
        </ol>
        {!rows.length && <small>{side === 'before' ? 'Nothing was here before.' : 'Nothing is left here.'}</small>}
        {partial && <button type="button" disabled={busy} onClick={() => void more()}>More lines</button>}
      </>}
      {change.declarations && change.declarations.length > 0 && <section aria-label="Changed declarations">
        <strong>Declarations</strong>
        <ul>{change.declarations.map((row, i) => <li key={i}>
          <button type="button" aria-pressed={chosen === row} onClick={() => select(row)}>
            {verbs[row.change]} {[row.owner, row.name].filter(Boolean).join('.')}
            <small>{row.kind} · L{row.line} · +{row.added} −{row.removed}{row.uncertain && ' · Name repeats, match uncertain'}</small>
          </button>
        </li>)}</ul>
        {change.declarationsOmitted > 0 && <small>{change.declarationsOmitted} more not listed.</small>}
      </section>}
      {change.shape === 'text' && change.hunks > 0 && !change.declarations && <small>Declarations are not analyzed for this file type.</small>}
      {change.outside && (change.outside.added > 0 || change.outside.removed > 0) &&
        <small>+{change.outside.added} −{change.outside.removed} outside any declaration</small>}
      {chosen && <section aria-label={'Follow ' + chosen.name}>
        {roomy && !outdated ? <>
          <button type="button" onClick={() => enter(chosen, here())}>Enter {chosen.name}</button>
          <button type="button" disabled={busy} onClick={() => void findReach(chosen)}>Callers and tests of {chosen.name}</button>
        </> : <small>{chosen.change === 'removed' ? 'It has no room now. Its callers cannot be read from the current file.'
          : 'This version of the declaration has no room in the current file.'}</small>}
        {reach && ([['Callers', reach.callers], ['Tests', reach.tests]] as const).map(([title, list]) => <div key={title}>
          <strong>{title}</strong>
          {!list.length && <small>None found. {reach.limited ? 'Only part of the checkout was read.' : 'Static links can miss some.'}</small>}
          <ul>{list.map((row, i) => <li key={i}>
            <button type="button" disabled={busy} onClick={() => void go(row, chosen)}>
              {travels && row.path !== path ? 'Walk to ' : 'Open '}{row.name}<small>{row.path} · L{row.line}</small>
            </button>
          </li>)}</ul>
        </div>)}
        {reach && <small>{reach.selection === 'symbol_ambiguous' ? 'Several declarations share this name. ' : ''}Static links from TraceDecay. They do not show that code ran.</small>}
      </section>}
      <section aria-label="How far it got">
        <strong>How far it got</strong>
        <dl className="td-change-stages">{stages.map(stage => <div key={stage.key} data-stage={stage.key} data-standing={stage.standing}>
          <dt>{stage.title}<b>{standings[stage.standing]}</b></dt>
          {stage.notes.map((note, i) => <dd key={i}>{note}</dd>)}
        </div>)}</dl>
      </section>
      {inspect && <button type="button" onClick={inspect}>Inspect working file</button>}
    </div>}
  </div>;
}
