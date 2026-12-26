import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { FeatureEvidence } from '@t3tools/plugin-api/feature-evidence';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import {
  projectSummaryDomain, readEarlierTurns, readProjectSummary, readProjectSummarySettings, searchProjectSummaries,
} from '../src/lcm/projectDefinition.ts';
import { traceDecayRelease } from '../src/release.ts';
import { identity } from '../src/schema.ts';
import { fixtureHost, serverImports } from './fixtureHost.mjs';
import { drainGeneration, providerLayer } from './generationFixture.mjs';
import { exchange } from './summaryExchange.mjs';
import { withoutWorkers } from './withoutWorkers.mjs';

export const model = { instanceId: 'local-flash', model: 'small-model' };
export const longQuestion = 'Which store should the ledger use, and why? '.repeat(12).trim();
export const longAnswer = 'The ledger uses Postgres because it needs transactions across accounts. '.repeat(12).trim();

/** What a request asked, read back from the prompt. */
export const messagesOf = ({ prompt }) => JSON.parse(prompt.slice(prompt.indexOf('\n[') + 1).split('\n')[0]);
/** The text of one message that the model was given. */
export const shown = ({ text, opening, closing }) => text ?? opening + closing;
export const scripted = (text = 'The ledger uses Postgres for its transactions.') => request =>
  request.beforeDispatch.pipe(Effect.as({ statements: [{ text, sources: messagesOf(request).map(({ number }) => number) }] }));

/** The settings page's own read, through T3's project operation. The model list in it is the one T3 gives the plugin. */
let settingsReads = 0;
export const readSettings = (host, projectId) => Effect.gen(function* () {
  const runtime = yield* host.Runtime.FeatureRuntime;
  const [{ pluginId, releaseId, hostApiVersion, generation }] = runtime.catalog;
  return (yield* runtime.invoke({ pluginId, releaseId, hostApiVersion, generation, requestId: `settings-${process.pid}-${++settingsReads}`,
    scope: { type: 'project', environmentId: host.environmentId, projectId }, operationId: readProjectSummarySettings.localId,
    operationVersion: readProjectSummarySettings.version, input: {}, deadlineMs: 10_000 }, host.principal)).value;
});
/** The first model that the settings page offers. */
export const offeredModel = (host, projectId) => Effect.map(readSettings(host, projectId), ({ state, models }) => {
  assert.equal(state, 'ready', 'T3 gives project operations no model list');
  assert.ok(models?.length, 'the settings offer no model');
  return models[0];
});

/** Turns summaries on or off for a project, as the settings page does. */
let switches = 0;
export const setSummaries = (host, projectId, input) => Effect.gen(function* () {
  const [{ pluginId, releaseId, hostApiVersion, generation }] = (yield* host.Runtime.FeatureRuntime).catalog;
  const commandId = `switch-${process.pid}-${++switches}`;
  return yield* (yield* host.Domain.DomainCommit).execute({ pluginId, releaseId, hostApiVersion, generation, commandId, requestId: commandId,
    scope: { type: 'project', environmentId: host.environmentId, projectId }, domainId: projectSummaryDomain.localId,
    commandName: 'set-project-summaries', commandVersion: '1', input: { ...input, ...(input.enabled && { hourlyLimit: 20 }) } }, host.principal);
});

/**
 * T3's own stores, outbox, task fences, provider route and handoff coordinator. Only the provider's answer is
 * scripted, and this fixture counts what the plugin's tasks read from threads. `modelLists: false` stands for an
 * older T3, which gives project operations no model list.
 */
