import { useFeatureClient } from '@t3tools/plugin-api/feature-client';
import type { FeatureDomainCommandDefinition } from '@t3tools/plugin-api/feature-domain';
import type { PluginPageProps } from '@t3tools/plugin-api/ui';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import {
  defaultHourlyLimit, deleteProjectSummaries, maxHourlyLimit, projectSummaryDomain, readProjectSummarySettings, setProjectSummaries,
  type StopReason,
} from './lcm/projectDefinition.ts';
import { sameProviderChoice } from './generationModel.ts';
import { identity } from './schema.ts';
import './ImpactPanel.css';

type Report = typeof readProjectSummarySettings.output.Type;
type Ready = Extract<Report, { state: 'ready' }>;
type Send = <Input, Output, Error>(command: FeatureDomainCommandDefinition<Input, Output, Error>, input: Input) => void;

/** Why summaries stopped at that time. T3 does not tell plugins whether it allows model calls now. */
const stops: Record<typeof StopReason.Type, string> = {
  'model-missing': 'T3 did not offer the chosen model, or its account or settings had changed.',
  'model-failed': 'The model reported an error. It may be offline or out of quota.',
  'model-use-off': 'At that time, T3 did not let TraceDecay call models.',
  'daily-limit': 'TraceDecay had reached T3’s daily limit.',
  'too-slow': 'The model took too long three times in a row, even with half the text. T3 allows a request about 28 seconds.',
  'bad-answers': 'The model gave three unusable answers in a row. Try another model.',
};
const nextSteps: Partial<typeof stops> = {
  'model-use-off': 'Model use on this page shows whether T3 allows it now. If Background model calls is off, choose All projects at the top of Settings and turn it on. If it is paused for all plugins, end the pause under Limits for all plugins. Then choose this project again and select Try again.',
  'daily-limit': 'Model use on this page shows the limit and today’s count, which starts again at midnight on the T3 server. Then select Try again.',
};
const count = (value: number, one: string, many = one + 's') => `${value} ${value === 1 ? one : many}`;
const nameOf = ({ instanceId, model }: { readonly instanceId: string; readonly model: string }) => `${instanceId} / ${model}`;

function Status({ report }: { report: Ready }) {
  const { settings, models } = report;
  const next = settings?.enabled && settings.stopped && nextSteps[settings.stopped.reason];
  return <div role="status">
    {!settings?.enabled ? <p>Summaries are off for this project. Nothing runs and no model is called.</p>
      : settings.stopped ? <p>Summaries stopped on {new Date(settings.stopped.at).toLocaleString()}. {stops[settings.stopped.reason]} No other model is used instead.</p>
      : <p>You turned on summaries for this project, using {nameOf(settings.modelSelection)}. They run only while Background model calls is on
        in T3 too. TraceDecay cannot read that switch. Model use on this page shows it.{report.calls === 0 && ' No model request has finished yet.'}</p>}
    {next && <p>{next}</p>}
    {settings?.enabled && !!models?.length && !models.some(choice => sameProviderChoice(choice, settings.modelSelection)) &&
      <p>T3 does not offer {nameOf(settings.modelSelection)} right now, or its account or settings changed. If this stays after a refresh, choose a model again.</p>}
    {settings && <p>{count(report.saved, 'summary', 'summaries')} saved. {count(report.sentLastHour, 'request')} in the last hour.
      {report.medianMs !== null && ` Half of the last ${count(report.calls, 'request')} took ${(report.medianMs / 1000).toFixed(1)} seconds or less.`}
      {report.skipped > 0 && ` ${count(report.skipped, 'turn was', 'turns were')} skipped because the request failed or was too slow.`}</p>}
  </div>;
}

function Controls({ report, disabled, send }: { report: Ready; disabled: boolean; send: Send }) {
  const { settings, models } = report;
  const current = models?.findIndex(choice => !!settings && sameProviderChoice(choice, settings.modelSelection)) ?? -1;
  const [chosen, setChosen] = useState(current < 0 ? '' : String(current));
  const [limit, setLimit] = useState(String(settings?.hourlyLimit ?? defaultHourlyLimit));
  const modelSelection = chosen === '' ? undefined : models?.[Number(chosen)];
  const hourlyLimit = Number(limit);
  const limitValid = Number.isInteger(hourlyLimit) && hourlyLimit >= 1 && hourlyLimit <= maxHourlyLimit;
  const limitError = useId();
  return <>
    {models === null ? <p>T3 could not list its models. Refresh to try again.</p>
      : models.length === 0 ? <p>T3 has no models available for plugin requests in this project. A model you use for chat may be unavailable here.</p>
      : <form onSubmit={event => {
        event.preventDefault();
        if (modelSelection && limitValid) send(setProjectSummaries, { enabled: true, modelSelection, hourlyLimit });
      }}>
        <fieldset disabled={disabled}>
          <label>Model<select required value={chosen} onChange={event => setChosen(event.target.value)}>
            <option value="">Choose a model</option>
            {models.map((choice, index) => <option key={index} value={index}>{nameOf(choice)}</option>)}
          </select></label>
          <label>Requests per hour, at most<input type="number" required min={1} max={maxHourlyLimit} step={1} value={limit}
            aria-invalid={!limitValid} aria-describedby={limitValid ? undefined : limitError}
            onChange={event => setLimit(event.target.value)} /></label>
          <button type="submit" disabled={!modelSelection || !limitValid}>{!settings?.enabled ? 'Turn on summaries' : settings.stopped ? 'Try again' : 'Save changes'}</button>
        </fieldset>
        {!limitValid && <p id={limitError} role="alert">Requests per hour must be a whole number from 1 to {maxHourlyLimit}.</p>}
      </form>}
    {settings?.enabled && <button type="button" disabled={disabled} onClick={() => send(setProjectSummaries, { enabled: false })}>Turn off summaries</button>}
    {report.orphans[0] && <p>{count(report.orphans.length, 'saved summary belongs', 'saved summaries belong')} to deleted threads.{' '}
      <button type="button" disabled={disabled} onClick={() => {
        const [first, ...others] = report.orphans;
        if (first) send(deleteProjectSummaries, { ids: [first, ...others] });
      }}>Delete {report.orphans.length === 1 ? 'it' : 'them'}</button></p>}
  </>;
}

