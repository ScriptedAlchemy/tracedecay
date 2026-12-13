import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { TextGenerationError } from '@t3tools/contracts';
import * as Deferred from 'effect/Deferred';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import * as Effect from 'effect/Effect';
import { identity } from '../src/schema.ts';
import { remember } from '../src/impact.ts';
import { fixtureHost, serverImports } from './fixtureHost.mjs';
import { drainGeneration, generationWorker, providerLayer } from './generationFixture.mjs';

test('the emitted review sends one selected note through T3 and honors replay, withdrawal and cancellation',
  { skip: !process.env.T3_ROOT, timeout: 60000 }, async t => {
    const projectId = 'model-review';
    const host = await fixtureHost(t, projectId);
    const scope = { environmentId: host.environmentId, projectId, threadId: 'author' };
    const path = 'src/cited.ts';
    const git = (...args) => execFileSync('git', args, { cwd: host.workspaceRoot, env: {
      PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    } });
    await writeFile(join(host.workspaceRoot, path), 'export const privateValue = 42;');
    git('init', '-qb', 'main', '--template=');
    git('add', path);
    git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
    const modelSelection = { instanceId: 'review-fixture', model: 'simulated' };
    const note = 'Use a persistent store.';
    const calls = [];
    const output = { recommendation: 'revise', explanation: 'Name the storage owner.' };
    const drain = await generationWorker(modelSelection.instanceId, request => Effect.sync(() => {
      calls.push(request);
      return output;
    }));
    let request = 0;
    const client = Effect.gen(function* () {
      const runtime = yield* host.Runtime.FeatureRuntime;
      const commits = yield* host.Domain.DomainCommit;
      const target = { ...identity, scope, generation: runtime.catalog[0].generation };
      return {
        read: (operationId, input) => runtime.invoke({ ...target,
          requestId: 'read-' + ++request, operationId, operationVersion: '1', input,
          deadlineMs: 30000 }, host.principal).pipe(Effect.map(result => result.value)),
        write: (commandId, domainId, commandName, input, principal = host.principal) => commits.execute({
          ...target, commandId, requestId: 'write-' + ++request, domainId, commandName, input,
          commandVersion: commandName === 'remember' ? remember.version : '1',
        }, principal),
      };
    });
    const binding = await host.run(Effect.gen(function* () {
      yield* host.createProject;
      yield* (yield* host.Sink.EventSinkV2).write({ events: [host.threadCreated(scope)] });
      const { read, write } = yield* client;
      const { analysis } = yield* read('impact', { path });
      assert.equal(analysis.state, 'ready');
      const citation = { path, digest: analysis.digest, worktree: analysis.worktree };
      yield* write('save', 'knowledge', 'remember', { ...citation, projectRevision: 0, note });
      const decision = { ...citation, decisionRevision: 1 };
      yield* write('vote', 'decision-curation', 'decision-feedback', {
        ...decision, feedbackRevision: 0, verdict: 'unhelpful',
      });
      const binding = { ...decision, feedbackRevision: 1 };
      assert.deepEqual(yield* read('model-review', binding), { state: 'empty' });
      assert.equal(yield* drain, 0);
      const input = { ...binding, modelSelection };
      const send = principal => write('ask', 'decision-review', 'request-review', input, principal);
      const denied = yield* send({ ...host.principal, scopes: host.principal.scopes.slice(0, 2) }).pipe(Effect.flip);
      assert.equal(denied.code, 'forbidden');
      assert.deepEqual((yield* send()).value, { state: 'pending' });
      assert.equal((yield* send()).replayed, true);
      assert.deepEqual(yield* read('model-review', binding), { state: 'pending' });
      assert.equal(calls.length, 0);
      assert.equal(yield* drain, 1);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].cwd, '');
      assert.deepEqual(calls[0].modelSelection, modelSelection);
      assert.deepEqual(JSON.parse(calls[0].prompt.split('\n')[1]), { decision: note });
      assert.doesNotMatch(calls[0].prompt, /privateValue|cited\.ts/);
      assert.deepEqual(yield* read('model-review', binding), { state: 'ready', ...output });
      return binding;
    }));
    let lost = true;
    const lostDrain = await generationWorker(modelSelection.instanceId, request => Effect.gen(function* () {
      calls.push(request);
      if (lost) return yield* new TextGenerationError({ operation: 'generateFeature', detail: 'Fixture lost the response after dispatch' });
      return output;
    }));
    const enteredBeforeShutdown = Deferred.makeUnsafe();
    const shutdownDrain = await generationWorker(modelSelection.instanceId, request => Effect.gen(function* () {
      calls.push(request);
      yield* Deferred.succeed(enteredBeforeShutdown, undefined);
      return yield* Effect.never;
    }));
    const providerCalls = [];
    const started = Deferred.makeUnsafe();
    const interrupted = Deferred.makeUnsafe();
    const providers = await providerLayer(host.infrastructure, modelSelection, input => Effect.gen(function* () {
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
      const send = id => write(id, 'decision-review', 'request-review', { ...binding, modelSelection });
      assert.equal((yield* send('ask')).replayed, true);
      assert.deepEqual(yield* read('model-review', binding), { state: 'ready', ...output });
      assert.equal(yield* drain, 0);
      yield* send('second');
      yield* write('cancel', 'decision-review', 'cancel-review', binding);
      assert.equal(yield* drain, 0);
      assert.deepEqual(yield* read('model-review', binding), { state: 'cancelled', beforeDispatch: true });
      const requestReview = (id, instanceId) => write(id, 'decision-review', 'request-review',
        { ...binding, modelSelection: { instanceId, model: 'fixture' } });
      yield* requestReview('missing-generator', 'not-configured');
      assert.equal(yield* http.drain, 1);
      assert.deepEqual(yield* read('model-review', binding), { state: 'unavailable' });
      assert.equal(http.requests.length, 0);

      for (const [instance, route, budget] of [
        ['local-openai', '/v1/chat/completions', 'max_completion_tokens'],
        ['local-anthropic', '/v1/messages', 'max_tokens'],
      ]) {
        yield* requestReview('review-' + instance, instance);
        assert.equal(yield* http.drain, 1);
        const { url, body } = http.requests.at(-1);
        assert.equal(url, route);
        const content = body.messages[0].content;
        assert.deepEqual(body, { model: 'fixture', [budget]: 512, messages: [{ role: 'user', content }] });
        assert.deepEqual(JSON.parse(content.split('\n')[1]), { decision: note });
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
      const askProvider = (id, selection = {}) => write(id, 'decision-review', 'request-review', {
        ...binding, modelSelection: { ...modelSelection, source: 'provider', ...selection },
        ...(id === 'old-host' && { confirmUncertainAttempt: uncertainty.attempt }),
      });
      yield* askProvider('old-host');
      assert.equal(yield* drain, 1);
      assert.deepEqual(yield* read('model-review', binding), uncertainty);
      assert.equal(calls.length, 1, 'a host missing the provider capability cannot charge the same-ID generator');
      const [selected] = yield* read('generation-models', {});
      yield* write('wrong-model', 'decision-review', 'request-review', {
        ...binding, modelSelection: { ...selected, source: 'provider', model: 'missing' },
        confirmUncertainAttempt: uncertainty.attempt,
      });
      assert.equal(yield* providerDrain, 1);
      assert.deepEqual(yield* read('model-review', binding), uncertainty);
      assert.equal(providerCalls.length, 0);
      const consented = id => write(id, 'decision-review', 'request-review', {
        ...binding, modelSelection: { ...selected, source: 'provider' }, confirmUncertainAttempt: uncertainty.attempt,
      });
      yield* consented('provider');
      assert.equal(yield* providerDrain, 1);
      assert.deepEqual(yield* read('model-review', binding), { state: 'ready', ...output });
      assert.equal((yield* consented('provider')).replayed, true);
      assert.equal(yield* providerDrain, 0);
      assert.equal(providerCalls.length, 1);
      assert.deepEqual(providerCalls[0].modelSelection, modelSelection);
      assert.match(providerCalls[0].cwd, /t3-feature-/);
      assert.doesNotMatch(providerCalls[0].prompt, /privateValue|cited\.ts/);
      assert.deepEqual(JSON.parse(providerCalls[0].prompt.split('\n')[1]), { decision: note });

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

    await host.run(Effect.gen(function* () {
      const { read, write } = yield* client;
      const interrupted = yield* read('model-review', binding);
      assert.equal(interrupted.state, 'uncertain');
      const ask = (id, confirmed) => write(id, 'decision-review', 'request-review', {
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
      assert.equal(calls.length, 3);
      yield* ask('shutdown-after-dispatch');
      yield* Effect.forkChild(shutdownDrain);
      yield* Deferred.await(enteredBeforeShutdown).pipe(Effect.timeout('8 seconds'));
      assert.deepEqual(yield* read('model-review', binding), { state: 'pending' });
    }));

    const { EffectOutboxV2 } = await serverImports().load('orchestration-v2/EffectOutbox');
    await host.run(Effect.gen(function* () {
      yield* (yield* EffectOutboxV2).reconcileAfterProcessLoss;
      const { read, write } = yield* client;
      const recovering = yield* read('model-review', binding);
      assert.equal(recovering.state, 'uncertain');
      const send = (id, attempt) => write(id, 'decision-review', 'request-review', {
        ...binding, modelSelection, ...(attempt && { confirmUncertainAttempt: attempt }),
      });
      assert.equal((yield* send('shutdown-after-dispatch')).replayed, true);
      assert.equal((yield* send('new-after-shutdown').pipe(Effect.flip)).code, 'conflict');
      assert.equal(yield* drain, 0);
      yield* send('confirmed-after-shutdown', recovering.attempt);
      yield* write('protect', 'decision-curation', 'decision-feedback', { ...binding, verdict: 'helpful' });
      assert.equal(yield* drain, 1);
      assert.deepEqual(yield* read('model-review', binding), { state: 'stale' });
      assert.equal(calls.length, 4);
      const report = yield* read('impact', { path });
      assert.equal(report.projectRevision, 1);
      assert.equal(report.decisions[0].note, note);
    }));
  });

// Use the production T3 drivers with a disposable endpoint and no external credentials.
async function reviewEndpoint(t, output) {
  const requests = [];
  const started = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk.toString();
    requests.push({ url: request.url, body: JSON.parse(text) });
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
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const { load } = serverImports();
  const { layerTest } = await load('serverSettings');
  const { layer } = await load('textGeneration/TextGenerators');
  const connection = { baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
    apiKey: 'fixture', featureInstructions: 'private generator instructions' };
  const generators = layer.pipe(Layer.provide(layerTest({ textGenerators: {
    'local-openai': { ...connection, kind: 'openaiCompatible' },
    'local-anthropic': { ...connection, kind: 'anthropic' },
  } })));
  return { requests, started: started.promise, closed: closed.promise, drain: await drainGeneration(generators) };
}
