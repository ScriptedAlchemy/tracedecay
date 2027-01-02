import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { AuthOrchestrationReadScope } from '@t3tools/contracts';
import { PluginCommandError } from '@t3tools/contracts/plugins';
import type { PluginScreenItem, PluginScreenParameters, PluginScreenView } from '@t3tools/contracts/pluginScreens';
import { FeaturePluginRelease } from '@t3tools/plugin-api/feature-release';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Schema from 'effect/Schema';
import {
  conversationSummariesScreen, deleteProjectSummaries, projectSummaryDomain, ProjectSummarySettings, readConversationSummariesScreen,
  saveConversationSummaries, threadReadEvidence,
} from '../../src/lcm/projectDefinition.ts';
import { traceDecayRelease } from '../../src/release.ts';
import { bramblewickScreen } from '../../src/bramblewickScreen.ts';
import { model as fixtureModel, projectSummaryHost } from '../projectSummaryFixture.mjs';
import { refusal } from '../generationFixture.mjs';

const hostTest = test.skipIf(!process.env.T3_ROOT);
const options = { timeout: 30_000 };
const { localId: screenId } = conversationSummariesScreen;
type App = Awaited<ReturnType<typeof projectSummaryHost>>;
type SectionItem<Kind extends PluginScreenItem['kind']> = Extract<PluginScreenItem, { kind: Kind }>;
const items = <Kind extends PluginScreenItem['kind']>(view: PluginScreenView, kind: Kind) =>
  view.sections.flatMap(section => section.items).filter((item): item is SectionItem<Kind> => item.kind === kind);

function command(view: PluginScreenView, label: string) {
  const entry = items(view, 'command').find(item => item.label === label);
  assert.ok(entry?.parameters, label);
  assert.equal(entry.domainId, projectSummaryDomain.localId);
  return { screenId, parameters: entry.parameters };
}

function modelChoice(view: PluginScreenView, name: string) {
  const choice = items(view, 'choice').find(item => item.label === 'Summary model');
  const option = choice?.options.find(item => item.label.endsWith(' / ' + name));
  assert.ok(option?.value, name);
  assert.deepEqual(option.generationModel, { instanceId: fixtureModel.instanceId, model: name });
  return option.value;
}

const read = (app: App, parameters: PluginScreenParameters = {}, project = app.project) =>
  Effect.map(app.invoke(readConversationSummariesScreen, project, { screenId, parameters }),
    Schema.decodeUnknownSync(readConversationSummariesScreen.output));
const review = (app: App, model: string, hourlyLimit: string) => read(app, { enabled: true, model, hourlyLimit, review: true });
const commandFailure = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.map(Effect.flip(effect), error => {
  assert.ok(error instanceof PluginCommandError);
  return error;
});
const settings = (app: App) => Effect.map(app.settings, report => {
  assert.equal(report.state, 'ready');
  return report.settings;
});

test('Bramblewick opens from the sidebar and project-wide summaries stay in Settings', () => {
  const release = Schema.decodeUnknownSync(FeaturePluginRelease)(
    traceDecayRelease('http://127.0.0.1/mf-manifest.json', '/federation/tracedecay/mf-manifest.json'));
  assert.ok(!release.contributions?.some(entry => entry.kind === 'settings.page' && entry.localId === screenId));
  for (const screen of [conversationSummariesScreen, bramblewickScreen]) {
    const declared = release.screens?.find(entry => entry.localId === screen.localId);
    assert.ok(declared && !declared.linkOnly);
    assert.deepEqual(declared.placements, screen === bramblewickScreen ? ['sidebar'] : undefined);
    assert.deepEqual(release.operations?.find(entry => entry.localId === declared.operationId), {
      localId: screen.operationId, version: '1', scope: 'project', access: 'read',
    });
  }
  assert.deepEqual(release.domains?.find(domain => domain.localId === projectSummaryDomain.localId)?.commands
    .find(entry => entry.localId === deleteProjectSummaries.localId)?.confirm, deleteProjectSummaries.confirm);
});

