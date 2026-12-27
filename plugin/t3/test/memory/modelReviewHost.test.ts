import assert from 'node:assert/strict';
import type { TestContext } from '@rstest/core';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { installedTest } from '../installedRestart.mjs';
import { AuthOrchestrationOperateScope, TextGenerationError } from '@t3tools/contracts';
import { FeatureProjectStorageError, type FeatureProjectStorage, type FeatureProjectStorageWriter } from '@t3tools/plugin-api/feature-project-storage';
import { decodeFeaturePluginSelection } from '@t3tools/plugin-api/feature-release';
import * as Clock from 'effect/Clock';
import * as Context from 'effect/Context';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as Layer from 'effect/Layer';
import * as Schema from 'effect/Schema';
import { ReviewBinding, ReviewReceipt } from '../../src/curation/assistDefinition.ts';
import { currentFixtureHost, fixtureHost, serverImports } from '../fixtureHost.mjs';
import { drainGeneration, generationWorker, providerLayer } from '../generationFixture.mjs';
import { note, path, prepareCitation, reviewFixture } from '../reviewFixture.mjs';
import { exchange } from '../summaryExchange.mjs';

const test = installedTest(import.meta.filename);

type Host = Awaited<ReturnType<typeof currentFixtureHost>>;
type GenerationRequest = {
  prompt: string;
  cwd: string;
  modelSelection: unknown;
  beforeDispatch: Effect.Effect<void, unknown>;
};
type Infrastructure = Layer.Layer<unknown, unknown, unknown>;
type Binding = typeof ReviewBinding.Type;
type Storage = { reader: FeatureProjectStorage['Service']; writer: FeatureProjectStorageWriter['Service'] };
type CommitInput = Parameters<Storage['writer']['commit']>[1];
type StorageHook = Effect.Effect<unknown, FeatureProjectStorageError> | undefined;
type Registry = {
  register(domain: { domain: { declaration: { localId: string } } }, services?: unknown, evidence?: unknown,
    storage?: Storage): Effect.Effect<void, unknown>;
};
type ReviewHooks = {
  beforeRead?: ((collection: string) => StorageHook) | undefined;
  beforeCommit?: ((input: CommitInput) => StorageHook) | undefined;
  afterCommit?: ((input: CommitInput) => StorageHook) | undefined;
  commitError?: string;
};

function readRegistry(value: unknown): Registry {
  assert.ok(value && typeof value === 'object' && 'register' in value && typeof value.register === 'function');
  return value as Registry;
}

function writesCheckpoint(input: CommitInput) {
  return input.changes.some(change => 'value' in change && change.value && typeof change.value === 'object'
    && 'checkpoint' in change.value && change.value.checkpoint);
}

function decisionPrompt(prompt: string): unknown {
  const row = prompt.split('\n')[1];
  assert.ok(row !== undefined);
  return JSON.parse(row);
}

function required<T>(value: T | undefined): T {
  assert.ok(value !== undefined);
  return value;
}

// Commit the first saved answer, then fail its write as if T3 lost the acknowledgment.
async function loseFirstCheckpointReply() {
  const { TaskRegistry } = await serverImports().load('plugins/TaskRegistry');
  const injection = { lost: false };
  const layer = (infrastructure: Infrastructure) => Layer.effectContext(Effect.gen(function* () {
    const context = yield* Layer.build(infrastructure);
    const tasks = readRegistry(Context.get(context, TaskRegistry));
    const wrapped: Registry = {
      ...tasks,
      register: (domain, services, evidence, storage) => tasks.register(domain, services, evidence,
        storage && domain.domain.declaration.localId === 'decision-review' ? {
          ...storage,
          writer: {
            ...storage.writer,
            commit: (collection, input) => storage.writer.commit(collection, input).pipe(
              Effect.tap(() => {
                if (injection.lost || !writesCheckpoint(input)) return Effect.void;
                injection.lost = true;
                return Effect.fail(new FeatureProjectStorageError({ reason: 'storage' }));
              }),
            ),
          },
        } : storage),
    };
    return Context.add(context, TaskRegistry, wrapped);
  }));
  return Object.assign(injection, { layer });
}

const storedReceipts = (host: Host, projectId: string) => {
  const db = new DatabaseSync(join(dirname(host.workspaceRoot), 'host.sqlite'), { readOnly: true });
  try {
    return db.prepare(`SELECT value_json FROM plugin_project_records
      WHERE collection_id = 'decision-review-attempts' AND project_id = ?`).all(projectId)
      .map(row => {
        assert.ok(typeof row.value_json === 'string');
        const value: unknown = JSON.parse(row.value_json);
        assert.ok(Schema.is(ReviewReceipt)(value));
        const { cleared = '', ...receipt } = value;
        assert.match(cleared, /^\.*$/, 'only filler replaces an answer');
        return receipt;
      });
  } finally { db.close(); }
};

