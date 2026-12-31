import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { constants, readFileSync } from 'node:fs';
import { copyFile, cp, mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { checkoutAddon, engineResourceDirectory, nativeAddon, stageFixtureAddon } from './engineResources.mjs';
import { prepareContracts } from '../prepare-contracts.ts';
import { stageEffectRuntime } from '../stageEffectRuntime.ts';
import { defaultMapFile } from '../src/core/dashboardLand.ts';

const source = resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);

// Record attempts as well as rejecting them so optional imports cannot hide a dependency.
const boundaryHook = `
import { registerHooks } from 'node:module';
import { writeFileSync } from 'node:fs';

const rejected = [];
registerHooks({
  resolve(specifier, context, nextResolve) {
    // The package bundles this one schema. The check below keeps it inside the installation.
    if (specifier.startsWith('@t3tools/') && specifier !== '@t3tools/contracts/projectCode') {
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

// Every place an application may keep per-user files, on each platform. A
// process started with this environment cannot reach the developer's own.
export const isolatedHome = home => ({
  HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'),
  CODEX_HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: join(home, '.local', 'share'),
  XDG_STATE_HOME: join(home, '.local', 'state'), XDG_CACHE_HOME: join(home, '.cache'),
});

/** Copies the one T3 schema that the packed CLI bundles into a source installation. */
export async function stageContracts(plugin) {
  const { directory } = await prepareContracts();
  // Node does not strip types under node_modules, so link to a copy outside it, as the repository does.
  const copy = join(plugin, 'cache/t3-contracts');
  const link = join(plugin, 'node_modules/@t3tools/contracts');
  await Promise.all([cp(directory, copy, { recursive: true }), mkdir(dirname(link), { recursive: true })]);
  await symlink(copy, link, process.platform === 'win32' ? 'junction' : 'dir');
}

export async function installStandalone(scratch, { withAddon = true } = {}) {
  const resources = withAddon && engineResourceDirectory();
  const root = join(scratch, 'standalone');
  const plugin = join(root, 'plugin/t3');
  const addon = checkoutAddon(root);
  const home = join(scratch, 'standalone-home');
  const cli = join(plugin, 'standalone.ts');
  const modules = join(plugin, 'node_modules');
  // The dashboard command settles its map with the same rules the world draws.
  const village = 'dashboard/src/workspaces/agents/squad/village';
  const mapRules = [...['callLink', 'districts', 'repository', 'scripts'].map(name => `dashboard/scripts/bramblewick-index/${name}.mjs`), village + '/landClaims.ts', village + '/avenue.ts'];
  await Promise.all([mkdir(join(plugin, 'src/lcm'), { recursive: true }), mkdir(modules, { recursive: true }),
    mkdir(dirname(addon), { recursive: true }), mkdir(home)]);
  await Promise.all([
    ...['standalone.ts', 'hook.ts', 'hookCapture.ts', 'application.ts'].map(name => copyFile(join(source, name), join(plugin, name))),
    ...mapRules.map(name => cp(join(source, '../..', name), join(root, name))),
    cp(join(source, 'src/automation'), join(plugin, 'src/automation'), { recursive: true, dereference: true }),
    cp(join(source, 'src/recall'), join(plugin, 'src/recall'), { recursive: true, dereference: true }),
    ...['captureSettled.ts', 'standaloneAutomation.ts', 'standaloneDecisions.ts', 'standaloneHistory.ts', 'historyArchive.ts', 'historyCapture.ts', 'historyExport.ts', 'historyFile.ts', 'historyImport.ts', 'hookMarkers.ts'].map(name =>
      copyFile(join(source, 'src', name), join(plugin, 'src', name))),
    ...['plan.ts', 'read.ts', 'standalone.ts', 'standaloneConversation.ts'].map(name =>
      copyFile(join(source, 'src/lcm', name), join(plugin, 'src/lcm', name))),
    copyFile(join(resources || source, resources ? 'engine.mjs' : 'engine.ts'), join(plugin, 'engine.ts')),
    cp(join(source, 'src/core'), join(plugin, 'src/core'), { recursive: true, dereference: true }),
    stageEffectRuntime(require.resolve('effect/package.json'), join(modules, 'effect')),
    stageContracts(plugin),
    withAddon && (resources
      ? stageFixtureAddon(resources, addon)
      : copyFile(nativeAddon, addon, constants.COPYFILE_FICLONE)),
  ]);
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    ...isolatedHome(home), TMPDIR: tmpdir(),
    NODE_NO_WARNINGS: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  return { cli, env, home, root: await realpath(root) };
}

/**
 * @param {{ cli: string, env: NodeJS.ProcessEnv, root: string, home?: string }} installation
 * @param {string} scratch
 * @param {string} label
 * @param {readonly string[]} args
 * @param {{ input?: string | Uint8Array, status?: number }} options
 */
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

/** The smallest bundle the listener serves. These tests call its API and never draw the world. */
export async function installDashboard({ root }) {
  const directory = join(root, 'plugin/t3/node_modules/@tracedecay/dashboard');
  const files = ['gate.glb.pack', 'index.html', 'standalone.css', 'standalone.js', 'streets.glb.pack', 'workshop.glb.pack'];
  await mkdir(join(directory, 'app-dist'), { recursive: true });
  const digest = createHash('sha256').update('tracedecay-dashboard-bundle-v1\0');
  for (const name of files) {
    const bytes = Buffer.from(name === 'index.html' ? '<body data-history="disabled">' : name);
    const size = Buffer.alloc(8);
    size.writeBigUInt64LE(BigInt(bytes.length));
    digest.update(name + '\0').update(size).update(bytes);
    await writeFile(join(directory, 'app-dist', name), bytes);
  }
  await writeFile(join(directory, 'app-dist/asset-manifest.json'), JSON.stringify({ allFiles: files, gzip: {} }));
  await writeFile(join(directory, 'package.json'), JSON.stringify({ name: '@tracedecay/dashboard', version: '0.0.0',
    tracedecayDashboard: { formatVersion: 1, bundleSha256: digest.digest('hex') } }));
}

/** Start the real dashboard command. It refuses an environment whose default map is outside `scratch`. */
export async function openDashboard(t, { cli, env }, scratch, args, { shell } = {}) {
  assert.ok(defaultMapFile(process.platform, env, env.HOME).startsWith(scratch + sep), 'A test dashboard needs a temporary home');
  const command = [process.execPath, cli, ...args];
  const child = shell ? spawn('/bin/sh', ['-c', shell + '; exec "$@"', 'sh', ...command], { cwd: scratch, env })
    : spawn(command[0], command.slice(1), { cwd: scratch, env });
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const close = async () => { child.kill(); await closed; };
  t.onTestFinished(close);
  const [line] = await Promise.race([once(createInterface({ input: child.stdout }), 'line'),
    closed.then(() => assert.fail('The dashboard did not open: ' + stderr))]);
  const url = new URL(JSON.parse(line).url);
  const request = async (name, input) => {
    const response = await fetch(url.origin + '/api/' + name, { method: 'POST', body: JSON.stringify(input),
      headers: { Origin: url.origin, Authorization: 'Bearer ' + url.hash.slice(1), 'Content-Type': 'application/json' } });
    return { status: response.status, body: await response.json() };
  };
  return { pid: child.pid, request, close, page: () => fetch(url.origin).then(response => response.text()),
    policy: () => fetch(url.origin).then(response => response.headers.get('content-security-policy')),
    notices: () => stderr.split('\n').filter(Boolean).map(row => JSON.parse(row)) };
}
