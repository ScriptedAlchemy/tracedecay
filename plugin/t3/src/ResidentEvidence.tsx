import { useFeatureClient } from '@t3tools/plugin-api/feature-client';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Actor } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import {
  attribute, editedPaths, expandRun, maxResidentPaths, readResidentLineage, residentSources,
  type Attribution, type CreditedEdit, type EditedPath, type LineageRead, type ReadFailure, type ResidentScope,
  type ResidentSource, type RunExpansion,
} from './residentEvidence.ts';
import './ResidentEvidence.css';

type Props = { scope: ResidentScope; actor: Actor; stale: boolean };
type Trace = { state: 'reading' | 'unavailable' } | { state: 'done'; attribution: Attribution };

const failureText: Record<ReadFailure, string> = {
  'not-authorized': 'T3 has not granted this read here',
  unavailable: 'unavailable',
  stale: 'changed while reading',
  'identity-mismatch': 'reply did not match the requested file or thread',
  cancelled: 'cancelled',
};
const runText: Record<Exclude<RunExpansion['state'], 'ready'>, string> = {
  ...failureText,
  off: 'Summaries are off for this project.',
  'not-found': 'This run has no summary. Nothing was generated.',
  'source-changed': 'A message of this run changed or is gone. The summary is hidden.',
  unverified: 'The summary did not match this thread. It is hidden.',
  unavailable: 'The summary could not be read.',
};

const sourceLabel = (source: ResidentSource) => source.via === 'thread' ? 'this thread' : 'delegated thread';

function RunSummary({ client, scope, edit, stale }: {
  client: ReturnType<typeof useFeatureClient>; scope: ResidentScope; edit: CreditedEdit; stale: boolean;
}) {
  const [expansion, setExpansion] = useState<RunExpansion | 'reading'>();
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    if (!stale) return;
    active.current?.abort();
    setExpansion(undefined);
  }, [stale]);
  const run = edit.run;
  if (!run) return <p className="td-resident-note">No run was recorded for this edit.</p>;
  async function open() {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setExpansion('reading');
    const result = await expandRun(client, scope, edit.source, run!.id, controller.signal);
    if (!controller.signal.aborted) setExpansion(result);
  }
  return <>
    <p>Run <code>{run.id}</code> · {run.status.replaceAll('_', ' ')}{' '}
      <button type="button" disabled={stale || expansion === 'reading'} aria-expanded={typeof expansion === 'object'}
        onClick={() => typeof expansion === 'object' ? setExpansion(undefined) : void open()}>
        {typeof expansion === 'object' ? 'Hide run summary' : 'Expand run summary'}
      </button>
    </p>
    <div role="status" aria-live="polite" aria-busy={expansion === 'reading'}>
      {expansion === 'reading' && 'Checking the saved summary and its cited messages…'}
      {typeof expansion === 'object' && expansion.state !== 'ready' && runText[expansion.state]}
    </div>
    {typeof expansion === 'object' && expansion.state === 'ready' &&
      <section aria-label={`Summary of run ${run.id}`}>
        <ol>{expansion.summary.statements.map(({ text }, index) => <li key={index}>{text}</li>)}</ol>
        {expansion.summary.originals.map(({ source, offset, text }) => <blockquote key={`${source}/${offset}`}>{text}</blockquote>)}
        {(expansion.summary.next || expansion.summary.sources.some(({ whole }) => !whole)) && <p className="td-resident-note">Some cited text was shortened or omitted.</p>}
        <p className="td-resident-note">A run summary describes the whole run, not this edit alone.</p>
      </section>}
  </>;
}

function EditRow({ client, scope, edit, stale }: {
  client: ReturnType<typeof useFeatureClient>; scope: ResidentScope; edit: CreditedEdit; stale: boolean;
}) {
  const hunks = Object.entries(edit.hunks).map(([state, count]) => `${count} ${state}`).join(', ');
  return <li aria-label={`Recorded edit ${edit.itemId}`}>
    <p>{edit.action}{edit.previousPath && <> from <code>{edit.previousPath}</code></>} · {sourceLabel(edit.source)}
      {hunks && ` · hunks: ${hunks}`}</p>
    {edit.symbols.length > 0
      ? <ul aria-label="Current symbols">{edit.symbols.map(symbol => <li key={symbol.id}>
        <code>{symbol.qualifiedName}</code> · line {symbol.startLine}
      </li>)}</ul>
      : <p className="td-resident-note">No saved change maps to a current declaration.</p>}
    <RunSummary client={client} scope={scope} edit={edit} stale={stale} />
  </li>;
}

