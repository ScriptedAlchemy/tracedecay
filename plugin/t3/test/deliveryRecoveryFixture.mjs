import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { decisionContext } from '../src/context.ts';
import { Decision, decisions } from '../src/impact.ts';
import { decisionKey } from '../src/impactHost.ts';
import { traceDecayRelease } from '../src/release.ts';
import { identity } from '../src/schema.ts';
import { path, prompt, sha256 } from './contextFixture.mjs';
import { fixtureHost, serverImports } from './fixtureHost.mjs';

const projectId = 'decisions';
export const note = 'Keep the recovery API stable.';
export const linkedNote = 'Use the linked checkout recovery API.';
export const turnInput = (id, threadId = 'reader') => ({
  turn: { projectId, threadId, runId: 'run-' + id, attemptId: 'attempt-' + id,
    messageId: 'message-' + id, providerThreadId: 'provider-' + threadId, phase: 'start', text: prompt },
  budgetBytes: 65536,
  isCurrent: Effect.succeed(true),
});

export const providerJournal = root => join(root, 'provider.ndjson');
export const recordPrompt = (root, { threadId, messageId, attemptId, text }) => context =>
  Effect.promise(() => appendFile(providerJournal(root),
    JSON.stringify({ threadId, messageId, attemptId, text, context }) + '\n'));

export async function recoveryHost(t, root) {
  const { artifacts, evidence, format, hostApiVersion, effectVersion, reactVersion } =
    traceDecayRelease('https://fixture.invalid/mf-manifest.json', '/fixture');
  const collection = { declaration: decisions, schema: Decision, migrations: [] };
  const release = { ...identity, format, hostApiVersion, effectVersion, reactVersion, artifacts: { node: artifacts.node }, evidence,
    contexts: [decisionContext.declaration], projectStorage: [decisions],
    contributions: [], operations: [] };
  const host = await fixtureHost(t, projectId, root ? undefined : {
    ...release, projectWorkers: [{ resources: [] }],
  }, root);
  const { ArtifactStore } = await serverImports().load('plugins/ArtifactStore');
  const artifactEntry = Layer.mock(ArtifactStore)({ nodeEntry: () => Effect.succeed(artifacts.node.entry) });
  const select = (contributor = decisionContext) => host.Runtime.layerFromSelectionWithDomains(
    { format: 1, plugins: [{ enabled: true, release }] },
    async () => ({ featurePlugin: { ...identity, target: 'node', projectStorage: [collection],
      contexts: [contributor], activate: Effect.succeed([]) } }),
  ).pipe(Layer.provideMerge(host.infrastructure), Layer.provide(artifactEntry));
  const scope = { environmentId: host.environmentId, projectId, threadId: 'reader' };
  const reader = host.threadCreated(scope);
  const write = events => Effect.flatMap(host.Sink.EventSinkV2, sink => sink.write({ events }));
  const message = (turn, fields = {}) => ({
    id: 'event-' + turn.messageId, threadId: turn.threadId, type: 'message.updated', occurredAt: reader.occurredAt,
    payload: { id: turn.messageId, threadId: turn.threadId, runId: turn.runId, nodeId: null,
      text: turn.text, role: 'user', createdBy: 'user', creationSource: 'web', streaming: false,
      attachments: [], createdAt: reader.occurredAt, updatedAt: reader.occurredAt, ...fields },
  });
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args], {
    cwd: host.workspaceRoot,
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  const linked = host.workspaceRoot + '-linked';
  const seed = Effect.gen(function* () {
    const code = 'pub fn fixture() {}\n';
    yield* Effect.promise(() => writeFile(join(host.workspaceRoot, path), code));
    git('init', '-q', '-b', 'main', '--template=');
    git('add', path);
    git('commit', '-qm', 'Fixture project');
    if (root) git('worktree', 'add', '-q', '--detach', linked, 'HEAD');
    yield* host.createProject;
    yield* write([reader]);
    const stores = yield* host.Storage.FeatureProjectStorageStore;
    const binding = stores.bind({ ...identity, environmentId: scope.environmentId,
      collections: [collection], isCurrent: () => true });
    const decision = (revision, checkout, text) => ({
      type: 'put', key: decisionKey(path, revision), value: { path, note: text, threadId: scope.threadId,
        digest: sha256(code), worktree: sha256(checkout), revision, authoredAt: DateTime.formatIso(reader.occurredAt) },
    });
    const changes = [decision(1, host.workspaceRoot, note)];
    if (root) changes.push(decision(2, linked, linkedNote));
    for (const [revision, change] of changes.entries()) {
      const commandId = 'seed-' + change.value.revision;
      yield* binding.compileWrites([{
        collectionId: decisions.localId, mutationId: commandId, expectedRevision: revision, changes: [change],
      }], { scope, commandId, source: { type: 'command', sessionId: 'fixture', domainId: 'knowledge' },
        isCurrent: () => true });
    }
  });
  const run = (program, services = root ? host.selected : select()) => host.run(Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    assert.equal(runtime.catalog.length, 1);
    return yield* program;
  }), services);
  return { ...host, run, scope, reader, seed, select, write, message, linked };
}