test('an old stop cannot be diagnosed as a missing model after update', () => {
  const at = '2027-01-02T12:28:54.000Z';
  const modelSelection = { ...fixtureModel, revision: 'existing-consent' };
  const settings = Schema.decodeUnknownSync(ProjectSummarySettings)({
    enabled: true, modelSelection, hourlyLimit: 7, since: at, changedAt: at, optIn: 1,
    stopped: { reason: 'model-missing', at },
  });
  assert.deepEqual(settings.stopped, { reason: 'provider-unverified', at });
  assert.deepEqual(settings.modelSelection, modelSelection);
});

hostTest('review, save, retry and pause summaries in the addressed project', options, async t => {
  let account = 'first@example.com';
  let offered = true;
  const app = await projectSummaryHost(t, 'summary-screen-a', {
    otherModels: ['second-model'], account: () => account, offersModels: () => offered,
  });
  const second = { ...app.project, projectId: 'summary-screen-b' };
  await app.run(Effect.gen(function* () {
    yield* app.start('screen-a-thread');
    yield* app.host.createProjectAt(second.projectId, app.host.workspaceRoot);
    yield* app.modelUse({ enabled: false });
    const initial = yield* read(app);
    assert.match(items(initial, 'text')[0]?.text ?? '', /Summaries are off/);
    assert.partialDeepStrictEqual(items(initial, 'toggle')[0], { id: 'enabled', label: 'Summarize conversations', value: false });
    const picker = items(initial, 'choice')[0];
    assert.ok(picker);
    assert.equal(picker.value, '');
    assert.deepEqual(picker.options.find(option => option.value === ''), { value: '', label: 'Choose a model' });
    assert.ok(items(initial, 'text-input').some(item => item.label === 'Requests per hour (1–50)'));
    const old = modelChoice(initial, 'small-model');
    const off = yield* read(app, { model: old, hourlyLimit: '7', review: true });
    assert.equal(items(off, 'command').length, 0);
    assert.equal(items(yield* review(app, '', '7'), 'command').length, 0);
    const badLimit = yield* review(app, old, '51');
    assert.match(items(badLimit, 'text').find(item => item.tone === 'danger')?.text ?? '', /whole number/);
    assert.equal(items(badLimit, 'command').length, 0);
    const unknown = yield* review(app, 'unoffered', '7');
    assert.equal(items(unknown, 'command').length, 0);
    account = 'second@example.com';
    const stale = yield* review(app, old, '7');
    assert.match(items(stale, 'text').find(item => item.tone === 'danger')?.text ?? '', /changed or is unavailable/);
    assert.equal(items(stale, 'command').length, 0);
    assert.equal(yield* settings(app), null);

    const newChoice = modelChoice(stale, 'second-model');
    const enable = command(yield* review(app, newChoice, '7'), 'Enable summaries');
    const save = (input: typeof enable, scope = app.project, opts?: Parameters<App['command']>[3]) =>
      app.command(scope, saveConversationSummaries.localId, input, opts);
    const denied = yield* commandFailure(save(enable, app.project, {
      principal: { ...app.host.principal, scopes: [AuthOrchestrationReadScope] },
    }));
    assert.equal(denied.code, 'forbidden');
    const wrongProject = yield* commandFailure(save(enable, second));
    assert.equal(wrongProject.code, 'refused');
    const malformed = yield* commandFailure(save({
      ...enable, parameters: { ...enable.parameters, change: '{"enabled":true,"hourlyLimit":7}' },
    }));
    assert.equal(malformed.code, 'refused');
    assert.equal(yield* settings(app), null);

    yield* save(enable);
    const first = yield* settings(app);
    assert.equal(first?.modelSelection.model, 'second-model');
    assert.equal(first?.hourlyLimit, 7);
    assert.match(items(yield* read(app, {}, second), 'text')[0]?.text ?? '', /Summaries are off/);
    yield* app.say('screen-a-thread', 1);
    yield* app.settle;
    assert.equal((yield* settings(app))?.stopped?.reason, 'model-use-off');
    assert.equal(app.requests.length, 0);
    yield* app.modelUse({ enabled: true });
    yield* save(command(yield* review(app, newChoice, '8'), 'Retry summaries'));
    const retried = yield* settings(app);
    assert.equal(retried?.stopped, undefined);
    assert.equal(retried?.optIn, first?.optIn);
    assert.equal(retried?.hourlyLimit, 8);

    const active = yield* read(app);
    assert.equal(items(active, 'choice')[0]?.value, newChoice);
    const changed = modelChoice(active, 'small-model');
    yield* save(command(yield* review(app, changed, '9'), 'Save changes'));
    assert.equal((yield* settings(app))?.modelSelection.model, 'small-model');
    assert.notEqual((yield* settings(app))?.optIn, retried?.optIn);
    offered = false;
    const unavailable = yield* read(app);
    assert.equal(items(unavailable, 'toggle')[0]?.value, true);
    assert.ok(items(unavailable, 'submit').some(item => item.parameters?.review === true));
    assert.equal(items(unavailable, 'command').length, 0);
    const pause = command(yield* read(app, { enabled: false, review: true }), 'Pause summaries');
    assert.equal((yield* settings(app))?.enabled, true);
    yield* save(pause);
    assert.equal((yield* settings(app))?.enabled, false);
    const paused = yield* read(app);
    assert.equal(items(paused, 'toggle')[0]?.value, false);
    assert.match(items(paused, 'text')[0]?.text ?? '', /Summaries are paused/);
  }));
});

