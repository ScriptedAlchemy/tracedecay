import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { FeatureTaskContext } from '@t3tools/plugin-api/feature-domain';
import { FeatureEvidence, FeatureProjectEvidence } from '@t3tools/plugin-api/feature-evidence';
import { FeatureGeneration } from '@t3tools/plugin-api/feature-generation';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import {
  projectSummaryDomain, readConversationSummariesScreen, readEarlierTurns, readProjectSummary, readProjectSummarySettings, saveConversationSummaries, searchProjectSummaries,
  setProjectSummaries, threadReadEvidence,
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

/**
 * @typedef {{ prompt: string, modelSelection: typeof model, beforeDispatch: Effect.Effect<void, import('@t3tools/plugin-api/feature-generation').FeatureGenerationError> }} ScriptRequest
 * @typedef {(request: ScriptRequest) => Effect.Effect<unknown, import('@t3tools/plugin-api/feature-generation').FeatureGenerationError | import('@t3tools/contracts').TextGenerationError>} ScriptAnswer
 * @typedef {{ pluginId: string, text: string, coveredItemIds: readonly string[], isCurrent: Effect.Effect<boolean> } | { pluginId: string, unavailable: true }} HandoffOffer
 * @typedef {Extract<typeof readEarlierTurns.output.Type, { state: 'ready' }>} EarlierTurns
 * @typedef {typeof import('../src/lcm/projectDefinition.ts').ProjectSummaryRecord.Type
 *   | typeof import('../src/lcm/projectDefinition.ts').ProjectSummarySettings.Type
 *   | typeof import('../src/lcm/projectDefinition.ts').ProjectSummaryUsage.Type} StoredValue
 * @typedef {{ number: number, role: string } & ({ text: string } | { opening: string, closing: string, omittedCharacters: number })} PromptMessage
 */

/**
 * What a request asked, read back from the prompt.
 * @param {Pick<ScriptRequest, 'prompt'>} request
 * @returns {PromptMessage[]}
 */
export const messagesOf = ({ prompt }) => JSON.parse(prompt.slice(prompt.indexOf('\n[') + 1).split('\n')[0] ?? '');
/**
 * The text of one message that the model was given.
 * @param {PromptMessage} message
 */
export const shown = message => 'text' in message ? message.text : message.opening + message.closing;
/** @returns {ScriptAnswer} */
export const scripted = (text = 'The ledger uses Postgres for its transactions.') => request =>
  request.beforeDispatch.pipe(Effect.as({ statements: [{ text, sources: messagesOf(request).map(({ number }) => number) }] }));

let settingsReads = 0;
/**
 * The settings page's own read, through T3's project operation.
 * @param {Awaited<ReturnType<typeof fixtureHost>>} host
 * @param {string} projectId
 */
export const readSettings = (host, projectId) => Effect.gen(function* () {
  const runtime = yield* host.Runtime.FeatureRuntime;
  const [{ pluginId, releaseId, hostApiVersion, generation }] = runtime.catalog;
  const result = yield* runtime.invoke({ pluginId, releaseId, hostApiVersion, generation, requestId: `settings-${process.pid}-${++settingsReads}`,
    scope: { type: 'project', environmentId: host.environmentId, projectId }, operationId: readProjectSummarySettings.localId,
    operationVersion: readProjectSummarySettings.version, input: {}, deadlineMs: 10_000 }, host.principal);
  return /** @type {typeof readProjectSummarySettings.output.Type} */ (result.value);
});
/** The first model that the settings page offers. */
export const offeredModel = (host, projectId) => Effect.map(readSettings(host, projectId), settings => {
  assert.ok(settings.state === 'ready', 'T3 gives project operations no model list');
  const model = settings.models?.[0];
  assert.ok(model, 'the settings offer no model');
  return model;
});

/** Turns summaries on or off for a project, as the settings page does. */
let switches = 0;
export const setSummaries = (host, projectId, input) => Effect.gen(function* () {
  const [{ pluginId, releaseId, hostApiVersion, generation }] = (yield* host.Runtime.FeatureRuntime).catalog;
  const report = yield* readSettings(host, projectId);
  const expectedSavedBy = report.state === 'ready' ? report.settings?.savedBy ?? null : null;
  const commandId = `switch-${process.pid}-${++switches}`;
  return yield* (yield* host.Domain.DomainCommit).execute({ pluginId, releaseId, hostApiVersion, generation, commandId, requestId: commandId,
    scope: { type: 'project', environmentId: host.environmentId, projectId }, domainId: projectSummaryDomain.localId,
    commandName: setProjectSummaries.localId, commandVersion: setProjectSummaries.version,
    input: { expectedSavedBy, ...input, ...(input.enabled && { hourlyLimit: 20 }) } }, host.principal);
});

/**
 * T3's own stores, outbox, task fences, provider route and handoff coordinator. Only the provider's answer is
 * scripted, and this fixture counts what the plugin reads from threads. `modelLists: false` omits the project model read. While `offersModels` is false the screen reads an empty list.
 * @param {import('@rstest/core').TestContext} t
 * @param {string} projectId
 * @param {{ root?: string, answer?: ScriptAnswer, modelLists?: boolean, offersModels?: () => boolean, otherModels?: string[], account?: () => string, available?: () => boolean, listed?: () => boolean, mixedProviders?: boolean, beforeScreenModelRead?: Effect.Effect<void>, beforeCommandCommit?: (id: string) => Effect.Effect<void>, onSettingsDecision?: () => void, settingsLogicalTime?: () => string | undefined }} [options]
 */
export async function projectSummaryHost(t, projectId, { root, answer = scripted(), modelLists = true, offersModels = () => true, otherModels, account, available, listed, mixedProviders, beforeScreenModelRead = Effect.void, beforeCommandCommit, onSettingsDecision, settingsLogicalTime } = {}) {
  const manifest = traceDecayRelease('http://127.0.0.1/mf-manifest.json', '/federation/tracedecay/mf-manifest.json');
  const host = await fixtureHost(t, projectId, manifest, root);
  const { featurePlugin } = await import('../src/server.ts');
  const release = withoutWorkers(manifest);
  const { projectWorkers: _registered, ...source } = featurePlugin;
  const { load } = serverImports();
  const { EffectOutboxV2 } = await load('orchestration-v2/EffectOutbox');
  const { ServerSettingsService } = await load('serverSettings');
  /** @type {ScriptRequest[]} */
  const requests = [];
  /** @type {string[]} */
  const reads = [];
  /** @type {string[]} */
  const itemReads = [];
  /** @type {{ thread: string, task: string, attempt: number, revision: number }[]} */
  const starts = [];
  // `afterPluginAdmission` runs once the plugin's own check before sending has passed, ahead of T3's last recheck.
  const script = { answer, handoffReadMs: 0, beforeSummaryWorkspace: Effect.void, afterPluginAdmission: /** @type {Effect.Effect<void>} */ (Effect.void),
    beforeThread: /** @type {(id: string) => Effect.Effect<void>} */ (() => Effect.void) };
  const counted = evidence => ({
    ...evidence,
    readWorkspace: Effect.suspend(() => { reads.push('readWorkspace'); return evidence.readWorkspace; }),
    ...Object.fromEntries(['query', 'readRecord', 'readRecords', 'readChanges'].map(name =>
      [name, input => {
        reads.push(name);
        if (input.kind === 'turn-item') {
          if (name === 'readRecord') itemReads.push(input.id);
          if (name === 'readRecords') itemReads.push(...input.ids);
        }
        return evidence[name](input);
      }])),
  });
  const countProject = Effect.updateService(FeatureProjectEvidence, project => ({
    ...project,
    thread: id => { reads.push('thread'); return script.beforeThread(id).pipe(Effect.andThen(project.thread(id))); },
  }));
  const plugin = {
    ...source,
    domains: source.domains.map(domain => ({ ...domain, commands: domain.commands.map(command => {
      const settingsCommand = command.localId === saveConversationSummaries.localId || command.localId === setProjectSummaries.localId;
      if (!settingsCommand || (!onSettingsDecision && !settingsLogicalTime)) return command;
      return { ...command, decideProject: input => {
        if (command.localId === saveConversationSummaries.localId) onSettingsDecision?.();
        const logicalTime = settingsLogicalTime?.();
        return command.decideProject(logicalTime === undefined ? input : { ...input, logicalTime });
      } };
    }),
    tasks: domain.tasks.map(task => ({ ...task,
      run: payload => Effect.gen(function* () {
        const { claim, snapshot } = yield* FeatureTaskContext;
        starts.push({ thread: claim.scope.threadId, task: task.localId, attempt: claim.attempt, revision: snapshot.revision });
        return yield* task.run(payload).pipe(Effect.updateService(FeatureEvidence, counted),
          Effect.updateService(FeatureGeneration, generation => ({ ...generation, withDispatchAdmission: (check, operation) =>
            generation.withDispatchAdmission(check.pipe(Effect.andThen(Effect.suspend(() => script.afterPluginAdmission))), operation) })));
      }) })) })),
    // A busy machine: each handoff answer first waits this long for its evidence.
    contexts: source.contexts.map(context => ({ ...context, summarizeHandoff: request => Effect.flatMap(FeatureEvidence, evidence =>
      context.summarizeHandoff(request).pipe(countProject, Effect.provideService(FeatureEvidence, counted(
        { ...evidence, readWorkspace: Effect.suspend(() => Effect.delay(evidence.readWorkspace, script.handoffReadMs)) })))) })),
    activate: source.activate.pipe(Effect.map(handlers => handlers.map(handler => {
      const id = handler.definition.localId;
      if (id === readProjectSummarySettings.localId || id === readConversationSummariesScreen.localId) return {
        ...handler, handle: input => Effect.flatMap(FeatureServiceInvocation, ({ generationModels, ...invocation }) =>
          handler.handle(input).pipe(countProject, Effect.provideService(FeatureServiceInvocation, modelLists ? {
            ...invocation, generationModels: id === readConversationSummariesScreen.localId && generationModels
              ? beforeScreenModelRead.pipe(Effect.andThen(generationModels), Effect.map(models => offersModels() ? models : [])) : generationModels,
          } : invocation))),
      };
      if (id === threadReadEvidence.localId) return {
        ...handler, handle: input => handler.handle(input).pipe(Effect.updateService(FeatureEvidence, evidence => ({
          ...evidence, readWorkspace: Effect.suspend(() => Effect.andThen(script.beforeSummaryWorkspace, evidence.readWorkspace)),
        }))),
      };
      if (![readEarlierTurns, readProjectSummary, searchProjectSummaries].some(operation => operation.localId === id)) return handler;
      return { ...handler, handle: input => handler.handle(input).pipe(countProject, Effect.updateService(FeatureEvidence, counted)) };
    }))),
  };
  const stores = await providerLayer(host.infrastructure, model, request => { requests.push(request); return script.answer(request); }, otherModels, root && join(root, 'provider-home'), account, { available, listed, mixedProviders });
  const domain = beforeCommandCommit ? Layer.fresh(host.Domain.layer).pipe(Layer.provide(Layer.effect(host.Sink.EventSinkV2,
    Effect.map(host.Sink.EventSinkV2, sink => ({
      ...sink, commitFeatureCommand: plan => Effect.andThen(beforeCommandCommit(plan.write.commandId), sink.commitFeatureCommand(plan)),
    }))))) : host.Domain.layer;
  const services = domain.pipe(Layer.provideMerge(host.Runtime.layerFromSelection(
    { format: 1, plugins: [{ enabled: true, release }] }, async () => ({ featurePlugin: plugin }))), Layer.provideMerge(stores));
  const drain = await drainGeneration(Layer.empty, 1);
  const project = { type: 'project', environmentId: host.environmentId, projectId };
  /** @param {string} threadId */
  const thread = threadId => ({ environmentId: host.environmentId, projectId, threadId });
  let ids = 0;
  /**
   * @template Output
   * @param {{ localId: string, version: string, output: { Type: Output } }} operation
   * @param {ReturnType<typeof thread> | typeof project} scope
   * @param {unknown} input
   * @param {typeof host.principal} [principal]
   */
  const invoke = (operation, scope, input, principal = host.principal) => Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    const result = yield* runtime.invoke({ ...identity, generation: runtime.catalog[0].generation, scope, requestId: 'read-' + ++ids,
      operationId: operation.localId, operationVersion: operation.version, input, deadlineMs: 10_000 }, principal);
    return /** @type {Output} */ (result.value);
  });
  /** @param {{ version?: string, confirmed?: boolean, principal?: typeof host.principal, commandId?: string }} [options] */
  const command = (scope, commandName, input, options = {}) => Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    const commandVersion = options.version ?? projectSummaryDomain.commands.find(entry => entry.localId === commandName)?.version;
    assert.ok(commandVersion);
    const commandId = options.commandId ?? `command-${process.pid}-${++ids}`;
    return yield* (yield* host.Domain.DomainCommit).execute({ ...identity, generation: runtime.catalog[0].generation, scope, commandId,
      requestId: commandId, domainId: projectSummaryDomain.localId, commandName, commandVersion, input,
      ...(options.confirmed !== undefined && { confirmed: options.confirmed }) }, options.principal ?? host.principal);
  });
  const write = events => Effect.flatMap(host.Sink.EventSinkV2, sink => sink.write({ events }));
  const file = join(host.workspaceRoot, '..', 'host.sqlite');
  return {
    host, requests, reads, itemReads, starts, script, drain, thread, project, write, command, invoke,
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
    /**
     * @param {string} threadId
     * @param {number} ordinal
     * @param {{ question?: string, answer?: string, input?: Record<string, unknown>, replies?: { text: string, phase?: string }[], extraItems?: Record<string, unknown>[] }} [options]
     */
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
    /**
     * A provider switch before a new turn, with this much history that does not fit.
     * @param {string} threadId
     * @param {readonly string[]} itemIds
     * @param {readonly string[]} [threadIds]
     */
    handoff: (threadId, itemIds, threadIds = [threadId]) => Effect.gen(function* () {
      const turn = { threadId, projectId, runId: 'handoff-run', attemptId: 'handoff-attempt', messageId: 'handoff-message',
        providerThreadId: 'new-provider-thread', phase: 'start', text: 'Continue.' };
      const offers = yield* (yield* host.ContextCoordinator).summarizeHandoff({ turn, itemIds: new Set(itemIds), threadIds: new Set(threadIds), stalePluginIds: new Set() });
      return /** @type {readonly HandoffOffer[]} */ (offers);
    }),
    choice: offeredModel(host, projectId),
    on: (options = {}) => Effect.gen(function* () {
      const report = yield* readSettings(host, projectId);
      assert.ok(report.state === 'ready');
      const modelSelection = report.models?.[0];
      assert.ok(modelSelection);
      const expectedSavedBy = report.settings?.savedBy ?? null;
      return yield* command(project, 'set-project-summaries', { expectedSavedBy, enabled: true, modelSelection, hourlyLimit: 20, ...options });
    }),
    off: setSummaries(host, projectId, { enabled: false }),
    settings: readSettings(host, projectId),
    /** @param {string} threadId @param {typeof searchProjectSummaries.input.Type} [input] */
    search: (threadId, input = {}) => invoke(searchProjectSummaries, thread(threadId), input),
    /** @param {string} threadId @param {typeof readProjectSummary.input.Type} input */
    read: (threadId, input) => invoke(readProjectSummary, thread(threadId), input),
    /** @param {string} threadId */
    earlier: threadId => invoke(readEarlierTurns, thread(threadId), {}),
    /** @param {string} threadId @param {Pick<EarlierTurns, 'optIn' | 'turns'>} selection */
    summarizeEarlier: (threadId, { optIn, turns }) =>
      command(thread(threadId), 'summarize-earlier-turns', { optIn, turns: turns.map(({ runId, completedAt }) => ({ runId, completedAt })) }),
    /** Every record this plugin stored for summaries, as T3 holds it. */
    stored: () => {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        return db.prepare(`SELECT record_key AS key, value_json AS value FROM plugin_project_records WHERE collection_id = 'project-summaries'`).all()
          .map(({ key, value }) => {
            assert.equal(typeof value, 'string');
            return { key, value: /** @type {StoredValue} */ (JSON.parse(value)) };
          });
      } finally { db.close(); }
    },
  };
}
