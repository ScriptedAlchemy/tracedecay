import { GenerationChoice, selectedModel } from './GenerationChoice.tsx';
import { useFeatureClient } from '@t3tools/plugin-api/feature-client';
import type { WorkspacePanelProps } from '@t3tools/plugin-api/ui';
import * as Schema from 'effect/Schema';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  configureHostedSummary, hostedSummaryDomain, hostedSummaryHistoryDefinition, hostedSummarySourceDefinition, readHostedSummary,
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

  async function expand(form: HTMLFormElement) {
    clear();
    const input = { runId: new FormData(form).get('runId') };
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
    <p>Use a run ID from this thread’s current opt-in. This checks the cited sources without calling a model.</p>
    <form onSubmit={event => { event.preventDefault(); void expand(event.currentTarget); }}>
      <label>Saved run ID<input name="runId" required maxLength={512} onChange={clear} /></label>
      <button type="submit">Open summary</button>
    </form>
    <p role="status">{notice}</p>
    {saved && <section aria-label="Saved summary">
      <ol>{saved.summary.statements.map(({ text }, index) => <li key={index}>{text}</li>)}</ol>
      {saved.excerpts.map(({ key, text }) => <blockquote key={key} style={{ whiteSpace: 'pre-wrap' }}>
        <strong>{saved.summary.sources.find(source => source.key === key)?.role}</strong>{' '}{text}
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
        report.state === 'empty' ? (report.generationIssue ? '' : 'No summary yet. Check again after a run completes.') :
        report.state === 'stale' ? 'The sources changed. The previous summary is hidden.' : ''}
      {report && 'generationIssue' in report && report.generationIssue && <p>
        {report.generationIssue === 'generator-unavailable'
          ? 'T3 could not use the selected model. To choose again, disable summaries and then enable them with a current selection.'
          : report.generationIssue === 'interrupted'
            ? 'T3 has no confirmed outcome for the latest summary step. It may still be running, or the provider may have processed it and charged for it. T3 does not resend an unconfirmed step. Check the original sources for this run. Automatic summaries can continue on later runs.'
            : 'The latest run did not produce a usable summary. A request that reached the provider may have incurred a charge. T3 does not resend a completed step.'}
      </p>}
      {model && <p>Automatic summaries use {model.source === 'provider' ? 'T3 provider' : 'HTTP generator'} {model.instanceId} / {model.model}.</p>}
      {report && 'includeTools' in report && <p>Summary evidence: {report.includeTools
        ? 'messages and public tool results.' : 'messages only.'}</p>}
      {report && 'multiStep' in report && <p>{report.multiStep
        ? 'Larger runs may use up to fifteen sequential model requests.'
        : 'This opt-in allows one model request per run. Disable and enable summaries again to allow larger runs.'}</p>}
      {notice && <p>{notice}</p>}
    </div>
    {model && !busy && !pending && <>
      {report?.state === 'ready' && <p>Run ID <code>{report.summary.runId}</code></p>}
      <SavedSummary scope={scope} />
    </>}
    {report?.state === 'ready' && !busy && !pending && <ol key={report.summary.revision}>
      {report.summary.statements.map(({ text, sourceKeys }, index) => <li key={index}>
        {text}
        <ul>{sourceKeys.map(key => {
          const source = report.summary.sources.find(s => s.key === key);
          return source && <Citation key={key} scope={scope} revision={report.summary.revision}
            sourceKey={key} label={`${source.role === 'tool' ? source.itemType.replaceAll('_', ' ') :
              (source.role === 'user' ? 'User message' : 'Assistant message')} · item ${source.ordinal}`}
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
      <p>After each eligible run, T3 will send messages from this thread to the model you select.
        Larger runs use up to fifteen sequential requests to summarize sections and combine their cited results.
        Your provider may charge for each request.</p>
      <fieldset disabled={busy}>
        <GenerationChoice scope={scope} />
        <label><input type="checkbox" name="includeTools" />Include public tool results and code changes</label>
        <p>This also sends command output, searches and plans from the thread. Private reasoning is excluded.</p>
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
