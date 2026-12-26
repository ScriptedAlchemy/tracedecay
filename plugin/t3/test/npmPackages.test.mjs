import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { npmEnvironment, runNpm, startRegistry } from '../../../scripts/npm-registry-fixture.mjs';
import { loadedModules, moduleRecorder } from './hookModules.mjs';

const run = promisify(execFile);
const packages = process.env.TD_NPM_PACKAGES;
const windows = process.platform === 'win32';
const npmRoot = process.env.TD_NPM_CLI ? dirname(process.env.TD_NPM_CLI)
  : join(dirname(process.execPath), windows ? 'node_modules/npm/bin' : '../lib/node_modules/npm/bin');
const main = '@tracedecay/standalone';
const platform = `${main}-${process.platform}-${process.arch}${{ linux: '-gnu', win32: '-msvc' }[process.platform] ?? ''}`;
const entry = 'plugin/t3/standalone.mjs';
const later = '99.0.0-beta.1';

const json = async file => JSON.parse(await readFile(file, 'utf8'));

// One home and registry per test. The tested tarballs are served unchanged.
async function fixture(t) {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-npm-install-')));
  const registry = await startRegistry();
  t.after(async () => { registry.close(); await rm(scratch, { recursive: true, force: true }); });
  const home = join(scratch, 'home');
  const repository = join(scratch, 'repository');
  await Promise.all([mkdir(home), mkdir(repository)]);
  const env = {
    PATH: [dirname(process.execPath), windows ? process.env.PATH : '/usr/bin:/bin'].join(delimiter),
    SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home,
    TMPDIR: scratch, TEMP: scratch, TMP: scratch, GIT_CONFIG_GLOBAL: windows ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    ...npmEnvironment(registry, home), npm_config_prefix: join(scratch, 'global'),
  };
  const options = { cwd: scratch, env, timeout: 60_000 };
  const npm = (...args) => runNpm([join(npmRoot, 'npm-cli.js'), ...args], options);
  const npx = (...args) => runNpm([join(npmRoot, 'npx-cli.js'), '--yes', ...args], options);
  for (const file of await readdir(packages)) {
    const bytes = await readFile(join(packages, file));
    const { stdout } = await run('tar', ['-xOzf', file, 'package/package.json'], { cwd: resolve(packages) });
    registry.add(JSON.parse(stdout), bytes, ['beta']);
  }
  const git = (...args) => execFileSync('git', args, { cwd: repository, env });
  await writeFile(join(repository, 'lib.rs'), 'pub fn target() {}\npub fn caller() { target(); }\n');
  git('init', '-q', '-b', 'main', '--template=');
  git('add', 'lib.rs');
  git('-c', 'commit.gpgsign=false', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  const query = [repository, '--project-code', JSON.stringify({ operation: 'symbols', filePath: 'lib.rs' })];
  const answers = ({ stdout }) => assert.deepEqual(JSON.parse(stdout).nodes.map(node => node.name), ['target', 'caller']);
  const modules = join(scratch, 'global', windows ? 'node_modules' : 'lib/node_modules');
  // The command npm links. Windows shims need a shell, so run their target.
  const command = (...args) => windows ? run(process.execPath, [join(modules, main, entry), ...args], options)
    : run(join(scratch, 'global/bin/tracedecay'), args, options);
  const downloads = () => registry.requests.filter(line => line.endsWith('.tgz'))
    .map(line => line.replace(/^GET (.*)\/-\/.*$/, '$1')).sort();
  return { scratch, registry, npm, npx, query, answers, command, modules, downloads, options };
}

// Republish both packages under a later version to have something to upgrade to.
async function addLater({ registry, scratch }, tag = 'beta') {
  for (const name of [main, platform]) {
    const { document, tarballs } = registry.packages.get(name);
    const [manifest] = Object.values(document.versions);
    const directory = await mkdtemp(join(scratch, 'later-'));
    await writeFile(join(directory, 'in.tgz'), [...tarballs.values()][0]);
    await run('tar', ['-xzf', 'in.tgz'], { cwd: directory });
    const { dist: _, ...next } = { ...manifest, version: later,
      ...(manifest.optionalDependencies && { optionalDependencies: { ...manifest.optionalDependencies, [platform]: later } }) };
    await writeFile(join(directory, 'package/package.json'), JSON.stringify(next));
    await run('tar', ['-czf', 'out.tgz', 'package'], { cwd: directory });
    registry.add(next, await readFile(join(directory, 'out.tgz')), [tag]);
  }
}

/** Only `runCommand` stays behind. The launcher calls it. */
async function forwardsEverything(launcher, application) {
  const { runCommand: _, ...exported } = await import(pathToFileURL(application));
  assert.deepEqual({ ...await import(pathToFileURL(launcher)) }, exported);
}

// The installed packages are compared below too, but only where they were packed.
test('the launcher forwards everything the application exports', async t => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-npm-launcher-')));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const source = resolve(import.meta.dirname, '..'), installed = join(scratch, 'node_modules', platform);
  for (const root of [scratch, installed]) await mkdir(join(root, dirname(entry)), { recursive: true });
  await writeFile(join(scratch, 'package.json'), JSON.stringify({ name: main, version: later, engines: { node: '>=26' }, optionalDependencies: { [platform]: later } }));
  await writeFile(join(installed, 'package.json'), JSON.stringify({ name: platform, version: later }));
  await copyFile(join(source, 'npm/launcher.mjs'), join(scratch, entry));
  await writeFile(join(installed, entry), `export * from ${JSON.stringify(pathToFileURL(join(source, 'standalone.mjs')).href)};\n`);
  await forwardsEverything(join(scratch, entry), join(source, 'standalone.mjs'));
});

