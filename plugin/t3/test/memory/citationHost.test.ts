import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import { featureResourceDirectory } from '@t3tools/plugin-api/feature-resources';
import * as Effect from 'effect/Effect';
import { remember } from '../../src/impact.ts';
import { identity } from '../../src/schema.ts';
import { verifyReopenedCitation } from '../citationReopen.mjs';
import { currentFixtureHost } from '../fixtureHost.mjs';

const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
type Citation = { path: string; digest: string; worktree: string };
const citationOf = ({ path, digest, worktree }: Citation) => ({ path, digest, worktree });

function installedReopen(t: TestContext, root: string, projectId: string) {
  // Each installed manifest is bound to its host's loopback origin. Load the second process
  // now, then let it open the database only after the first runtime has closed.
  const child = fork(join(import.meta.dirname, '../citationReopen.mjs'), [root, projectId], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  const exited = once(child, 'exit');
  t.onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  let revision: unknown;
  child.once('message', result => {
    assert.ok(typeof result === 'object' && 'projectRevision' in result);
    revision = result.projectRevision;
  });
  return async (state: object) => {
    child.send(state);
    assert.deepEqual(await exited, [0, null]);
    assert.equal(revision, 3);
  };
}

type Resource = { localId: string; path: string; sha256: string };

test.skipIf(!process.env.T3_ROOT)('hosted remember checks the current checkout citation before writing history', { timeout: 60_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-citation-host-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const projectId = 'citation-project';
  const reopen = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE && installedReopen(t, root, projectId);
  const host = await currentFixtureHost(t, projectId, root);
  const engine = host.resources.find((resource: Resource) => resource.localId === 'engine');
  const addon = host.resources.find((resource: Resource) => resource.localId === 'addon');
  assert.ok(engine && addon, 'Expected both worker resource declarations');

  const main = { environmentId: host.environmentId, projectId, threadId: 'main-thread' };
  const linked = { ...main, threadId: 'linked-thread' };
  const linkedPath = join(root, 'linked');
  const path = 'src/lib.rs';
  const sourcePath = join(host.workspaceRoot, path);
  const original = 'pub fn target() {}\n';
  const edited = 'pub fn target() { let _edited = true; }\n';
  const git = (...args: string[]) => execFileSync('git', args, {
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

  const inspect = (scope: typeof main) => host.inspectImpact(scope, { path });
  const command = (generation: string, commandId: string, evidence: Citation, projectRevision: number) => ({
    ...identity, generation, scope: main, domainId: 'knowledge',
    commandName: remember.localId, commandVersion: remember.version, commandId, requestId: commandId,
    input: { ...evidence, projectRevision, note: commandId },
  });
  const { originalCommand, saved, first } = await host.run(Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    const commits = yield* host.Domain.DomainCommit;
    const installed = yield* host.Runtime.InstalledFeatures;
    const resources = installed
      ? installed.resourceRoots.get(identity.pluginId)
      : join(process.env.TD_BUILD_DIST ?? resolve(import.meta.dirname, '../../dist'), 'resources');
    assert.ok(resources);
    const directory = featureResourceDirectory(identity.pluginId, identity.releaseId);
    for (const resource of [engine, addon]) {
      const bytes = yield* Effect.promise(() => readFile(join(resources, directory, resource.path)));
      assert.equal(sha256(bytes), resource.sha256);
    }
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
    const legacyWrite = yield* commits.execute({ ...command(generation, 'legacy-write', citation, before.projectRevision),
      commandVersion: '1',
    }, host.principal).pipe(Effect.flip);
    assert.equal(legacyWrite.code, 'incompatible');
    const originalCommand = command(generation, 'verified-citation', citation, before.projectRevision);
    const saved = yield* commits.execute(originalCommand, host.principal);
    assert.equal(saved.replayed, false);
    assert.equal(saved.revision, 1);
    assert.deepEqual(saved.value, { decisionRevision: 1 });
    const stored = yield* inspect(main);
    const [first] = stored.decisions;
    assert.equal(first.revision, saved.value.decisionRevision);
    assert.equal(first.note, originalCommand.input.note);
    assert.equal(first.threadId, main.threadId);
    assert.deepEqual(citationOf(first), citation);
    assert.equal(first.source, 'matching');

    const history = (source: string) => Effect.gen(function* () {
      const report = yield* inspect(main);
      assert.equal(report.projectRevision, saved.value.decisionRevision);
      assert.deepEqual(report.decisions, [{ ...first, source }]);
      return report;
    });
    const rejectCitation = (commandId: string, evidence: Citation, source: string) => Effect.gen(function* () {
      const attempted = command(generation, commandId, evidence, saved.value.decisionRevision);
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
    return { originalCommand, saved, first };
  }));

  const state = { originalCommand, saved, first, linked };
  if (reopen) await reopen(state);
  else await verifyReopenedCitation(host, state);
});