test('assisted review sends one selected note through T3 and honors replay, withdrawal and cancellation',
  { skip: !process.env.T3_ROOT, timeout: 60000, phases: 4 }, async (t, { root, phase, previous: savedBinding }) => {
    const projectId = 'model-review';
    const host = await currentFixtureHost(t, projectId, root);
    const scope = { environmentId: host.environmentId, projectId, threadId: 'author' };
    if (phase === 0) await prepareCitation(host);
    const modelSelection = { instanceId: 'review-fixture', model: 'simulated' };
    const calls: GenerationRequest[] = [];
    const output = { recommendation: 'revise', explanation: 'Name the storage owner.' };
    const drain = await generationWorker(modelSelection.instanceId, (request: GenerationRequest) => Effect.sync(() => {
      calls.push(request);
      return output;
    }));
    const { client, seed } = reviewFixture(host, scope);
    if (phase === 0) return host.run(Effect.gen(function* () {
      const binding = yield* seed;
      const { read, write } = yield* client;
      assert.equal(yield* drain, 0);
      const input = { ...binding, modelSelection };
      const send = (principal?: Host['principal']) => write('ask', 'decision-review', 'request-review', input, principal);
      const denied = yield* send({ ...host.principal, scopes: host.principal.scopes.slice(0, 2) }).pipe(Effect.flip);
      assert.equal(denied.code, 'forbidden');
      assert.deepEqual((yield* send()).value, { state: 'pending' });
      assert.equal((yield* send()).replayed, true);
      assert.deepEqual(yield* read('model-review', binding), { state: 'pending' });
      assert.equal(calls.length, 0);
      assert.equal(yield* drain, 1);
      assert.equal(calls.length, 1);
      assert.equal(required(calls[0]).cwd, '');
      assert.deepEqual(required(calls[0]).modelSelection, modelSelection);
      assert.deepEqual(decisionPrompt(required(calls[0]).prompt), { decision: note });
      assert.doesNotMatch(required(calls[0]).prompt, /privateValue|cited\.ts/);
      assert.deepEqual(yield* read('model-review', binding), { state: 'ready', ...output });
      return binding;
    }));
    assert.ok(Schema.is(ReviewBinding)(savedBinding));
    const binding = savedBinding;
    if (phase === 1) {
      const providerCalls: GenerationRequest[] = [];
      const started = Deferred.makeUnsafe<void>();
      const interrupted = Deferred.makeUnsafe<void>();
      const providers = await providerLayer(host.infrastructure, modelSelection, (input: GenerationRequest) => Effect.gen(function* () {
        yield* input.beforeDispatch;
        providerCalls.push(input);
        if (providerCalls.length === 2) {
          yield* Deferred.succeed(started, undefined);
          return yield* Effect.never.pipe(Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)));
        }
        return output;
      }));
      const providerDrain = await drainGeneration(Layer.empty);
      const http = await reviewEndpoint(t, output);
      await host.run(Effect.gen(function* () {
        const { read, write } = yield* client;
        const send = (id: string) => write(id, 'decision-review', 'request-review', { ...binding, modelSelection });
        assert.equal((yield* send('ask')).replayed, true);
        assert.deepEqual(yield* read('model-review', binding), { state: 'ready', ...output });
        assert.equal(yield* drain, 0);
        yield* send('second');
        yield* write('cancel', 'decision-review', 'cancel-review', binding);
        assert.equal(yield* drain, 1, 'only the storage-only settlement job runs');
        assert.deepEqual(yield* read('model-review', binding), { state: 'cancelled', beforeDispatch: true });
        const requestReview = (id: string, instanceId: string) => write(id, 'decision-review', 'request-review',
          { ...binding, modelSelection: { instanceId, model: 'fixture' } });
        yield* requestReview('missing-generator', 'not-configured');
        assert.equal(yield* http.drain, 1);
        assert.deepEqual(yield* read('model-review', binding), { state: 'unavailable' });
        assert.equal(http.requests.length, 0);

        for (const [instance, route, budget] of [
          ['local-openai', '/v1/chat/completions', 'max_completion_tokens'],
          ['local-anthropic', '/v1/messages', 'max_tokens'],
        ] as const) {
          yield* requestReview('review-' + instance, instance);
          assert.equal(yield* http.drain, 1);
          const { url, body } = required(http.requests.at(-1));
          assert.equal(url, route);
          const content = required(body.messages[0]).content;
          assert.deepEqual(body, { model: 'fixture', [budget]: 512, messages: [{ role: 'user', content }] });
          assert.deepEqual(decisionPrompt(content), { decision: note });
          assert.match(content, /Return only JSON matching this schema/);
          assert.doesNotMatch(content, /privateValue|cited\.ts|private generator instructions/);
          assert.deepEqual(yield* read('model-review', binding), { state: 'ready', ...output });
        }

        const [listed] = yield* read('generation-models', {});
        yield* write('expired-selection', 'decision-review', 'request-review', {
          ...binding, modelSelection: { ...listed, source: 'provider', revision: 'prior-account' },
        });
        assert.equal(yield* providerDrain, 1);
        assert.equal(providerCalls.length, 0);
        assert.deepEqual(yield* read('model-review', binding), { state: 'selection-unavailable' });

        yield* requestReview('in-flight', 'local-openai');
        const running = yield* Effect.forkChild(http.drain);
        yield* Effect.promise(() => http.started).pipe(Effect.timeout('8 seconds'));
        yield* write('stop-in-flight', 'decision-review', 'cancel-review', binding);
        yield* Fiber.join(running).pipe(Effect.timeout('8 seconds'));
        yield* Effect.promise(() => http.closed).pipe(Effect.timeout('4 seconds'));
        const uncertainty = yield* read('model-review', binding);
        assert.equal(uncertainty.state, 'uncertain');
        assert.equal((yield* requestReview('in-flight', 'local-openai')).replayed, true);
        assert.equal(yield* http.drain, 0);
        assert.equal(http.requests.length, 3);
        assert.equal((yield* send('unconfirmed-after-stop').pipe(Effect.flip)).code, 'conflict');
        const askProvider = (id: string, selection: object = {}) => write(id, 'decision-review', 'request-review', {
          ...binding, modelSelection: { ...modelSelection, source: 'provider', ...selection },
          ...(id === 'old-host' && { confirmUncertainAttempt: uncertainty.attempt }),
        });
        yield* askProvider('old-host');
        assert.equal(yield* drain, 1);
        assert.deepEqual(yield* read('model-review', binding), uncertainty);
        assert.equal(calls.length, 0, 'a host missing the provider capability cannot charge the same-ID generator');
        const [selected] = yield* read('generation-models', {});
        yield* write('wrong-model', 'decision-review', 'request-review', {
          ...binding, modelSelection: { ...selected, source: 'provider', model: 'missing' },
          confirmUncertainAttempt: uncertainty.attempt,
        });
        assert.equal(yield* providerDrain, 1);
        assert.deepEqual(yield* read('model-review', binding), uncertainty);
        assert.equal(providerCalls.length, 0);
        const consented = (id: string) => write(id, 'decision-review', 'request-review', {
          ...binding, modelSelection: { ...selected, source: 'provider' }, confirmUncertainAttempt: uncertainty.attempt,
        });
        yield* consented('provider');
        assert.equal(yield* providerDrain, 1);
        assert.deepEqual(yield* read('model-review', binding), { state: 'ready', ...output });
        assert.equal((yield* consented('provider')).replayed, true);
        assert.equal(yield* providerDrain, 0);
        assert.equal(providerCalls.length, 1);
        assert.deepEqual(required(providerCalls[0]).modelSelection, modelSelection);
        assert.match(required(providerCalls[0]).cwd, /t3-feature-/);
        assert.doesNotMatch(required(providerCalls[0]).prompt, /privateValue|cited\.ts/);
        assert.deepEqual(decisionPrompt(required(providerCalls[0]).prompt), { decision: note });

        yield* askProvider('stop-provider', selected);
        const stopping = yield* Effect.forkChild(providerDrain);
        yield* Deferred.await(started).pipe(Effect.timeout('8 seconds'));
        yield* write('stop-provider-cancel', 'decision-review', 'cancel-review', binding);
        yield* Fiber.join(stopping).pipe(Effect.timeout('8 seconds'));
        yield* Deferred.await(interrupted).pipe(Effect.timeout('4 seconds'));
        const stopped = yield* read('model-review', binding);
        assert.equal(stopped.state, 'uncertain');
        assert.equal((yield* askProvider('stop-provider', selected)).replayed, true);
        assert.equal(yield* providerDrain, 0);
        assert.equal(providerCalls.length, 2, 'cancelling an in-flight review cannot dispatch a second call');

      }), host.Domain.layer.pipe(Layer.provideMerge(host.selected), Layer.provideMerge(providers)));
      return binding;
    }
    if (phase === 2) {
      let lost = true;
      const lostDrain = await generationWorker(modelSelection.instanceId, (request: GenerationRequest) => Effect.gen(function* () {
        calls.push(request);
        if (lost) return yield* new TextGenerationError({ operation: 'generateFeature', detail: 'Fixture lost the response after dispatch' });
        return output;
      }));
      const enteredBeforeShutdown = Deferred.makeUnsafe<void>();
      const shutdownDrain = await generationWorker(modelSelection.instanceId, (request: GenerationRequest) => Effect.gen(function* () {
        calls.push(request);
        yield* Deferred.succeed(enteredBeforeShutdown, undefined);
        return yield* Effect.never;
      }));
      await host.run(Effect.gen(function* () {
        const { read, write } = yield* client;
        const interrupted = yield* read('model-review', binding);
        assert.equal(interrupted.state, 'uncertain');
        const ask = (id: string, confirmed?: string) => write(id, 'decision-review', 'request-review', {
          ...binding, modelSelection, ...(confirmed && { confirmUncertainAttempt: confirmed }),
        });
        assert.equal((yield* ask('restart-unconfirmed').pipe(Effect.flip)).code, 'conflict');
        assert.equal(yield* lostDrain, 0);
        yield* ask('response-lost', interrupted.attempt);
        assert.equal(yield* lostDrain, 1);
        const missing = yield* read('model-review', binding);
        assert.equal(missing.state, 'uncertain');
        assert.notEqual(missing.attempt, interrupted.attempt);
        assert.equal((yield* ask('response-lost', interrupted.attempt)).replayed, true);
        assert.equal((yield* ask('confirmation-from-prior-attempt', interrupted.attempt).pipe(Effect.flip)).code, 'conflict');
        assert.equal(yield* lostDrain, 0);
        lost = false;
        yield* ask('confirmed-after-loss', missing.attempt);
        assert.equal(yield* lostDrain, 1);
        assert.deepEqual(yield* read('model-review', binding), { state: 'ready', ...output });
        assert.equal(calls.length, 2);
        yield* ask('shutdown-after-dispatch');
        yield* Effect.forkChild(shutdownDrain);
        yield* Deferred.await(enteredBeforeShutdown).pipe(Effect.timeout('8 seconds'));
        assert.deepEqual(yield* read('model-review', binding), { state: 'pending' });
        assert.equal(calls.length, 3);
      }));
      return binding;
    }
    const { EffectOutboxV2 } = await serverImports().load('orchestration-v2/EffectOutbox');
    await host.run(Effect.gen(function* () {
      yield* (yield* EffectOutboxV2).reconcileAfterProcessLoss;
      const { read, write } = yield* client;
      const recovering = yield* read('model-review', binding);
      assert.equal(recovering.state, 'uncertain');
      const send = (id: string, attempt?: string) => write(id, 'decision-review', 'request-review', {
        ...binding, modelSelection, ...(attempt && { confirmUncertainAttempt: attempt }),
      });
      assert.equal((yield* send('shutdown-after-dispatch')).replayed, true);
      assert.equal((yield* send('new-after-shutdown').pipe(Effect.flip)).code, 'conflict');
      // Recovery replays the task to settle its receipt. A dispatch marker
      // without an answer still needs a new, explicitly confirmed request.
      assert.equal(yield* drain, 1);
      assert.equal(calls.length, 0);
      assert.deepEqual(yield* read('model-review', binding), recovering);
      yield* send('confirmed-after-shutdown', recovering.attempt);
      yield* write('protect', 'decision-curation', 'decision-feedback', { ...binding, verdict: 'helpful' });
      assert.equal(yield* drain, 1);
      assert.deepEqual(yield* read('model-review', binding), { state: 'stale' });
      assert.equal(calls.length, 0);
      const report = yield* read('impact', { path });
      assert.equal(report.projectRevision, 1);
      assert.equal(report.decisions[0].note, note);
    }));
  });