const skip = !packages && 'Supply TD_NPM_PACKAGES with the packed npm packages to test.';
const npmTest = (name, body) => test(name, { skip, timeout: 120_000 }, body);

npmTest('a global install downloads one engine, runs no scripts and answers a real query', async t => {
  const { registry, npm, query, answers, command, modules, downloads, scratch, options } = await fixture(t);
  await npm('install', '--global', `${main}@beta`);
  assert.deepEqual(downloads(), [main, platform]);
  answers(await command(...query));
  const installed = await json(join(modules, main, 'package.json'));
  const engine = createRequire(join(modules, main, 'package.json')).resolve(`${platform}/package.json`);
  assert.equal((await json(engine)).version, installed.version);
  assert.equal(installed.scripts, undefined);
  for (const name of [main, platform])
    assert.equal(Object.values(registry.packages.get(name).document.versions)[0].hasInstallScript, undefined);
  // Every advertised platform is pinned to this exact version.
  const targets = (await json(new URL('../../../.github/release-targets.json', import.meta.url))).include
    .flatMap(target => target.npm).map(name => '@tracedecay/' + name).filter(name => name !== main).sort();
  assert.deepEqual(installed.optionalDependencies, Object.fromEntries(targets.map(name => [name, installed.version])));
  // The SDK and other callers import the same functions from the main package.
  await forwardsEverything(join(modules, main, entry), join(dirname(engine), entry));
  assert.equal((await command('--help')).stdout.includes('tracedecay'), true);
  await assert.rejects(command('--no-such-option'), error => error.code === 2 && /^Usage: /.test(error.stderr));
  // Without a history file a hook loads the launcher and the engine package's
  // hook bundle, nothing else. The launcher resolves the engine's manifest to check its version.
  const moduleLog = join(scratch, 'hook-modules.json');
  const hook = run(process.execPath, ['--import', moduleRecorder, join(modules, main, entry), query[0], '--hook', 'codex'],
    { ...options, env: { ...options.env, TD_MODULE_LOG: moduleLog } });
  hook.child.stdin.end('{}');
  await assert.rejects(hook, error => error.code === 1 && JSON.parse(error.stderr).state === 'denied');
  assert.deepEqual(loadedModules(moduleLog, modules),
    [join(main, entry), relative(modules, engine), relative(modules, join(dirname(engine), 'plugin/t3/hook.mjs'))]
      .map(path => path.replaceAll('\\', '/')).sort());
});

npmTest('npx runs the package, and the warm cache runs it again offline', async t => {
  const { scratch, registry, npm, npx, query, answers } = await fixture(t);
  answers(await npx(`${main}@beta`, ...query));
  registry.close();
  answers(await npx('--offline', `${main}@beta`, ...query));
  const project = join(scratch, 'project');
  await npm('install', '--offline', '--prefix', project, `${main}@beta`);
  answers(await run(process.execPath, [join(project, 'node_modules', main, entry), ...query], { cwd: scratch }));
});

