import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from '@rstest/core';
import { FeatureEvidence } from '@t3tools/plugin-api/feature-evidence';
import { FeatureProjectStorage } from '@t3tools/plugin-api/feature-project-storage';
import { FeatureInvocation } from '@t3tools/plugin-api/feature-server';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as Semaphore from 'effect/Semaphore';
import { createReader } from '../../engine.mjs';
import { readDecisionCuration, recordDecisionFeedback } from '../../src/curation/definition.ts';
import { decisionCuration, decisionCurationReader, decisionFeedbackStorage } from '../../src/curation/host.ts';
import { Decision, decisions, readImpact, remember } from '../../src/impact.ts';
import { decisionKey, impact, knowledge } from '../../src/impactHost.ts';
import { traceDecayRelease } from '../../src/release.ts';
import { fixtureHost, serverImports } from '../fixtureHost.mjs';
import { nativeAddon } from '../engineResources.mjs';

const path = 'src/file.ts';
const original = 'export const count = 1;\n';
const edited = 'export const count = 2;\n';
const note = 'Private author decision text';
type Binding = { path: string; worktree: string; digest: string };
type Receipt = { value: unknown; replayed: boolean; requestId: string };
type Refusal = { code: string };
type Handler = typeof impact;
type Inspected = typeof readImpact.output.Type;
type Curation = typeof readDecisionCuration.output.Type;
// A host service double with only the members these paths call.
const partial = <Service>(members: object) => members as Service;
// The doubles satisfy what these paths require; the declared services name more.
const provided = <A, E, R>(program: Effect.Effect<A, E, R>) => program as Effect.Effect<A, E>;
const citation = (analysis: object) => {
  assert.ok('path' in analysis && 'worktree' in analysis && 'digest' in analysis);
  const { path, worktree, digest } = analysis as Binding;
  return { path, worktree, digest };
};
const decode = Schema.decodeUnknownSync(readDecisionCuration.input);
const encode = Schema.encodeSync(readDecisionCuration.output);
const row = (decisionRevision: number, verdict: string | null) => ({ decisionRevision, verdict });
type Row = ReturnType<typeof row>;
const ready = (feedbackRevision: number, feedback: Row[], review: Row[] = [], more = false) =>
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

test('curation reads past newer decisions from another worktree', async () => {
  const scope = { environmentId: 'fixture', projectId: 'project', threadId: 'thread' };
  const workspace = {
    scope, cwd: '/fixture', workspaceRoot: '/fixture', worktreePath: null, revision: 'current',
    projectArchived: false, threadArchived: false, projectDeleted: false, threadDeleted: false,
  };
  const binding = { path, worktree: 'a'.repeat(64), digest: 'b'.repeat(64) };
  const other = 'c'.repeat(64);
  const analysis = {
    ...binding, state: 'ready', sourceDigest: binding.digest, generation: 'fixture', head: null, reused: false,
    selection: 'file', symbols: [], callers: [], tests: [], omitted: 0,
    coverage: {
      state: 'partial', scope: 'supplied_files', relationSemantics: 'static_candidates',
      filesListed: 1, filesIndexed: 1, filesPartial: 0, filesUnsupported: 0,
      edgeAbstentions: 0, testProviderState: 'absent', testAttributionLimited: false, resultLimitReached: false,
    },
  };
  const records = [5, 4, 3, 2, 1].map(revision => ({
    key: decisionKey(path, revision), schemaVersion: decisions.schemaVersion,
    value: { ...binding, worktree: revision === 1 ? binding.worktree : other,
      note, revision, threadId: scope.threadId, authoredAt: '2026-12-14T00:00:00Z' },
  }));
  const saved = {
    key: decisionKey(path, 1), schemaVersion: decisionFeedbackStorage.declaration.schemaVersion,
    value: { ...binding, ...row(1, 'unhelpful'), feedbackRevision: 1 },
  };
  const feedbackId = decisionFeedbackStorage.declaration.localId;
  const storage = partial<typeof FeatureProjectStorage.Service>({
    read: (collection: string, key: string) => Effect.sync(() => {
      assert.equal(collection, feedbackId);
      return { revision: 1, record: key === saved.key ? saved : null };
    }),
    scan: (collection: string) => Effect.sync(() => {
      assert.equal(collection, feedbackId);
      return { revision: 1, entries: [{ ...saved, type: 'record' as const }], complete: true };
    }),
    list: (collection: string, { prefix, limit, cursor }: { prefix: string; limit: number; cursor?: { afterKey: string } }) => Effect.sync(() => {
      const feedback = collection === feedbackId;
      assert(feedback || collection === decisions.localId);
      const matching = (feedback ? [saved] : records)
        .filter(record => record.key.startsWith(prefix) && (!cursor || record.key > cursor.afterKey));
      const revision = feedback ? 1 : records.length;
      const complete = matching.length <= limit;
      const page = matching.slice(0, limit);
      const last = page.at(-1);
      assert.ok(complete || last);
      return { revision, records: page, complete,
        nextCursor: complete ? null : { revision, afterKey: last?.key } };
    }),
  });
  const run = <Out>(handler: Handler, input: unknown) =>
    Effect.runPromise(provided(handler.handle(input).pipe(
      Effect.provideService(FeatureInvocation, partial<typeof FeatureInvocation.Service>({
        scope, queryProjectWorker: () => Effect.succeed(analysis) })),
      Effect.provideService(FeatureEvidence, partial<typeof FeatureEvidence.Service>({
        readWorkspace: Effect.succeed(workspace) })),
      Effect.provideService(FeatureServiceInvocation, partial<typeof FeatureServiceInvocation.Service>({
        scope: { type: 'thread', ...scope } })),
      Effect.provideService(FeatureProjectStorage, storage),
    )) as Effect.Effect<Out>);

  const inspected = await run<Inspected>(impact, { path });
  assert.deepEqual(inspected.decisions.map(({ revision, source }) => [revision, source]),
    [5, 4, 3, 2].map(revision => [revision, 'other-worktree']));
  assert.deepEqual(encode(await run<Curation>(decisionCurationReader, decode(binding))),
    ready(1, [row(1, 'unhelpful')], [row(1, 'unhelpful')]));
  const review = () => run<Curation>(decisionCurationReader, decode({ ...binding, projectRevision: inspected.projectRevision }));
  assert.deepEqual(encode(await review()), {
    ...ready(1, [row(1, 'unhelpful')], [row(1, 'unhelpful')]),
    matches: [{ ...records.at(-1)?.value, source: 'matching' }],
  });

  const { value: vote } = saved;
  saved.value = { ...vote, verdict: 'remove' };
  await assert.rejects(review(), { reason: 'invalid-record' });
  saved.value = vote;

  const [newest] = records;
  assert.ok(newest);
  records.unshift(...[9, 8, 7, 6].map(revision => ({
    key: decisionKey(path, revision), schemaVersion: decisions.schemaVersion,
    value: { ...newest.value, revision },
  })));
  assert.deepEqual(encode(await review()), { state: 'stale' });
  for (const record of records.slice(4)) record.value.worktree = binding.worktree;
  assert.deepEqual(encode(await run<Curation>(decisionCurationReader, decode(binding))),
    ready(1, [5, 4, 3, 2].map(revision => row(revision, null)), [], true));
});