// Use the production T3 drivers with a disposable endpoint and no external credentials.
test('T3 recovers an emitted review whose saved answer lost its write acknowledgment',
  { skip: !process.env.T3_ROOT, timeout: 60000 }, async t => {
    const injection = await loseFirstCheckpointReply();
    const projectId = 'review-checkpoint-recovery';
    const host = await currentFixtureHost(t, projectId, undefined, injection.layer);
    await prepareCitation(host);
    const scope = { environmentId: host.environmentId, projectId, threadId: 'author' };
    const { client, seed } = reviewFixture(host, scope);
    const modelSelection = { instanceId: 'review-fixture', model: 'simulated' };
    const output = { recommendation: 'revise', explanation: 'Name the storage owner.' };
    let sends = 0;
    const provider = await providerLayer(host.infrastructure, modelSelection, (request: GenerationRequest) => request.beforeDispatch.pipe(
      Effect.andThen(Effect.sync(() => { sends++; return output; })),
    ));
    const services = host.Domain.layer.pipe(Layer.provideMerge(host.selected), Layer.provideMerge(provider));
    const drain = await drainGeneration(Layer.empty);
    await host.run(Effect.gen(function* () {
      const binding = yield* seed;
      const { read, write } = yield* client;
      const [choice] = yield* read('generation-models', {});
      const input = { ...binding, modelSelection: { ...choice, source: 'provider' } };
      yield* write('review', 'decision-review', 'request-review', input);
      assert.equal(yield* drain, 2, 'one attempt saves the answer and T3 retries settlement');
      assert.equal(injection.lost, true);
      assert.deepEqual(yield* read('model-review', binding), { state: 'ready', ...output });
      assert.equal((yield* write('review', 'decision-review', 'request-review', input)).replayed, true);
      assert.equal(yield* drain, 0);
      assert.equal(sends, 1);
    }), services);
  });

