import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import { hookSourceModules, loadedModules, moduleRecorder, unconfiguredHookModules } from '../hookModules.mjs';
import { installStandalone, runCli } from '../standaloneFixture.mjs';

const catalog = resolve(import.meta.dirname, '../../../../tests/fixtures/packaged_host_events/codex.json');

async function fixture(t: TestContext) {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-hook-boundary-')));
  t.onTestFinished(() => rm(scratch, { recursive: true, force: true }));
  const installed = await installStandalone(scratch, { withAddon: false });
  const plugin = join(installed.root, 'plugin/t3');
  const history = join(scratch, 'observations.sqlite');
  const root = join(scratch, 'checkout');
  execFileSync('git', ['init', '-q', '--template=', root], { env: installed.env });
  const stop = JSON.parse(await readFile(catalog, 'utf8')).events
    .find((e: { identity: string; support: string }) => e.identity === 'stop' && e.support === 'native').request;
  const event = { ...stop, cwd: root };
  runCli(installed, scratch, 'grant', [root, '--history', history, '--conversation'],
    { input: JSON.stringify({ operation: 'capture-grant', provider: 'codex', sessionId: event.session_id }) });
  let runs = 0;
  // Runs the CLI as a host does and returns what it printed and which modules it loaded.
  const command = (args: string[], input: unknown = event, env: NodeJS.ProcessEnv = { TRACEDECAY_HOOK_HISTORY: history }) => {
    const log = join(scratch, `modules-${runs++}.json`);
    const result = spawnSync(process.execPath, ['--import', moduleRecorder, installed.cli, ...args], {
      cwd: root, encoding: 'utf8', input: JSON.stringify(input), timeout: 30_000,
      env: { ...installed.env, ...env, TD_MODULE_LOG: log },
    });
    assert.ifError(result.error);
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, modules: loadedModules(log, plugin) };
  };
  return { root, history, event, command };
}

test('a hook loads only the hook modules, with or without a receipt', async t => {
  const { root, history, event, command } = await fixture(t);
  const expected = ['effect', ...hookSourceModules, 'standalone.mjs'].sort();
  const receipt = command([root, '--history', history, '--hook', 'codex']);
  assert.equal(receipt.status, 0, receipt.stderr);
  assert.equal(JSON.parse(receipt.stdout).runId, 'Stop:id:' + event.turn_id);
  assert.deepEqual(receipt.modules, expected);
  // A native delivery reads the history from the environment and prints nothing on stdout.
  const native = command([root, '--hook=codex'], { ...event, turn_id: event.turn_id + '-native' });
  assert.deepEqual([native.status, native.stdout, native.stderr], [0, '', '']);
  assert.deepEqual(native.modules, expected);
  // A refused delivery takes the same path and still explains itself.
  const refused = command([root, '--hook', 'codex'], { ...event, session_id: 'no-grant' });
  assert.equal(refused.status, 1);
  assert.equal(JSON.parse(refused.stderr).state, 'denied');
  assert.deepEqual(refused.modules, expected);
});

test('a hook without a history file refuses before it loads effect or the capture code', async t => {
  const { root, command } = await fixture(t);
  const expected = [...unconfiguredHookModules, 'standalone.mjs'].sort();
  // An event larger than a pipe holds, which the host must still be able to write in full.
  const large = { padding: 'x'.repeat(1 << 20) };
  for (const [provider, env, input] of [['claude', {}], ['claude', {}, large], ['codex', {}], ['codex', { TRACEDECAY_HOOK_HISTORY: '' }]] as const) {
    const refused = command([root, '--hook', provider], input, env);
    assert.deepEqual([refused.status, refused.stdout], [1, '']);
    const { state, diagnostic } = JSON.parse(refused.stderr);
    assert.equal(state, 'denied');
    if (provider === 'codex') assert.match(diagnostic.recovery, /set TRACEDECAY_HOOK_HISTORY/);
    else assert.equal(diagnostic, undefined);
    assert.deepEqual(refused.modules, expected);
  }
  // An unknown provider is still an invalid request, not a missing history.
  const unknown = command([root, '--hook', 'unknown'], undefined, {});
  assert.equal(unknown.status, 1);
  assert.equal(JSON.parse(unknown.stderr).state, 'invalid-input');
});

test('any other use of --hook runs the full command, which reports usage errors as before', async t => {
  const { root, command } = await fixture(t);
  for (const args of [
    [root, '--hook'],
    [root, root, '--hook', 'codex'],
    [root, '--hook', 'codex', '--hook', 'pi'],
    [root, '--hook', 'codex', '--history', ''],
    [root, '--hook', 'codex', '--history', ':memory:'],
    [root, '--hook', 'codex', '--deadline-ms', '5'],
    [root, '--hook', 'codex', '--conversation'],
  ]) {
    const result = command(args);
    assert.equal(result.status, 2, JSON.stringify(args));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^Usage: /);
    assert.ok(result.modules.includes('application.mjs'), JSON.stringify(args));
  }
  const help = command([root, '--hook', 'codex', '--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /tracedecay/);
});