test('retraction cleanup refuses a malformed vote', async () => {
  const key = decisionKey(path, 1);
  const vote = { path, worktree: 'a'.repeat(64), digest: 'b'.repeat(64), ...row(1, 'unhelpful'), feedbackRevision: 1 };
  const [task] = knowledge.tasks;
  assert.ok(task);
  const clear = (value: object) => Effect.runPromise(provided(task.run({ path, revision: 1 }).pipe(
    Effect.provideService(FeatureProjectStorage, partial<typeof FeatureProjectStorage.Service>({
      read: (collection: string) => Effect.succeed({ revision: 1,
        record: collection === decisionFeedbackStorage.declaration.localId ? { key, schemaVersion: 1, value } : null }) })),
  )));
  assert.equal((await clear(vote)).projectWrites, undefined);
  await assert.rejects(clear({ ...vote, verdict: 7 }), { reason: 'unavailable' });
});

test.skipIf(!process.env.T3_ROOT)('the T3 command persists idempotent feedback and reviews fresh decisions', {
  timeout: 60_000,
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
  const write = (content: string) => Effect.promise(() => writeFile(file, content));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: host.workspaceRoot, env: {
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

  const reader = createReader({ projectId, workspaceRoot: host.workspaceRoot }, nativeAddon);
  t.onTestFinished(() => reader.close());
  const gate = Semaphore.makeUnsafe(1);
  let afterQuery: (() => Effect.Effect<unknown, unknown>) | undefined;
  const query = (_projectId: string, checkout: string | null, workerId: string, resourceId: string,
    request: { path: string }, ..._rest: unknown[]) => gate.withPermit(Effect.promise(() => {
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
    type Scope = typeof main;
    const read = <Out>(handler: Handler, scope: Scope, input: unknown) => provided(handler.handle(input).pipe(
      Effect.provideService(FeatureInvocation, partial<typeof FeatureInvocation.Service>({
        scope, queryProjectWorker: (workerId: string, resourceId: string, request: { path: string }, ...rest: unknown[]) =>
          query(scope.projectId, scope === other ? linked : null, workerId, resourceId, request, ...rest),
      })),
      Effect.provideService(FeatureEvidence, evidence.bind({ scope, version: '3', isCurrent: Effect.succeed(true) })),
      Effect.provideService(FeatureServiceInvocation, partial<typeof FeatureServiceInvocation.Service>({
        scope: { type: 'thread', ...scope }, principal: host.principal,
        pluginId: identity.pluginId, consumerPluginId: identity.pluginId,
      })),
      Effect.provideService(FeatureProjectStorage, projectStorage.reader),
    )) as Effect.Effect<Out>;
    const inspect = (scope: Scope) => read<Inspected>(impact, scope, { path });
    const review = (scope: Scope, binding: object) => read<Curation>(decisionCurationReader, scope, decode(binding as Binding)).pipe(
      Effect.map(result => encode(result) as Curation & { review?: Row[] }));
    const command = (definition: { localId: string; version: string }, domainId: string, scope: Scope,
      commandId: string, input: object) => ({
      ...identity, scope, commandId, requestId: commandId, domainId, input,
      commandName: definition.localId, commandVersion: definition.version,
    });
    const author = (scope: Scope, commandId: string, binding: Binding, projectRevision: number): Effect.Effect<Receipt, Refusal> => commits.execute(command(
      remember, 'knowledge', scope, commandId, { ...binding, note: note + projectRevision, projectRevision },
    ), host.principal);
    const feedback = (scope: Scope, commandId: string, binding: Binding, decisionRevision: number,
      feedbackRevision: number, verdict: string | null) => command(
      recordDecisionFeedback, decisionCuration.declaration.localId, scope, commandId,
      { ...binding, decisionRevision, feedbackRevision, verdict },
    );
    const execute = (request: object, principal: object = host.principal): Effect.Effect<Receipt, Refusal> =>
      commits.execute(request, principal);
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
    const lost = race.find(Result.isFailure);
    assert.ok(lost);
    assert.equal(lost.failure.code, 'conflict');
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