export async function projectSummaryHost(t, projectId, { root, answer = scripted(), modelLists = true } = {}) {
  const host = await fixtureHost(t, projectId, undefined, root);
  const { featurePlugin } = await import('../src/server.ts');
  const release = withoutWorkers(traceDecayRelease('http://127.0.0.1/mf-manifest.json', '/federation/tracedecay/mf-manifest.json'));
  const { projectWorkers: _registered, ...source } = featurePlugin;
  const { load } = serverImports();
  const { EffectOutboxV2 } = await load('orchestration-v2/EffectOutbox');
  const { ServerSettingsService } = await load('serverSettings');
  const requests = [];
  const reads = [];
  const script = { answer, handoffReadMs: 0 };
  const counted = evidence => ({
    ...evidence,
    readWorkspace: Effect.suspend(() => { reads.push('readWorkspace'); return evidence.readWorkspace; }),
    ...Object.fromEntries(['query', 'readRecord', 'readRecords', 'readChanges'].map(name =>
      [name, input => { reads.push(name); return evidence[name](input); }])),
  });
  const plugin = {
    ...source,
    domains: source.domains.map(domain => ({ ...domain, tasks: domain.tasks.map(task => ({ ...task,
      run: payload => Effect.flatMap(FeatureEvidence, evidence => task.run(payload).pipe(Effect.provideService(FeatureEvidence, counted(evidence)))) })) })),
    // A busy machine: each handoff answer first waits this long for its evidence.
    contexts: source.contexts.map(context => ({ ...context, summarizeHandoff: request => Effect.flatMap(FeatureEvidence, evidence =>
      context.summarizeHandoff(request).pipe(Effect.provideService(FeatureEvidence,
        { ...evidence, readWorkspace: Effect.suspend(() => Effect.delay(evidence.readWorkspace, script.handoffReadMs)) }))) })),
    ...(!modelLists && { activate: source.activate.pipe(Effect.map(handlers => handlers.map(handler => handler.definition.localId !== readProjectSummarySettings.localId ? handler : {
      ...handler, handle: input => Effect.flatMap(FeatureServiceInvocation, ({ generationModels: _absent, ...invocation }) =>
        handler.handle(input).pipe(Effect.provideService(FeatureServiceInvocation, invocation))),
    }))) }),
  };
  const stores = await providerLayer(host.infrastructure, model, request => { requests.push(request); return script.answer(request); }, [], root && join(root, 'provider-home'));
  const services = host.Domain.layer.pipe(Layer.provideMerge(host.Runtime.layerFromSelection(
    { format: 1, plugins: [{ enabled: true, release }] }, async () => ({ featurePlugin: plugin }))), Layer.provideMerge(stores));
  const drain = await drainGeneration(Layer.empty, 1);
  const project = { type: 'project', environmentId: host.environmentId, projectId };
  const thread = threadId => ({ environmentId: host.environmentId, projectId, threadId });
  let ids = 0;
  const invoke = (operation, scope, input) => Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    return (yield* runtime.invoke({ ...identity, generation: runtime.catalog[0].generation, scope, requestId: 'read-' + ++ids,
      operationId: operation.localId, operationVersion: operation.version, input, deadlineMs: 10_000 }, host.principal)).value;
  });
  const command = (scope, commandName, input) => Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    const commandId = `command-${process.pid}-${++ids}`;
    return yield* (yield* host.Domain.DomainCommit).execute({ ...identity, generation: runtime.catalog[0].generation, scope, commandId,
      requestId: commandId, domainId: projectSummaryDomain.localId, commandName, commandVersion: '1', input }, host.principal);
  });
  const write = events => Effect.flatMap(host.Sink.EventSinkV2, sink => sink.write({ events }));
  const file = join(host.workspaceRoot, '..', 'host.sqlite');
  return {
    host, requests, reads, script, drain, thread, project, write, command,
    run: program => host.run(program, services),
    start: (...threads) => Effect.gen(function* () {
      yield* host.createProject;
      yield* write(threads.map(id => host.threadCreated(thread(id))));
    }),
    /** Runs tasks until none is ready. */
    settle: Effect.gen(function* () {
      let total = 0;
      for (let ran = 1; ran > 0; total += ran) { ran = yield* drain; assert.ok(total < 300, 'the tasks never end'); }
      return total;
    }),
    say: (threadId, ordinal, { question = longQuestion, answer = longAnswer, ...options } = {}) => Effect.gen(function* () {
      const turn = exchange(threadId, ordinal, yield* DateTime.now, { runId: `${threadId}-${ordinal}`, input: { text: question }, replies: [{ text: answer }], ...options });
      yield* write([turn.started]);
      yield* write(turn.terminal);
      return turn;
    }),
    /** What T3 does at start-up with the tasks that a stopped server left running. */
    recover: Effect.flatMap(EffectOutboxV2, outbox => outbox.reconcileAfterProcessLoss),
    /** The user's own T3 switch and daily limit for this plugin's model use. */
    modelUse: setting => Effect.flatMap(ServerSettingsService, settings => settings.updateSettings({ pluginGeneration: { [identity.pluginId]: setting } })),
    /** Archives or deletes a thread. */
    end: (threadId, how) => Effect.gen(function* () {
      const row = yield* (yield* host.Projection.ProjectionStoreV2).getThread(threadId);
      const at = yield* DateTime.now;
      yield* write([{ id: `${how}-${threadId}`, type: 'thread.' + how, threadId, occurredAt: at, payload: { ...row, [how + 'At']: at } }]);
    }),
    /** A provider switch before a new turn, with this much history that does not fit. T3's coordinator asks the plugin. */
    handoff: (threadId, itemIds, threadIds = [threadId]) => Effect.gen(function* () {
      const turn = { threadId, projectId, runId: 'handoff-run', attemptId: 'handoff-attempt', messageId: 'handoff-message',
        providerThreadId: 'new-provider-thread', phase: 'start', text: 'Continue.' };
      return yield* (yield* host.ContextCoordinator).summarizeHandoff({ turn, itemIds: new Set(itemIds), threadIds: new Set(threadIds), stalePluginIds: new Set() });
    }),
    choice: offeredModel(host, projectId),
    on: (options = {}) => Effect.gen(function* () {
      const modelSelection = yield* offeredModel(host, projectId);
      return yield* command(project, 'set-project-summaries', { enabled: true, modelSelection, hourlyLimit: 20, ...options });
    }),
    off: Effect.suspend(() => command(project, 'set-project-summaries', { enabled: false })),
    settings: readSettings(host, projectId),
    search: (threadId, input = {}) => invoke(searchProjectSummaries, thread(threadId), input),
    read: (threadId, input) => invoke(readProjectSummary, thread(threadId), input),
    earlier: threadId => invoke(readEarlierTurns, thread(threadId), {}),
    summarizeEarlier: (threadId, { optIn, turns }) =>
      command(thread(threadId), 'summarize-earlier-turns', { optIn, turns: turns.map(({ runId, completedAt }) => ({ runId, completedAt })) }),
    /** Every record this plugin stored for summaries, as T3 holds it. */
    stored: () => {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        return db.prepare(`SELECT record_key AS key, value_json AS value FROM plugin_project_records WHERE collection_id = 'project-summaries'`).all()
          .map(({ key, value }) => ({ key, value: JSON.parse(value) }));
      } finally { db.close(); }
    },
  };
}
