import { GenerationChoice, selectedModel } from './GenerationChoice.tsx';
import { useFeatureClient } from '@t3tools/plugin-api/feature-client';
import type { WorkspacePanelProps } from '@t3tools/plugin-api/ui';
import * as Schema from 'effect/Schema';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  configureHostedSummary, hostedSummaryDomain, hostedSummaryHistoryDefinition, hostedSummarySourceDefinition, readHostedSummary,
  type SummaryCitation, type SummaryCoverage,
} from './lcm/hostedDefinition.ts';
import { identity } from './schema.ts';
import './ImpactPanel.css';

type Props = Pick<WorkspacePanelProps, 'scope' | 'activity'>;
type Report = typeof readHostedSummary.output.Type;
type Configuration = typeof configureHostedSummary.input.Type;
type Change = { id: string; input: Configuration };

const valid = Schema.is(configureHostedSummary.input);

const validHistory = Schema.is(hostedSummaryHistoryDefinition.input);
type History = Extract<typeof hostedSummaryHistoryDefinition.output.Type, { state: 'ready' }>;
type LatestRun = NonNullable<Extract<Report, { state: 'ready' }>['latestRun']>;

function sourceLabel(role: typeof SummaryCitation.Type['role'] | undefined) {
  if (role === 'agent') return 'Delegating agent';
  if (role === 'user') return 'User';
  return role === 'assistant' ? 'Assistant' : 'Message';
}

function Coverage({ coverage }: { coverage: typeof SummaryCoverage.Type }) {
  const details = [
    coverage.omittedMessages && `${coverage.omittedMessages} eligible messages omitted`,
    coverage.clippedMessages && `${coverage.clippedMessages} messages excerpted`,
    coverage.redactedMessages && `${coverage.redactedMessages} sources had credentials removed`,
    coverage.excludedMessages && `${coverage.excludedMessages} messages outside the summary policy`,
    coverage.otherItems && `${coverage.otherItems} other timeline items excluded`,
  ].filter(Boolean);
  return details.length > 0 ? <p>Summary coverage is partial. {details.join(', ')}.</p> : null;
}

function LatestRunStatus({ run }: { run: LatestRun }) {
  const message = run.status === 'skipped' ? {
    'no-verified-exchange': 'No verified exchange was available for this run.',
    'evidence-limit': 'This run exceeded the evidence read limit.',
    'prompt-limit': 'The initiating message and final answer could not fit the model input limit.',
    'sources-changed': 'The sources changed before the summary could be saved.',
  }[run.reason] : run.status === 'generation-failed' ? '' :
    `The run ended as ${run.status}.`;
  return <p>Run <code>{run.runId}</code> has no summary. {message}</p>;
}

function SavedSummary({ scope }: Pick<Props, 'scope'>) {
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
    if (!validHistory(input)) return setNotice('Enter a valid run ID.');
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
    <p>Use a run ID from this thread’s current opt-in. This checks the cited messages without calling a model.</p>
    <form onSubmit={event => {
      event.preventDefault();
      void expand({ runId: new FormData(event.currentTarget).get('runId') });
    }}>
      <label>Saved run ID<input name="runId" required maxLength={512} onChange={clear} /></label>
      <button type="submit">Open summary</button>
    </form>
    <p role="status">{notice}</p>
    {saved && <section aria-label="Saved summary">
      <Coverage coverage={saved.summary.coverage} />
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

  async function configure(change: Change) {
    if (command.current) return;
    const controller = new AbortController();
    command.current = controller;
    setBusy(true);
    setNotice('');
    try {
      const result = await client.command(identity, hostedSummaryDomain.localId, configureHostedSummary,
        change.input, { scope, commandId: change.id, signal: controller.signal });
      if (controller.signal.aborted) return;
      if (!result.ok && result.uncertain) {
        setPending(change);
      } else {
        setPending(undefined);
        if (!result.ok) setNotice(result.code === 'refused' && result.pluginError === 'already-enabled'
          ? 'Summaries are already enabled for that model.' : 'T3 declined the change. Check the settings and try again.');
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
  const model = report?.state === 'ready' ? report.summary.modelSelection :
    report && 'modelSelection' in report ? report.modelSelection : undefined;
  return <>
    <div role="status">
      {busy ? 'Saving settings…' : !report ? 'Checking this thread…' :
        report.state === 'disabled' ? 'Automatic summaries are off for this thread.' :
        report.state === 'unavailable' ? 'Summary unavailable. Refresh to check the latest evidence. After a downgrade, reopen this store with the version that saved the summary or a compatible release to manage consent.' :
        report.state === 'empty' ? (report.generationIssue || report.latestRun ? '' : 'No summary yet. Check again after a run completes.') :
        report.state === 'stale' ? 'The sources changed. The previous summary is hidden.' : ''}
      {report && 'latestRun' in report && report.latestRun && <LatestRunStatus run={report.latestRun} />}
      {report && 'generationIssue' in report && report.generationIssue && <p>
        {report.generationIssue === 'generator-unavailable'
          ? 'T3 could not use the selected model. To choose again, disable summaries and then enable them with a current selection.'
          : report.generationIssue === 'interrupted'
            ? 'T3 has no confirmed outcome for the latest summary attempt. The provider may have processed it and charged for it, and it may still be running. T3 will send each summary step at most once. Automatic summaries can continue on later runs.'
            : 'The latest attempt produced no usable summary. The provider may have charged for it. T3 will send each summary step at most once.'}
      </p>}
      {model && <p>Automatic summaries use {model.source === 'provider' ? 'T3 provider' : 'HTTP generator'} {model.instanceId} / {model.model}.</p>}
      {model && <p>{report && 'multiStep' in report && report.multiStep
        ? 'Larger runs may use up to fifteen sequential model requests.'
        : 'This opt-in allows one model request per run.'}
        {' '}{report && 'includeTools' in report && report.includeTools
          ? 'Summary evidence includes public tool results and code changes.'
          : 'Summary evidence includes messages only.'}</p>}
      {notice && <p>{notice}</p>}
    </div>
    {model && !busy && !pending && <>
      {report?.state === 'ready' && <>
        <p>{report.latestRun ? 'Last verified summary for run' : 'Summary for run'} <code>{report.summary.runId}</code></p>
        <Coverage coverage={report.summary.coverage} />
      </>}
      <SavedSummary scope={scope} />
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
      void configure({ id: crypto.randomUUID(), input });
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
    {canChange && !pending && report && report.state !== 'disabled' && <>
      <p>Disabling ends this opt-in. Its saved summaries will stay hidden if you enable summaries again.</p>
      <button type="button" disabled={busy}
        onClick={() => void configure({ id: crypto.randomUUID(), input: { enabled: false } })}>
        Disable summaries
      </button>
    </>}
    {pending && <p role="status">The change has not been confirmed.{' '}
      <button type="button" disabled={busy || !canChange} onClick={() => void configure(pending)}>
        Retry the same change
      </button>
    </p>}
    {' '}<button type="button" disabled={busy} onClick={() => setRefresh(n => n + 1)}>Refresh summary</button>
  </>;
}

export function SummaryPanel(props: Props) {
  const [open, setOpen] = useState(false);
  return <details className="td-impact" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Thread summary</summary>
    {open && <SummaryDetails {...props} />}
  </details>;
}
