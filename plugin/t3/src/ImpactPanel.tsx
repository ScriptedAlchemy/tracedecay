import type { LinkedWork } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import { activitySummary } from '../../../dashboard/src/workspaces/agents/squad/village/work.ts';
import { useFeatureClient } from '@t3tools/plugin-api/feature-client';
import type { WorkspacePanelProps } from '@t3tools/plugin-api/ui';
import { useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react';
import { maxDecisionPathLength } from './core/path.ts';
import { openImpactSource } from './impactSource.ts';
import { Review } from './curation/Review.tsx';
import { Retraction } from './Retraction.tsx';
import { readRepositories } from './codeQueryDefinition.ts';
import { decisionDomain, readImpact, remember } from './impact.ts';
import { identity } from './schema.ts';
import './ImpactPanel.css';

type Report = typeof readImpact.output.Type;
type Pending = { id: string; input: typeof remember.input.Type };
type Ready = Extract<Report['analysis'], { state: 'ready' }>;
type InspectionOwner = 'review' | 'retraction';
/** `repository` is the ID impact read from. A save and its feedback name the same one. */
type Inspection = { report: Report; token: object; owner?: InspectionOwner; repository?: string };
type Choice = { id: string; name: string };

const status = {
  'invalid-path': 'Use a path relative to the repository root.',
  changed: 'Source changed during inspection. Inspect again for a current snapshot.',
  unavailable: 'Native analysis is unavailable for this checkout.',
  missing: 'The source is missing, excluded or outside the supported file limits.',
  unindexed: 'This file could not be indexed.',
  'repository-required': 'This project holds several repositories. Choose the repository that contains this file.',
};
/** Why a request ended that nobody cancelled and no newer one replaced. */
const paused = 'paused';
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

export function ImpactPanel({ scope, actions, inspectFile, work }: Pick<WorkspacePanelProps, 'scope'> & {
  actions: Pick<WorkspacePanelProps['actions'], 'openSource'>;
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
  const [inspection, setInspection] = useState<Inspection>();
  const [note, setNote] = useState('');
  const [pending, setPending] = useState<Pending>();
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState<'read' | 'save'>();
  const [repository, setRepository] = useState<string>();
  const [choices, setChoices] = useState<readonly Choice[]>();
  const active = useRef<AbortController | null>(null);
  const currentInspection = useRef<Inspection>(undefined);
  const latestJump = useRef(0);
  // A visit to another project pauses these effects. The inspection on show is current again after it.
  useLayoutEffect(() => {
    currentInspection.current = inspection;
    return () => {
      currentInspection.current = undefined;
      latestJump.current++;
      active.current?.abort(paused);
    };
  }, []);
  const report = inspection?.report;
  const locked = inspection?.owner !== undefined;
  const analysis = report?.analysis;
  const canSave = client.commandAvailability(identity, decisionDomain.localId, remember, scope).available;

  const [changed, setChanged] = useState<{ analysis: Ready; path: string }>();
  const stale = changed?.analysis === analysis ? changed : undefined;
  function publishInspection(next: Inspection | undefined) {
    currentInspection.current = next;
    setInspection(next);
  }
  function clearInspection() {
    latestJump.current++;
    setChanged(undefined);
    publishInspection(undefined);
  }
  function invalidateInspection(notice: string) {
    // A command may finish after its inspection was replaced.
    if (!inspection || currentInspection.current?.token !== inspection.token) return;
    clearInspection();
    setMessage(notice);
  }
  function lockInspection(owner: InspectionOwner, take: boolean) {
    const current = currentInspection.current;
    if (!current || current.token !== inspection?.token || (take ? current.owner !== undefined : current.owner !== owner))
      return false;
    if (take) latestJump.current++;
    publishInspection({ report: current.report, token: current.token, ...(take && { owner }),
      ...(current.repository && { repository: current.repository }) });
    return true;
  }
  async function open(path: string, line?: number, sha256?: string, current = false) {
    const held = currentInspection.current;
    if (analysis?.state !== 'ready' || !held || held.token !== inspection?.token || held.owner || (stale && !current)) return;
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
    if (pending || currentInspection.current?.owner || (active.current && busy !== 'read')) return;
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

  function readReport(file: string, query: string, signal: AbortSignal, chosen: string | undefined) {
    return client.invoke(identity, readImpact,
      { path: file.trim(), ...(query.trim() && { symbol: query.trim() }), ...(pr && { linkedPullRequest: pr }),
        ...(chosen && { repository: chosen }) },
      { scope, signal, deadlineMs: 30000 });
  }

  // The folder's repositories are listed only once a read asks which one to use.
  async function listRepositories(signal: AbortSignal) {
    if (choices) return;
    const listed = await client.invoke(identity, readRepositories, {}, { scope, signal });
    if (!signal.aborted && listed.ok) setChoices(listed.value.repositories);
  }

  async function inspect(file = path, query = symbol, chosen = repository) {
    if (!container.current?.open || active.current || pending || currentInspection.current?.owner) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy('read');
    clearInspection();
    setMessage('Inspecting the current worktree…');
    try {
      const response = await readReport(file, query, controller.signal, chosen);
      controller.signal.throwIfAborted();
      if (response.ok) {
        publishInspection({ report: response.value, token: {}, ...(chosen && { repository: chosen }) });
        setMessage('');
        if (response.value.analysis.state === 'repository-required') await listRepositories(controller.signal);
      } else setMessage(response.code === 'invalid-input' ? status['invalid-path'] : 'Unable to read this worktree. Try again.');
    } catch {
      if (controller.signal.reason === paused) setMessage('The inspection stopped when you left this project. Inspect again.');
      else if (!controller.signal.aborted) setMessage('The connection was interrupted. Try again.');
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(undefined);
      }
    }
  }

  async function save() {
    if (!container.current?.open || active.current || currentInspection.current?.owner ||
      !report || analysis?.state !== 'ready' || (!pending && (!canSave || stale))) return;
    const request = pending ?? {
      id: crypto.randomUUID(),
      input: { path: analysis.path, digest: analysis.digest, worktree: analysis.worktree,
        note: note.trim(), projectRevision: report.projectRevision,
        ...(inspection?.repository && { repository: inspection.repository }) },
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
      controller.signal.throwIfAborted();
      if (result.ok) {
        acknowledged = true;
        setPending(undefined);
        setNote('');
        clearInspection();
        if (!container.current?.open) {
          setMessage(refreshNeeded);
          return;
        }
        setMessage(saved + ' Refreshing project decisions…');
        const refreshed = await readReport(request.input.path, symbol, controller.signal, request.input.repository);
        controller.signal.throwIfAborted();
        if (!refreshed.ok || refreshed.value.analysis.state !== 'ready' ||
          refreshed.value.analysis.worktree !== request.input.worktree) {
          setMessage(refreshNeeded);
          return;
        }
        publishInspection({ report: refreshed.value, token: {},
          ...(request.input.repository && { repository: request.input.repository }) });
        setMessage(refreshed.value.decisions.some(item => item.revision === result.value.decisionRevision)
          ? saved : saved + ' This decision is unavailable in the current history.');
      } else if (result.uncertain || (pending && result.code === 'unavailable')) setMessage(uncertain);
      else {
        setPending(undefined);
        clearInspection();
        setMessage('Decision was not saved. Inspect the latest snapshot before retrying.');
      }
    } catch {
      if (!controller.signal.aborted || controller.signal.reason === paused) setMessage(acknowledged ? refreshNeeded : uncertain);
    } finally {
      active.current = null;
      setBusy(undefined);
    }
  }

  const checks = !stale && report?.linkedChecks;
  return <details ref={container} className="td-impact">
    <summary>Code impact and decisions</summary>
    <form onSubmit={event => { event.preventDefault(); void inspect(); }}>
      <fieldset disabled={!!busy || !!pending || locked}>
        <label>Repository path<input required maxLength={maxDecisionPathLength} value={path} placeholder="src/lib.rs"
          onChange={event => { setPath(event.target.value); clearInspection(); setNote(''); setMessage(''); }} /></label>
        <label>Symbol (optional)<input maxLength={256} value={symbol}
          onChange={event => { setSymbol(event.target.value); clearInspection(); setMessage(''); }} /></label>
        {prs.length > 0 && <label>Compare checks
          <select value={pr ? link : ''} onChange={e => { setLink(e.target.value); clearInspection(); setMessage(''); }}>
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
    {!!choices?.length && <label>
      Repository
      <select value={repository ?? ''} disabled={!!busy || !!pending} onChange={event => {
        const chosen = event.target.value || undefined;
        setRepository(chosen);
        if (chosen) void inspect(path, symbol, chosen);
      }}>
        <option value="">Choose a repository</option>
        {choices.map(choice => <option key={choice.id} value={choice.id}>{choice.name}</option>)}
      </select>
    </label>}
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
          {...(inspection?.repository && { repository: inspection.repository })}
          retracting={inspection?.owner === 'retraction'} openFile={open}
          lockInspection={take => lockInspection('review', take)} invalidateInspection={invalidateInspection} />
        <Retraction report={report} scope={scope} disabled={!!busy || !!pending || locked}
          lock={take => lockInspection('retraction', take)} invalidate={invalidateInspection} />
        {analysis?.state === 'ready' && !pending && !canSave && <p>Saving decisions is unavailable in this conversation.</p>}
      </>}
      {analysis?.state === 'ready' && (pending || canSave) && <form onSubmit={event => { event.preventDefault(); void save(); }}>
        <label>Decision for this file<textarea value={note} maxLength={768} required disabled={!!busy || !!pending || locked}
          onChange={event => setNote(event.target.value)} /></label>
        <button disabled={!!busy || locked || !note.trim() || (!!stale && !pending)}>{pending ? 'Retry same save' : 'Save decision'}</button>
      </form>}
    </section>}
  </details>;
}
