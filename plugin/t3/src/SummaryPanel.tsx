import { GenerationChoice, selectedModel } from './GenerationChoice.tsx';
import { useFeatureClient } from '@t3tools/plugin-api/feature-client';
import type { WorkspacePanelProps } from '@t3tools/plugin-api/ui';
import * as Schema from 'effect/Schema';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  configureHostedSummary, hostedSummaryDomain, hostedSummaryHistoryDefinition, hostedSummarySourceDefinition, maxPausedRuns,
  keepsSteps, maxModelCalls, readHostedSummary, resumeHostedSummary,
  type SummaryCitation, type SummaryCoverage,
} from './lcm/hostedDefinition.ts';
import { identity } from './schema.ts';
import './ImpactPanel.css';

type Props = Pick<WorkspacePanelProps, 'scope' | 'activity'>;
type Report = typeof readHostedSummary.output.Type;
type Configuration = typeof configureHostedSummary.input.Type;
type Change = { id: string; input: Configuration } | { id: string; resume: typeof resumeHostedSummary.input.Type };

const valid = Schema.is(configureHostedSummary.input);
const declined = 'T3 declined the change. Check the settings and try again.';

const validHistory = Schema.is(hostedSummaryHistoryDefinition.input);
type History = Extract<typeof hostedSummaryHistoryDefinition.output.Type, { state: 'ready' }>;
type LatestRun = NonNullable<Extract<Report, { state: 'ready' }>['latestRun']>;
type Paused = NonNullable<Extract<Report, { state: 'ready' }>['paused']>;
type Dismissal = NonNullable<Extract<Report, { state: 'ready' }>['dismissible']>[number];
type Turn = { ordinal: number; completedAt?: string | null | undefined };
const timeFormat = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
const dateFormat = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric' });

function turnName({ ordinal, completedAt }: Turn, prefix = 'Turn') {
  const name = `${prefix} ${ordinal}`;
  if (!completedAt) return name;
  const date = new Date(completedAt);
  if (!Number.isFinite(date.getTime())) return name;
  const day = date.toDateString() === new Date().toDateString() ? '' : dateFormat.format(date) + ' · ';
  return `${name} · ${day}${timeFormat.format(date)}`;
}

function sourceLabel(role: typeof SummaryCitation.Type['role'] | undefined) {
  if (role === 'agent') return 'Delegating agent';
  if (role === 'user') return 'User';
  return role === 'assistant' ? 'Assistant' : 'Message';
}

function Coverage({ coverage, includeTools }: { coverage: typeof SummaryCoverage.Type; includeTools: boolean }) {
  const sources = includeTools ? 'messages and tool results' : 'messages';
  const details = [
    coverage.omittedMessages && `${coverage.omittedMessages} eligible ${sources} omitted`,
    coverage.clippedMessages && `${coverage.clippedMessages} ${sources} excerpted`,
    coverage.redactedMessages && `${coverage.redactedMessages} sources had credentials removed`,
    coverage.excludedMessages && `${coverage.excludedMessages} messages outside the summary policy`,
    coverage.otherItems && `${coverage.otherItems} other timeline items excluded`,
  ].filter(Boolean);
  return details.length > 0 ? <p>Summary coverage is partial. {details.join(', ')}.</p> : null;
}

const skipCauses = {
  'no-verified-exchange': 'No verified exchange was available for this run.',
  'evidence-limit': 'This run exceeded the evidence read limit.',
  'prompt-limit': 'The run did not fit the summary size limits, so T3 sent no request for it.',
  'sources-changed': 'The sources changed before the summary could be saved.',
};

function LatestRunStatus({ run, completedAt }: { run: LatestRun; completedAt: string | undefined }) {
  const message = run.status === 'skipped' ? skipCauses[run.reason] : run.status === 'generation-failed' ? '' :
    `The run ended as ${run.status}.`;
  return <p>{turnName({ ordinal: run.ordinal, completedAt })} has no summary. {message}</p>;
}

