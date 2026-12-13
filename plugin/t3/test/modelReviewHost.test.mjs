import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import * as Effect from 'effect/Effect';
import { identity } from '../src/schema.ts';
import { remember } from '../src/impact.ts';
import { fixtureHost } from './fixtureHost.mjs';
import { generationWorker } from './generationFixture.mjs';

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
    await host.run(Effect.gen(function* () {
      const { read, write } = yield* client;
      const send = id => write(id, 'decision-review', 'request-review', { ...binding, modelSelection });
      assert.equal((yield* send('ask')).replayed, true);
      assert.deepEqual(yield* read('model-review', binding), { state: 'ready', ...output });
      assert.equal(yield* drain, 0);
      yield* send('second');
      yield* write('cancel', 'decision-review', 'cancel-review', binding);
      assert.equal(yield* drain, 0);
      assert.deepEqual(yield* read('model-review', binding), { state: 'cancelled' });
      yield* send('third');
      yield* write('protect', 'decision-curation', 'decision-feedback', { ...binding, verdict: 'helpful' });
      assert.equal(yield* drain, 1);
      assert.deepEqual(yield* read('model-review', binding), { state: 'stale' });
      assert.equal(calls.length, 1);
      const report = yield* read('impact', { path });
      assert.equal(report.projectRevision, 1);
      assert.equal(report.decisions[0].note, note);
    }));
  });
