import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import * as Effect from 'effect/Effect';
import { windowsGit } from '../src/core/git.mjs';
import { currentFixtureHost } from './fixtureHost.mjs';
import { cancelParity, reachEnumeration, withEnumerationGate } from './portableParityCancellation.mjs';
import { parityStandalone } from './portableParityRuntime.mjs';
import { runCli } from './standaloneFixture.mjs';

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
async function observeLauncher(t, launcher, cwd, env) {
  await withEnumerationGate(cwd, async hold => {
    const gate = await hold();
    let child;
    try {
      child = spawn(launcher, ['ls-files', '--others', '--exclude-standard'], { cwd, env, stdio: 'ignore', windowsHide: true });
      const closed = once(child, 'close');
      const processes = await reachEnumeration(gate, closed);
      assert.ok(processes.some(({ pid }) => pid === child.pid), 'The gate did not see the launcher');
      assert.ok(processes.some(({ pid }) => pid !== child.pid), 'The gate did not see the Git behind the launcher');
      child.kill('SIGKILL');
      await closed;
      const survived = await gate.exited(500).then(() => false, () => true);
      t.diagnostic('Git outlives its killed launcher: ' + survived);
    } finally {
      child?.kill('SIGKILL');
      await gate.release();
    }
  });
}

// portableParity.test.mjs cancels as one step of a longer comparison. This test
// covers cancellation alone on hosts where that comparison does not run.
test('T3 and the standalone CLI cancel a query while Git lists the checkout, then answer the next one', {
  skip: !process.env.T3_ROOT && 'Set T3_ROOT to run the T3 host fixture.', timeout: 120_000,
}, async t => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-portable-cancellation-')));
  t.after(() => rm(scratch, { recursive: true, force: true, maxRetries: 10 }));
  const launcher = process.platform === 'win32' ? windowsLauncher() : undefined;
  if (launcher) {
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
  const git = (...args) => execFileSync('git', args, { cwd: checkout, encoding: 'utf8', env });
  git('init', '-qb', 'main', '--template=');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  if (launcher) await observeLauncher(t, launcher, checkout, env);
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
    }, host.principal)).pipe(Effect.map(result => result.value));
    const timings = yield* cancelParity(checkout, standalone, query, hosted);
    t.diagnostic('cancellation timings ' + JSON.stringify(timings));

    const digest = createHash('sha256').update(source).digest('hex');
    const local = runCli(standalone, scratch, 'after-cancel', [checkout, '--project-code', JSON.stringify(query)]);
    for (const answer of [yield* hosted, local]) {
      assert.equal(answer.checkoutPath, checkout);
      assert.ok(answer.nodes.some(node => node.name === 'print'));
      assert.deepEqual(answer.sourceDigests.find(row => row.path === path), { path, digest, verified: true });
    }
  }));
});