test('Stop after a lost checkpoint acknowledgment clears that saved answer across restart without sending',
  { skip: !process.env.T3_ROOT, timeout: 60000, phases: 2 }, async (t, { root, phase, previous }) => {
    const injection = await loseFirstCheckpointReply();
    const projectId = 'review-stop-after-lost-checkpoint';
    const host = await currentFixtureHost(t, projectId, root, phase === 0 ? injection.layer : undefined);
    if (phase === 0) await prepareCitation(host);
    const scope = { environmentId: host.environmentId, projectId, threadId: 'author' };
    const { client, seed } = reviewFixture(host, scope);
    const modelSelection = { instanceId: 'review-fixture', model: 'simulated' };
    const output = { recommendation: 'revise', explanation: 'Name the storage owner.' };
    let sends = 0;
    const provider = await providerLayer(host.infrastructure, modelSelection, (request: GenerationRequest) => request.beforeDispatch.pipe(
      Effect.andThen(Effect.sync(() => { sends++; return output; })),
    ));
    const services = host.Domain.layer.pipe(Layer.provideMerge(host.selected), Layer.provideMerge(provider));
    const [drainOne, drain] = await Promise.all([drainGeneration(Layer.empty, 1), drainGeneration(Layer.empty)]);
    const receipts = () => storedReceipts(host, projectId);
    if (phase === 0) return host.run(Effect.gen(function* () {
      const binding = yield* seed;
      const { read, write } = yield* client;
      const [choice] = yield* read('generation-models', {});
      const request = { ...binding, modelSelection: { ...choice, source: 'provider' } };
      yield* write('review', 'decision-review', 'request-review', request);
      assert.equal(yield* drainOne, 1);
      assert.equal(injection.lost, true);
      const { attempt, checkpoint } = required(receipts()[0]);
      assert.ok(checkpoint);
      assert.deepEqual(checkpoint.output, output, 'the unacknowledged write saved the answer');
      yield* write('stop', 'decision-review', 'cancel-review', binding);
      assert.deepEqual(yield* read('model-review', binding), { state: 'no-recommendation' });
      // A newer request replaces the stopped state before its settlement job runs.
      yield* write('newer', 'decision-review', 'request-review', request);
      assert.equal(yield* drainOne, 1, 'the settlement job runs first and never sends');
      assert.deepEqual(receipts(), [{ attempt, outcome: 'completed' }]);
      assert.deepEqual(yield* read('model-review', binding), { state: 'pending' });
      assert.equal(sends, 1);
      assert.equal(yield* drain, 1, 'the cancelled attempt is never resumed');
      const newer = required(receipts()[0]);
      assert.notEqual(newer.attempt, attempt);
      assert.deepEqual(newer, { attempt: newer.attempt, outcome: 'completed' });
      assert.deepEqual(yield* read('model-review', binding), { state: 'ready', ...output });
      assert.equal(sends, 2);
      return { binding, attempt: newer.attempt };
    }), services);
    assert.ok(Schema.is(Schema.Struct({ attempt: Schema.String, binding: ReviewBinding }))(previous));
    await host.run(Effect.gen(function* () {
      const { read } = yield* client;
      assert.deepEqual(receipts(), [{ attempt: previous.attempt, outcome: 'completed' }]);
      assert.equal(yield* drain, 0);
      assert.deepEqual(yield* read('model-review', previous.binding), { state: 'ready', ...output });
      assert.equal(sends, 0);
    }), services);
  });

for (const replacement of ['another decision', 'the same decision after it expires']) {
  test(`a request for ${replacement} clears the replaced attempt's lost-acknowledgment answer before it runs`,
    { skip: !process.env.T3_ROOT, timeout: 60000 }, async t => {
      const injection = await loseFirstCheckpointReply();
      const projectId = replacement === 'another decision' ? 'review-replaced-decision' : 'review-replaced-expiry';
      const host = await currentFixtureHost(t, projectId, undefined, injection.layer);
      await prepareCitation(host);
      const scope = { environmentId: host.environmentId, projectId, threadId: 'author' };
      const { client, seed } = reviewFixture(host, scope);
      const modelSelection = { instanceId: 'review-fixture', model: 'simulated' };
      const output = { recommendation: 'revise', explanation: 'Name the storage owner.' };
      let sends = 0;
      const provider = await providerLayer(host.infrastructure, modelSelection, (request: GenerationRequest) => request.beforeDispatch.pipe(
        Effect.andThen(Effect.sync(() => { sends++; return output; })),
      ));
      const services = host.Domain.layer.pipe(Layer.provideMerge(host.selected), Layer.provideMerge(provider));
      const [drainOne, drain] = await Promise.all([drainGeneration(Layer.empty, 1), drainGeneration(Layer.empty)]);
      const receipts = () => storedReceipts(host, projectId);
      // The replaced request expires 60 seconds after T3 accepts it.
      const afterExpiry = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.gen(function* () {
        const clock = yield* Clock.Clock;
        const shift = 61_000;
        return yield* effect.pipe(Effect.provideService(Clock.Clock, Object.create(clock, {
          currentTimeMillis: { value: Effect.map(clock.currentTimeMillis, now => now + shift) },
          currentTimeMillisUnsafe: { value: () => clock.currentTimeMillisUnsafe() + shift },
          currentTimeNanos: { value: Effect.map(clock.currentTimeNanos, now => now + BigInt(shift) * 1_000_000n) },
          currentTimeNanosUnsafe: { value: () => clock.currentTimeNanosUnsafe() + BigInt(shift) * 1_000_000n },
        })));
      });
      await host.run(Effect.gen(function* () {
        const binding = yield* seed;
        const { read, write } = yield* client;
        const [choice] = yield* read('generation-models', {});
        const selection = { ...choice, source: 'provider' };
        yield* write('review', 'decision-review', 'request-review', { ...binding, modelSelection: selection });
        assert.equal(yield* drainOne, 1);
        assert.equal(injection.lost, true);
        const { attempt, checkpoint } = required(receipts()[0]);
        assert.ok(checkpoint);
        assert.deepEqual(checkpoint.output, output, 'the unacknowledged write saved the answer');
        assert.deepEqual(yield* read('model-review', binding), { state: 'pending' });
        let next = binding;
        if (replacement === 'another decision') {
          const { worktree, digest } = binding;
          yield* write('save-other', 'knowledge', 'remember',
            { path, worktree, digest, projectRevision: 1, note: 'Keep the cache warm.' });
          yield* write('vote-other', 'decision-curation', 'decision-feedback',
            { path, worktree, digest, decisionRevision: 2, feedbackRevision: 1, verdict: 'unhelpful' });
          next = { path, worktree, digest, decisionRevision: 2, feedbackRevision: 2 };
        }
        yield* (replacement === 'another decision' ? <A, E, R>(effect: Effect.Effect<A, E, R>) => effect : afterExpiry)(Effect.gen(function* () {
          yield* write('replace', 'decision-review', 'request-review', { ...next, modelSelection: selection });
          assert.deepEqual(yield* read('model-review', next), { state: 'pending' });
          assert.equal(yield* drainOne, 1, 'the settlement job runs first and never sends');
          assert.equal(sends, 1);
          assert.deepEqual(receipts(), [{ attempt, outcome: 'completed' }]);
          assert.equal(yield* drain, 1, 'the cancelled attempt is never resumed');
          assert.equal(sends, 2, 'the new request sends once');
          assert.deepEqual(yield* read('model-review', next), { state: 'ready', ...output });
          const settled = receipts();
          assert.ok(!JSON.stringify(settled).includes(output.explanation));
          const newer = settled.filter(receipt => receipt.attempt !== attempt);
          assert.equal(newer.length, 1);
          assert.deepEqual(newer[0], { attempt: required(newer[0]).attempt, outcome: 'completed' });
          assert.deepEqual(settled.filter(receipt => receipt.attempt === attempt),
            replacement === 'another decision' ? [{ attempt, outcome: 'completed' }] : [],
            'the same decision shares one receipt');
          assert.equal(yield* drain, 0);
          assert.equal(sends, 2);
        }));
      }), services);
    });
}

