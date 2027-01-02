import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, normalize, resolve } from 'node:path';
import { afterAll, beforeAll, test } from '@rstest/core';
import { promisify } from 'node:util';
import { canonicalArtifactJson } from '@t3tools/plugin-api/artifacts';
import { companionName, distributionTarget, installDistribution, pinnedVariants, stagingPrefix, targetKey }
  from '../../distribution.ts';
import { checkDistribution, isolationCheck, qualifyDistribution } from '../../qualification.ts';

// Local rehearsal of the packaged canary in .github/tools/remote-canary/pack.sh:
// the same npm archive layout, offline npm install and pinned install, then the
// cases the workflow does not cover. Supply an archive from a run, or a
// single-target distribution to pack the same way:
//   T3_ROOT=... TD_CANDIDATE_DISTRIBUTION=... TD_CANDIDATE_SHA256=... [TD_CANARY_ARCHIVE=...tgz]
//   [TD_PREVIOUS_DISTRIBUTION=... TD_PREVIOUS_SHA256=...] node_modules/.bin/rstest run --root plugin/t3 --include test/release/canary.test.ts
const t3 = process.env.T3_ROOT;
const candidate = { directory: process.env.TD_CANDIDATE_DISTRIBUTION, pin: process.env.TD_CANDIDATE_SHA256,
  archive: process.env.TD_CANARY_ARCHIVE };
