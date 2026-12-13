import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { FeatureEvidence } from '@t3tools/plugin-api/feature-evidence';
import { FeatureProjectStorage } from '@t3tools/plugin-api/feature-project-storage';
import { FeatureInvocation } from '@t3tools/plugin-api/feature-server';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as Semaphore from 'effect/Semaphore';
import { createReader } from '../engine.mjs';
import { readDecisionCuration, recordDecisionFeedback } from '../src/curation/definition.ts';
import { decisionCuration, decisionCurationReader, decisionFeedbackStorage } from '../src/curation/host.ts';
import { Decision, decisions, remember } from '../src/impact.ts';
import { decisionKey, impact, knowledge } from '../src/impactHost.ts';
import { traceDecayRelease } from '../src/release.ts';
import { fixtureHost, serverImports } from './fixtureHost.mjs';

const addon = resolve(import.meta.dirname, '../../../bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node');
const path = 'src/file.ts';
const original = 'export const count = 1;\n';
const edited = 'export const count = 2;\n';
const note = 'Private author decision text';
const citation = ({ path, worktree, digest }) => ({ path, worktree, digest });
const decode = Schema.decodeUnknownSync(readDecisionCuration.input);
const encode = Schema.encodeSync(readDecisionCuration.output);
const row = (decisionRevision, verdict) => ({ decisionRevision, verdict });
const ready = (feedbackRevision, feedback, review = [], more = false) =>
  ({ state: 'ready', feedbackRevision, feedback, review, more });

test('feedback accepts only an exact citation, revision and explicit verdict', () => {
  const binding = { path, worktree: 'a'.repeat(64), digest: 'b'.repeat(64) };
  const decodeCommand = Schema.decodeUnknownSync(recordDecisionFeedback.input);
  const valid = { ...binding, decisionRevision: 1, feedbackRevision: 0, verdict: null };
  assert.deepEqual(decodeCommand(valid), valid);
  for (const change of [{ note }, { decisionRevision: 0 }, { feedbackRevision: Number.MAX_SAFE_INTEGER },
    { verdict: undefined }, { verdict: 'remove' }, { digest: 'forged' }, { path: '../outside.ts' }]) {
    assert.throws(() => decodeCommand({ ...valid, ...change }));
  }
  assert.throws(() => decode({ ...binding, projectId: 'elsewhere' }));
});

