import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as Effect from 'effect/Effect';
import { remember } from '../src/impact.ts';
import { identity } from '../src/schema.ts';

export const path = 'src/cited.ts';
export const note = 'Use a persistent store.';

export async function prepareCitation(host) {
  const git = (...args) => execFileSync('git', args, { cwd: host.workspaceRoot, env: {
    PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  } });
  await writeFile(join(host.workspaceRoot, path), 'export const privateValue = 42;');
  git('init', '-qb', 'main', '--template=');
  git('add', path);
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  // Register the project before worker discovery. A project created after the initial
  // snapshot is picked up asynchronously and can race the first citation read.
  await host.run(host.createProject, host.infrastructure);
}

export function reviewFixture(host, scope) {
  let request = 0;
  const client = Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    const commits = yield* host.Domain.DomainCommit;
    const [{ releaseId, generation, operations }] = runtime.catalog;
    const target = { ...identity, releaseId, scope, generation };
    return {
      read: (operationId, input) => {
        const operation = operations.find(({ localId }) => localId === operationId);
        assert.ok(operation, 'Operation missing from the active release: ' + operationId);
        return runtime.invoke({ ...target, requestId: 'read-' + ++request, operationId, operationVersion: operation.version,
          input, deadlineMs: 30000 }, host.principal).pipe(Effect.map(result => result.value));
      },
      write: (commandId, domainId, commandName, input, principal = host.principal) => commits.execute({
        ...target, commandId, requestId: 'write-' + ++request, domainId, commandName, input,
        commandVersion: commandName === 'remember' ? remember.version : '1',
      }, principal),
    };
  });
  const seed = Effect.gen(function* () {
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
    return binding;
  });
  return { client, seed };
}