const pauseCauses: Record<Paused['reason'], string> = {
  'background-off': 'Summaries are paused because model use is off for TraceDecay or paused for all plugins. T3 did not send the request. To allow it, open T3 Settings → Labs → Zack → Plugin model use.',
  'daily-limit': 'Summaries are paused because TraceDecay reached its daily model call limit. T3 did not send the request. The count resets at midnight on the T3 server.',
  'not-started': 'Summaries are paused because T3 did not start the next request. TraceDecay has no record of sending it.',
  'thread-busy': 'Summaries wait while this thread is working.',
  'checkout-changed': '',
  'thread-changed': 'Summaries are paused because this thread changed while T3 was starting the next request. T3 did not send it.',
  'model-unavailable': 'Summaries are paused because T3 could not use the selected model for the next step. T3 did not send the request.',
  stalled: 'A summary made no progress, and T3 recorded no reason.',
  waiting: '',
};
const pauseResumes: Partial<Record<Paused['reason'], string>> = {
  'background-off': 'Once model use is on, a',
  'daily-limit': 'After midnight, a',
  'model-unavailable': 'Once the model is available, a',
};
type Stopped = NonNullable<Extract<Report, { state: 'ready' }>['stopped']>[number];
const stopCauses: Record<Stopped['reason'], string> = {
  'sources-missing': 'T3 could not return the source run. Its saved steps are kept.',
  'text-changed': 'The changed source text no longer fits the saved request size.',
  'records-unreadable': 'TraceDecay could not read its saved records.',
  'restart-failed': 'It did not finish after you started it again. The provider may have charged for requests T3 sent.',
  ...skipCauses,
  interrupted: 'TraceDecay has no answer for its request. T3 may have sent it, so the provider may have charged for it.',
  'no-publication': 'It produced no usable summary. The provider may have charged for it.',
  'generator-unavailable': 'T3 could not use the selected model.',
  'answer-unusable': 'The model answered the next step, but the answer could not be used. You may have been charged. Requesting it again may cost you a second time.',
  'answer-lost': 'The next step has no saved answer. You may already have been charged for it. Requesting it again may cost you a second time. Your finished steps are kept.',
};
const count = (value: number, one: string, many: string) => `${value} ${value === 1 ? one : many}`;

function PausedStatus({ paused: { reason, resuming, runs, savedSteps, dropped }, suspended, current }: { paused: Paused; suspended: boolean; current: Turn | undefined }) {
  return <>
    {resuming ? <p>T3 is working on {current ? turnName(current, 'turn') : 'one summary'}. Refresh to check progress.</p>
      : runs > 0 && pauseCauses[reason] && <p>{pauseCauses[reason]}</p>}
    {savedSteps > 0 && <p>{count(savedSteps, 'finished step is', 'finished steps are')} saved and won’t be requested again.</p>}
    {dropped > 0 && <p>{count(dropped, 'older run was', 'older runs were')} left out because at most {maxPausedRuns} can wait.</p>}
    {runs > 0 && !suspended && <p>{pauseResumes[reason] ?? 'A'} run that completes or fails and leaves this thread quiet starts at most two summaries,
      newest first. Stopping a run starts none. Other runs wait until you continue them or another run completes.</p>}
  </>;
}

type Choice = { restart: Stopped['runId'] } | { resend: Stopped['runId'] };

// Starting these again would end the same way.
const settledCauses: readonly Stopped['reason'][] = ['sources-missing', 'no-verified-exchange', 'evidence-limit', 'prompt-limit'];
const calls = (slots: number) => slots === 0 ? 'no model calls' : `up to ${count(maxModelCalls(slots), 'model call', 'model calls')}`;
const unsent = 'T3 can count an unsent request toward the daily limit.';

