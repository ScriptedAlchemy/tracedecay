import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { featureResourceDirectory } from '@t3tools/plugin-api/feature-resources';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { traceDecayRelease } from '../src/release.ts';
import { identity } from '../src/schema.ts';
import { featurePlugin } from '../src/server.ts';
import { fixtureHost, serverImports } from './fixtureHost.mjs';

const dist = resolve(import.meta.dirname, '../dist');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const citationOf = ({ path, digest, worktree }) => ({ path, digest, worktree });

test('hosted remember checks the current checkout citation before writing history', {
  skip: !process.env.T3_ROOT, timeout: 60_000,
}, async t => {
  const built = JSON.parse(await readFile(join(dist, 'resources.json'), 'utf8'));
  if (!built.length) return t.skip('Worktree analysis requires the native engine resource.');
  const engine = built.find(resource => resource.localId === 'engine');
  const addon = built.find(resource => resource.localId === 'addon');
  assert.ok(engine && addon, 'Expected both worker resource declarations');

  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-citation-host-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const resourceRoot = join(root, 'resources');
  await mkdir(resourceRoot);
  const sourceWorker = await readFile(new URL('../engine.mjs', import.meta.url));
  const directory = featureResourceDirectory(identity.pluginId, identity.releaseId);
  const staged = join(dist, 'resources', directory, addon.path);
  assert.equal(sha256(await readFile(staged)), addon.sha256);
  await copyFile(staged, join(resourceRoot, addon.path));
  await writeFile(join(resourceRoot, engine.path), sourceWorker);
  const resources = [{ ...engine, size: sourceWorker.length, sha256: sha256(sourceWorker) }, addon];
  const release = traceDecayRelease('https://fixture.invalid/mf-manifest.json', '/fixture/mf-manifest.json', resources);

  const projectId = 'citation-project';
  const host = await fixtureHost(t, projectId, release, root);
  const { ArtifactStore } = await serverImports().load('plugins/ArtifactStore');
  const artifacts = Layer.succeed(ArtifactStore, {
    selection: {},
    nodeEntry: () => Effect.succeed(release.artifacts.node.entry),
    resourceRoot: () => Effect.succeed(resourceRoot),
  });
  const selected = host.Runtime.layerFromSelectionWithDomains({ format: 1, plugins: [{ enabled: true, release }] },
    async () => ({
      featurePlugin: {
        ...featurePlugin,
        projectWorkers: [{ ...featurePlugin.projectWorkers[0], declaration: release.projectWorkers[0] }],
      },
    })).pipe(Layer.provideMerge(host.infrastructure));
  const services = host.Domain.layer.pipe(Layer.provideMerge(selected), Layer.provideMerge(artifacts));

  const main = { environmentId: host.environmentId, projectId, threadId: 'main-thread' };
  const linked = { ...main, threadId: 'linked-thread' };
  const linkedPath = join(root, 'linked');
  const path = 'src/lib.rs';
  const sourcePath = join(host.workspaceRoot, path);
  const original = 'pub fn target() {}\n';
  const edited = 'pub fn target() { let _edited = true; }\n';
  const git = (...args) => execFileSync('git', args, {
    cwd: host.workspaceRoot,
    env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  git('init', '-qb', 'main', '--template=');
  await writeFile(sourcePath, original);
  git('add', path);
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  git('worktree', 'add', '-qb', 'topic', linkedPath);
  await host.run(Effect.gen(function* () {
    yield* host.createProject;
    yield* (yield* host.Sink.EventSinkV2).write({ events: [
      host.threadCreated(main), host.threadCreated(linked, { branch: 'topic', worktreePath: linkedPath }),
    ] });
  }), host.infrastructure);

  const inspect = scope => host.inspectImpact(scope, { path });
  const command = (generation, commandId, evidence, projectRevision) => ({
    ...identity, generation, scope: main, domainId: 'knowledge',
    commandName: 'remember', commandVersion: '1', commandId, requestId: commandId,
    input: { ...evidence, projectRevision, note: commandId },
  });
  const { originalCommand, saved } = await host.run(Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    const commits = yield* host.Domain.DomainCommit;
    const before = yield* inspect(main);
    const foreign = yield* inspect(linked);
    assert.equal(before.analysis.state, 'ready');
    assert.equal(foreign.analysis.state, 'ready');
    assert.equal(before.analysis.path, path);
    assert.equal(before.analysis.digest, sha256(original));
    assert.equal(foreign.analysis.digest, before.analysis.digest);
    assert.notEqual(foreign.analysis.worktree, before.analysis.worktree);
    assert.equal(before.projectRevision, 0);
    assert.deepEqual(before.decisions, []);

    const citation = citationOf(before.analysis);
    const generation = runtime.catalog[0].generation;
    const originalCommand = command(generation, 'verified-citation', citation, before.projectRevision);
    const saved = yield* commits.execute(originalCommand, host.principal);
    assert.equal(saved.replayed, false);
    assert.equal(saved.revision, 1);
    assert.equal(saved.value.revision, 1);
    assert.equal(saved.value.note, originalCommand.input.note);
    assert.equal(saved.value.threadId, main.threadId);
    assert.deepEqual(citationOf(saved.value), citation);

    const history = source => Effect.gen(function* () {
      const report = yield* inspect(main);
      assert.equal(report.projectRevision, saved.value.revision);
      assert.deepEqual(report.decisions, [{ ...saved.value, source }]);
      return report;
    });
    const rejectCitation = (commandId, evidence, source) => Effect.gen(function* () {
      const attempted = command(generation, commandId, evidence, saved.value.revision);
      const result = yield* commits.execute(attempted, host.principal).pipe(Effect.flip);
      assert.equal(result.code, 'conflict', commandId);
      return yield* history(source);
    });

    yield* history('matching');
    yield* rejectCitation('forged-digest', { ...citation, digest: '0'.repeat(64) }, 'matching');
    yield* rejectCitation('foreign-worktree', { ...citation, worktree: foreign.analysis.worktree }, 'matching');
    yield* rejectCitation('missing-source', { ...citation, path: 'src/missing.rs' }, 'matching');

    yield* Effect.promise(() => writeFile(sourcePath, edited));
    const afterEdit = yield* rejectCitation('stale-source', citation, 'changed');
    assert.equal(afterEdit.analysis.state, 'ready');
    assert.equal(afterEdit.analysis.digest, sha256(edited));
    assert.equal(afterEdit.analysis.worktree, citation.worktree);
    return { originalCommand, saved };
  }), services);

  await host.run(Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    const commits = yield* host.Domain.DomainCommit;
    const requestId = 'retry-verified-citation';
    const replay = yield* commits.execute({ ...originalCommand, requestId }, host.principal);
    assert.deepEqual(replay, { ...saved, requestId, replayed: true });
    const changedScope = yield* commits.execute({ ...originalCommand, scope: linked }, host.principal).pipe(Effect.flip);
    assert.equal(changedScope.code, 'command-conflict');
    const reopened = yield* inspect(main);
    assert.equal(reopened.projectRevision, 1);
    assert.deepEqual(reopened.decisions, [{ ...saved.value, source: 'changed' }]);

    const freshCommand = command(runtime.catalog[0].generation, 'updated-citation',
      citationOf(reopened.analysis), reopened.projectRevision);
    const updated = yield* commits.execute(freshCommand, host.principal);
    assert.equal(updated.value.revision, 2);
    const latest = yield* inspect(main);
    assert.equal(latest.projectRevision, 2);
    assert.deepEqual(latest.decisions, [{ ...updated.value, source: 'matching' }, { ...saved.value, source: 'changed' }]);
  }), services);
});