hostTest('a model that changes between review and save is never asked', options, async t => {
  let account = 'first@example.com';
  const app = await projectSummaryHost(t, 'summary-screen-stale', { account: () => account });
  await app.run(Effect.gen(function* () {
    yield* app.start('stale-thread');
    const old = modelChoice(yield* read(app), 'small-model');
    const enable = command(yield* review(app, old, '7'), 'Enable summaries');
    account = 'second@example.com';
    yield* app.command(app.project, saveConversationSummaries.localId, enable);
    assert.ok(items(yield* read(app), 'text').some(item => item.tone === 'danger' && /configuration .* changed/.test(item.text)));
    yield* app.say('stale-thread', 1);
    yield* app.settle;
    assert.equal(app.requests.length, 0);
    assert.equal((yield* settings(app))?.stopped?.reason, 'provider-changed');

    const stopped = yield* read(app);
    assert.match(items(stopped, 'text')[0]?.text ?? '', /Summaries stopped/);
    const fresh = modelChoice(stopped, 'small-model');
    assert.notEqual(fresh, old);
    yield* app.command(app.project, saveConversationSummaries.localId, command(yield* review(app, fresh, '7'), 'Retry summaries'));
    yield* app.say('stale-thread', 2);
    yield* app.settle;
    assert.ok(app.requests.length > 0);
    assert.equal((yield* settings(app))?.stopped, undefined);
  }));
});

hostTest('saves a cited summary using the picker choice in a mixed provider roster', options, async t => {
  const app = await projectSummaryHost(t, 'summary-screen-provider-roster', { mixedProviders: true });
  await app.run(Effect.gen(function* () {
    const threadId = 'mixed-provider-thread';
    const runId = `${threadId}-1`;
    yield* app.start(threadId);
    const screen = yield* read(app);
    const model = modelChoice(screen, 'small-model');
    assert.equal(items(screen, 'choice')[0]?.options.filter(option => option.generationModel).length, 1);
    yield* app.command(app.project, saveConversationSummaries.localId,
      command(yield* review(app, model, '7'), 'Enable summaries'));
    yield* app.say(threadId, 1, { question: 'Where should the ledger live?', answer: 'Use Postgres for transactions.' });
    yield* app.settle;

    modelChoice(yield* read(app), 'small-model');
    assert.equal((yield* settings(app))?.stopped, undefined);
    assert.deepEqual(app.requests.map(({ modelSelection }) => modelSelection), [fixtureModel]);
    const cited = yield* app.invoke(threadReadEvidence, app.thread(threadId), { runIds: [runId] });
    assert.equal(cited.summaries.length, 1);
    assert.equal(cited.summaries[0]?.text, 'The ledger uses Postgres for its transactions.');
    assert.deepEqual(cited.summaries[0]?.sources.map(({ messageId }) => messageId), [`${runId}-user`, `${runId}-assistant`]);
  }));
});