function FinishedSteps({ scope, runId, saved }: Pick<Props, 'scope'> & Pick<Stopped, 'runId' | 'saved'>) {
  const client = useFeatureClient();
  const [texts, setTexts] = useState<readonly string[]>();
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  async function show(step: number) {
    request.current?.abort();
    const { signal } = request.current = new AbortController();
    setTexts(undefined);
    try {
      const result = await client.invoke(identity, hostedSummaryHistoryDefinition, { runId, step }, { scope, signal });
      if (!signal.aborted) setTexts(result.ok && result.value.state === 'saved-step'
        ? result.value.step.statements.map(item => item.text) : []);
    } catch {
      if (!signal.aborted) setTexts([]);
    }
  }
  return <>
    {Array.from({ length: saved }, (_, index) => <button key={index} type="button" onClick={() => void show(index)}>
      Read step {index + 1}
    </button>)}
    {texts && (texts.length ? <ol>{texts.map((text, index) => <li key={index}>{text}</li>)}</ol>
      : <p>The saved step could not be verified.</p>)}
  </>;
}

function CheckoutNotice({ scope, run, reason }: Pick<Props, 'scope'> & { run: Dismissal; reason?: Stopped['reason'] }) {
  return <>
    <p>{reason ? 'It' : turnName(run)} belongs to {run.checkout}.
      {(!reason || !settledCauses.includes(reason)) && (reason && !keepsSteps(reason) ? ' Switch back to start again.' : ' Switch back to continue.')}</p>
    {run.saved > 0 && <FinishedSteps scope={scope} runId={run.runId} saved={run.saved} />}
  </>;
}

function StoppedRuns({ scope, stopped, runs, unlisted, onChoose }: Pick<Props, 'scope'> & {
  stopped: readonly Stopped[]; runs: readonly Dismissal[]; unlisted: number; onChoose: ((choice: Choice) => void) | undefined;
}) {
  const lost = stopped.some(({ reason }) => keepsSteps(reason));
  const ended = stopped.some(({ reason }) => !keepsSteps(reason) && !settledCauses.includes(reason));
  return <section aria-label="Stopped summaries">
    {stopped.map(({ runId, saved, reason, calls: most }) => {
      const run = runs.find(item => item.runId === runId);
      return <div key={runId}>
        <p>{run ? turnName(run) : 'This summary'} stopped{saved > 0 && ` after ${count(saved, 'finished step', 'finished steps')}`}. {stopCauses[reason]}</p>
        {run?.checkout ? <CheckoutNotice scope={scope} run={run} reason={reason} /> :
          run && onChoose && !settledCauses.includes(reason) && (keepsSteps(reason)
          ? <button type="button" onClick={() => onChoose({ resend: runId })}>Request the missing step again for {turnName(run, 'turn')} ({calls(most)})</button>
          : <button type="button" onClick={() => onChoose({ restart: runId })}>Start again for {turnName(run, 'turn')} ({calls(most)})</button>)}
      </div>;
    })}
    {lost && <p>T3 won’t request a missing step again on its own. If you request it again, the rest of the summary continues.</p>}
    {(lost || ended) && <p>{unsent}</p>}
    {ended && <p>T3 won’t start a stopped summary again on its own. Starting again sends the whole run to your model.
      Your provider may charge for each call, and finished steps are not reused.</p>}
    {unlisted > 0 && <p>{count(unlisted, 'older stopped run is', 'older stopped runs are')} no longer listed because at most {maxPausedRuns} are shown.</p>}
  </section>;
}

function DismissRun({ run, onDismiss }: { run: Dismissal; onDismiss: (confirmed: boolean) => void }) {
  const [confirming, setConfirming] = useState(false);
  if (!confirming) return <button type="button" onClick={() => run.confirm ? setConfirming(true) : onDismiss(false)}>
    Dismiss {turnName(run, 'turn')}
  </button>;
  return <div role="group" aria-label="Confirm dismissal" ref={node => node?.scrollIntoView({ block: 'nearest' })}>
    <p>Dismiss the summary of {turnName(run, 'turn')}? {run.saved > 0
      ? `Its ${count(run.saved, 'finished step', 'finished steps')} will no longer be available.`
      : run.unreadable ? 'Any finished steps will no longer be available.' : 'The provider may already have charged for this run.'}</p>
    <button type="button" onClick={() => onDismiss(true)}>Dismiss summary</button>{' '}
    <button type="button" autoFocus onClick={() => setConfirming(false)}>Keep summary</button>
  </div>;
}