test('the T3 command persists idempotent feedback and reviews fresh decisions', {
  skip: !process.env.T3_ROOT, timeout: 60_000,
}, async t => {
  const projectId = 'curation-project';
  const host = await fixtureHost(t, projectId, traceDecayRelease('https://fixture.invalid/manifest.json', '/fixture/manifest.json'));
  const { DomainRegistry } = await serverImports().load('plugins/DomainRegistry');
  const services = host.Domain.layer.pipe(Layer.provideMerge(host.infrastructure));
  const main = { environmentId: host.environmentId, projectId, threadId: 'author' };
  const peer = { ...main, threadId: 'same-checkout' };
  const other = { ...main, threadId: 'linked' };
  const linked = join(host.workspaceRoot, '..', 'linked');
  const foreign = { ...main, projectId: 'other-project', threadId: 'other-project-thread' };
  const file = join(host.workspaceRoot, path);
  const write = content => Effect.promise(() => writeFile(file, content));
  const git = (...args) => execFileSync('git', args, { cwd: host.workspaceRoot, env: {
    PATH: process.env.PATH, HOME: join(host.workspaceRoot, '..'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  } });
  await writeFile(file, original);
  git('init', '-qb', 'main', '--template=');
  git('add', path);
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  git('worktree', 'add', '-qb', 'other', linked);
  await host.run(Effect.gen(function* () {
    yield* host.createProject;
    yield* host.createProjectAt(foreign.projectId, host.workspaceRoot);
    yield* (yield* host.Sink.EventSinkV2).write({ events: [
      host.threadCreated(main), host.threadCreated(peer), host.threadCreated(foreign),
      host.threadCreated(other, { branch: 'other', worktreePath: linked }),
    ] });
  }), host.infrastructure);

  const reader = createReader({ projectId, workspaceRoot: host.workspaceRoot }, addon);
  t.after(() => reader.close());
  const gate = Semaphore.makeUnsafe(1);
  let afterQuery;
  const query = (_projectId, checkout, workerId, resourceId, request) => gate.withPermit(Effect.promise(() => {
    assert.deepEqual([workerId, resourceId], ['project', 'engine']);
    assert.deepEqual(Object.keys(request), ['path']);
    return reader.query(checkout, request);
  })).pipe(Effect.tap(() => afterQuery?.() ?? Effect.void));

  const identity = { pluginId: 'tracedecay/workspace', releaseId: 'source-curation', generation: 'source-curation' };
  const setup = Effect.gen(function* () {
    const commits = yield* host.Domain.DomainCommit;
    const registry = yield* DomainRegistry;
    const storage = yield* host.Storage.FeatureProjectStorageStore;
    const projectStorage = storage.bind({
      pluginId: identity.pluginId, environmentId: main.environmentId, isCurrent: () => true,
      collections: [{ declaration: decisions, schema: Decision, migrations: [] }, decisionFeedbackStorage],
    });
    const evidence = yield* host.Evidence.FeatureEvidenceHost;
    for (const domain of [knowledge, decisionCuration]) {
      yield* registry.register({ ...identity, domain, projectStorage, getQueryWorker: () => query });
    }
    const read = (handler, scope, input) => handler.handle(input).pipe(
      Effect.provideService(FeatureInvocation, {
        scope, queryProjectWorker: (...args) => query(scope.projectId, scope === other ? linked : null, ...args),
      }),
      Effect.provideService(FeatureEvidence, evidence.bind({ scope, version: '3', isCurrent: Effect.succeed(true) })),
      Effect.provideService(FeatureServiceInvocation, {
        scope: { type: 'thread', ...scope }, principal: host.principal,
        pluginId: identity.pluginId, consumerPluginId: identity.pluginId,
      }),
      Effect.provideService(FeatureProjectStorage, projectStorage.reader),
    );
    const inspect = scope => read(impact, scope, { path });
    const review = (scope, binding) => read(decisionCurationReader, scope, decode(binding)).pipe(Effect.map(encode));
    const command = (definition, domainId, scope, commandId, input) => ({
      ...identity, scope, commandId, requestId: commandId, domainId, input,
      commandName: definition.localId, commandVersion: definition.version,
    });
    const author = (scope, commandId, binding, projectRevision) => commits.execute(command(
      remember, 'knowledge', scope, commandId, { ...binding, note: note + projectRevision, projectRevision },
    ), host.principal);
    const feedback = (scope, commandId, binding, decisionRevision, feedbackRevision, verdict) => command(
      recordDecisionFeedback, decisionCuration.declaration.localId, scope, commandId,
      { ...binding, decisionRevision, feedbackRevision, verdict },
    );
    const execute = (request, principal = host.principal) => commits.execute(request, principal);
    return { inspect, review, author, feedback, execute, projectStorage };
  });

  const saved = await host.run(Effect.gen(function* () {
    const { inspect, review, author, feedback, execute } = yield* setup;
    const baseline = yield* inspect(main);
    assert.equal(baseline.analysis.state, 'ready');
    const binding = citation(baseline.analysis);
    const linkedBinding = citation((yield* inspect(other)).analysis);
    assert.equal(linkedBinding.digest, binding.digest);
    assert.notEqual(linkedBinding.worktree, binding.worktree);
    yield* author(other, 'linked-decision', linkedBinding, 0);
    for (let revision = 1; revision <= 3; revision++) yield* author(main, 'authored-' + revision, binding, revision);
    const history = yield* inspect(main);
    assert.deepEqual(yield* review(main, binding), ready(0, [row(4, null), row(3, null), row(2, null)]));
    const first = feedback(peer, 'first-vote', binding, 2, 0, 'unhelpful');
    assert.equal((yield* execute(first, { ...host.principal, scopes: [] }).pipe(Effect.flip)).code, 'forbidden');
    for (const request of [feedback(main, 'unknown', binding, 99, 0, 'unhelpful'),
      feedback(other, 'foreign-checkout', binding, 2, 0, 'unhelpful'),
      feedback(main, 'wrong-binding', binding, 1, 0, 'unhelpful')]) {
      assert.equal((yield* execute(request).pipe(Effect.flip)).code, 'conflict');
    }
    const firstReceipt = yield* execute(first);
    assert.deepEqual(firstReceipt.value, { ...row(2, 'unhelpful'), feedbackRevision: 1 });
    assert.equal(firstReceipt.replayed, false);
    assert.deepEqual(yield* review(other, linkedBinding), ready(1, [row(1, null)]));
    assert.deepEqual(yield* review(other, binding), { state: 'stale' });
    assert.deepEqual(yield* review(foreign, binding), ready(0, []));

    const race = yield* Effect.all([
      execute(feedback(main, 'race-helpful', binding, 3, 1, 'helpful')).pipe(Effect.result),
      execute(feedback(peer, 'race-irrelevant', binding, 3, 1, 'irrelevant')).pipe(Effect.result),
    ], { concurrency: 2 });
    assert.equal(race.filter(Result.isSuccess).length, 1);
    assert.equal(race.find(Result.isFailure).failure.code, 'conflict');
    yield* execute(feedback(main, 'protect', binding, 3, 2, 'helpful'));
    yield* execute(feedback(main, 'off-topic', binding, 4, 3, 'irrelevant'));
    assert.deepEqual(yield* review(main, binding), ready(4, [row(4, 'irrelevant'), row(3, 'helpful'), row(2, 'unhelpful')],
      [row(2, 'unhelpful')]));
    assert.deepEqual((yield* inspect(main)).decisions, history.decisions);

    yield* write(edited);
    assert.equal((yield* execute(feedback(main, 'stale-clear', binding, 2, 4, null)).pipe(Effect.flip)).code, 'conflict');
    assert.deepEqual(yield* review(main, binding), { state: 'stale' });
    const current = citation((yield* inspect(main)).analysis);
    assert.deepEqual(yield* review(main, current), ready(4, []));
    const replay = yield* execute({ ...first, requestId: 'replay-on-changed-source' });
    assert.deepEqual(replay, { ...firstReceipt, requestId: 'replay-on-changed-source', replayed: true });
    yield* write(original);
    return { binding, first, firstReceipt, history };
  }), services);

  await host.run(Effect.gen(function* () {
    const { binding, first, firstReceipt, history } = saved;
    const { inspect, review, feedback, execute, projectStorage, author } = yield* setup;
    const replay = yield* execute({ ...first, requestId: 'replay-on-reopen' });
    assert.deepEqual(replay, { ...firstReceipt, requestId: 'replay-on-reopen', replayed: true });
    assert.deepEqual((yield* review(main, binding)).review, [row(2, 'unhelpful')]);
    const clear = yield* execute(feedback(main, 'withdraw', binding, 2, 4, null));
    assert.deepEqual(clear.value, { ...row(2, null), feedbackRevision: 5 });
    assert.deepEqual(yield* review(main, binding), ready(5, [row(4, 'irrelevant'), row(3, 'helpful'), row(2, null)]));
    assert.deepEqual((yield* inspect(main)).decisions, history.decisions);

    yield* execute(feedback(main, 'report-again', binding, 2, 5, 'unhelpful'));
    assert.deepEqual((yield* review(main, binding)).review, [row(2, 'unhelpful')]);
    afterQuery = () => {
      afterQuery = undefined;
      return execute(feedback(peer, 'protect-again', binding, 2, 6, 'helpful'));
    };
    assert.deepEqual(yield* review(main, binding), { state: 'stale' });
    assert.deepEqual(yield* review(main, binding), ready(7, [row(4, 'irrelevant'), row(3, 'helpful'), row(2, 'helpful')]));

    const remove = projectStorage.compileWrites([{
      collectionId: decisions.localId, mutationId: 'delete-test-decision', expectedRevision: history.projectRevision,
      changes: [{ type: 'delete', key: decisionKey(path, 3) }],
    }], { scope: main, commandId: 'delete-test-decision', isCurrent: () => true,
      source: { type: 'command', domainId: 'knowledge', sessionId: host.principal.sessionId } });
    afterQuery = () => {
      afterQuery = undefined;
      return remove;
    };
    const removed = yield* execute(feedback(main, 'removed-during-validation', binding, 3, 7, 'unhelpful')).pipe(Effect.flip);
    assert.equal(removed.code, 'conflict');
    assert.deepEqual(yield* review(main, binding), ready(7, [row(4, 'irrelevant'), row(2, 'helpful')]));
    yield* author(main, 'fifth-decision', binding, history.projectRevision + 1);
    yield* author(main, 'sixth-decision', binding, history.projectRevision + 2);
    assert.deepEqual(yield* review(main, binding), ready(7, [row(7, null), row(6, null), row(4, 'irrelevant'), row(2, 'helpful')], [], true));
  }), services);
});