npmTest('a missing, foreign or mismatched engine names the problem and the fix', async t => {
  const { scratch, npm, command, modules, options } = await fixture(t);
  const refuses = (pattern, start = command) => assert.rejects(start('--help'), error => {
    assert.match(error.stderr, pattern);
    assert.equal(error.stderr.trim().split('\n').length, 1);
    return error.code === 1;
  });
  // npm ignores --omit for a global install, so only a project can lack the engine.
  const project = join(scratch, 'project');
  const local = (...args) => run(process.execPath, [join(project, 'node_modules', main, entry), ...args], options);
  await npm('install', '--prefix', project, '--omit=optional', `${main}@beta`);
  await refuses(new RegExp(`${platform}@.* is not installed.*--include=optional`), local);
  await npm('install', '--prefix', project, '--include=optional', `${main}@beta`);
  await local('--help');
  await npm('install', '--global', `${main}@beta`);

  const probe = join(scratch, 'pretend.mjs');
  const pretend = async (change, pattern) => {
    await writeFile(probe, `${change}\nprocess.argv[1] = ${JSON.stringify(join(modules, main, entry))};\n`);
    await refuses(pattern, (...args) => run(process.execPath, ['--import', new URL('file:' + probe).href,
      join(modules, main, entry), ...args], options));
  };
  await pretend("Object.defineProperty(process, 'platform', { value: 'freebsd' });",
    /no build for freebsd-.*supports darwin-arm64, linux-arm64-gnu, linux-x64-gnu, win32-x64-msvc/);
  await pretend("Object.defineProperty(process, 'platform', { value: 'linux' });"
    + "Object.defineProperty(process, 'arch', { value: 'x64' });"
    + "process.report.getReport = () => ({ header: {} });", /no build for linux-x64 without glibc/);
  await pretend("Object.defineProperty(process, 'versions', { value: { ...process.versions, node: '24.1.0' } });",
    /needs Node.js 26 or newer/);

  const engine = createRequire(join(modules, main, 'package.json')).resolve(`${platform}/package.json`);
  await writeFile(engine, JSON.stringify({ ...await json(engine), version: '0.0.1' }));
  await refuses(/but its engine package .* is 0\.0\.1\. Reinstall with: npm install --global/);
});

npmTest('npm refuses an engine package made for another platform', async t => {
  const { registry, npm } = await fixture(t);
  const [manifest] = Object.values(registry.packages.get(platform).document.versions);
  manifest.os = [process.platform === 'win32' ? 'linux' : 'win32'];
  await assert.rejects(npm('install', '--global', `${platform}@beta`), /EBADPLATFORM/);
});

npmTest('beta and latest stay separate, and an upgrade moves both packages together', async t => {
  const context = await fixture(t);
  const { registry, npm, query, answers, command, modules } = context;
  const { version } = Object.values(registry.packages.get(main).document.versions)[0];
  const versions = async () => [(await json(join(modules, main, 'package.json'))).version,
    (await json(createRequire(join(modules, main, 'package.json')).resolve(`${platform}/package.json`))).version];
  await npm('install', '--global', main);
  assert.deepEqual(await versions(), [version, version]);
  await addLater(context);
  await npm('install', '--global', main);
  assert.deepEqual(await versions(), [version, version]);
  await npm('install', '--global', `${main}@beta`);
  assert.deepEqual(await versions(), [later, later]);
  answers(await command(...query));
  await npm('uninstall', '--global', main);
  await assert.rejects(readdir(join(modules, main)), { code: 'ENOENT' });
});

npmTest('npm refuses to replace a command that install.sh linked', async t => {
  if (windows) return t.diagnostic('install.sh does not support Windows.');
  const { scratch, npm } = await fixture(t);
  const link = join(scratch, 'global/bin/tracedecay');
  await mkdir(dirname(link), { recursive: true });
  await writeFile(link, 'install.sh copy');
  await assert.rejects(npm('install', '--global', `${main}@beta`), /EEXIST/);
  assert.equal(await readFile(link, 'utf8'), 'install.sh copy');
});

npmTest('the platform package holds exactly the tested application files', async t => {
  const { scratch, registry } = await fixture(t);
  const tarball = process.env.TD_STANDALONE_TARBALL;
  assert.ok(tarball, 'Set TD_STANDALONE_TARBALL to the package the npm packages were made from.');
  const unpack = async (name, bytes) => {
    const directory = join(scratch, name);
    await mkdir(directory);
    await writeFile(join(directory, 'in.tgz'), bytes);
    await run('tar', ['-xzf', 'in.tgz'], { cwd: directory });
    return join(directory, 'package');
  };
  const [bytes] = registry.packages.get(platform).tarballs.values();
  const [application, published] = [await unpack('application', await readFile(tarball)), await unpack('published', bytes)];
  const list = async root => (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter(file => file.isFile()).map(file => join(file.parentPath, file.name).slice(root.length + 1)).sort();
  assert.deepEqual(await list(published), await list(application));
  for (const file of await list(application))
    if (file !== 'package.json')
      assert.ok((await readFile(join(application, file))).equals(await readFile(join(published, file))), file);
  const before = await json(join(application, 'package.json'));
  const after = await json(join(published, 'package.json'));
  for (const field of ['version', 'os', 'cpu', 'libc', 'engines', 'dependencies', 'tracedecayStandalone', 'license'])
    assert.deepEqual(after[field], before[field], field);
  // Only the main package may provide the command.
  assert.equal(after.bin, undefined);
  assert.equal(after.repository.url, 'git+https://github.com/ScriptedAlchemy/tracedecay.git');
});
