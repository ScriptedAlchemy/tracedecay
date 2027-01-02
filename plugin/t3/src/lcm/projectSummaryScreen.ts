import type { PluginScreenItem, PluginScreenParameters, PluginScreenView } from '@t3tools/plugin-api/feature';
import { implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { jsonDigest } from '../core/digest.ts';
import { sameProviderChoice, type ProviderChoice } from '../generationModel.ts';
import {
  conversationSummariesScreen, defaultHourlyLimit, deleteProjectSummaries, HourlyLimit, maxHourlyLimit, maxSummaryCleanup,
  projectSummaryDomain, readConversationSummariesScreen, saveConversationSummaries, type StopReason,
} from './projectDefinition.ts';
import { projectSummaryReport } from './projectRead.ts';

type Choice = typeof ProviderChoice.Type;
type Report = Extract<Effect.Success<typeof projectSummaryReport>, { state: 'ready' }>;
const modelsPerPage = 32;
const isHourlyLimit = Schema.is(HourlyLimit);
const modelName = ({ instanceId, model }: Choice) => `${instanceId} / ${model}`;
const modelKey = ({ instanceId, model, revision }: Choice) => jsonDigest([instanceId, model, revision]);

function stopMessage(reason: typeof StopReason.Type, choice: Choice) {
  const { instanceId, model } = choice;
  switch (reason) {
    case 'provider-unverified': return `An older version could not verify ${modelName(choice)}. Review settings to retry.`;
    case 'provider-unavailable': return `Provider ${instanceId} is unavailable. Check that it is enabled and connected, then retry.`;
    case 'provider-changed': return `The account or configuration for ${modelName(choice)} changed. Select it again before retrying.`;
    case 'model-not-listed': return `Provider ${instanceId} no longer lists ${model}. Choose a listed model before retrying.`;
    case 'request-refused': return `The request to ${modelName(choice)} failed or the provider refused the request. Check the provider and its quota before retrying.`;
    case 'model-failed': return `The request to ${modelName(choice)} did not complete. Check the provider and retry.`;
    case 'model-use-off': return 'T3 had disabled background model calls. Check Model use in T3 Settings before retrying.';
    case 'daily-limit': return 'TraceDecay reached T3’s daily limit. Check Model use in T3 Settings before retrying.';
    case 'too-slow': return `${modelName(choice)} took too long three times in a row.`;
    case 'bad-answers': return `${modelName(choice)} returned three unusable answers. Try a different model.`;
  }
}

const text = (value: string, tone?: 'danger' | 'muted') =>
  ({ kind: 'text', text: value, ...(tone && { tone }) }) as const;
const command = (label: string, commandId: string, parameters: PluginScreenParameters, subject?: string) =>
  ({ kind: 'command', label, domainId: projectSummaryDomain.localId, commandId, parameters, ...(subject && { subject }) }) as const;

function status({ settings, models, saved, sentLastHour, skipped, medianMs, calls }: Report): PluginScreenItem[] {
  const items: PluginScreenItem[] = [];
  if (!settings?.enabled) items.push(text(settings ? 'Summaries are paused.' : 'Summaries are off.'));
  else if (settings.stopped) items.push(text(`Summaries stopped. ${stopMessage(settings.stopped.reason, settings.modelSelection)}`, 'danger'));
  else items.push(text(`Summaries are enabled with ${modelName(settings.modelSelection)}.`));
  if (settings?.enabled && !settings.stopped && models && !models.some(choice => sameProviderChoice(choice, settings.modelSelection))) {
    const { instanceId, model } = settings.modelSelection;
    const listed = models.some(choice => choice.instanceId === instanceId && choice.model === model);
    items.push(text(listed ? `The account or configuration for ${modelName(settings.modelSelection)} changed. Choose a model again.`
      : `T3 is not currently offering ${modelName(settings.modelSelection)} for summary requests.`, 'danger'));
  }
  items.push(text(`Saved summaries: ${saved}. Requests in the last hour: ${sentLastHour}. Skipped turns: ${skipped}.`));
  if (medianMs !== null) items.push(text(`Median request time: ${(medianMs / 1000).toFixed(1)} seconds over ${calls} measured requests.`));
  return items;
}

function controls({ models, settings }: Report, projectId: string, parameters: PluginScreenParameters): PluginScreenItem[] {
  const enabled = typeof parameters.enabled === 'boolean' ? parameters.enabled : !!settings?.enabled;
  const toggle = { kind: 'toggle', id: 'enabled', label: 'Summarize conversations', value: enabled } as const;
  const review = parameters.review === true;
  const reviewSettings = { kind: 'submit', label: 'Review settings', parameters: { review: true } } as const;
  if (review && !enabled && settings?.enabled) return [
    text('Pause summaries for this project? You can read saved summaries again when you turn them back on.'),
    command('Pause summaries', saveConversationSummaries.localId, {
      projectId, change: JSON.stringify({ expectedSavedBy: settings.savedBy ?? null, enabled: false }),
    }),
    { kind: 'submit', label: 'Cancel', parameters: {} },
  ];
  if (!models?.length) return [
    toggle,
    models ? text('T3 has no models available for summary requests in this project.')
      : text('T3 could not list its models. Try again.', 'danger'),
    ...(settings?.enabled ? [reviewSettings] : []),
    { kind: 'submit', label: 'Refresh models', parameters: {
      review: false,
      ...(typeof parameters.model === 'string' && { model: parameters.model }),
      ...(typeof parameters.hourlyLimit === 'string' && { hourlyLimit: parameters.hourlyLimit }),
    } },
  ];

  const requested = parameters.model;
  const current = settings && modelKey(settings.modelSelection);
  const chosen = models.find(choice => modelKey(choice) === (requested ?? current));
  const limit = typeof parameters.hourlyLimit === 'string' ? parameters.hourlyLimit : String(settings?.hourlyLimit ?? defaultHourlyLimit);
  const hourlyLimit = /^\d+$/.test(limit) ? Number(limit) : NaN;
  const problems: PluginScreenItem[] = [];
  if (review && !enabled) problems.push(text('Turn on Summarize conversations to enable summaries for this project.', 'muted'));
  if (review && enabled && !chosen) problems.push(text(requested
    ? 'The selected model changed or is unavailable. Choose a model from the refreshed list.'
    : 'Choose a model.', 'danger'));
  if (review && enabled && !isHourlyLimit(hourlyLimit)) {
    problems.push(text(`Enter a whole number from 1 to ${maxHourlyLimit} for requests per hour.`, 'danger'));
  }
  const changed = chosen && (!settings?.enabled || !!settings.stopped ||
    !sameProviderChoice(chosen, settings.modelSelection) || hourlyLimit !== settings.hourlyLimit);
  if (review && enabled && chosen && isHourlyLimit(hourlyLimit) && changed) {
    return [
      text(`Use ${modelName(chosen)} with a limit of ${hourlyLimit} requests per hour.`),
      command(!settings?.enabled ? 'Enable summaries' : settings.stopped ? 'Retry summaries' : 'Save changes',
        saveConversationSummaries.localId, { projectId, change: JSON.stringify({
          expectedSavedBy: settings?.savedBy ?? null, enabled: true, modelSelection: chosen, hourlyLimit,
        }) }),
      { kind: 'submit', label: 'Edit selection', parameters: { review: false, enabled, model: modelKey(chosen), hourlyLimit: limit } },
    ];
  }

  const lastPage = Math.ceil(models.length / modelsPerPage) - 1;
  const requestedPage = Number(parameters.page);
  const selectedPage = chosen ? Math.floor(models.indexOf(chosen) / modelsPerPage) : 0;
  const page = Number.isInteger(requestedPage) && requestedPage >= 0 && requestedPage <= lastPage ? requestedPage : selectedPage;
  const choices = models.slice(page * modelsPerPage, (page + 1) * modelsPerPage)
    .map(choice => ({
      value: modelKey(choice), label: modelName(choice),
      generationModel: { instanceId: choice.instanceId, model: choice.model },
    }));
  const selected = chosen && modelKey(chosen);
  return [
    toggle,
    ...problems,
    { kind: 'choice', id: 'model', label: 'Summary model', value: choices.some(({ value }) => value === selected) && selected ? selected : '',
      options: [{ value: '', label: 'Choose a model' }, ...choices] },
    { kind: 'text-input', id: 'hourlyLimit', label: `Requests per hour (1–${maxHourlyLimit})`, value: limit },
    reviewSettings,
    ...(page > 0 ? [{ kind: 'submit', label: 'Previous models', parameters: { page: String(page - 1), review: false } } as const] : []),
    ...(page < lastPage ? [{ kind: 'submit', label: 'More models', parameters: { page: String(page + 1), review: false } } as const] : []),
  ];
}

export const projectSummaryScreen = implementFeatureOperation(readConversationSummariesScreen, ({ screenId, parameters }) =>
  Effect.gen(function* () {
    const { scope } = yield* FeatureServiceInvocation;
    if (screenId !== conversationSummariesScreen.localId || scope.type !== 'project') {
      return yield* Effect.fail({ message: 'Open Conversation summaries from a project in T3 Settings.' });
    }
    const report = yield* projectSummaryReport;
    if (report.state !== 'ready') return yield* Effect.fail({ message: 'The summary settings could not be read. Try again.' });
    const { projectId } = scope;
    const items = status(report);
    const ids = report.orphans.slice(0, maxSummaryCleanup);
    return { sections: [
      { title: 'Project status', items },
      {
        title: 'Model and limit', items: controls(report, projectId, parameters),
        footer: 'T3 controls Background model calls and its daily limit separately in Settings under Model use. Requests use your provider’s quota or billing.',
      },
      ...(ids.length ? [{
        title: 'Cleanup',
        items: [command('Delete summaries from deleted threads', deleteProjectSummaries.localId, { projectId, ids: ids.join(',') },
          ids.length === 1 ? 'One saved summary' : `${ids.length} saved summaries`)],
      }] : []),
    ] } satisfies PluginScreenView;
  }));