// Hold, fail or observe the review task's own storage calls before or after T3 commits them.
async function reviewStorage() {
  const { TaskRegistry } = await serverImports().load('plugins/TaskRegistry');
  const hooks: ReviewHooks = {};
  const layer = (infrastructure: Infrastructure) => Layer.effectContext(Effect.gen(function* () {
    const context = yield* Layer.build(infrastructure);
    const tasks = readRegistry(Context.get(context, TaskRegistry));
    const wrapped: Registry = {
      ...tasks,
      register: (domain, services, evidence, storage) => tasks.register(domain, services, evidence,
        storage && domain.domain.declaration.localId === 'decision-review' ? {
          ...storage,
          reader: { ...storage.reader, read: (collection, key) =>
            Effect.suspend(() => hooks.beforeRead?.(collection) ?? Effect.void).pipe(
              Effect.andThen(storage.reader.read(collection, key))) },
          writer: { ...storage.writer, commit: (collection, input) =>
            Effect.suspend(() => hooks.beforeCommit?.(input) ?? Effect.void).pipe(
              Effect.andThen(storage.writer.commit(collection, input)),
              Effect.tapError(error => Effect.sync(() => { hooks.commitError = error.reason; })),
              Effect.tap(() => Effect.suspend(() => hooks.afterCommit?.(input) ?? Effect.void))) },
        } : storage),
    };
    return Context.add(context, TaskRegistry, wrapped);
  }));
  const loseFirstCheckpointReply = () => {
    hooks.afterCommit = input => {
      if (!writesCheckpoint(input)) return;
      hooks.afterCommit = undefined;
      return Effect.fail(new FeatureProjectStorageError({ reason: 'storage' }));
    };
  };
  return Object.assign(hooks, { layer, loseFirstCheckpointReply });
}

async function retractionHost(t: TestContext, projectId: string, { root, fresh = true, layer, generate }: {
  root?: string;
  fresh?: boolean;
  layer?: ((infrastructure: Infrastructure) => Infrastructure) | undefined;
  generate?: (count: number) => Effect.Effect<typeof reviewOutput, unknown, unknown> | undefined;
} = {}) {
  // Command ids derive the attempt keys. Keep them distinct across tests in one process.
  const id = (name: string) => projectId + '-' + name;
  const host = await currentFixtureHost(t, projectId, root, layer);
  if (fresh) await prepareCitation(host);
  const scope = { environmentId: host.environmentId, projectId, threadId: 'author' };
  const { client, seed } = reviewFixture(host, scope);
  const sends: GenerationRequest[] = [];
  const provider = await providerLayer(host.infrastructure, { instanceId: 'review-fixture', model: 'simulated' },
    (request: GenerationRequest) => request.beforeDispatch.pipe(Effect.andThen(Effect.suspend(() => {
      sends.push(request);
      return generate?.(sends.length) ?? Effect.succeed(reviewOutput);
    }))));
  const services = host.Domain.layer.pipe(Layer.provideMerge(host.selected), Layer.provideMerge(provider));
  const [drainOne, drain] = await Promise.all([drainGeneration(Layer.empty, 1), drainGeneration(Layer.empty)]);
  const receipts = () => storedReceipts(host, projectId);
  // T3's own record of the one dispatch it allows each task.
  const ledger = () => {
    const db = new DatabaseSync(join(dirname(host.workspaceRoot), 'host.sqlite'), { readOnly: true });
    try {
      return db.prepare('SELECT command_id, outcome, finished_at FROM t3_feature_provider_dispatches ORDER BY rowid').all()
        .map(row => {
          // Only a settled unknown is a refusal before sending. A crash leaves the same outcome unfinished.
          if (row.outcome === 'unknown') assert.notEqual(row.finished_at, null);
          return [row.command_id, row.outcome];
        });
    } finally { db.close(); }
  };
  const kept = () => JSON.stringify(receipts()).includes(reviewOutput.explanation);
  const ask = (binding: Binding, name = 'review') => Effect.gen(function* () {
    const { read, write } = yield* client;
    const [choice] = yield* read('generation-models', {});
    return yield* write(id(name + '-' + binding.decisionRevision), 'decision-review', 'request-review',
      { ...binding, modelSelection: { ...choice, source: 'provider' } });
  });
  const retract = (revision: number, projectRevision: number) => Effect.gen(function* () {
    yield* (yield* client).write(id('retract-' + revision), 'knowledge', 'retract', { path, revision, projectRevision });
  });
  // Retraction leaves only the attempt's answer-free outcome, never sends again and shows the review as stale.
  const erased = (binding: Binding, sent: number, outcome = 'completed') => Effect.gen(function* () {
    assert.equal(kept(), false, 'the saved answer must not outlive its retracted decision');
    assert.deepEqual(receipts().map(receipt => [receipt.outcome, receipt.checkpoint]), [[outcome, undefined]]);
    assert.equal(sends.length, sent);
    assert.deepEqual(yield* (yield* client).read('model-review', binding), { state: 'stale' });
  });
  return { id, host, client, seed, sends, services, drainOne, drain, receipts, ledger, kept, ask, retract, erased };
}
const reviewOutput = { recommendation: 'revise', explanation: 'Name the storage owner.' };

test('a queued review cannot dispatch against a fresh receipt collection',
  { skip: !process.env.T3_ROOT, timeout: 60000 }, async t => {
    const f = await retractionHost(t, 'review-dispatch-history');
    await f.host.run(Effect.gen(function* () {
      yield* f.ask(yield* f.seed);
      const db = new DatabaseSync(join(dirname(f.host.workspaceRoot), 'host.sqlite'), { timeout: 5000 });
      try {
        const result = db.prepare(`UPDATE orchestration_v2_effect_outbox
          SET payload_json = json_set(payload_json, '$.task.version', 2)
          WHERE effect_type = 'plugin.task' AND json_extract(payload_json, '$.domainId') = 'decision-review'`).run();
        assert.equal(result.changes, 1);
      } finally { db.close(); }
      yield* f.drain;
      assert.deepEqual(f.sends, []);
      assert.deepEqual(f.receipts(), []);
    }), f.services);
  });