function PathRow({ client, scope, actor, path, sources, stale }: {
  client: ReturnType<typeof useFeatureClient>; scope: ResidentScope; actor: Actor; path: EditedPath;
  sources: readonly ResidentSource[]; stale: boolean;
}) {
  const [trace, setTrace] = useState<Trace>();
  const active = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    if (!stale) return;
    active.current?.abort();
    setTrace(undefined);
  }, [stale]);
  async function run() {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setTrace({ state: 'reading' });
    const reads: LineageRead[] = [];
    for (const source of sources) {
      reads.push(await readResidentLineage(client, scope, source, path.path, controller.signal));
      if (controller.signal.aborted) return;
    }
    const attribution = await attribute(scope, path, reads).catch(() => null);
    if (!attribution) {
      if (!controller.signal.aborted) setTrace({ state: 'unavailable' });
      return;
    }
    if (!controller.signal.aborted) setTrace({ state: 'done', attribution });
  }
  const done = trace?.state === 'done' ? trace.attribution : undefined;
  return <li aria-label={`Edited file ${path.path}`}>
    <p><code>{path.path}</code> · {path.edits} observed {path.edits === 1 ? 'edit' : 'edits'}{' '}
      <button type="button" disabled={stale || trace?.state === 'reading'} onClick={() => void run()}>
        {done ? 'Trace again' : 'Trace symbols'}
      </button>
    </p>
    <div role="status" aria-live="polite" aria-busy={trace?.state === 'reading'}>
      {trace?.state === 'reading' && 'Reading recorded edits and the current file…'}
      {trace?.state === 'unavailable' && 'Could not verify the recorded edits. Try again in a secure browser context.'}
      {done && <>
        {done.edits.length === 0 && <p>None of this resident’s observed edits were returned for this file.</p>}
        {done.checkout !== 'verified' && <p>The current checkout could not be verified. No symbol is credited from it.</p>}
        {done.partial && <p>Coverage is partial.{done.unmatched > 0 && ` ${done.unmatched} observed ${done.unmatched === 1 ? 'edit was' : 'edits were'} not returned.`}</p>}
        {done.uncredited > 0 && <p className="td-resident-note">{done.uncredited} other recorded {done.uncredited === 1 ? 'edit belongs' : 'edits belong'} to other work.</p>}
        {done.failures.map(({ source, reason }, index) =>
          <p key={index}>Read from {sourceLabel(source)}: {failureText[reason]}.</p>)}
        {done.gaps.length > 0 && <p className="td-resident-note">Gaps: {done.gaps.join(', ')}</p>}
      </>}
    </div>
    {done && done.edits.length > 0 && <ul aria-label={`Recorded edits to ${path.path} by ${actor.name}`}>
      {done.edits.map(edit => <EditRow key={edit.key} client={client} scope={scope} edit={edit} stale={stale} />)}
    </ul>}
  </li>;
}

function Body({ scope, actor, stale }: Props) {
  const client = useFeatureClient();
  const sources = useMemo(() => residentSources(actor, scope), [actor, scope]);
  const { paths, checkpoints, incomplete, unsafe } = useMemo(() => editedPaths(actor), [actor]);
  if (sources === null) return <p>This resident has no thread identity, so its edits cannot be traced.</p>;
  const shown = paths.slice(0, maxResidentPaths);
  return <>
    <p className="td-resident-note">A recorded edit shows what a tool reported. It does not establish authorship.
      Each read checks the current checkout and never starts a model run.</p>
    {stale && <p role="status">Squad evidence is stale. Tracing is paused and earlier results are hidden.</p>}
    {paths.length === 0 && <p>No completed file edits are available to trace.</p>}
    {shown.length > 0 && <ul aria-label={`Files edited by ${actor.name}`}>
      {/* The same observed edit can lose a source when the resident's parent changes. */}
      {shown.map(path => <PathRow key={JSON.stringify([sources, path.path, [...path.observationIds].sort()])} client={client}
        scope={scope} actor={actor} path={path} sources={sources} stale={stale} />)}
    </ul>}
    {paths.length > shown.length && <p className="td-resident-note">{paths.length - shown.length} more files are not listed.</p>}
    {(checkpoints > 0 || incomplete > 0 || unsafe > 0) && <p className="td-resident-note">
      {checkpoints > 0 && `${checkpoints} checkpoint ${checkpoints === 1 ? 'entry is' : 'entries are'} not counted as edits. `}
      {incomplete > 0 && `${incomplete} file ${incomplete === 1 ? 'change did' : 'changes did'} not complete. `}
      {unsafe > 0 && `${unsafe} ${unsafe === 1 ? 'path was' : 'paths were'} not traceable.`}
    </p>}
  </>;
}

/** On-demand evidence for one selected resident. Nothing is read until a file is traced. */
export function ResidentEvidence(props: Props) {
  const { scope, actor } = props;
  // A different resident or panel scope starts closed with no earlier results.
  return <Disclosure key={JSON.stringify([scope.environmentId, scope.projectId, scope.threadId, actor.id])} {...props} />;
}

function Disclosure(props: Props) {
  const [open, setOpen] = useState(false);
  return <details className="td-resident" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Edit evidence</summary>
    {open && <Body {...props} />}
  </details>;
}
