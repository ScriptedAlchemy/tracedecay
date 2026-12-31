// One T3 host start for jsOnlyRelease.test.ts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { remember } from '../src/impact.ts';
import { currentFixtureHost, fixtureHost } from './fixtureHost.mjs';
import { drainGeneration, providerLayer } from './generationFixture.mjs';
import { model, offeredModel, readSettings, scripted, setSummaries } from './projectSummaryFixture.mjs';
import { answer, exchange, question } from './summaryExchange.mjs';

const [phase, root, observed] = process.argv.slice(2);
const projectId = 'js-only';
const path = 'src/library.ts';
const note = 'Keep checkout synchronous for existing callers.';
const statement = 'Persist the decision.';
await mkdir(root, { recursive: true });
const host = phase === 'restart' ? await fixtureHost(undefined, projectId, 'cached', root)
  : await currentFixtureHost(undefined, projectId, root);
const scope = { environmentId: host.environmentId, projectId, threadId: 'conversation' };
let modelCalls = 0;
const providers = await providerLayer(host.infrastructure, model,
  request => { modelCalls++; return scripted(statement)(request); }, [], join(root, 'provider-home'));
const drain = await drainGeneration(Layer.empty);

if (phase === 'save') {
  // T3 can wait on work that does not hold the event loop. This script must not exit before it settles.
  await host.run(Effect.promise(() => new Promise(resolve => { setTimeout(resolve, 20).unref(); })), Layer.empty);
  const git = (...args) => execFileSync('git', args, { cwd: host.workspaceRoot,
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  git('init', '-q', '-b', 'main');
  await writeFile(join(host.workspaceRoot, path), 'export function checkout() { return true; }');
  git('add', path);
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial');
  await host.run(Effect.gen(function* () {
    yield* host.createProject;
    yield* (yield* host.Sink.EventSinkV2).write({ events: [host.threadCreated(scope)] });
  }), host.infrastructure);
}

await host.run(Effect.gen(function* () {
  const runtime = yield* host.Runtime.FeatureRuntime;
  const [{ pluginId, releaseId, hostApiVersion, generation, available, startup }] = runtime.catalog;
  assert.equal(available, true, 'The plugin did not start: ' + JSON.stringify({ startup }));
  const release = { pluginId, releaseId, hostApiVersion, generation };
  let requests = 0;
  const invoke = (operationId, input) => runtime.invoke({ ...release, operationId, operationVersion: '1',
    requestId: phase + '-' + ++requests, scope, input, deadlineMs: 30_000 }, host.principal)
    .pipe(Effect.map(result => result.value));
  const execute = (domainId, command, input) => Effect.gen(function* () {
    const id = command.localId + '-' + ++requests;
    return yield* (yield* host.Domain.DomainCommit).execute({ ...release, scope, domainId, commandId: id, requestId: id,
      commandName: command.localId, commandVersion: command.version, input }, host.principal);
  });
  // The same reads a panel or an agent makes. None of them needs the code engine.
  const summary = invoke('project-summary', { threadId: scope.threadId, runId: 'run-2', source: 1 });
  const knowledge = Effect.all({ list: invoke('decision-search', { path }), summary });
  const enabled = Effect.map(readSettings(host, projectId), ({ settings }) => settings?.enabled);
  const enable = Effect.flatMap(offeredModel(host, projectId), modelSelection =>
    setSummaries(host, projectId, { enabled: true, modelSelection }));
  const finishTurn = ordinal => Effect.gen(function* () {
    const turn = exchange(scope.threadId, ordinal, yield* DateTime.now);
    const sink = yield* host.Sink.EventSinkV2;
    yield* sink.write({ events: [turn.started] });
    yield* sink.write({ events: turn.terminal });
    yield* drain;
  });

  if (phase === 'save') {
    const { analysis, projectRevision } = yield* invoke('impact', { path });
    assert.equal(analysis.state, 'ready', 'The first release must have a working engine.');
    yield* execute('knowledge', remember,
      { path, note, digest: analysis.digest, worktree: analysis.worktree, projectRevision });
    yield* finishTurn(1);
    assert.deepEqual([yield* enabled, modelCalls], [undefined, 0], 'Summaries stay off until the project turns them on.');
    yield* enable;
    yield* finishTurn(2);
    assert.equal(modelCalls, 1);
    const saved = yield* knowledge;
    assert.deepEqual(saved.summary.statements.map(row => row.text), [statement]);
    assert.deepEqual(saved.summary.originals.map(row => row.text), [question, answer]);
    yield* Effect.promise(() => writeFile(observed, JSON.stringify(saved)));
    return;
  }

  const { selection, unavailable } = yield* host.Runtime.InstalledFeatures;
  assert.deepEqual(unavailable, []);
  assert.ok(selection.plugins[0].release.projectWorkers.every(worker => !worker.resources?.length));
  const saved = JSON.parse(yield* Effect.promise(() => readFile(observed, 'utf8')));
  if (phase === 'restart') {
    assert.equal(yield* enabled, false, 'A restart must not turn summaries back on.');
    assert.deepEqual(yield* summary, { state: 'off' });
    yield* enable;
  }
  const current = yield* knowledge;
  assert.deepEqual(current.list.decisions.map(row => row.note), [note]);
  // Without the engine nothing can check a citation's file, so only its freshness changes.
  const unchecked = ({ list, ...rest }) => ({ ...rest, list: { ...list, decisions: list.decisions.map(({ source: _, ...row }) => row) } });
  assert.deepEqual(current.list.decisions.map(row => row.source), ['unavailable']);
  assert.deepEqual(unchecked(current), unchecked(saved), 'Losing the engine must not change what was saved.');
  const report = yield* invoke('impact', { path });
  assert.deepEqual(report.analysis, { state: 'unavailable' });
  assert.deepEqual(report.decisions.map(row => [row.note, row.source]), [[note, 'unavailable']]);
  // The same reason as the impact read above, not an internal error.
  const refused = yield* invoke('code-query', { operation: 'symbols', filePath: path }).pipe(Effect.flip);
  assert.equal(refused.code, 'unavailable');
  if (phase === 'read') {
    yield* setSummaries(host, projectId, { enabled: false });
    assert.deepEqual(yield* summary, { state: 'off' });
  }
  yield* drain;
  assert.equal(modelCalls, 0, 'Reading a saved summary must not ask the model again.');
}), host.Domain.layer.pipe(Layer.provideMerge(host.selected), Layer.provideMerge(providers)));

// The development host keeps a loopback server open. Installed ones do not.
process.exit(0);