const retractionOrders = [
  'after its answer is saved and before the task settles', 'while its request is being sent',
  'after a lost acknowledgment', 'after its task ended without clearing it',
];
for (const [index, order] of retractionOrders.entries()) {
  test(`retracting a decision clears its saved review answer ${order}`,
    { skip: !process.env.T3_ROOT, timeout: 60000 }, async t => {
      const hooks = await reviewStorage();
      const reached = Deferred.makeUnsafe<void>();
      const release = Deferred.makeUnsafe<void>();
      const hold = Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(release)));
      const f = await retractionHost(t, 'review-retraction-' + index, {
        layer: hooks.layer, generate: () => index === 1 ? hold.pipe(Effect.as(reviewOutput)) : undefined,
      });
      await f.host.run(Effect.gen(function* () {
        const binding = yield* f.seed;
        if (index === 0) hooks.afterCommit = input => writesCheckpoint(input) ? hold : undefined;
        if (index >= 2) hooks.loseFirstCheckpointReply();
        yield* f.ask(binding);
        if (index < 2) {
          // T3 does not cancel the review task when retraction resets its request.
          const running = yield* Effect.forkChild(f.drainOne);
          yield* Deferred.await(reached).pipe(Effect.timeout('20 seconds'));
          yield* f.retract(1, 1).pipe(Effect.timeout('15 seconds'));
          yield* Deferred.succeed(release, undefined);
          assert.equal(yield* Fiber.join(running).pipe(Effect.timeout('25 seconds')), 1);
          // T3 refuses a provider result delivered after the reset, so only a saved answer needs clearing.
          assert.equal(f.kept(), false, 'the attempt drops its own answer once it observes the retraction');
        } else {
          assert.equal(yield* f.drainOne, 1);
          assert.equal(f.kept(), true, 'the unacknowledged write saved the answer');
          if (index === 3) {
            // A failed read ends the retried task before it can settle the saved answer.
            hooks.beforeRead = collection => collection === 'decision-review-attempts'
              ? Effect.fail(new FeatureProjectStorageError({ reason: 'unavailable' })) : undefined;
            assert.equal(yield* f.drainOne, 1);
            hooks.beforeRead = undefined;
            assert.equal(f.kept(), true);
            assert.deepEqual(yield* (yield* f.client).read('model-review', binding), { state: 'no-recommendation' });
          }
          yield* f.retract(1, 1);
        }
        yield* f.drain.pipe(Effect.timeout('25 seconds'));
        yield* f.erased(binding, 1, index === 1 ? 'dispatched' : 'completed');
        assert.equal(yield* f.drain, 0);
      }), f.services);
    });
}

test('retracting a decision clears a saved review answer across restart without sending',
  { skip: !process.env.T3_ROOT, timeout: 60000, phases: 2 }, async (t, { root, phase, previous }) => {
    const hooks = await reviewStorage();
    const f = await retractionHost(t, 'review-retraction-restart',
      { root, fresh: phase === 0, layer: phase === 0 ? hooks.layer : undefined });
    if (phase === 0) return f.host.run(Effect.gen(function* () {
      const binding = yield* f.seed;
      hooks.loseFirstCheckpointReply();
      yield* f.ask(binding);
      assert.equal(yield* f.drainOne, 1);
      assert.equal(f.kept(), true, 'the unacknowledged write saved the answer');
      yield* f.retract(1, 1);
      assert.equal(f.kept(), true, 'storage-only work settles the answer after the retraction commits');
      return binding;
    }), f.services);
    await f.host.run(Effect.gen(function* () {
      yield* f.drain;
      assert.ok(Schema.is(ReviewBinding)(previous));
      yield* f.erased(previous, 0);
    }), f.services);
  });

for (const shown of [false, true]) {
  test(`a retraction leaves no bytes of an answer that ${shown ? 'was already shown' : 'had not settled'}`,
    { skip: !process.env.T3_ROOT, timeout: 60000, phases: 2 }, async (t, { root, phase }) => {
      const hooks = await reviewStorage();
      // Later writes can reuse part of any space the answer frees. Every fragment must be gone.
      const f = await retractionHost(t, 'review-bytes-' + shown, { root, fresh: phase === 0, layer: hooks.layer,
        generate: () => Effect.succeed({ recommendation: 'revise', explanation: 'ZEBRA'.repeat(72) }) });
      const file = join(dirname(f.host.workspaceRoot), 'host.sqlite');
      const raw = async () => {
        const parts = await Promise.all(['', '-wal'].map(suffix => readFile(file + suffix).catch(() => Buffer.alloc(0))));
        return Buffer.concat(parts).toString('latin1').split('ZEBRA').length - 1;
      };
      // Each installed host needs its own process. Reopen the same database for retraction.
      if (phase === 0) {
        await f.host.run(Effect.gen(function* () {
          const binding = yield* f.seed;
          if (!shown) hooks.loseFirstCheckpointReply();
          yield* f.ask(binding);
          yield* f.drainOne;
          assert.equal((yield* (yield* f.client).read('model-review', binding)).state, shown ? 'ready' : 'pending');
        }), f.services);
        assert.ok(await raw() > 0);
        assert.equal(f.sends.length, 1);
        return;
      }
      await f.host.run(Effect.gen(function* () {
        yield* f.retract(1, 1);
        yield* f.drain;
      }), f.services);
      // Closing T3 empties its write-ahead log.
      assert.equal(await raw(), 0);
      assert.deepEqual(f.receipts().map(receipt => [receipt.outcome, receipt.checkpoint]), [['completed', undefined]]);
      assert.equal(f.sends.length, 0);
    });
}

test('retracting one decision keeps another decision\'s unsettled review answer',
  { skip: !process.env.T3_ROOT, timeout: 60000 }, async t => {
    const hooks = await reviewStorage();
    const f = await retractionHost(t, 'review-retraction-other', { layer: hooks.layer });
    await f.host.run(Effect.gen(function* () {
      const first = yield* f.seed;
      const { read, write } = yield* f.client;
      yield* f.ask(first);
      assert.equal(yield* f.drain, 1);
      assert.deepEqual(yield* read('model-review', first), { state: 'ready', ...reviewOutput });
      const { worktree, digest } = first;
      yield* write('save-other', 'knowledge', 'remember', { path, worktree, digest, projectRevision: 1, note: 'Keep the cache warm.' });
      yield* write('vote-other', 'decision-curation', 'decision-feedback',
        { path, worktree, digest, decisionRevision: 2, feedbackRevision: 1, verdict: 'unhelpful' });
      const other = { path, worktree, digest, decisionRevision: 2, feedbackRevision: 2 };
      hooks.loseFirstCheckpointReply();
      yield* f.ask(other);
      assert.equal(yield* f.drainOne, 1);
      const pending = f.receipts();
      assert.equal(pending.length, 2);
      yield* f.retract(1, 2);
      assert.deepEqual(f.receipts(), pending, 'the retraction leaves the other decision\'s answer for its own task');
      yield* f.drain;
      assert.deepEqual(yield* read('model-review', other), { state: 'ready', ...reviewOutput });
      assert.equal(f.kept(), false);
      assert.equal(f.sends.length, 2);
    }), f.services);
  });

