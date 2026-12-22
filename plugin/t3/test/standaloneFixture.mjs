import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { copyFile, cp, mkdir, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkoutAddon, engineResourceDirectory, nativeAddon, stageFixtureAddon } from './engineResources.mjs';
import { stageEffectRuntime } from '../stageEffectRuntime.mjs';

const source = resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);

// Record attempts as well as rejecting them so optional imports cannot hide a dependency.
const boundaryHook = `
import { registerHooks } from 'node:module';
import { writeFileSync } from 'node:fs';

const rejected = [];
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@t3tools/')) {
      rejected.push(specifier);
      throw new Error('portable CLI must not resolve ' + specifier);
    }
    const result = nextResolve(specifier, context);
    if (!result.url.startsWith('node:') && !result.url.startsWith(process.env.TD_PORTABLE_ROOT)) {
      rejected.push(result.url);
      throw new Error('portable CLI resolved outside its installation: ' + result.url);
    }
    return result;
  },
});

process.on('exit', () => {
  if (process.env.TD_T3_CALL_LOG) {
    writeFileSync(process.env.TD_T3_CALL_LOG, JSON.stringify(rejected));
  }
});
`;
const boundaryHookUrl = 'data:text/javascript;base64,' + Buffer.from(boundaryHook).toString('base64');

export async function installStandalone(scratch, { withAddon = true } = {}) {
  const resources = withAddon && engineResourceDirectory();
  const root = join(scratch, 'standalone');
  const plugin = join(root, 'plugin/t3');
  const addon = checkoutAddon(root);
  const home = join(scratch, 'standalone-home');
  const cli = join(plugin, 'standalone.mjs');
  const modules = join(plugin, 'node_modules');
  // The dashboard command settles its map with the same rules the world draws.
  const village = 'dashboard/src/workspaces/agents/squad/village';
  const mapRules = ['dashboard/scripts/bramblewick-index/districts.mjs', village + '/landClaims.ts', village + '/avenue.ts'];
  await Promise.all([mkdir(join(plugin, 'src/lcm'), { recursive: true }), mkdir(modules, { recursive: true }),
    mkdir(dirname(addon), { recursive: true }), mkdir(home)]);
  await Promise.all([
    copyFile(join(source, 'standalone.mjs'), cli),
    ...mapRules.map(name => cp(join(source, '../..', name), join(root, name))),
    cp(join(source, 'src/automation'), join(plugin, 'src/automation'), { recursive: true, dereference: true }),
    cp(join(source, 'src/recall'), join(plugin, 'src/recall'), { recursive: true, dereference: true }),
    ...['standaloneAutomation.ts', 'standaloneDecisions.ts', 'standaloneHistory.ts', 'historyArchive.ts', 'historyCapture.ts', 'historyCredentials.ts', 'historyExport.ts', 'historyFile.ts', 'historyImport.ts'].map(name =>
      copyFile(join(source, 'src', name), join(plugin, 'src', name))),
    ...['plan.ts', 'read.ts', 'standalone.ts', 'standaloneConversation.ts'].map(name =>
      copyFile(join(source, 'src/lcm', name), join(plugin, 'src/lcm', name))),
    copyFile(join(resources || source, 'engine.mjs'), join(plugin, 'engine.mjs')),
    cp(join(source, 'src/core'), join(plugin, 'src/core'), { recursive: true, dereference: true }),
    stageEffectRuntime(require.resolve('effect/package.json'), join(modules, 'effect')),
    withAddon && (resources
      ? stageFixtureAddon(resources, addon)
      : copyFile(nativeAddon, addon)),
  ]);
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    HOME: home, CODEX_HOME: home, XDG_CONFIG_HOME: home, TMPDIR: tmpdir(),
    NODE_NO_WARNINGS: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  return { cli, env, root: await realpath(root) };
}

export function runCli({ cli, env, root }, scratch, label, args, { input, status = 0 } = {}) {
  const callLog = join(scratch, `${label}.t3-imports.json`);
  const result = spawnSync(process.execPath, ['--import', boundaryHookUrl, cli, ...args], {
    cwd: scratch, input,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...env,
      TD_T3_CALL_LOG: callLog,
      TD_PORTABLE_ROOT: pathToFileURL(root + '/').href,
    },
  });

  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr || result.stdout);
  assert.deepEqual(
    JSON.parse(readFileSync(callLog, 'utf8')),
    [],
    `${label} attempted an import outside the standalone installation`,
  );
  return JSON.parse(result.stdout);
}