for (const [reason, message] of [
  ['provider-unavailable', /provider .* is unavailable/i],
  ['model-not-listed', /no longer lists/i],
  ['request-refused', /refused the request/i],
] as const) {
  hostTest(`shows ${reason} and the selected instance in the tool and in Settings`, options, async t => {
    let enabled = false;
    const app = await projectSummaryHost(t, 'summary-screen-stop', {
      available: () => !enabled || reason !== 'provider-unavailable',
      listed: () => !enabled || reason !== 'model-not-listed',
      answer: () => Effect.fail(refusal('provider')),
    });
    await app.run(Effect.gen(function* () {
      yield* app.start('stopped-thread');
      yield* app.on();
      enabled = true;
      yield* app.say('stopped-thread', 1);
      yield* app.settle;
      const report = yield* app.search('stopped-thread');
      assert.equal(report.state, 'ready');
      assert.equal(report.generation.state, 'stopped');
      assert.equal(report.generation.reason, reason);
      assert.equal(report.generation.instanceId, fixtureModel.instanceId);
      const stop = items(yield* read(app), 'text')[0]?.text ?? '';
      assert.match(stop, message);
      assert.ok(stop.includes(fixtureModel.instanceId));
      assert.equal(app.requests.length, reason === 'request-refused' ? 1 : 0);
    }));
  });
}

hostTest('a project without models offers a refresh that keeps the choices', options, async t => {
  let offered = true;
  const app = await projectSummaryHost(t, 'summary-screen-empty', { offersModels: () => offered });
  await app.run(Effect.gen(function* () {
    yield* app.start();
    const model = modelChoice(yield* read(app), 'small-model');
    offered = false;
    const empty = yield* review(app, model, '7');
    assert.ok(items(empty, 'text').some(item => /no models available/.test(item.text)));
    const refresh = items(empty, 'submit').find(item => item.label === 'Refresh models');
    assert.ok(refresh);
    offered = true;
    const back = yield* read(app, { enabled: items(empty, 'toggle')[0]!.value, ...refresh.parameters });
    assert.equal(items(back, 'toggle')[0]?.value, true);
    assert.equal(items(back, 'choice')[0]?.value, model);
    assert.equal(items(back, 'text-input')[0]?.value, '7');
  }));
});

for (const conflict of ['settings', 'usage'] as const) {
  hostTest(`T3 replans a save after a ${conflict} change and only a newer save invalidates it`, options, async t => {
    const planned = Deferred.makeUnsafe<void>();
    const resume = Deferred.makeUnsafe<void>();
    let decisions = 0;
    const app = await projectSummaryHost(t, `summary-save-${conflict}`, {
      onSettingsDecision: () => { decisions++; },
      beforeCommandCommit: id => id === 'older-save'
        ? Deferred.succeed(planned, undefined).pipe(Effect.andThen(Deferred.await(resume)))
        : Effect.void,
    });
    await app.run(Effect.gen(function* () {
      yield* app.start('a');
      yield* app.on();
      const model = modelChoice(yield* read(app), 'small-model');
      const older = command(yield* review(app, model, '7'), 'Save changes');
      const save = app.command(app.project, saveConversationSummaries.localId, older, { commandId: 'older-save' });
      const pending = yield* Effect.forkChild(conflict === 'settings' ? commandFailure(save) : save);
      yield* Deferred.await(planned);
      if (conflict === 'settings') {
        yield* app.on({ hourlyLimit: 9 });
        const saved = yield* settings(app);
        assert.equal(saved?.hourlyLimit, 9);
        yield* Deferred.succeed(resume, undefined);
        const refusal = yield* Fiber.join(pending);
        assert.ok(refusal instanceof PluginCommandError);
        assert.equal(refusal.code, 'refused');
        assert.deepEqual(yield* settings(app), saved);
      } else {
        yield* app.say('a', 1);
        yield* app.settle;
        yield* Deferred.succeed(resume, undefined);
        yield* Fiber.join(pending);
        const report = yield* app.settings;
        assert.equal(report.state, 'ready');
        assert.equal(report.settings?.hourlyLimit, 7);
        assert.equal(report.sentLastHour, 1);
      }
      assert.equal(decisions, 2);
    }));
  });
}

