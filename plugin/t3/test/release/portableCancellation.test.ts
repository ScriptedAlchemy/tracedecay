import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { test } from '@rstest/core';
import * as Effect from 'effect/Effect';
import { windowsGit } from '../../src/core/git.mjs';
import { currentFixtureHost } from '../fixtureHost.mjs';
import { cancelParity, reachEnumeration, withEnumerationGate } from '../portableParityCancellation.mjs';
import { parityStandalone } from '../portableParityRuntime.mjs';
import { runCli } from '../standaloneFixture.mjs';

type QueryAnswer = { checkoutPath: string; nodes: { name: string }[]; sourceDigests: { path: string }[] };

const path = 'src/report.ts';
const source = 'export function buildReport() { return 1; }\nexport function print() { return buildReport(); }\n';
const query = { operation: 'callers', symbol: { name: 'buildReport', filePath: path }, limit: 10 };

// The launcher is what an ordinary Git for Windows install puts on PATH. A CI
// shell may list the real Git first, which would leave the launcher untested.
function windowsLauncher() {
  const execPath = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
  return resolve(execPath, '../../../cmd/git.exe');
}

// Shows that the installed launcher runs Git as a second process, and that the
// gate sees both. Without that, a leftover Git could go unnoticed below.
async function observeLauncher(launcher: string, cwd: string, env: NodeJS.ProcessEnv) {
  await withEnumerationGate(cwd, async (hold: () => Promise<Parameters<typeof reachEnumeration>[0]>) => {
    const gate = await hold();
    let child: ChildProcess | undefined;
    try {
      child = spawn(launcher, ['ls-files', '--others', '--exclude-standard'], { cwd, env, stdio: 'ignore', windowsHide: true });
      const closed = once(child, 'close');
      const launcherPid = child.pid;
      const processes: { pid: number }[] = await reachEnumeration(gate, closed);
      assert.ok(processes.some(({ pid }) => pid === launcherPid), 'The gate did not see the launcher');
      assert.ok(processes.some(({ pid }) => pid !== launcherPid), 'The gate did not see the Git behind the launcher');
      child.kill('SIGKILL');
      await closed;
      const survived = await gate.exited(500).then(() => false, () => true);
      console.log('Git outlives its killed launcher: ' + survived);
    } finally {
      child?.kill('SIGKILL');
      await gate.release();
    }
  });
}

// portableParity.test.ts cancels as one step of a longer comparison. This test
// covers cancellation alone on hosts where that comparison does not run.
test.skipIf(!process.env.T3_ROOT)('T3 and the standalone CLI cancel a query while Git lists the checkout, then answer the next one', { timeout: 120_000 }, async t => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-portable-cancellation-')));
  t.onTestFinished(() => rm(scratch, { recursive: true, force: true, maxRetries: 10 }));
  const launcher = process.platform === 'win32' ? windowsLauncher() : undefined;
  if (launcher) {
    const originalPath = process.env.PATH;
    t.onTestFinished(() => {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    });
    process.env.PATH = dirname(launcher) + delimiter + process.env.PATH;
    assert.notEqual(windowsGit().toLowerCase(), launcher.toLowerCase());
  }
  const projectId = 'portable-cancellation';
  const host = await currentFixtureHost(t, projectId);
  const checkout = join(scratch, 'checkout');
  await mkdir(join(checkout, 'src'), { recursive: true });
  await writeFile(join(checkout, path), source);
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: scratch,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: checkout, encoding: 'utf8', env });
  git('init', '-qb', 'main', '--template=');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  if (launcher) await observeLauncher(launcher, checkout, env);
  const scope = { environmentId: host.environmentId, projectId, threadId: 'cancellation' };
  await host.run(Effect.gen(function* () {
    yield* host.createProjectAt(projectId, checkout);
    yield* (yield* host.Sink.EventSinkV2).write({ events: [host.threadCreated(scope)] });
  }), host.infrastructure);

  await host.run(Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    const [{ pluginId, releaseId, hostApiVersion, generation, available }] = runtime.catalog;
    assert.equal(available, true);
    const installation = yield* host.Runtime.InstalledFeatures;
    const standalone = yield* Effect.promise(() => parityStandalone(scratch, installation, host.resources));
    let requests = 0;
    const hosted = Effect.suspend(() => runtime.invoke({
      pluginId, releaseId, hostApiVersion, generation, operationId: 'code-query', operationVersion: '1',
      requestId: `cancellation-${++requests}`, scope, input: query, deadlineMs: 30_000,
    }, host.principal)).pipe(Effect.map(result => (result as { value: QueryAnswer }).value));
    const timings = yield* cancelParity(checkout, standalone, query, hosted);
    console.log('cancellation timings ' + JSON.stringify(timings));

    const digest = createHash('sha256').update(source).digest('hex');
    const local: QueryAnswer = runCli({ ...standalone, home: standalone.env.HOME }, scratch, 'after-cancel', [checkout, '--project-code', JSON.stringify(query)]);
    for (const answer of [yield* hosted, local]) {
      assert.equal(answer.checkoutPath, checkout);
      assert.ok(answer.nodes.some(node => node.name === 'print'));
      assert.deepEqual(answer.sourceDigests.find(row => row.path === path), { path, digest, verified: true });
    }
  }));
});
