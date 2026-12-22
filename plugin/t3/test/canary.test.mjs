import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, normalize, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import { canonicalArtifactJson } from '@t3tools/plugin-api/artifacts';
import { companionName, distributionTarget, installDistribution, pinnedVariants, stagingPrefix, targetKey }
  from '../distribution.mjs';
import { checkDistribution, isolationCheck, qualifyDistribution } from '../qualification.mjs';

// Local rehearsal of the packaged canary in .github/tools/remote-canary/pack.sh:
// the same npm archive layout, offline npm install and pinned install, then the
// cases the workflow does not cover. Supply an archive from a run, or a
// single-target distribution to pack the same way:
//   T3_ROOT=... TD_CANDIDATE_DISTRIBUTION=... TD_CANDIDATE_SHA256=... [TD_CANARY_ARCHIVE=...tgz]
//   [TD_PREVIOUS_DISTRIBUTION=... TD_PREVIOUS_SHA256=...] node --test plugin/t3/test/canary.test.mjs
const t3 = process.env.T3_ROOT;
const candidate = { directory: process.env.TD_CANDIDATE_DISTRIBUTION, pin: process.env.TD_CANDIDATE_SHA256,
  archive: process.env.TD_CANARY_ARCHIVE };
const previous = { directory: process.env.TD_PREVIOUS_DISTRIBUTION, pin: process.env.TD_PREVIOUS_SHA256 };
const ready = Boolean(t3 && candidate.pin && (candidate.archive || candidate.directory));
const run = promisify(execFile);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const distributionScript = new URL('../distribution.mjs', import.meta.url).pathname;
const qualificationScript = new URL('../qualification.mjs', import.meta.url).pathname;
const npmCli = process.env.TD_NPM_CLI ?? join(dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js');
const restrictedPath = '/usr/bin:/bin';

let root;
let candidateArchive;
let candidateInstall;
let candidateVariant;
let candidateStore;

// No inherited PATH, Node, npm configuration or home. Every tool runs by explicit path.
async function restricted(name) {
  const home = await mkdtemp(join(root, `home-${name}-`));
  return { PATH: restrictedPath, HOME: home, TMPDIR: home, npm_config_cache: join(home, 'npm-cache'),
    npm_config_userconfig: join(home, 'npmrc'), npm_config_update_notifier: 'false',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
}

const node = async (name, args) => run(process.execPath, args, { env: await restricted(name), timeout: 180000,
  maxBuffer: 16 * 1024 * 1024 });

// Same layout, package name and npm platform fields as pack.sh.
async function pack(source, pin, name, declared) {
  const [variant, ...rest] = await pinnedVariants({ directory: source, pin });
  assert.equal(rest.length, 0, 'The canary carries one target.');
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

async function npmInstall(name, archive) {
  const prefix = join(root, `consumer-${name}`);
  await node(`npm-${name}`, [npmCli, 'install', '--prefix', prefix, '--offline', '--ignore-scripts', '--no-audit',
    '--no-fund', archive]);
  const [installed] = Object.keys(JSON.parse(await readFile(join(prefix, 'package.json'))).dependencies);
  assert.match(installed, /^@tracedecay\/t3-/);
  return join(prefix, 'node_modules', installed, 'store');
}

async function pinnedInstall(name, store, pin) {
  const output = join(root, `verified-${name}`);
  const started = performance.now();
  const { stdout } = await node(`install-${name}`, [distributionScript, 'install', t3, output, pin, store]);
  return { output, result: JSON.parse(stdout), ms: Math.round(performance.now() - started) };
}

async function smoke(name, directory, pin) {
  const { stdout } = await node(`smoke-${name}`, [qualificationScript, 'smoke', directory, pin]);
  const receipt = JSON.parse(stdout);
  assert.equal(receipt.result, 'pass');
  assert.ok(receipt.checks.includes(isolationCheck));
  assert.equal(receipt.isolation.projects, 2);
  assert.deepEqual(receipt.environment, { path: restrictedPath, systemNode: false });
  return receipt;
}

// Paths, kinds, modes and bytes. Leases are runtime bookkeeping, not release state.
async function tree(directory) {
  const entries = [];
  const walk = async relative => {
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

const absent = async path => assert.equal(await lstat(path).catch(error => error.code), 'ENOENT', `${path} exists`);
const noStaging = async () => assert.deepEqual((await readdir(root)).filter(name => name.startsWith('.tracedecay-package-')), []);

before(async () => {
  if (!ready) return;
  root = await mkdtemp(join(tmpdir(), 'tracedecay-canary-'));
  candidateArchive = candidate.archive ? resolve(candidate.archive) : await pack(resolve(candidate.directory), candidate.pin, 'candidate');
});

after(() => root && rm(root, { recursive: true, force: true }));

test('the canary installs offline on a clean consumer with no Node on PATH and answers native queries',
  { skip: !ready, timeout: 300000 }, async t => {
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
    const receipt = await smoke('candidate', candidateInstall, candidate.pin);
    assert.equal(receipt.releaseId, candidateVariant.release.releaseId);
    assert.deepEqual(await checkDistribution(candidateInstall, candidate.pin, [receipt], 'node'),
      [{ target: targetKey(candidateVariant), runtimes: ['node'] }]);
    const archiveBytes = (await lstat(candidateArchive)).size;
    t.diagnostic(`target ${receipt.target}; archive ${archiveBytes} bytes; pinned install ${installed.ms} ms; `
      + `first symbols ${receipt.query.ms} ms; concurrent peer ${receipt.isolation.peer.ms} ms`);
    await noStaging();
  });

test('two projects share one verified install without changing it', { skip: !ready, timeout: 300000 }, async () => {
  assert.ok(candidateInstall, 'Run the clean install first.');
  const before = await tree(candidateInstall);
  const receipts = await Promise.all([1, 2].map(() => qualifyDistribution(candidateInstall, candidate.pin)));
  for (const receipt of receipts) {
    assert.equal(receipt.result, 'pass');
    assert.notEqual(receipt.query.sourceDigest, receipt.isolation.peer.sourceDigest);
  }
  assert.deepEqual(await tree(candidateInstall), before);
});

test('a consumer on another OS cannot install the server package and receives only web assets',
  { skip: !ready, timeout: 300000 }, async () => {
    assert.ok(candidateInstall, 'Run the clean install first.');
    const foreign = candidateVariant.platform === 'darwin'
      ? { platform: 'linux', architecture: 'x64', libc: 'glibc', napi: 10 }
      : { platform: 'darwin', architecture: 'arm64', napi: 10 };
    // npm compares the package's os and cpu with the real machine, and --os/--cpu
    // do not apply to a direct install. Mirror the case: the same store declared
    // for the other OS must be refused here, as this one is refused there.
    const mirrored = await pack(candidateInstall, candidate.pin, 'mirrored', foreign);
    await assert.rejects(npmInstall('foreign', mirrored), error => /EBADPLATFORM/.test(error.stderr) || assert.fail(error.stderr));
    await absent(join(root, 'consumer-foreign/node_modules/@tracedecay'));
    const output = join(root, 'verified-foreign');
    await assert.rejects(installDistribution(t3, output, { directory: candidateInstall, pin: candidate.pin }, foreign),
      new RegExp(`compatible artifact for ${targetKey(foreign)}.*provides ${targetKey(candidateVariant)} \\(.*TraceDecay does not support this host`));
    await absent(output);
    await noStaging();

    // The execution host serves its installed public tree. A browser or paired
    // phone on any OS loads the JavaScript remote from it and nothing else.
    const publicRoot = join(candidateInstall, 'public');
    const inventory = JSON.parse(await readFile(join(candidateInstall, 'plugin-artifacts/installed',
      candidateVariant.inventorySha256, 'inventory.json')));
    const webFiles = inventory.files.filter(file => file.path.startsWith('web/'));
    const base = `/federation/installed/${candidateVariant.inventorySha256}/`;
    assert.deepEqual((await tree(publicRoot)).filter(line => !line.includes('/ ')).map(line => line.split(' ')[0]).sort(),
      webFiles.map(file => `federation/installed/${candidateVariant.inventorySha256}/${file.path}`).sort());
    const server = createServer(async (request, response) => {
      const path = normalize(join(publicRoot, decodeURIComponent(new URL(request.url, 'http://x').pathname)));
      const bytes = path.startsWith(publicRoot + '/') ? await readFile(path).catch(() => undefined) : undefined;
      response.writeHead(bytes ? 200 : 404).end(bytes);
    });
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    try {
      const origin = `http://127.0.0.1:${server.address().port}`;
      const selection = JSON.parse(await readFile(join(candidateInstall, 'plugin-artifacts/selection.json')));
      const entry = JSON.parse(selection.environment.T3CODE_FEATURE_PLUGINS).plugins[0].release.artifacts.web.entry;
      assert.equal(entry, `${base}web/mf-manifest.json`);
      const resourceDirectory = inventory.targets.resources;
      const serverOnly = ['node/mf-manifest.json', 'node/remoteEntry.js', `${resourceDirectory}/engine.mjs`,
        `${resourceDirectory}/engine.node.gz`, `${resourceDirectory}/engine.node`, `../../../${companionName}`,
        '../../../plugin-artifacts/lock.json'].map(path => base + path);
      const paths = [...webFiles.map(file => base + file.path), ...serverOnly];
      // A separate process with no shared state stands in for the remote client.
      const client = 'const [o,...p]=process.argv.slice(1);const c=require("node:crypto");Promise.all(p.map(async x=>{'
        + 'const r=await fetch(o+x);const b=Buffer.from(await r.arrayBuffer());return [x,r.status,'
        + 'c.createHash("sha256").update(b).digest("hex"),b.subarray(0,4).toString("hex")]})).then(r=>console.log(JSON.stringify(r)))';
      const { stdout } = await node('web-client', ['-e', client, origin, ...paths]);
      const fetched = new Map(JSON.parse(stdout).map(([path, status, digest, magic]) => [path, { status, digest, magic }]));
      for (const file of webFiles) {
        const reply = fetched.get(base + file.path);
        assert.equal(reply.status, 200, file.path);
        assert.equal(reply.digest, file.sha256, file.path);
        assert.ok(!['cffaedfe', '7f454c46'].includes(reply.magic), `${file.path} is a native library`);
        const artwork = /^web\/static\/image\/(optics|silk)\.[a-f0-9]+\.webp$/.exec(file.path);
        if (artwork) {
          const source = artwork[1] === 'optics' ? 'viz/scene/optics.webp' : 'workspaces/loom/art/silk.webp';
          assert.equal(reply.digest, sha256(await readFile(resolve(import.meta.dirname, '../../../dashboard/src', source))), file.path);
          continue;
        }
        const model = /^web\/static\/assets\/([a-z0-9-]+)\.glb\.[a-f0-9]+\.gz$/.exec(file.path);
        if (model) {
          const source = resolve(import.meta.dirname, '../../../dashboard/src/workspaces/agents/squad/village/interiors',
            model[1] + '.glb.gz');
          assert.equal(reply.digest, sha256(await readFile(source)), file.path);
        } else {
          assert.match(file.path, /\.(js|css|json|txt)$|\/(LICENSE|NOTICE|LICENSE-APACHE-2\.0)$/);
        }
      }
      for (const path of serverOnly) assert.equal(fetched.get(path).status, 404, path);
      const manifest = JSON.parse(await readFile(join(publicRoot, entry)));
      assert.ok(webFiles.some(file => file.path === `web/${manifest.metaData.remoteEntry.name}`));
    } finally {
      await new Promise(done => server.close(done));
    }
  });

// The single-archive workflow has no predecessor. A rollback rehearsal needs both inputs.
if (previous.directory || previous.pin) {
  test('a failed or interrupted upgrade keeps the previous release working, then upgrade and rollback succeed',
    { skip: !ready, timeout: 600000 }, async t => {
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
      const damaged = async (name, edit, pattern) => {
        const store = join(root, `store-${name}`);
        await cp(candidateStore, store, { recursive: true });
        await edit(store);
        await assert.rejects(pinnedInstall(name, store, candidate.pin), error => pattern.test(error.stderr) || assert.fail(error.stderr));
        await absent(join(root, `verified-${name}`));
        await noStaging();
      };
      const inventory = JSON.parse(await readFile(join(candidateStore, 'plugin-artifacts/installed',
        candidateVariant.inventorySha256, 'inventory.json')));
      const resourceFile = (store, name) => join(store, 'plugin-artifacts/installed', candidateVariant.inventorySha256,
        'files', inventory.targets.resources, name);
      const flip = async file => {
        const bytes = await readFile(file);
        bytes[bytes.length >> 1] ^= 1;
        await chmod(file, 0o600);
        await writeFile(file, bytes);
      };
      await damaged('addon', store => flip(resourceFile(store, 'engine.node.gz')), /differ|integrity|SHA-256|digest/i);
      await damaged('helper', store => flip(resourceFile(store, 'engine.mjs')), /differ|integrity|SHA-256|digest/i);
      await damaged('companion', async store => {
        const file = join(store, companionName);
        const value = JSON.parse(await readFile(file));
        value.variants[0].minNapi += 1;
        await chmod(file, 0o600);
        await writeFile(file, canonicalArtifactJson(value));
      }, /trusted SHA-256/);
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
      t.diagnostic(`interrupted installer: ${signal ?? 'exited first'}; staging ${staged ?? 'not observed'}`);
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
      for (const key of ['releaseId', 'inventorySha256', 'descriptorSha256', 'resources'])
        assert.deepEqual(restored[key], original[key], key);
      const installedTree = async directory => (await tree(join(directory, 'plugin-artifacts/installed')));
      assert.deepEqual(await installedTree(rolledBack.output), await installedTree(active));
      assert.deepEqual(await tree(active), activeTree);
      t.diagnostic(`${original.releaseId} -> ${upgraded.releaseId} -> ${restored.releaseId}; `
        + `upgrade install ${next.ms} ms; rollback install ${rolledBack.ms} ms`);
    });
}

test('a JS-only build cannot become a native canary', async t => {
  const dist = await mkdtemp(join(tmpdir(), 'tracedecay-js-only-'));
  t.after(() => rm(dist, { recursive: true, force: true }));
  await writeFile(join(dist, 'resources.json'), '[]');
  await assert.rejects(distributionTarget(dist), /--engine/);
});