function ProjectSettings({ environmentId, projectId }: { environmentId: string; projectId: string }) {
  const client = useFeatureClient();
  const [report, setReport] = useState<Report>();
  const [refresh, setRefresh] = useState(0);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  // An unconfirmed change is sent again under its own ID, so T3 applies it once.
  const [pending, setPending] = useState<() => void>();
  const alive = useRef(new AbortController());
  const scope = { type: 'project', environmentId, projectId } as const;
  useEffect(() => {
    const controller = alive.current = new AbortController();
    const { signal } = controller;
    void client.invoke(identity, readProjectSummarySettings, {}, { scope: { type: 'project', environmentId, projectId }, signal })
      .then(result => { if (!signal.aborted) setReport(result.ok ? result.value : { state: 'unavailable' }); })
      .catch(() => { if (!signal.aborted) setReport({ state: 'unavailable' }); });
    return () => controller.abort();
  }, [client, environmentId, projectId, refresh]);

  const send: Send = (command, input) => {
    const commandId = crypto.randomUUID();
    const attempt = async () => {
      const { signal } = alive.current;
      setBusy(true);
      setNotice('');
      const result = await client.command(identity, projectSummaryDomain.localId, command, input, { scope, commandId, signal }).catch(() => undefined);
      if (signal.aborted) return;
      setBusy(false);
      if (!result || (!result.ok && result.uncertain)) return setPending(() => () => void attempt());
      setPending(undefined);
      if (!result.ok) setNotice('T3 did not save the change. Refresh and try again.');
      setRefresh(value => value + 1);
    };
    void attempt();
  };
  const writable = client.commandAvailability(identity, projectSummaryDomain.localId, setProjectSummaries, scope).available;
  let body: ReactNode;
  if (!report) body = <p role="status">Reading the settings…</p>;
  else if (report.state === 'unsupported') body = <p role="status">This version of T3 Code is too old for conversation summaries. Update T3 Code to use them.</p>;
  else if (report.state !== 'ready') body = <p role="status">The settings could not be read. Nothing was changed.</p>;
  else body = <>
    <Status report={report} />
    <p>After each finished turn, TraceDecay asks the model you choose for a short summary. Agents can search the summaries in every
      thread of this project. When a thread moves to another provider, they stand in for messages that no longer fit.</p>
    <p><strong>Your provider settings determine whether requests use subscription quota or incur API charges.</strong> Each turn is one request, or two if the first is too slow.
      Only turns that start after you turn summaries on are included. For earlier ones, open Tools in a thread’s TraceDecay panel.</p>
    <p>TraceDecay sends one request at a time and keeps to the hourly limit in this project. T3 also has its own switch, Background model calls,
      and a daily limit of 50 requests unless you change it. Both are under Model use on this page and apply to all projects. To change them, choose
      All projects at the top of Settings.</p>
    {!writable && <p>This connection cannot change the settings.</p>}
    <Controls key={JSON.stringify([report.settings, report.models])} report={report} disabled={!writable || busy || !!pending} send={send} />
  </>;
  return <>
    {body}
    {pending && <p role="alert">T3 has not confirmed the change. <button type="button" disabled={busy} onClick={pending}>Retry the same change</button></p>}
    {notice && <p role="alert">{notice}</p>}
    {report && report.state !== 'unsupported' && <button type="button" disabled={busy} onClick={() => { setNotice(''); setRefresh(value => value + 1); }}>Refresh</button>}
  </>;
}

export function SummarySettings({ scope: { environmentId, projectId } }: PluginPageProps) {
  return <div className="td-impact td-summary-settings">{environmentId && projectId
    ? <ProjectSettings key={JSON.stringify([environmentId, projectId])} environmentId={environmentId} projectId={projectId} />
    : <p role="status">Choose one project at the top of Settings. Each project has its own switch, and summaries are off until you turn them on.</p>}</div>;
}
