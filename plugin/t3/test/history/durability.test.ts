import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PluginOperationError } from '@t3tools/contracts';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { ImpactResult } from '../../src/core/impact.ts';
import { Decision, decisions, readImpact, remember } from '../../src/impact.ts';
import { identity } from '../../src/schema.ts';
import { currentFixtureHost } from '../fixtureHost.mjs';
import { installedTest } from '../installedRestart.mjs';

const test = installedTest(import.meta.filename);
const options = { skip: !process.env.T3_ROOT, timeout: 60000 };
const path = 'lib.rs';
const isImpact = Schema.is(readImpact.output);
const Scope = Schema.Struct({
  environmentId: Schema.String, projectId: Schema.String, threadId: Schema.String,
});
const isObservation = Schema.is(Schema.Struct({
  first: ImpactResult.fields.decisions.value,
  second: ImpactResult.fields.decisions.value,
  isolated: ImpactResult.fields.decisions.value,
  command: Schema.Struct({
    pluginId: Schema.String, releaseId: Schema.String, hostApiVersion: Schema.String,
    generation: Schema.String, domainId: Schema.String, scope: Scope,
    commandName: Schema.String, commandVersion: Schema.String, commandId: Schema.String,
    requestId: Schema.String, input: remember.input,
  }),
  acknowledgement: Schema.Unknown,
}));

function inspectReport(host: Awaited<ReturnType<typeof currentFixtureHost>>, scope: typeof Scope.Type, path: string) {
  const reply: Effect.Effect<unknown, unknown, unknown> = host.inspectImpact(scope, { path });
  return reply.pipe(
    Effect.map(value => {
      assert.ok(isImpact(value));
      return value;
    }),
    Effect.mapError(error => {
      assert.ok(error instanceof PluginOperationError);
      return error;
    }),
  );
}

test('project decisions survive a disabled plugin, thread and branch removal, and a cold rebuild', {
  ...options, phases: 2, timeout: options.timeout / 2,
}, async (t, { root, phase, previous }) => {
  const projectId = 'main-project';
  const host = await currentFixtureHost(t, projectId, root);
  const { run, infrastructure, disabled, createProject, createProjectAt, threadCreated,
    workspaceRoot, cacheRoot, resources, Sink, Domain, Runtime, Projection, principal, environmentId } =
    host;
  if (!resources.length) {
    console.log('Worktree analysis requires --engine.');
    return t.skip();
  }
  const main = { environmentId, projectId, threadId: 'main-thread' };
  const linked = { ...main, threadId: 'linked-thread' };
  const other = { environmentId, projectId: 'other-project', threadId: 'other-thread' };
  const inspect = (scope: typeof main) => inspectReport(host, scope, path);
  const moved = 'moved.rs';
  if (phase === 0) {
    const worktreePath = join(workspaceRoot, '..', 'linked');
    const otherRoot = join(workspaceRoot, '..', 'other');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: workspaceRoot,
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
    git('init', '-q', '-b', 'main');
    const source = 'pub fn target() {}';
    await writeFile(join(workspaceRoot, path), source);
    git('add', path);
    git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'start');
    git('worktree', 'add', '-q', '-b', 'topic', worktreePath);
    await writeFile(join(worktreePath, path), 'pub fn topic() {}');
    git('init', '-q', otherRoot);
    await writeFile(join(otherRoot, path), source);

    await run(Effect.gen(function* () {
      yield* createProject;
      yield* createProjectAt(other.projectId, otherRoot);
      yield* (yield* Sink.EventSinkV2).write({ events: [
        threadCreated(main), threadCreated(linked, { branch: 'topic', worktreePath }), threadCreated(other),
      ] });
    }), infrastructure);

    const save = (scope: typeof main, report: typeof readImpact.output.Type, note: string) => Effect.gen(function* () {
      const runtime = yield* Runtime.FeatureRuntime;
      assert.equal(report.analysis.state, 'ready');
      const { worktree, digest } = report.analysis;
      const commandId = 'save-' + scope.threadId;
      const command = {
        ...identity, generation: runtime.catalog[0].generation, domainId: 'knowledge', scope,
        commandName: remember.localId, commandVersion: remember.version, commandId, requestId: commandId,
        input: { path, digest, worktree, note, projectRevision: report.projectRevision },
      };
      const receipt = yield* (yield* Domain.DomainCommit).execute(command, principal);
      const decision = (yield* inspect(scope)).decisions[0];
      assert.ok(decision);
      assert.equal(decision.note, note);
      assert.equal(decision.threadId, scope.threadId);
      assert.equal(decision.source, 'matching');
      assert.equal(decision.revision, report.projectRevision + 1);
      assert.equal(decision.digest, digest);
      assert.equal(decision.worktree, worktree);
      assert.equal(decision.path, path);
      assert.deepEqual(receipt.value, { decisionRevision: decision.revision });
      return { decision, command, acknowledgement: receipt.value };
    });
    const observations = await run(Effect.gen(function* () {
      const { decision: first } = yield* save(linked, yield* inspect(linked), 'Keep the topic change');
      const shared = yield* inspect(main);
      assert.ok(shared.analysis.state === 'ready');
      assert.notEqual(shared.analysis.digest, first.digest);
      assert.notEqual(shared.analysis.worktree, first.worktree);
      assert.deepEqual(shared.decisions, [{ ...first, source: 'other-worktree' }]);
      const { decision: second, command, acknowledgement } = yield* save(main, shared, 'Keep the original implementation');
      const empty = yield* inspect(other);
      assert.ok(empty.analysis.state === 'ready');
      assert.equal(empty.analysis.digest, second.digest);
      assert.equal(empty.projectRevision, 0);
      assert.deepEqual(empty.decisions, []);
      const { decision: isolated } = yield* save(other, empty, 'Independent project');
      return { first, second, command, acknowledgement, isolated };
    }));

    await run(Effect.gen(function* () {
      assert.equal((yield* Runtime.FeatureRuntime).catalog[0].available, false);
      const thread = yield* (yield* Projection.ProjectionStoreV2).getThread(linked.threadId);
      const now = thread.updatedAt;
      yield* (yield* Sink.EventSinkV2).write({ events: [{
        id: 'offline-delete', type: 'thread.deleted', threadId: linked.threadId, occurredAt: now,
        payload: { ...thread, deletedAt: now },
      }] });
    }), disabled);
    await writeFile(join(worktreePath, path), source);
    git('worktree', 'remove', worktreePath);
    git('branch', '-d', 'topic');
    await rm(cacheRoot, { recursive: true });
    await rename(join(workspaceRoot, path), join(workspaceRoot, moved));
    return observations;
  }

  assert.ok(isObservation(previous));
  const { first, second, command, acknowledgement, isolated } = previous;

  await run(Effect.gen(function* () {
    const retry = yield* (yield* Domain.DomainCommit).execute({ ...command, requestId: 'retry' }, principal);
    assert.equal(retry.replayed, true);
    assert.deepEqual(retry.value, acknowledgement);
    const missing = yield* inspect(main);
    assert.equal(missing.analysis.state, 'missing');
    assert.equal(missing.projectRevision, 2);
    assert.deepEqual(missing.decisions, [second, first].map(item => ({ ...item, source: 'unavailable' })));
    assert.equal((yield* inspect(linked).pipe(Effect.flip)).code, 'invalid-scope');
    const relocated = yield* inspectReport(host, main, moved);
    assert.ok(relocated.analysis.state === 'ready');
    assert.equal(relocated.analysis.digest, second.digest);
    assert.deepEqual(relocated.decisions, []);
    yield* Effect.promise(() => rm(join(workspaceRoot, moved)));
    assert.equal((yield* inspectReport(host, main, moved)).analysis.state, 'missing');
    yield* Effect.promise(() => writeFile(join(workspaceRoot, path), 'pub fn replaced() {}'));
    const rebuilt = yield* inspect(main);
    assert.ok(rebuilt.analysis.state === 'ready');
    assert.equal(rebuilt.analysis.reused, false);
    assert.deepEqual(rebuilt.analysis.symbols.map(item => item.name), ['replaced']);
    assert.deepEqual(rebuilt.decisions, [{ ...second, source: 'changed' }, { ...first, source: 'other-worktree' }]);
    const independent = yield* inspect(other);
    assert.equal(independent.projectRevision, 1);
    assert.deepEqual(independent.decisions, [isolated]);
  }));
});

