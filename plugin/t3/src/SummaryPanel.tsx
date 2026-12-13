import { GenerationChoice, selectedModel } from './GenerationChoice.tsx';
import { useFeatureClient } from '@t3tools/plugin-api/feature-client';
import type { WorkspacePanelProps } from '@t3tools/plugin-api/ui';
import * as Schema from 'effect/Schema';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  configureHostedSummary, hostedSummaryDomain, hostedSummarySourceDefinition, readHostedSummary,
} from './lcm/hostedDefinition.ts';
import { identity } from './schema.ts';
import './ImpactPanel.css';

type Props = Pick<WorkspacePanelProps, 'scope' | 'activity'>;
type Report = typeof readHostedSummary.output.Type;
type Configuration = typeof configureHostedSummary.input.Type;
type Change = { id: string; input: Configuration };

const valid = Schema.is(configureHostedSummary.input);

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
        report.state === 'unavailable' ? 'Summary unavailable. Refresh to check the latest evidence.' :
        report.state === 'empty' ? (report.generationIssue ? '' : 'No summary yet. Check again after a run completes.') :
        report.state === 'stale' ? 'The sources changed. The previous summary is hidden.' : ''}
      {report && 'generationIssue' in report && report.generationIssue && <p>
        {report.generationIssue === 'generator-unavailable'
          ? 'T3 could not use the selected model. To choose again, disable summaries and then enable them with a current selection.'
          : report.generationIssue === 'interrupted'
            ? 'T3 has no confirmed outcome for the latest summary attempt. The provider may have processed it and charged for it. T3 will send each eligible run at most once.'
            : 'The latest attempt produced no usable summary. The provider may have charged for it. T3 will send each eligible run at most once.'}
      </p>}
      {model && <p>Automatic summaries use {model.source === 'provider' ? 'T3 provider' : 'HTTP generator'} {model.instanceId} / {model.model}.</p>}
      {notice && <p>{notice}</p>}
    </div>
    {report?.state === 'ready' && !busy && !pending && <ol key={report.summary.revision}>
      {report.summary.statements.map(({ text, sourceKeys }, index) => <li key={index}>
        {text}
        <ul>{sourceKeys.map(key => {
          const source = report.summary.sources.find(s => s.key === key);
          return source && <Citation key={key} scope={scope} revision={report.summary.revision}
            sourceKey={key} label={`${source.role === 'user' ? 'User' : 'Assistant'} message · item ${source.ordinal}`}
            onStale={hideSummary} />;
        })}</ul>
      </li>)}
    </ol>}
    {canChange && !pending && report?.state === 'disabled' && <form onSubmit={event => {
      event.preventDefault();
      const input = { enabled: true, modelSelection: selectedModel(event.currentTarget) };
      if (!valid(input)) return setNotice('Choose a provider and model or enter a configured generator.');
      void configure({ id: crypto.randomUUID(), input });
    }}>
      <p>After each eligible run, T3 will send messages from this thread to the model you select.
        Your provider may charge for this.</p>
      <fieldset disabled={busy}>
        <GenerationChoice scope={scope} />
        <button type="submit">Enable summaries</button>
      </fieldset>
    </form>}
    {canChange && !pending && report && report.state !== 'disabled' &&
      <button type="button" disabled={busy}
        onClick={() => void configure({ id: crypto.randomUUID(), input: { enabled: false } })}>
        Disable summaries
      </button>}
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