test('Stop before an arrived answer is saved leaves the review uncertain and never charges again',
  { skip: !process.env.T3_ROOT, timeout: 60000 }, async t => {
    const hooks = await reviewStorage();
    const reached = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    const f = await retractionHost(t, 'review-stop-before-save', { layer: hooks.layer });
    hooks.beforeCommit = input => writesCheckpoint(input)
      ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(release))) : undefined;
    await f.host.run(Effect.gen(function* () {
      const binding = yield* f.seed;
      const { read, write } = yield* f.client;
      yield* f.ask(binding);
      const running = yield* Effect.forkChild(f.drainOne);
      yield* Deferred.await(reached).pipe(Effect.timeout('20 seconds'));
      // The provider has answered. Stop ends the task's claim before its answer is written.
      const sent = [[f.id('review-1'), 'returned']];
      assert.deepEqual(f.ledger(), sent);
      yield* write(f.id('stop'), 'decision-review', 'cancel-review', binding).pipe(Effect.timeout('15 seconds'));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(running).pipe(Effect.timeout('25 seconds'));
      assert.equal(hooks.commitError, 'stale', 'T3 refuses the answer from the stopped task');

      const uncertain = Effect.gen(function* () {
        const [first, ...others] = f.receipts();
        const { attempt, ...receipt } = required(first);
        assert.deepEqual([receipt, others], [{ outcome: 'dispatched' }, []]);
        assert.deepEqual(yield* read('model-review', binding), { state: 'uncertain', attempt });
        assert.equal(f.sends.length, 1);
        assert.deepEqual(f.ledger(), sent);
      });
      yield* uncertain;
      yield* f.drain;
      yield* uncertain;
      assert.equal((yield* f.ask(binding)).replayed, true);
      const refusal = yield* f.ask(binding, 'unconfirmed').pipe(Effect.flip);
      assert.ok(refusal && typeof refusal === 'object' && 'code' in refusal);
      assert.equal(refusal.code, 'conflict');
      assert.equal(yield* f.drain, 0);
      yield* uncertain;
    }), f.services);
  });

test('a review that cannot reserve its send keeps T3\'s claim and sends only from a fresh request',
  { skip: !process.env.T3_ROOT, timeout: 60000 }, async t => {
    const hooks = await reviewStorage();
    const f = await retractionHost(t, 'review-reservation-conflict', { layer: hooks.layer });
    await f.host.run(Effect.gen(function* () {
      const binding = yield* f.seed;
      const { read } = yield* f.client;
      hooks.beforeCommit = input => input.changes.some(change => 'value' in change && change.value && typeof change.value === 'object'
        && 'outcome' in change.value && change.value.outcome === 'dispatched')
        ? Effect.fail(new FeatureProjectStorageError({ reason: 'conflict' })) : undefined;
      yield* f.ask(binding);
      assert.equal(yield* f.drain, 1);
      hooks.beforeCommit = undefined;
      const unsent = [f.id('review-1'), 'unknown'];
      assert.deepEqual(f.ledger(), [unsent], 'T3 claimed the dispatch before the plugin tried to reserve it');
      assert.deepEqual(f.receipts(), []);
      assert.deepEqual(yield* read('model-review', binding), { state: 'unavailable' });
      assert.equal((yield* f.ask(binding)).replayed, true);
      assert.equal(yield* f.drain, 0);
      assert.equal(f.sends.length, 0);

      yield* f.ask(binding, 'fresh');
      assert.equal(yield* f.drain, 1);
      assert.deepEqual(yield* read('model-review', binding), { state: 'ready', ...reviewOutput });
      assert.equal(f.sends.length, 1);
      assert.deepEqual(f.ledger(), [unsent, [f.id('fresh-1'), 'returned']]);
    }), f.services);
  });