test('decisions filed under a different path or revision fail closed', options, async (t, { root }) => {
  const projectId = 'misfiled';
  const host = await currentFixtureHost(t, projectId, root);
  const { run, createProject, threadCreated, infrastructure, Sink, environmentId, Storage } = host;
  const scope = { projectId, environmentId, threadId: 'reader' };
  const event = threadCreated(scope);
  await run(Effect.gen(function* () {
    yield* createProject;
    yield* (yield* Sink.EventSinkV2).write({ events: [event] });
    const storage = (yield* Storage.FeatureProjectStorageStore).bind({
      pluginId: identity.pluginId, environmentId, isCurrent: () => true,
      collections: [{ declaration: decisions, schema: Decision, migrations: [] }],
    });
    const value = { path: 'other.rs', digest: 'a'.repeat(64), worktree: 'b'.repeat(64),
      note: 'Unrelated note', revision: 1, threadId: scope.threadId, authoredAt: '2026-12-01T00:00:00Z' };
    const key = (path: string, revision: number) => path.length + '/' + path + '/' + (Number.MAX_SAFE_INTEGER - revision);
    yield* storage.compileWrites([{
      collectionId: decisions.localId, mutationId: 'seed', expectedRevision: 0,
      changes: [
        { type: 'put', key: key(path, 1), value },
        { type: 'put', key: key(value.path, 2), value },
      ],
    }], { scope, commandId: 'seed', isCurrent: () => true,
      source: { type: 'command', domainId: 'knowledge', sessionId: 'fixture' } });
  }), infrastructure);
  await run(Effect.gen(function* () {
    for (const requested of [path, 'other.rs']) {
      const error = yield* inspectReport(host, scope, requested).pipe(Effect.flip);
      assert.equal(error.code, 'plugin-error');
      assert.ok(error.pluginError && typeof error.pluginError === 'object' && 'reason' in error.pluginError);
      assert.equal(error.pluginError.reason, 'invalid-record');
    }
  }));
});