const previous = { directory: process.env.TD_PREVIOUS_DISTRIBUTION, pin: process.env.TD_PREVIOUS_SHA256 };
const ready = Boolean(t3 && candidate.pin && (candidate.archive || candidate.directory));
const run = promisify(execFile);
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const distributionScript = new URL('../../distribution.ts', import.meta.url).pathname;
const qualificationScript = new URL('../../qualification.ts', import.meta.url).pathname;
const npmCli = process.env.TD_NPM_CLI ?? join(dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js');
const restrictedPath = '/usr/bin:/bin';

type Variant = Awaited<ReturnType<typeof pinnedVariants>>[number];
type Target = { platform: NodeJS.Platform; architecture: NodeJS.Architecture; libc?: string };
type Inventory = { files: { path: string; sha256: string }[]; targets: { resources: string } };
let root: string;
let candidateArchive: string;
let candidateInstall: string | undefined;
let candidateVariant: Variant | undefined;
let candidateStore: string;

function stderr(error: unknown): string {
  assert.ok(error instanceof Error && 'stderr' in error && typeof error.stderr === 'string');
  return error.stderr;
}

// No inherited PATH, Node, npm configuration or home. Every tool runs by explicit path.
async function restricted(name: string) {
  const home = await mkdtemp(join(root, `home-${name}-`));
  return { PATH: restrictedPath, HOME: home, TMPDIR: home, npm_config_cache: join(home, 'npm-cache'),
    npm_config_userconfig: join(home, 'npmrc'), npm_config_update_notifier: 'false',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
}

const node = async (name: string, args: string[]) => run(process.execPath, args, { env: await restricted(name), timeout: 180000,
  maxBuffer: 16 * 1024 * 1024 });

type WebReply = { platform: string; arch: string; replies: [string, number, string, string][] };

async function fetchWebFiles(port: number, paths: string[]): Promise<WebReply> {
  const host = process.env.TD_CANARY_WEB_CLIENT_SSH;
  // Only the loopback port is forwarded. The client gets no filesystem access to the installation.
  const request = host
    ? run('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes',
      '-R', `127.0.0.1:${port}:127.0.0.1:${port}`, '--', host, 'node', '-'], { timeout: 180_000 })
    : run(process.execPath, ['-'], { env: await restricted('web-client'), timeout: 180_000 });
  request.child.stdin!.end(`
    const { createHash } = require('node:crypto');
    const paths = ${JSON.stringify(paths)};
    Promise.all(paths.map(async path => {
      const response = await fetch('http://127.0.0.1:${port}' + path, { redirect: 'error' });
      const bytes = Buffer.from(await response.arrayBuffer());
      return [path, response.status, createHash('sha256').update(bytes).digest('hex'), bytes.subarray(0, 4).toString('hex')];
    })).then(replies => console.log(JSON.stringify({ platform: process.platform, arch: process.arch, replies })));
  `);
  const client: WebReply = JSON.parse((await request).stdout);
  if (host) assert.notEqual(client.platform, process.platform, 'Choose a client on a different operating system.');
  return client;
}

// Same layout, package name and npm platform fields as pack.sh.
async function pack(source: string, pin: string, name: string, declared?: Target) {
  const [variant, ...rest] = await pinnedVariants({ directory: source, pin });
  assert.equal(rest.length, 0, 'The canary carries one target.');
  assert.ok(variant);
  const { platform, architecture, libc } = declared ?? variant;
  const stage = join(root, `pack-${name}`);
  await mkdir(join(stage, 'package/store'), { recursive: true });
  await writeFile(join(stage, 'package/package.json'), JSON.stringify({
    name: `@tracedecay/t3-${targetKey(variant)}`, version: `0.0.0-local.${variant.release.releaseId}`, os: [platform],
    cpu: [architecture], ...(libc && { libc: [libc] }), license: 'MIT',
  }));
  await cp(join(source, companionName), join(stage, 'package/store', companionName));
  await cp(join(source, 'plugin-artifacts'), join(stage, 'package/store/plugin-artifacts'), { recursive: true });
  const archive = join(root, `${name}.tgz`);
  await run('/usr/bin/tar', ['-czf', archive, '-C', stage, 'package'], { env: { COPYFILE_DISABLE: '1' } });
  await rm(stage, { recursive: true });
  return archive;
}

async function npmInstall(name: string, archive: string) {
  const prefix = join(root, `consumer-${name}`);
  await node(`npm-${name}`, [npmCli, 'install', '--prefix', prefix, '--offline', '--ignore-scripts', '--no-audit',
    '--no-fund', archive]);
  const [installed] = Object.keys(JSON.parse(await readFile(join(prefix, 'package.json'), 'utf8')).dependencies);
  assert.ok(installed);
  assert.match(installed, /^@tracedecay\/t3-/);
  return join(prefix, 'node_modules', installed, 'store');
}

async function pinnedInstall(name: string, store: string, pin: string) {
  const output = join(root, `verified-${name}`);
  const started = performance.now();
  assert.ok(t3);
  const { stdout } = await node(`install-${name}`, [distributionScript, 'install', t3, output, pin, store]);
  return { output, result: JSON.parse(stdout), ms: Math.round(performance.now() - started) };
}

async function smoke(name: string, directory: string, pin: string) {
  const { stdout } = await node(`smoke-${name}`, [qualificationScript, 'smoke', directory, pin]);
  const receipt: Awaited<ReturnType<typeof qualifyDistribution>> = JSON.parse(stdout);
  assert.equal(receipt.result, 'pass');
  assert.ok(receipt.checks.includes(isolationCheck));
  assert.equal(receipt.isolation.projects, 2);
  assert.deepEqual(receipt.environment, { path: restrictedPath, systemNode: false });
  return receipt;
}

// Paths, kinds, modes and bytes. Leases are runtime bookkeeping, not release state.
async function tree(directory: string) {
  const entries: string[] = [];
  const walk = async (relative: string) => {
    for (const name of (await readdir(join(directory, relative))).sort()) {
      const path = relative ? `${relative}/${name}` : name;
      const stat = await lstat(join(directory, path));
      if (stat.isDirectory()) {
        entries.push(`${path}/ ${stat.mode.toString(8)}`);
        await walk(path);
      } else entries.push(`${path} ${stat.mode.toString(8)} ${sha256(await readFile(join(directory, path)))}`);
    }
  };
  await walk('');
  return entries;
}

const absent = async (path: string) => assert.equal(await lstat(path).catch(error => error.code), 'ENOENT', `${path} exists`);
const noStaging = async () => assert.deepEqual((await readdir(root)).filter(name => name.startsWith('.tracedecay-package-')), []);

beforeAll(async () => {
  if (!ready) return;
  root = await mkdtemp(join(tmpdir(), 'tracedecay-canary-'));
  assert.ok(candidate.pin);
  if (candidate.archive) candidateArchive = resolve(candidate.archive);
  else {
    assert.ok(candidate.directory);
    candidateArchive = await pack(resolve(candidate.directory), candidate.pin, 'candidate');
  }
});

afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

test.skipIf(!ready)('the canary installs offline on a clean consumer with no Node on PATH and answers native queries',
  { timeout: 300000 }, async () => {
    assert.ok(candidate.pin);
    const nodeOnPath = await run('/bin/sh', ['-c', 'command -v node npm npx || true'], { env: { PATH: restrictedPath } });
    assert.equal(nodeOnPath.stdout.trim(), '', 'The restricted PATH must not provide Node or npm.');
    const store = candidateStore = await npmInstall('candidate', candidateArchive);
    assert.equal(sha256(await readFile(join(store, companionName))), candidate.pin);
    const installed = await pinnedInstall('candidate', store, candidate.pin);
    candidateInstall = installed.output;
    assert.equal(installed.result.sha256, candidate.pin);
    assert.deepEqual((await readdir(candidateInstall)).sort(), [companionName, 'plugin-artifacts', 'public']);
    assert.deepEqual(await readFile(join(candidateInstall, 'plugin-artifacts/lock.json')),
      await readFile(join(store, 'plugin-artifacts/lock.json')));
    [candidateVariant] = await pinnedVariants({ directory: candidateInstall, pin: candidate.pin });
    assert.ok(candidateVariant);
    const receipt = await smoke('candidate', candidateInstall, candidate.pin);
    assert.equal(receipt.releaseId, candidateVariant.release.releaseId);
    assert.deepEqual(await checkDistribution(candidateInstall, candidate.pin, [receipt], 'node'),
      [{ target: targetKey(candidateVariant), runtimes: ['node'] }]);
    const archiveBytes = (await lstat(candidateArchive)).size;
    console.log(`target ${receipt.target}; archive ${archiveBytes} bytes; pinned install ${installed.ms} ms; `
      + `first symbols ${receipt.query.firstReplyMs} ms; concurrent peer ${receipt.isolation.peer.firstReplyMs} ms`);
    await noStaging();
  });

test.skipIf(!ready)('two projects share one verified install without changing it', { timeout: 300000 }, async () => {
  assert.ok(candidateInstall, 'Run the clean install first.');
  const directory = candidateInstall, { pin } = candidate;
  assert.ok(pin);
  const before = await tree(directory);
  const receipts = await Promise.all([1, 2].map(() => qualifyDistribution(directory, pin)));
  for (const receipt of receipts) {
    assert.equal(receipt.result, 'pass');
    assert.notEqual(receipt.query.sourceDigest, receipt.isolation.peer.sourceDigest);
  }
  assert.deepEqual(await tree(candidateInstall), before);
});

test.skipIf(!ready)('a consumer on another OS cannot install the server package and receives only web assets',
  { timeout: 300000 }, async () => {
    assert.ok(candidateInstall, 'Run the clean install first.');
    assert.ok(t3 && candidate.pin && candidateVariant);
    const foreign = (candidateVariant.platform === 'darwin'
      ? { platform: 'linux', architecture: 'x64', libc: 'glibc' as const, napi: 10 }
      : { platform: 'darwin', architecture: 'arm64', napi: 10 }) satisfies Target & { napi: number };
    // npm compares the package's os and cpu with the real machine, and --os/--cpu
    // do not apply to a direct install. Mirror the case: the same store declared
    // for the other OS must be refused here, as this one is refused there.
    const mirrored = await pack(candidateInstall, candidate.pin, 'mirrored', foreign);
    await assert.rejects(npmInstall('foreign', mirrored), error => /EBADPLATFORM/.test(stderr(error)) || assert.fail(stderr(error)));
    await absent(join(root, 'consumer-foreign/node_modules/@tracedecay'));
    const output = join(root, 'verified-foreign');
    await assert.rejects(installDistribution(t3, output, { directory: candidateInstall, pin: candidate.pin }, foreign),
      new RegExp(`No companion variant supports ${[foreign.platform, foreign.architecture, foreign.libc].filter(Boolean).join('/')} with Node-API ${foreign.napi}`));
    await absent(output);
    await noStaging();

    // The execution host serves its installed public tree. A browser or paired
    // phone on any OS loads the JavaScript remote from it and nothing else.
    const publicRoot = join(candidateInstall, 'public');
    const inventory: Inventory = JSON.parse(await readFile(join(candidateInstall, 'plugin-artifacts/installed',
      candidateVariant.inventorySha256, 'inventory.json'), 'utf8'));
    const webFiles = inventory.files.filter(file => file.path.startsWith('web/'));
    const base = `/federation/installed/${candidateVariant.inventorySha256}/`;
    assert.deepEqual((await tree(publicRoot)).filter(line => !line.includes('/ ')).map(line => line.split(' ')[0]).sort(),
      webFiles.map(file => base.slice(1) + file.path).sort());
    const server = createServer(async (request, response) => {
      const path = normalize(join(publicRoot, decodeURIComponent(new URL(request.url ?? '/', 'http://x').pathname)));
      const bytes = path.startsWith(publicRoot + '/') ? await readFile(path).catch(() => undefined) : undefined;
      response.writeHead(bytes ? 200 : 404).end(bytes);
    });
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const selection = JSON.parse(await readFile(join(candidateInstall, 'plugin-artifacts/selection.json'), 'utf8'));
      const entry = JSON.parse(selection.environment.T3CODE_FEATURE_PLUGINS).plugins[0].release.artifacts.web.entry;
      assert.equal(entry, `${base}web/mf-manifest.json`);
      const resourceDirectory = inventory.targets.resources;
      const serverOnly = ['node/mf-manifest.json', 'node/remoteEntry.js', `${resourceDirectory}/engine.mjs`,
        `${resourceDirectory}/engine.node.gz`, `${resourceDirectory}/engine.node`, `../../../${companionName}`,
        '../../../plugin-artifacts/lock.json'].map(path => base + path);
      const paths = [...webFiles.map(file => base + file.path), ...serverOnly];
      const { platform, arch, replies } = await fetchWebFiles(address.port, paths);
      const fetched = new Map(replies.map(([path, status, digest, magic]) => [path, { status, digest, magic }]));
      for (const file of webFiles) {
        const reply = fetched.get(base + file.path);
        assert.ok(reply, file.path);
        assert.equal(reply.status, 200, file.path);
        assert.equal(reply.digest, file.sha256, file.path);
        assert.ok(!['cffaedfe', '7f454c46'].includes(reply.magic), `${file.path} is a native library`);
        const artwork = /^web\/static\/image\/(optics|silk)\.[a-f0-9]+\.webp$/.exec(file.path);
        if (artwork) {
          const source = artwork[1] === 'optics' ? 'viz/scene/optics.webp' : 'workspaces/loom/art/silk.webp';
          assert.equal(reply.digest, sha256(await readFile(resolve(import.meta.dirname, '../../../../dashboard/src', source))), file.path);
          continue;
        }
        const model = /^web\/static\/assets\/([a-z0-9-]+)\.glb\.[a-f0-9]+\.gz$/.exec(file.path);
        if (model) {
          const source = resolve(import.meta.dirname, '../../../../dashboard/src/workspaces/agents/squad/village/interiors',
            model[1] + '.glb.gz');
          assert.equal(reply.digest, sha256(await readFile(source)), file.path);
        } else {
          assert.match(file.path, /\.(js|css|json|txt)$|\/(LICENSE|NOTICE|LICENSE-APACHE-2\.0)$/);
        }
      }
      for (const path of serverOnly) assert.equal(fetched.get(path)?.status, 404, path);
      console.log(`web client ${platform}-${arch} verified ${webFiles.length} files and ${serverOnly.length} refusals on ${targetKey(candidateVariant)}`);
      const manifest = JSON.parse(await readFile(join(publicRoot, entry), 'utf8'));
      assert.ok(webFiles.some(file => file.path === `web/${manifest.metaData.remoteEntry.name}`));
    } finally {
      await new Promise(done => server.close(done));
    }
  });