function SavedSummary({ scope, includeTools }: Pick<Props, 'scope'> & { includeTools: boolean }) {
  const client = useFeatureClient();
  const [saved, setSaved] = useState<History>();
  const [notice, setNotice] = useState('');
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);

  function clear() {
    active.current?.abort();
    active.current = null;
    setSaved(undefined);
    setNotice('');
  }

  async function expand(input: unknown) {
    clear();
    if (!validHistory(input)) return setNotice('Enter a valid turn number.');
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    const unavailable = 'This summary could not be verified for the current thread and opt-in.';
    setNotice('Checking the saved summary and its sources…');
    try {
      const response = await client.invoke(identity, hostedSummaryHistoryDefinition, input, { scope, signal });
      if (signal.aborted) return;
      if (response.ok && response.value.state === 'ready') {
        setSaved(response.value);
        setNotice('');
      } else setNotice(unavailable);
    } catch {
      if (!signal.aborted) setNotice(unavailable);
    }
  }

  return <details onToggle={event => { if (!event.currentTarget.open) clear(); }}>
    <summary>Open a saved summary</summary>
    <p>Enter a turn number from this thread’s current opt-in. This checks the cited messages without calling a model.</p>
    <form onSubmit={event => {
      event.preventDefault();
      void expand({ ordinal: Number(new FormData(event.currentTarget).get('ordinal')) });
    }}>
      <label>Turn number<input name="ordinal" type="number" required min={0} step={1} onChange={clear} /></label>
      <button type="submit">Open summary</button>
    </form>
    <p role="status">{notice}</p>
    {saved && <section aria-label="Saved summary">
      <p>{turnName({ ordinal: saved.summary.ordinal, completedAt: saved.completedAt })}</p>
      <Coverage coverage={saved.summary.coverage} includeTools={includeTools} />
      {saved.summary.workflow && saved.summary.workflow.nodes.length > 1 && <>
        <button type="button" disabled={!saved.step}
          onClick={() => void expand({ runId: saved.summary.runId, revision: saved.summary.revision })}>Full summary</button>
        {saved.summary.workflow.nodes.map(({ kind, start, end }, index) => <button key={index} type="button"
          disabled={saved.step?.index === index}
          onClick={() => void expand({ runId: saved.summary.runId, revision: saved.summary.revision, step: index })}>
          {kind === 'leaf' ? 'Section' : 'Combined sections'} {start + 1}–{end}
        </button>)}
      </>}
      <ol>{(saved.step ?? saved.summary).statements.map(({ text }, index) => <li key={index}>{text}</li>)}</ol>
      {saved.excerpts.map(({ key, text }) => <blockquote key={key} style={{ whiteSpace: 'pre-wrap' }}>
        <strong>{sourceLabel(saved.summary.sources.find(source => source.key === key)?.role)}</strong>{' '}{text}
      </blockquote>)}
      {saved.truncated && <p>Some cited text was shortened or omitted.</p>}
    </section>}
  </details>;
}

function Citation({ scope, revision, sourceKey, label, onStale }: {
  scope: Props['scope']; revision: string; sourceKey: string; label: string; onStale: () => void;
}) {
  const client = useFeatureClient();
  const [open, setOpen] = useState(false);
  const [excerpt, setExcerpt] = useState<string>();
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const { signal } = controller;
    void client.invoke(identity, hostedSummarySourceDefinition, { revision, key: sourceKey }, { scope, signal })
      .then(result => {
        if (signal.aborted) return;
        if (result.ok && result.value.state === 'ready') setExcerpt(result.value.text);
        else onStale();
      }).catch(() => { if (!signal.aborted) onStale(); });
    return () => controller.abort();
  }, [client, open, revision, scope, sourceKey, onStale]);
  return <li>
    <button type="button" className="td-impact-entry" aria-expanded={open}
      onClick={() => { setExcerpt(undefined); setOpen(!open); }}>{label}</button>
    {open && <blockquote style={{ whiteSpace: 'pre-wrap' }}>{excerpt ?? 'Checking source…'}</blockquote>}
  </li>;
}