hostTest('a cancelled save changes nothing and its retry cannot undo a later pause', options, async t => {
  let cancel: (() => void) | undefined;
  const app = await projectSummaryHost(t, 'summary-save-cancel', { onSettingsDecision: () => cancel?.() });
  await app.run(Effect.gen(function* () {
    yield* app.start();
    const enable = command(yield* review(app, modelChoice(yield* read(app), 'small-model'), '7'), 'Enable summaries');
    const save = app.command(app.project, saveConversationSummaries.localId, enable, { commandId: 'screen-save' });
    const pending = yield* Effect.forkChild(save);
    const decided = Deferred.makeUnsafe<void>();
    cancel = () => { pending.interruptUnsafe(); Deferred.doneUnsafe(decided, Effect.void); };
    yield* Deferred.await(decided);
    assert.ok(Exit.hasInterrupts(yield* Fiber.await(pending)));
    cancel = undefined;
    assert.equal(yield* settings(app), null);

    assert.equal((yield* save).replayed, false);
    assert.equal((yield* settings(app))?.enabled, true);
    const pause = command(yield* read(app, { enabled: false, review: true }), 'Pause summaries');
    yield* app.command(app.project, saveConversationSummaries.localId, pause);
    assert.equal((yield* save).replayed, true);
    assert.equal((yield* settings(app))?.enabled, false);
  }));
});

hostTest('cleanup keeps saved summaries when confirmation is absent and commits once when confirmed', options, async t => {
  const app = await projectSummaryHost(t, 'summary-cleanup');
  await app.run(Effect.gen(function* () {
    yield* app.start('deleted-thread', 'kept-thread');
    yield* app.on();
    yield* app.say('deleted-thread', 1);
    yield* app.say('kept-thread', 1);
    yield* app.settle;
    yield* app.end('deleted-thread', 'deleted');
    const cleanup = 'Delete summaries from deleted threads';
    const input = command(yield* read(app), cleanup);
    const remove = (confirmed?: boolean) => app.command(app.project, deleteProjectSummaries.localId, input, {
      version: deleteProjectSummaries.version, commandId: 'screen-cleanup',
      ...(confirmed !== undefined && { confirmed }),
    });
    const denied = yield* commandFailure(remove());
    assert.equal(denied.confirmationRequired, true);
    const unconfirmed = yield* commandFailure(remove(false));
    assert.equal(unconfirmed.code, 'invalid-input');
    assert.deepEqual(command(yield* read(app), cleanup), input);
    assert.equal((yield* remove(true)).replayed, false);
    assert.equal((yield* remove()).replayed, true);
    assert.ok(!items(yield* read(app), 'command').some(item => item.label === cleanup));
    const report = yield* app.settings;
    assert.equal(report.state, 'ready');
    assert.equal(report.saved, 1);
  }));
});

hostTest('interrupting a pending screen read releases it and leaves project settings untouched', options, async t => {
  const started = Deferred.makeUnsafe<void>();
  const interrupted = Deferred.makeUnsafe<void>();
  let wait = true;
  const app = await projectSummaryHost(t, 'summary-screen-cancel', {
    beforeScreenModelRead: Effect.suspend(() => wait
      ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never), Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)))
      : Effect.void),
  });
  await app.run(Effect.gen(function* () {
    yield* app.start();
    const pending = yield* Effect.forkChild(read(app));
    yield* Deferred.await(started);
    yield* Fiber.interrupt(pending);
    yield* Deferred.await(interrupted);
    wait = false;
    assert.equal(yield* settings(app), null);
    assert.ok(modelChoice(yield* read(app), 'small-model'));
  }));
});