async function reviewEndpoint(t: TestContext, output: typeof reviewOutput) {
  const Body = Schema.Struct({ messages: Schema.Array(Schema.Struct({ content: Schema.String })) });
  const requests: { url: string | undefined; body: typeof Body.Type }[] = [];
  const started = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk.toString();
    const body: unknown = JSON.parse(text);
    assert.ok(Schema.is(Body)(body));
    requests.push({ url: request.url, body });
    if (requests.length === 3) {
      response.once('close', () => closed.resolve());
      started.resolve();
      return;
    }
    const content = JSON.stringify(output);
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(request.url === '/v1/messages'
      ? { content: [{ type: 'text', text: content }] }
      : { choices: [{ message: { content } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.onTestFinished(() => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const { load } = serverImports();
  const { layerTest } = await load('serverSettings');
  const { layer } = await load('textGeneration/TextGenerators');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const connection = { baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
    apiKey: 'fixture', featureInstructions: 'private generator instructions' };
  const generators = layer.pipe(Layer.provide([FetchHttpClient.layer, layerTest({ textGenerators: {
    'local-openai': { ...connection, kind: 'openaiCompatible' },
    'local-anthropic': { ...connection, kind: 'anthropic' },
  } })]));
  return { requests, started: started.promise, closed: closed.promise, drain: await drainGeneration(generators) };
}

const priorStore = process.env.TRACEDECAY_TEST_PRIOR_SUMMARY_STORE;
test('pending review can be cancelled across ' + (priorStore ? 'installed downgrade' : 'host restart'), {
  skip: !process.env.T3_ROOT, timeout: 60000, phases: 3, priorStore,
}, async (t, { root, phase, previous }) => {
  const projectId = 'pending-review';
  const cancelled = { state: 'cancelled', beforeDispatch: true };
  const scope = (host: Host) => ({ environmentId: host.environmentId, projectId, threadId: 'author' });
  const { load, require } = serverImports();
  const { SqlClient } = await import(require.resolve('effect/sql/SqlClient'));
  const noDispatch = Effect.gen(function* () {
    const sql = yield* SqlClient;
    assert.deepEqual(yield* sql`SELECT dispatch_id FROM t3_feature_provider_dispatches`, []);
  });
  const stop = (host: Host, binding: Binding) => host.run(Effect.gen(function* () {
    const { read, write } = yield* reviewFixture(host, scope(host)).client;
    assert.deepEqual(yield* read('model-review', binding), { state: 'pending' });
    yield* write('stop', 'decision-review', 'cancel-review', binding);
    assert.deepEqual(yield* read('model-review', binding), cancelled);
    yield* noDispatch;
  }));
  const Observation = Schema.Struct({ current: Schema.String, binding: ReviewBinding, input: Schema.Unknown });
  if (phase === 1 && priorStore) {
    assert.ok(Schema.is(Observation)(previous));
    const { environment } = JSON.parse(await readFile(join(priorStore, 'selection.json'), 'utf8'));
    const { plugins } = decodeFeaturePluginSelection(JSON.parse(environment.T3CODE_FEATURE_PLUGINS));
    const prior = plugins.find(entry => entry.enabled && entry.release.pluginId === 'tracedecay/workspace');
    assert.ok(prior);
    assert.notEqual(prior.release.releaseId, previous.current);
    await stop(await fixtureHost(t, projectId, prior.release, root), previous.binding);
    return previous;
  }
  const host = await currentFixtureHost(t, projectId, root);
  if (phase === 0) await prepareCitation(host);
  const { client, seed } = reviewFixture(host, scope(host));
  const providers = await providerLayer(host.infrastructure, { instanceId: 'connected', model: 'fixture' },
    () => Effect.die('Unexpected dispatch of a cancelled review'));
  const services = host.Domain.layer.pipe(Layer.provideMerge(host.selected), Layer.provideMerge(providers));
  const drain = await drainGeneration(Layer.empty);
  if (phase === 0) return host.run(Effect.gen(function* () {
    const binding = yield* seed;
    const runtime = yield* host.Runtime.FeatureRuntime;
    const { read, write } = yield* client;
    const [choice] = yield* read('generation-models', {});
    const input = { ...binding, modelSelection: { ...choice, source: 'provider' } };
    assert.deepEqual((yield* write('queue', 'decision-review', 'request-review', input)).value, { state: 'pending' });
    yield* noDispatch;
    return { binding, input, current: runtime.catalog[0].releaseId };
  }), services);
  assert.ok(Schema.is(Observation)(previous));
  const { binding, input } = previous;
  if (phase === 1) {
    await stop(host, binding);
    return previous;
  }
  const { EffectOutboxV2 } = await load('orchestration-v2/EffectOutbox');
  await host.run(Effect.gen(function* () {
    yield* (yield* EffectOutboxV2).reconcileAfterProcessLoss;
    const { read, write } = yield* client;
    assert.equal((yield* write('queue', 'decision-review', 'request-review', input)).replayed, true);
    // Some earlier readers already queued a storage-only job on Stop.
    // Count what survived the restart before draining, and forbid any send.
    const sql = yield* SqlClient;
    const pending = yield* sql`SELECT 1 FROM orchestration_v2_effect_outbox
      WHERE effect_type = 'plugin.task' AND status = 'pending'
        AND json_extract(payload_json, '$.domainId') = 'decision-review'`;
    if (!priorStore) assert.equal(pending.length, 1);
    assert.ok(pending.length <= 1);
    assert.equal(yield* drain, pending.length);
    assert.equal(yield* drain, 0);
    assert.deepEqual(yield* read('model-review', binding), cancelled);
    yield* noDispatch;
  }), services);
});

test('an agent cannot use a read tool or a claimed author to change a vote, save a note or authorize generation',
  { skip: !process.env.T3_ROOT, timeout: 60000 }, async t => {
    const { stableId } = await serverImports().load('plugins/DomainPlanner');
    const toolName = (pluginId: string, localId: string) =>
      `t3_plugin_${stableId(pluginId, localId).slice('feature-'.length, 'feature-'.length + 16)}_${localId}`;
    const projectId = 'review-authority';
    const host = await currentFixtureHost(t, projectId);
    const scope = { environmentId: host.environmentId, projectId, threadId: 'author' };
    await prepareCitation(host);
    const { client, seed } = reviewFixture(host, scope);
    const drain = await generationWorker('fixture', () => Effect.die('Unexpected agent generation'));
    await host.run(Effect.gen(function* () {
      const binding = yield* seed;
      const runtime = yield* host.Runtime.FeatureRuntime;
      const { read, write } = yield* client;
      const { path, worktree, digest } = binding;
      const citation = { path, worktree, digest };
      const review = { ...binding, modelSelection: { instanceId: 'fixture', model: 'fixture' } };
      const turn = exchange(scope.threadId, 1, host.threadCreated(scope).occurredAt);
      const sink = yield* host.Sink.EventSinkV2;
      const tools: unknown = runtime.tools;
      assert.ok(Schema.is(Schema.Array(Schema.Struct({
        name: Schema.String, pluginId: Schema.String,
        declaration: Schema.Struct({
          localId: Schema.String, access: Schema.String, domainId: Schema.optionalKey(Schema.String),
        }),
      })))(tools));
      const impact = required(tools.find(tool => tool.declaration.localId === 'impact'));
      assert.equal(impact.name, toolName(impact.pluginId, impact.declaration.localId));
      const protectedDomains = ['knowledge', 'decision-curation', 'decision-review', 'summary'];
      assert.deepEqual(tools.filter(tool => tool.pluginId === impact.pluginId &&
        tool.declaration.access === 'command' && tool.declaration.domainId !== undefined && protectedDomains.includes(tool.declaration.domainId)), []);
      const agent = { sessionId: 'agent-session', scopes: [AuthOrchestrationOperateScope] };
      const attempt = (phase: string) => Effect.gen(function* () {
        for (const [domain, command, input] of [
          ['knowledge', 'remember', { ...citation, projectRevision: 1, note: 'Replace the decision.' }],
          ['knowledge', 'retract', { path, projectRevision: 1, revision: 1 }],
          ['decision-curation', 'decision-feedback', { ...binding, verdict: 'helpful' }],
          ['decision-review', 'request-review', review],
        ] as const) {
          const commandId = phase + '-' + command;
          const request = { ...scope, commandId, requestId: commandId,
            input: { ...input, threadId: scope.threadId, runId: turn.started.runId, createdBy: 'user' } };
          assert.equal((yield* runtime.invokeCommandTool({ ...request, name: impact.name }, agent).pipe(Effect.flip)).code, 'forbidden');
          const name = toolName(impact.pluginId, command);
          assert.equal((yield* runtime.invokeCommandTool({ ...request, name }, agent).pipe(Effect.flip)).code, 'unavailable');
          assert.equal((yield* write(commandId, domain, command, input, agent).pipe(Effect.flip)).code, 'forbidden');
        }
      });
      yield* sink.write({ events: [turn.started] });
      yield* attempt('running');
      yield* sink.write({ events: turn.terminal });
      yield* attempt('completed');
      assert.equal(yield* drain, 1, 'only the disabled summary finalizer ran');
      assert.deepEqual(yield* read('model-review', binding), { state: 'empty' });
      const unchanged = yield* read('impact', { path });
      assert.equal(unchanged.projectRevision, 1);
      assert.equal(unchanged.decisions[0].threadId, scope.threadId);
      assert.equal(unchanged.decisions[0].note, note);
      assert.equal((yield* write('stale-vote', 'decision-curation', 'decision-feedback',
        { ...binding, feedbackRevision: 0, verdict: 'helpful' }).pipe(Effect.flip)).code, 'conflict');
      assert.deepEqual((yield* read('decision-curation', citation)).feedback, [{ decisionRevision: 1, verdict: 'unhelpful' }]);
    }));
  });