// Mount only while expanded. A new thread or a reopened panel starts with a fresh read.
function SummaryDetails({ scope: { environmentId, projectId, threadId }, activity }: Props) {
  const client = useFeatureClient();
  const scope = useMemo(() => ({ environmentId, projectId, threadId }), [environmentId, projectId, threadId]);
  const [report, setReport] = useState<Report>();
  const hideSummary = useCallback(() => setReport({ state: 'unavailable' }), []);
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState<Change>();
  const command = useRef<AbortController | null>(null);

  useEffect(() => () => command.current?.abort(), []);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setReport(undefined);
    void client.invoke(identity, readHostedSummary, {}, { scope, signal }).then(result => {
      if (!signal.aborted) setReport(result.ok ? result.value : { state: 'unavailable' });
    }).catch(() => {
      if (!signal.aborted) setReport({ state: 'unavailable' });
    });
    const unsubscribe = activity.subscribe(() => {
      // Do not keep showing a publication after its source may have changed.
      controller.abort();
      setReport(current => current?.state === 'disabled' ? current : { state: 'unavailable' });
    });
    return () => { controller.abort(); unsubscribe(); };
  }, [activity, client, scope, refresh]);

  async function send(change: Change) {
    if (command.current) return;
    const controller = new AbortController();
    command.current = controller;
    setBusy(true);
    setNotice('');
    try {
      const options = { scope, commandId: change.id, signal: controller.signal };
      const result = 'resume' in change
        ? await client.command(identity, hostedSummaryDomain.localId, resumeHostedSummary, change.resume, options)
        : await client.command(identity, hostedSummaryDomain.localId, configureHostedSummary, change.input, options);
      if (controller.signal.aborted) return;
      if (!result.ok && result.uncertain) {
        setPending(change);
      } else {
        setPending(undefined);
        if (result.ok && 'resume' in change && change.resume.action === 'dismiss')
          setNotice(`Dismissed the summary of ${turnName(change.resume.target, 'turn')}.`);
        if (!result.ok) setNotice(result.code === 'conflict' ? 'This summary changed. Refresh before continuing.' : result.code !== 'refused' ? declined :
          result.pluginError === 'stale-view' ? 'This summary changed. Refresh before continuing.' :
          result.pluginError === 'already-enabled' ? 'Summaries are already enabled for that model.' :
          result.pluginError === 'nothing-paused' ? 'No summaries are paused.' :
          result.pluginError === 'already-resuming' ? 'T3 is already working on a summary. Try again when it ends.' :
          declined);
      }
    } catch {
      if (!controller.signal.aborted) setPending(change);
    } finally {
      if (!controller.signal.aborted) {
        command.current = null;
        setBusy(false);
        setReport(undefined);
        setRefresh(n => n + 1);
      }
    }
  }

  const canChange = client.commandAvailability(identity, hostedSummaryDomain.localId, configureHostedSummary, scope).available;
  const continuation = report && 'continuation' in report ? report.continuation : undefined;
  const canResume = continuation && client.commandAvailability(identity, hostedSummaryDomain.localId, resumeHostedSummary, scope).available;
  const suspended = report && 'suspended' in report ? report.suspended : undefined;
  const dismissible = report && 'dismissible' in report ? report.dismissible : undefined;
  const parked = dismissible?.find(run => run.runId === suspended?.runId);
  const paused = report && 'paused' in report ? report.paused : undefined;
  const stopped = report && 'stopped' in report ? report.stopped : undefined;
  // A stopped run explains itself below, with what the user can do.
  const explained = report !== undefined && 'latestRun' in report && stopped?.some(({ runId }) => runId === report.latestRun?.runId);
  const next = report && 'next' in report ? report.next : undefined;
  const current = report && 'current' in report ? report.current : undefined;
  const choices = report && 'choices' in report ? report.choices : undefined;
  const includeTools = report !== undefined && 'includeTools' in report && report.includeTools === true;
  const model = report?.state === 'ready' ? report.summary.modelSelection :
    report && 'modelSelection' in report ? report.modelSelection : undefined;
  return <>
    <div role="status">
      {busy ? 'Saving settings…' : !report ? 'Checking this thread…' :
        report.state === 'disabled' ? 'Automatic summaries are off for this thread.' :
        report.state === 'unavailable' ? 'Summary unavailable. Refresh to check the latest evidence. After a downgrade, reopen this store with the version that saved the summary or a compatible release to manage consent.' :
        report.state === 'empty' ? (report.generationIssue || report.latestRun || paused || stopped || suspended ? '' : 'No summary yet. Check again after a run completes.') :
        report.state === 'stale' ? 'The sources changed. The previous summary is hidden.' : ''}
      {suspended && <p>{parked && !stopped?.some(run => run.runId === parked.runId) && <>Stopped the summary of {turnName(parked, 'turn')}. </>}
        Automatic summaries are paused for this thread. {suspended.held && 'Resolve or dismiss the stopped summary to make automatic summaries available again.'}</p>}
      {paused && <PausedStatus paused={paused} suspended={!!suspended} current={current} />}
      {report && 'unlisted' in report && report.unlisted && !stopped && <p>{count(report.unlisted, 'older stopped run is', 'older stopped runs are')} no longer listed because at most {maxPausedRuns} are shown.</p>}
      {report && 'omittedSteps' in report && report.omittedSteps && <p>The runs left out include {count(report.omittedSteps, 'finished step', 'finished steps')}.</p>}
      {report && 'latestRun' in report && report.latestRun && !explained && <LatestRunStatus run={report.latestRun} completedAt={report.latestCompletedAt} />}
      {report && 'generationIssue' in report && report.generationIssue && !explained && <p>
        {report.generationIssue === 'generator-unavailable'
          ? 'T3 could not use the selected model.' + (paused ? '' :
            ' To choose again, disable summaries and then enable them with a current selection.')
          : report.generationIssue === 'interrupted'
            ? 'T3 has no confirmed outcome for the latest summary attempt. The provider may have processed it and charged for it, and it may still be running. T3 won’t send it again automatically.'
            : 'The latest attempt produced no usable summary. The provider may have charged for it. T3 won’t send it again automatically.'}
      </p>}
      {model && <p>{suspended ? 'Summaries' : 'Automatic summaries'} use {model.source === 'provider' ? 'T3 provider' : 'HTTP generator'} {model.instanceId} / {model.model}.</p>}
      {model && <p>{!paused && !stopped && !suspended && (report && 'multiStep' in report && report.multiStep
        ? 'Larger runs may use up to fifteen sequential model requests. '
        : 'This opt-in allows one model request per run. ')}
        {includeTools
          ? 'Summary evidence includes public tool results and code changes.'
          : 'Summary evidence includes messages only.'}</p>}
      {notice && <p>{notice}</p>}
    </div>
    {model && !busy && !pending && <>
      {report?.state === 'ready' && <>
        <p>{report.latestRun ? 'Last verified summary for' : 'Summary for'} {turnName({ ordinal: report.summary.ordinal, completedAt: report.completedAt }, 'turn')}</p>
        <Coverage coverage={report.summary.coverage} includeTools={report.includeTools === true} />
      </>}
      <SavedSummary scope={scope} includeTools={includeTools} />
    </>}
    {report?.state === 'ready' && !busy && !pending && <ol key={report.summary.revision}>
      {report.summary.statements.map(({ text, sourceKeys }, index) => <li key={index}>
        {text}
        <ul>{sourceKeys.map(key => {
          const source = report.summary.sources.find(s => s.key === key);
          return source && <Citation key={key} scope={scope} revision={report.summary.revision}
            sourceKey={key} label={`${source.role === 'tool' ? source.itemType.replaceAll('_', ' ') :
              sourceLabel(source.role) + ' message'} · item ${source.ordinal}`}
            onStale={hideSummary} />;
        })}</ul>
      </li>)}
    </ol>}
    {canChange && !pending && report?.state === 'disabled' && <form onSubmit={event => {
      event.preventDefault();
      const input = { enabled: true, multiStep: true, modelSelection: selectedModel(event.currentTarget),
        ...(new FormData(event.currentTarget).has('includeTools') && { includeTools: true }),
      };
      if (!valid(input)) return setNotice('Choose a provider and model or enter a configured generator.');
      void send({ id: crypto.randomUUID(), input });
    }}>
      <p>After an eligible run, T3 will send selected messages from this thread to your chosen model.
        In a delegated thread, these can include the parent agent’s instruction.
        Larger runs can use up to fifteen sequential requests. Your provider may charge for each request.</p>
      <fieldset disabled={busy}>
        <GenerationChoice scope={scope} />
        <label><input type="checkbox" name="includeTools" />Include public tool results and code changes</label>
        <p>This can include command output, searches and plans. Private reasoning stays excluded.</p>
        <button type="submit">Enable summaries</button>
      </fieldset>
    </form>}
    {canResume && !pending && current && <button type="button" disabled={busy}
      onClick={() => void send({ id: crypto.randomUUID(), resume: { continuation, target: current, action: 'stop' } })}>Stop summary</button>}
    {canResume && !pending && paused && next && paused.runs > 0 && <p>
      <button type="button" disabled={busy || paused.resuming || !!paused.checkout || paused.reason === 'thread-busy'}
        onClick={() => void send({ id: crypto.randomUUID(), resume: { continuation, target: next, action: 'continue' } })}>
        Continue {turnName(next, 'turn')}
      </button>{' '}
      <small>{paused.resuming ? 'Available when the current summary ends.' : paused.reason === 'thread-busy' ? 'Available when the current run ends.' : paused.checkout ? '' :
          paused.nextCalls ? `This can use ${calls(paused.nextCalls)}. ${unsent}` : 'No model calls are needed.'}</small>
      {paused.runs > 1 && <><br />{count(paused.runs - 1, 'more summary is', 'more summaries are')} waiting.</>}
    </p>}
    {report && stopped && !busy && <StoppedRuns scope={scope} stopped={stopped} runs={dismissible ?? []} unlisted={'unlisted' in report ? report.unlisted ?? 0 : 0}
      onChoose={canResume && !pending && !paused?.resuming ? choice => {
        const target = choices?.find(run => run.runId === ('resend' in choice ? choice.resend : choice.restart));
        if (target) void send({ id: crypto.randomUUID(), resume: { continuation, target, action: 'resend' in choice ? 'resend' : 'restart' } });
      } : undefined} />}
    {dismissible?.map(run => run.checkout && !stopped?.some(item => item.runId === run.runId) &&
      <CheckoutNotice key={run.runId} scope={scope} run={run} />)}
    {canResume && !pending && !busy && !paused?.resuming && dismissible?.map(target => <DismissRun
      key={target.runId + target.revision + target.collection} run={target} onDismiss={confirmed =>
        void send({ id: crypto.randomUUID(), resume: { continuation, target, action: 'dismiss', confirmed } })} />)}
    {canResume && suspended && !suspended.held && !pending && !busy && !paused?.resuming && <p>
      <button type="button" onClick={() => void send({ id: crypto.randomUUID(),
        resume: { continuation, target: { revision: suspended.revision }, action: 'automatic' } })}>Resume automatic summaries</button>{' '}
      <small>Later runs can start summaries again. Your provider may charge for each request.</small>
    </p>}
    {canChange && !pending && report && report.state !== 'disabled' && <>
      <p>Disabling ends this opt-in. Its saved summaries will stay hidden if you enable summaries again.
        {(paused || stopped) && ' Paused work is discarded.'}</p>
      <button type="button" disabled={busy}
        onClick={() => void send({ id: crypto.randomUUID(), input: { enabled: false } })}>
        Disable summaries
      </button>
    </>}
    {pending && <p role="status">The change has not been confirmed.{' '}
      <button type="button" disabled={busy || !('resume' in pending ? canResume : canChange)} onClick={() => void send(pending)}>
        Retry the same change
      </button>
    </p>}
    {' '}<button type="button" disabled={busy} onClick={() => { setNotice(''); setRefresh(n => n + 1); }}>Refresh summary</button>
  </>;
}

export function SummaryPanel(props: Props) {
  const [open, setOpen] = useState(false);
  return <details className="td-impact" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Thread summary</summary>
    {open && <SummaryDetails {...props} />}
  </details>;
}
