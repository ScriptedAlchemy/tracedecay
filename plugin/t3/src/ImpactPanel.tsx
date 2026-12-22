import type { LinkedWork } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import { activitySummary } from '../../../dashboard/src/workspaces/agents/squad/village/work.ts';
import { useFeatureClient } from '@t3tools/plugin-api/feature-client';
import type { WorkspacePanelProps } from '@t3tools/plugin-api/ui';
import { useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react';
import { openImpactSource } from './impactSource.ts';
import { Review } from './curation/Review.tsx';
import { Retraction } from './Retraction.tsx';
import { decisionDomain, readImpact, remember } from './impact.ts';
import { identity } from './schema.ts';
import './ImpactPanel.css';

type Report = typeof readImpact.output.Type;
type Pending = { id: string; input: typeof remember.input.Type };
type Ready = Extract<Report['analysis'], { state: 'ready' }>;

const status = {
  'invalid-path': 'Use a path relative to the repository root.',
  changed: 'Source changed during inspection. Inspect again for a current snapshot.',
  unavailable: 'Native analysis is unavailable for this checkout.',
  missing: 'The source is missing, excluded or outside the supported file limits.',
  unindexed: 'This file could not be indexed.',
};
type OpenFile = (path: string, line?: number, sha256?: string) => void;

function Candidates({ analysis, open }: { analysis: Ready; open: OpenFile | undefined }) {
  const { coverage } = analysis;
  const ambiguous = analysis.selection === 'symbol_ambiguous';
  const missing = analysis.selection === 'symbol_not_found';
  return <>
    <p>Partial snapshot · {coverage.filesIndexed} of {coverage.filesListed} supplied files indexed
      {analysis.omitted > 0 && ` · ${analysis.omitted} omitted`}</p>
    {ambiguous && <p>Multiple definitions found. Enter a qualified symbol to see its impact.</p>}
    {missing && <p>That symbol was not found in this file.</p>}
    {!missing && (['symbols', 'callers', 'tests'] as const).map(group => {
      if (ambiguous && group !== 'symbols') return null;
      const entries = analysis[group];
      return <section key={group}>
        <strong>{{ symbols: 'Definitions', callers: 'Direct callers', tests: 'Tests that may reach this code' }[group]}</strong>
        {group === 'tests' && coverage.testAttributionLimited
          ? <p>Test attribution exceeded its work budget.</p>
          : entries.length === 0 ? <p>No candidates in this snapshot.</p>
          : <ul>{entries.map(row => {
            const qualified = 'qualifiedName' in row ? row.qualifiedName : undefined;
            return <li key={JSON.stringify(row)}>
              {qualified && <code>{qualified}</code>}{' '}
              <button type="button" className="td-impact-entry" disabled={!open}
                aria-label={qualified ? 'Open ' + qualified + ' at line ' + row.line : undefined}
                onClick={() => open?.(row.path, row.line, row.sha256)}>
                {qualified ? 'Open line ' + row.line : <>{row.name} <code>{row.path}:{row.line}</code></>}
              </button>
            </li>;
          })}</ul>}
      </section>;
    })}
    {!!analysis.importers?.length && <section>
      <strong>Files that import this module</strong>
      <ul>{analysis.importers.map(row => <li key={row.path}>
        <button type="button" className="td-impact-entry" disabled={!open} onClick={() => open?.(row.path, row.line, row.sha256)}>
          <code>{row.path}:{row.line}</code>
        </button>
      </li>)}</ul>
    </section>}
    {coverage.resultLimitReached && <p>The result limit was reached. Narrow the search to one symbol.</p>}
    <details><summary>Snapshot details</summary>
      <p>Generation <code>{analysis.generation}</code></p>
      <p>HEAD <code>{analysis.head ?? 'No commit'}</code></p>
      <p>File SHA-256 <code>{analysis.digest}</code></p>
      <p>Static candidates · {coverage.edgeAbstentions} unresolved edges · test coverage {coverage.testAttributionLimited ? 'limited' : coverage.testProviderState}</p>
    </details>
  </>;
}

export function ImpactPanel({ scope, actions, inspectFile, work }: Pick<WorkspacePanelProps, 'scope' | 'actions'> & {
  inspectFile: Ref<(path: string, symbol?: string) => void>;
  work: readonly LinkedWork[];
}) {
  const container = useRef<HTMLDetailsElement>(null);
  const [link, setLink] = useState('');
  const prs = work.filter(item => item.kind === 'pr').filter(item => item.linkKey);
  const pr = prs.find(item => item.id === link)?.linkKey;

  const client = useFeatureClient();
  const [path, setPath] = useState('');
  const [symbol, setSymbol] = useState('');
  const [report, setReport] = useState<Report>();
  const [note, setNote] = useState('');
  const [pending, setPending] = useState<Pending>();
  const [feedbackLocked, setFeedbackLocked] = useState(false);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState<'read' | 'save'>();
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const analysis = report?.analysis;
  const canSave = client.commandAvailability(identity, decisionDomain.localId, remember, scope).available;

  const [changed, setChanged] = useState<{ analysis: Ready; path: string }>();
  const stale = changed?.analysis === analysis ? changed : undefined;
  const latestJump = useRef(0);
  function lockInspection(locked: boolean) {
    if (locked) latestJump.current++;
    setFeedbackLocked(locked);
  }
  async function open(path: string, line?: number, sha256?: string, current = false) {
    if (analysis?.state !== 'ready' || feedbackLocked || (stale && !current)) return;
    const jump = ++latestJump.current;
    setMessage('');
    const result = await openImpactSource(actions, scope, analysis, { path, ...(line !== undefined && { line }),
      ...(sha256 !== undefined && { sha256 }), ...(current && { current }) });
    if (jump !== latestJump.current) return;
    if (result.status === 'completed') return;
    if (result.status === 'refused' && result.reason === 'source-changed') {
      setChanged({ analysis, path });
      return;
    }
    const reason = result.status === 'refused' ? result.reason : undefined;
    setMessage(reason === 'scope-mismatch' ? 'T3 could not verify the inspected checkout.'
      : reason === 'permission-denied' ? 'T3 denied access to this file.'
      : 'This file is unavailable in the current conversation.');
  }

  useImperativeHandle(inspectFile, () => (file, selected = '') => {
    if (!container.current) return;
    container.current.open = true;
    container.current.querySelector('summary')?.focus();
    container.current.scrollIntoView({ block: 'start' });
    if (pending || feedbackLocked || (active.current && busy !== 'read')) return;
    if (note.trim()) {
      setMessage('Finish the current decision or clear the draft before switching files.');
      return;
    }
    // A newly selected door supersedes an outstanding read. A save or
    // an unresolved draft keeps ownership of the panel.
    active.current?.abort();
    active.current = null;
    setPath(file);
    setSymbol(selected);
    void inspect(file, selected);
  });

  function readReport(file: string, query: string, signal: AbortSignal) {
    return client.invoke(identity, readImpact,
      { path: file.trim(), ...(query.trim() && { symbol: query.trim() }), ...(pr && { linkedPullRequest: pr }) },
      { scope, signal, deadlineMs: 30000 });
  }

  async function inspect(file = path, query = symbol) {
    if (!container.current?.open || active.current || pending || feedbackLocked) return;
    const controller = new AbortController();
    active.current = controller;
    latestJump.current++;
    setChanged(undefined);
    setBusy('read');
    setReport(undefined);
    setMessage('Inspecting the current worktree…');
    try {
      const response = await readReport(file, query, controller.signal);
      if (controller.signal.aborted) return;
      if (response.ok) {
        setReport(response.value);
        setMessage('');
      } else setMessage(response.code === 'invalid-input' ? status['invalid-path'] : 'Unable to read this worktree. Try again.');
    } catch {
      if (!controller.signal.aborted) setMessage('The connection was interrupted. Try again.');
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(undefined);
      }
    }
  }

  async function save() {
    if (!container.current?.open || active.current || feedbackLocked ||
      !report || analysis?.state !== 'ready' || (!pending && (!canSave || stale))) return;
    const request = pending ?? {
      id: crypto.randomUUID(),
      input: { path: analysis.path, digest: analysis.digest, worktree: analysis.worktree,
        note: note.trim(), projectRevision: report.projectRevision },
    };
    const controller = new AbortController();
    active.current = controller;
    setBusy('save');
    setPending(request);
    setMessage('Saving decision…');
    const uncertain = 'Save status unknown. Retry this same decision to recover its receipt.';
    const saved = 'Decision saved against this snapshot.';
    const refreshNeeded = saved + ' Inspect again to check the current history.';
    let acknowledged = false;
    try {
      const result = await client.command(identity, decisionDomain.localId, remember, request.input,
        { scope, commandId: request.id, signal: controller.signal });
      if (controller.signal.aborted) return;
      if (result.ok) {
        acknowledged = true;
        setPending(undefined);
        setNote('');
        setReport(undefined);
        if (!container.current?.open) {
          setMessage(refreshNeeded);
          return;
        }
        setMessage(saved + ' Refreshing project decisions…');
        const refreshed = await readReport(request.input.path, symbol, controller.signal);
        if (controller.signal.aborted) return;
        if (!refreshed.ok || refreshed.value.analysis.state !== 'ready' ||
          refreshed.value.analysis.worktree !== request.input.worktree) {
          setMessage(refreshNeeded);
          return;
        }
        setReport(refreshed.value);
        setMessage(refreshed.value.decisions.some(item => item.revision === result.value.decisionRevision)
          ? saved : saved + ' This decision is unavailable in the current history.');
      } else if (result.uncertain || (pending && result.code === 'unavailable')) setMessage(uncertain);
      else if (result.pluginError?.reason === 'credentials') {
        setPending(undefined);
        setNote(result.pluginError.note);
        setMessage('Decision was not saved because the note appears to contain a credential. ' +
          'The credential was removed from the draft below. Reword the note or save it as shown.');
      } else {
        setPending(undefined);
        setReport(undefined);
        setMessage('Decision was not saved. Inspect the latest snapshot before retrying.');
      }
    } catch {
      if (!controller.signal.aborted) setMessage(acknowledged ? refreshNeeded : uncertain);
    } finally {
      active.current = null;
      setBusy(undefined);
    }
  }

  const checks = !stale && report?.linkedChecks;
  return <details ref={container} className="td-impact">
    <summary>Code impact and decisions</summary>
    <form onSubmit={event => { event.preventDefault(); void inspect(); }}>
      <fieldset disabled={!!busy || !!pending || feedbackLocked}>
        <label>Repository path<input required maxLength={360} value={path} placeholder="src/lib.rs"
          onChange={event => { setPath(event.target.value); setReport(undefined); setNote(''); setMessage(''); }} /></label>
        <label>Symbol (optional)<input maxLength={256} value={symbol}
          onChange={event => { setSymbol(event.target.value); setReport(undefined); setMessage(''); }} /></label>
        {prs.length > 0 && <label>Compare checks
          <select value={pr ? link : ''} onChange={e => { setLink(e.target.value); setReport(undefined); setMessage(''); }}>
            <option value="">No comparison</option>
            {prs.map(item => <option key={item.id} value={item.id}>{item.scope} {item.key}</option>)}
          </select></label>}
        <button disabled={!path.trim()}>Inspect</button>
      </fieldset>
      {busy === 'read' && <button type="button" onClick={() => { active.current?.abort(); setMessage('Cancelled.'); }}>Cancel</button>}
    </form>
    {message && <p role="status">{message}</p>}
    {stale && <p role="status">
      The source changed since inspection. Inspect again for current results.{' '}
      <button type="button" disabled={!actions.openSource} onClick={() => void open(stale.path, undefined, undefined, true)}>
        Open current file without a line
      </button>
    </p>}
    {analysis?.state === 'ready' && !stale && <>
      {actions.openSource
        ? <button type="button" onClick={() => void open(analysis.path)}>Open inspected file</button>
        : <p>Source navigation is unavailable for this checkout.</p>}
    </>}
    {analysis && (analysis.state === 'ready'
      ? !stale && <Candidates analysis={analysis} open={actions.openSource && open} />
      : <p>{status[analysis.state]}</p>)}
    {checks && <section>
      <strong>Linked pull request checks</strong>
      {checks.state === 'observed' ? <>
        <p>{checks.linkKey.repository} #{checks.linkKey.number} · {checks.pullRequestState ?? 'PR state unknown'} · {checks.parts.find(part => part.part === 'checks')?.state === 'observed' ? checks.counts.map(c => c.count + ' ' + c.status).join(' · ') || 'No checks reported' : 'Checks unavailable'}</p>
        <p>Pull request head <code>{checks.headSha ?? 'Unknown'}</code>{checks.headRef && <> on <code>{checks.headRef}</code></>}{checks.baseRef && <> · base <code>{checks.baseRef}</code></>} · Compared with the local commit {checks.comparedToLocalCommit}</p>
        <p>Checks observed {checks.observedAt !== null ? new Date(checks.observedAt).toLocaleString() : 'time unavailable'} · Detail observed {checks.detailObservedAt !== null ? new Date(checks.detailObservedAt).toLocaleString() : 'time unavailable'}</p>
        {checks.checksCommit === null ? <p>Check target unknown.</p> : (
          <p>
            Check target <code>{checks.checksCommit}</code>
            {checks.checksBase === null ? ' · base commit not reported' : <> · base <code>{checks.checksBase}</code> when observed</>}
            {checks.checksMatchHead === 'different' ? ' · not the current pull request head' : checks.checksMatchHead === 'unknown' ? ' · pull request head unknown' : ''}
            {' · '}Compared with the local commit {checks.checksTargetCommit} · CI checkout unverified
          </p>
        )}
        <p>{activitySummary(checks)}</p>
        <small>{checks.parts.map(part => part.part + ' ' + part.state).join(' · ')} · {checks.incomplete ? 'Incomplete results' : 'Partial coverage'}. Uncommitted edits are outside this comparison.</small>
      </> : <p>Checks {checks.state}</p>}
    </section>}
    {report && <section>
      <strong>Project decisions</strong>
      {!stale && <>
        <Review report={report} scope={scope} container={container} disabled={!!busy || !!pending}
          openFile={open} lockInspection={lockInspection}
          invalidateInspection={notice => { setReport(undefined); setMessage(notice); }} />
        <Retraction report={report} scope={scope} disabled={!!busy || !!pending || feedbackLocked}
          lock={lockInspection} invalidate={notice => { setReport(undefined); setMessage(notice); }} />
        {analysis?.state === 'ready' && !pending && !canSave && <p>Saving decisions is unavailable in this conversation.</p>}
      </>}
      {analysis?.state === 'ready' && (pending || canSave) && <form onSubmit={event => { event.preventDefault(); void save(); }}>
        <label>Decision for this file<textarea value={note} maxLength={768} required disabled={!!busy || !!pending || feedbackLocked}
          onChange={event => setNote(event.target.value)} /></label>
        <button disabled={!!busy || feedbackLocked || !note.trim() || (!!stale && !pending)}>{pending ? 'Retry same save' : 'Save decision'}</button>
      </form>}
    </section>}
  </details>;
}
