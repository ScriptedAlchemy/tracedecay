// One T3 host start for jsOnlyRelease.test.mjs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import { remember } from '../src/impact.ts';
import { configureHostedSummary, hostedSummaryDomain, hostedSummaryHistoryDefinition, readHostedSummary }
  from '../src/lcm/hostedDefinition.ts';
import { currentFixtureHost, fixtureHost } from './fixtureHost.mjs';
import { generationWorker } from './generationFixture.mjs';
import { answer, exchange, modelSelection, question } from './summaryExchange.mjs';

const [phase, root, observed] = process.argv.slice(2);
const projectId = 'js-only';
const path = 'src/library.ts';
const note = 'Keep checkout synchronous for existing callers.';
const statement = 'Persist the decision.';
await mkdir(root, { recursive: true });
const host = phase === 'restart' ? await fixtureHost(undefined, projectId, 'cached', root)
  : await currentFixtureHost(undefined, projectId, root);
const scope = { environmentId: host.environmentId, projectId, threadId: 'conversation' };

if (phase === 'save') {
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
  const [{ pluginId, releaseId, hostApiVersion, generation }] = runtime.catalog;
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
  const knowledge = Effect.gen(function* () {
    const { state, summary } = yield* invoke(readHostedSummary.localId, {});
    return { list: yield* invoke('decision-search', { path }), state, summary,
      cited: yield* invoke(hostedSummaryHistoryDefinition.localId, { runId: 'run-1' }) };
  });

  if (phase === 'save') {
    const sink = yield* host.Sink.EventSinkV2;
    const { analysis, projectRevision } = yield* invoke('impact', { path });
    assert.equal(analysis.state, 'ready', 'The first release must have a working engine.');
    yield* execute('knowledge', remember,
      { path, note, digest: analysis.digest, worktree: analysis.worktree, projectRevision });
    yield* execute(hostedSummaryDomain.localId, configureHostedSummary, { enabled: true, modelSelection });
    const turn = exchange(scope.threadId, 1, yield* DateTime.now);
    yield* sink.write({ events: [turn.started] });
    yield* sink.write({ events: turn.terminal });
    const drain = yield* Effect.promise(() => generationWorker(modelSelection.instanceId, request =>
      Effect.succeed({ statements: [{ text: statement,
        sourceKeys: JSON.parse(request.prompt.split('\n')[1]).map(row => row.key) }] })));
    assert.equal(yield* drain, 1);
    const saved = yield* knowledge;
    yield* Effect.promise(() => writeFile(observed, JSON.stringify(saved)));
    return;
  }

  const { selection, unavailable } = yield* host.Runtime.InstalledFeatures;
  assert.deepEqual(unavailable, []);
  assert.ok(selection.plugins[0].release.projectWorkers.every(worker => !worker.resources?.length));
  assert.equal(runtime.catalog[0].available, true);
  const saved = JSON.parse(yield* Effect.promise(() => readFile(observed, 'utf8')));
  const current = yield* knowledge;
  assert.deepEqual(current.list.decisions.map(row => row.note), [note]);
  assert.equal(current.state, 'ready');
  assert.deepEqual(current.summary.statements.map(row => row.text), [statement]);
  assert.deepEqual(current.cited.excerpts.map(row => row.text), [question, answer]);
  assert.deepEqual(current, saved, 'Losing the engine must not change what was saved.');
  const report = yield* invoke('impact', { path });
  assert.deepEqual(report.analysis, { state: 'unavailable' });
  assert.deepEqual(report.decisions.map(row => [row.note, row.source]), [[note, 'unavailable']]);
  // The same reason as the impact read above, not an internal error.
  const refused = yield* invoke('code-query', { operation: 'symbols', filePath: path }).pipe(Effect.flip);
  assert.equal(refused.code, 'unavailable');
}));

// The development host keeps a loopback server open. Installed ones do not.
process.exit(0);