// pack.sh always supplies the earlier release. A local run of one archive can leave it out.
if (previous.directory || previous.pin) {
  test.skipIf(!ready)('a failed or interrupted upgrade keeps the previous release working, then upgrade and rollback succeed',
    { timeout: 600000 }, async () => {
      assert.ok(t3 && candidate.pin && candidateVariant);
      const pin = candidate.pin;
      const variant = candidateVariant;
      assert.ok(previous.directory && previous.pin, 'Provide both the previous distribution and its SHA-256.');
      assert.ok(candidateInstall, 'Run the clean install first.');
      const previousArchive = await pack(resolve(previous.directory), previous.pin, 'previous');
      const previousStore = await npmInstall('previous', previousArchive);
      const { output: active } = await pinnedInstall('previous', previousStore, previous.pin);
      const original = await smoke('previous', active, previous.pin);
      assert.notEqual(original.releaseId, candidateVariant.release.releaseId, 'Use a different previous release.');
      assert.equal(original.target, targetKey(candidateVariant));
      const activeTree = await tree(active);

      // A truncated archive never reaches the store.
      const truncated = join(root, 'truncated.tgz');
      const archiveBytes = await readFile(candidateArchive);
      await writeFile(truncated, archiveBytes.subarray(0, archiveBytes.length >> 1));
      await assert.rejects(npmInstall('truncated', truncated));
      await absent(join(root, 'consumer-truncated/node_modules/@tracedecay'));

      // Damaged, re-pinned or mixed stores publish nothing.
      const damaged = async (name: string, edit: (store: string) => Promise<void>, pattern: RegExp) => {
        const store = join(root, `store-${name}`);
        await cp(candidateStore, store, { recursive: true });
        await edit(store);
        await assert.rejects(pinnedInstall(name, store, pin), error => pattern.test(stderr(error)) || assert.fail(stderr(error)));
        await absent(join(root, `verified-${name}`));
        await noStaging();
      };
      const inventory: Inventory = JSON.parse(await readFile(join(candidateStore, 'plugin-artifacts/installed',
        candidateVariant.inventorySha256, 'inventory.json'), 'utf8'));
      const resourceFile = (store: string, name: string) => join(store, 'plugin-artifacts/installed', variant.inventorySha256,
        'files', inventory.targets.resources, name);
      const flip = async (file: string) => {
        const bytes = await readFile(file);
        const offset = bytes.length >> 1;
        const initial = bytes[offset];
        assert.ok(initial !== undefined);
        bytes[offset] = initial ^ 1;
        await chmod(file, 0o600);
        await writeFile(file, bytes);
      };
      await damaged('addon', store => flip(resourceFile(store, 'engine.node.gz')), /differ|integrity|SHA-256|digest/i);
      await damaged('helper', store => flip(resourceFile(store, 'engine.mjs')), /differ|integrity|SHA-256|digest/i);
      await damaged('companion', async store => {
        const file = join(store, companionName);
        const value = JSON.parse(await readFile(file, 'utf8'));
        value.variants[0].minNapi += 1;
        await chmod(file, 0o600);
        await writeFile(file, canonicalArtifactJson(value));
      }, /SHA-256 differs from the trusted pin/);
      await damaged('mixed', async store => {
        await rm(join(store, 'plugin-artifacts'), { recursive: true, force: true });
        await cp(join(previousStore, 'plugin-artifacts'), join(store, 'plugin-artifacts'), { recursive: true });
      }, /ENOENT|differ|inventory/i);

      // Kill the installer while it stages the candidate.
      const output = join(root, 'verified-next');
      const child = spawn(process.execPath, [distributionScript, 'install', t3, output, candidate.pin, candidateStore],
        { env: await restricted('interrupt'), stdio: 'ignore' });
      const exited = new Promise(done => child.once('close', (code, signal) => done(signal)));
      const prefix = stagingPrefix(child.pid);
      let staged;
      for (let attempt = 0; attempt < 2000 && !staged; attempt++) {
        const name = (await readdir(root)).find(entry => entry.startsWith(prefix));
        if (name && (await readdir(join(root, name)).catch(() => [])).length) staged = name;
        else await new Promise(done => setTimeout(done, 5));
      }
      child.kill('SIGKILL');
      const signal = await exited;
      await absent(output);
      if (signal === 'SIGKILL') assert.ok(staged, 'The installer staged before it was killed.');
      console.log(`interrupted installer: ${signal ?? 'exited first'}; staging ${staged ?? 'not observed'}`);
      assert.deepEqual(await tree(active), activeTree);
      assert.equal((await smoke('previous-after-failures', active, previous.pin)).inventorySha256, original.inventorySha256);

      // The retry reclaims the killed run's staging and upgrades.
      const next = await pinnedInstall('next', candidateStore, candidate.pin);
      await noStaging();
      const upgraded = await smoke('next', next.output, candidate.pin);
      assert.equal(upgraded.releaseId, candidateVariant.release.releaseId);

      // Rolling back reinstalls the previous archive. It matches the original bytes.
      const rolledBack = await pinnedInstall('rollback', previousStore, previous.pin);
      const restored = await smoke('rollback', rolledBack.output, previous.pin);
      for (const key of ['releaseId', 'inventorySha256', 'descriptorSha256', 'resources'] as const)
        assert.deepEqual(restored[key], original[key], key);
      const installedTree = async (directory: string) => (await tree(join(directory, 'plugin-artifacts/installed')));
      assert.deepEqual(await installedTree(rolledBack.output), await installedTree(active));
      assert.deepEqual(await tree(active), activeTree);
      console.log(`${original.releaseId} -> ${upgraded.releaseId} -> ${restored.releaseId}; `
        + `upgrade install ${next.ms} ms; rollback install ${rolledBack.ms} ms`);
    });
}

test('a JS-only build cannot become a native canary', async t => {
  const dist = await mkdtemp(join(tmpdir(), 'tracedecay-js-only-'));
  t.onTestFinished(() => rm(dist, { recursive: true, force: true }));
  await writeFile(join(dist, 'resources.json'), '[]');
  await assert.rejects(distributionTarget(dist), /--engine/);
});
