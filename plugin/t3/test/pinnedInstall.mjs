import { rstestArgs } from './rstestProcess.ts';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify, stripVTControlCharacters } from 'node:util';
import { canonicalArtifactJson } from '@t3tools/plugin-api/artifacts';
import { readPinnedCompanionVariant } from '@t3tools/plugin-api/feature-installation';
import * as Digest from 'effect/crypto/Digest';
import * as Effect from 'effect/Effect';
import { companionName, hostTarget, workerResources } from '../distribution.ts';

const windows = process.platform === 'win32';
/** Each process gets this long. A test that starts many of them has no limit of its own, so a slow machine is not a hang. */
const processMs = 60_000;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export async function checkInstalled(home, store, state, options = {}) {
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: home,
    ...(windows && { USERPROFILE: home, TEMP: home, TMP: home }), T3_ROOT: process.env.T3_ROOT,
    ...(store && { T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE: store }), TD_INSTALLED_TEST_STATE: state, ...options };
  const args = rstestArgs(join(import.meta.dirname, 'release/installedHost.test.ts'));
  const output = await promisify(execFile)(process.execPath, args,
    { env: { ...env, TD_TEST_CASE: 'installed host' }, timeout: processMs }).catch(error => { throw new Error(error.stdout + error.stderr, { cause: error }); });
  const timings = output.stdout.match(/installed-host (\{[^\n]+\})/);
  if (timings) console.log(timings[1]);
  assert.doesNotMatch(output.stdout + output.stderr, /unexpected execution/);
}

async function source(directory, pin) {
  assert.ok(directory && pin, 'Provide both distribution paths and their trusted SHA-256 pins.');
  const bytes = await readFile(join(directory, companionName));
  const { inventorySha256, release } = await Effect.runPromise(
    readPinnedCompanionVariant(bytes, pin).pipe(Effect.provide(Digest.layerWebCrypto)));
  const base = '/plugin-artifacts/installed/' + inventorySha256 + '/';
  const inventory = await readFile(join(directory, base, 'inventory.json'));
  assert.equal(sha256(inventory), inventorySha256);
  const { files, targets } = JSON.parse(inventory);
  const paths = [base + 'inventory.json', ...files.map(file => base + 'files/' + file.path)];
  return { directory, bytes, pin, paths, release, inventory, inventorySha256, resourceDirectory: targets.resources };
}

// Serve the original pinned files on literal loopback. Only the negative controls
// replace a response. All acquisition and retry decisions belong to the T3 CLI.
async function pinnedInstaller(t) {
  const { T3_ROOT, TD_PREVIOUS_DISTRIBUTION, TD_PREVIOUS_SHA256, TD_CANDIDATE_DISTRIBUTION,
    TD_CANDIDATE_SHA256 } = process.env;
  const next = await source(TD_CANDIDATE_DISTRIBUTION, TD_CANDIDATE_SHA256);
  // The first published companion has no predecessor.
  const old = TD_PREVIOUS_DISTRIBUTION && await source(TD_PREVIOUS_DISTRIBUTION, TD_PREVIOUS_SHA256);
  if (old) {
    assert.equal(old.release.pluginId, next.release.pluginId);
    assert.notEqual(old.release.releaseId, next.release.releaseId);
  }
  const root = await mkdtemp(join(tmpdir(), 'tracedecay-pinned-'));
  // Windows can hold a closed process's files for a moment.
  t.onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 10 }));
  const state = join(root, 'state');
  const home = join(state, 'test-home');
  const cache = join(home, 'userdata', 'feature-artifacts');
  const activation = join(cache, 'activation.json');
  const readActivation = () => readFile(activation).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  // Only the CLI child trusts this short-lived loopback certificate.
  const key = join(root, 'key.pem');
  const cert = join(root, 'cert.pem');
  const config = join(root, 'openssl.cnf');
  await writeFile(config, [
    '[req]', 'distinguished_name=dn', 'prompt=no', 'x509_extensions=server',
    '[dn]', 'CN=127.0.0.1', '[server]', 'subjectAltName=IP:127.0.0.1',
    'basicConstraints=critical,CA:TRUE', 'extendedKeyUsage=serverAuth',
  ].join('\n'));
  execFileSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
    '-config', config, '-keyout', key, '-out', cert], { stdio: 'pipe' });
  const pending = Promise.withResolvers();
  let request;
  const server = createServer({ key: await readFile(key), cert: await readFile(cert) }, async (req, res) => {
    const { paths, source, manifest, fault } = request;
    paths.push(req.url);
    if (fault === 'offline') return res.writeHead(503).end();
    if (fault === 'redirect' && req.url === '/' + companionName)
      return res.writeHead(302, { location: '/moved/' + companionName }).end();
    if (req.url === '/moved/' + companionName) return res.end(manifest);
    if (req.url === '/' + companionName) return res.end(manifest);
    if (!source.paths.includes(req.url)) return res.writeHead(404).end();
    if (fault === 'mixed' && req.url === source.paths[0]) return res.end(old.inventory);
    const bytes = await readFile(join(source.directory, req.url));
    if (req.url.endsWith('/engine.node.gz')) {
      if (fault === 'interrupt') {
        res.writeHead(200, { 'content-length': bytes.length });
        res.write(bytes.subarray(0, 4096), () => pending.resolve());
        return;
      }
      if (fault === 'corrupt') bytes[100] ^= 1;
    }
    request.bytes += bytes.length;
    res.end(bytes);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const closePublisher = async () => {
    if (!server.listening) return;
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  };
  t.onTestFinished(closePublisher);
  const url = 'https://127.0.0.1:' + server.address().port + '/' + companionName;
  const acquire = async (source, fault, expectedError) => {
    const before = await readActivation();
    let manifest = source.bytes;
    let pin = source.pin;
    if (fault === 'bad-pin') pin = before || !old ? '0'.repeat(64) : old.pin;
    if (['os', 'cpu', 'libc', 'abi'].includes(fault)) {
      const data = JSON.parse(manifest);
      const item = data.variants.find(variant => variant.inventorySha256 === source.inventorySha256);
      data.variants = [item];
      if (fault === 'os') {
        item.platform = process.platform === 'linux' ? 'darwin' : 'linux';
        if (item.platform === 'linux') item.libc = 'glibc';
        else delete item.libc;
      }
      if (fault === 'cpu') item.architecture = process.arch === 'x64' ? 'arm64' : 'x64';
      if (fault === 'libc') item.libc = item.libc === 'glibc' ? 'musl' : 'glibc';
      if (fault === 'abi') item.minNapi = Number(process.versions.napi) + 1;
      for (const resource of workerResources(item.release)) {
        resource.platforms = [item.platform];
        resource.architectures = [item.architecture];
      }
      manifest = Buffer.from(canonicalArtifactJson(data));
      pin = sha256(manifest);
    }
    request = { source, manifest, fault, paths: [], bytes: 0 };
    const start = performance.now();
    const action = fault === 'rollback' || fault === 'disable' ? [fault]
      : [fault === 'offline' ? 'stage' : 'enable', url, '--manifest-sha256', pin];
    const reportOverride = fault === 'unknown-libc'
      ? ['--import', 'data:text/javascript,process.report.getReport=()=>({header:{},sharedObjects:[]})']
      : [];
    const child = spawn(process.execPath, [...reportOverride, join(T3_ROOT, 'apps/server/src/bin.ts'),
      'plugins', 'feature', ...action, '--base-dir', home], {
      env: { HOME: root, ...(windows && { USERPROFILE: root }), PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: cert,
        NODE_COMPILE_CACHE: join(root, 'compile-cache') },
      stdio: ['ignore', 'pipe', 'pipe'], signal: t.signal, timeout: processMs,
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', bytes => { stdout += bytes; });
    child.stderr.on('data', bytes => { stderr += bytes; });
    const done = once(child, 'close');
    const step = fault ?? 'install';
    if (fault === 'interrupt') {
      await Promise.race([pending.promise, done.then(() => assert.fail(stdout + stderr))]);
      assert.ok(child.kill('SIGKILL'));
      assert.equal((await done)[1], 'SIGKILL');
      assert.equal((await readdir(activation + '.selection-lock')).length, 1);
    } else {
      const [code, signal] = await done;
      assert.equal(signal, null, `T3 received ${signal} in the step '${step}', which may take ${processMs} ms.\n${stdout}${stderr}`);
      assert.equal(code, expectedError ? 1 : 0, stdout + stderr);
      assert.ok(!(await readdir(cache)).some(name => name.includes('.selection-lock')));
      if (expectedError) {
        assert.match(stdout + stderr, expectedError);
        if (fault === 'corrupt') assert.ok(request.paths.some(path => path.endsWith('/engine.node.gz')));
        else assert.deepEqual(request.paths, ['/' + companionName, ...(fault === 'mixed' ? [source.paths[0]] : [])]);
      } else {
        const offline = fault === 'offline' || fault === 'rollback' || fault === 'disable';
        assert.deepEqual(request.paths, offline ? [] : ['/' + companionName, ...source.paths]);
        const { active } = JSON.parse(await readFile(activation, 'utf8'));
        assert.deepEqual(active, { format: 2, enabled: fault !== 'disable', lockSha256: pin });
        if (fault === 'offline') assert.deepEqual(await readActivation(), before);
        const lock = await readFile(join(cache, 'locks', pin + '.json'));
        assert.deepEqual(lock, source.bytes);
        const inventory = await readFile(join(cache, 'installed', source.inventorySha256, 'inventory.json'));
        assert.equal(sha256(inventory), source.inventorySha256);
      }
    }
    if (expectedError || fault === 'interrupt') {
      assert.deepEqual(await readActivation(), before);
      for (const digest of new Set([pin, source.pin]))
        await assert.rejects(readFile(join(cache, 'locks', digest + '.json')), { code: 'ENOENT' });
      await assert.rejects(readdir(join(cache, 'installed', source.inventorySha256)), /ENOENT/);
    }
    console.log(JSON.stringify({ releaseId: source.release.releaseId, step,
      pin, target: hostTarget(), requests: request.paths.length, inventoryAndFileBytes: request.bytes,
      elapsedMs: performance.now() - start }));
  };

  // Pass expectations only. T3 serves the verified Node bundle on its own loopback
  // socket, so a source-free restart is not a claim about all network traffic.
  const restart = async (source, { reopen = true, damaged = false, refusal, ...options } = {}) => {
    const before = await readActivation();
    const result = checkInstalled(root, undefined, state, {
      TD_INSTALLED_TEST_EXPECT_RELEASE_ID: source.release.releaseId,
      TD_INSTALLED_TEST_INVENTORY_SHA256: source.inventorySha256, TD_QUALIFY_SHA256: source.pin,
      ...(reopen && { TD_INSTALLED_TEST_REOPEN: '1', TD_INSTALLED_TEST_WRITER_RELEASE_ID: (old ?? next).release.releaseId }),
      ...(damaged && { TD_INSTALLED_TEST_DAMAGED: '1' }),
      ...options,
    });
    if (refusal) {
      await assert.rejects(result, error => {
        assert.equal(error.cause?.code, 1, error.message);
        assert.match(stripVTControlCharacters(error.message), /^\s*Tests\s+1 failed\s*$/m);
        assert.ok(error.message.includes(refusal), error.message);
        return true;
      });
      console.log(refusal);
    } else await result;
    assert.deepEqual(await readActivation(), before);
  };
  return { old, next, state, cache, acquire, restart, closePublisher };
}

export async function pinnedRefusals(t) {
  const { old, next, acquire, restart } = await pinnedInstaller(t);
  await restart(next, { refusal: 'The profile has no active feature selection.' });
  await acquire(next, 'redirect', /Cannot download the plugin file\./);
  await acquire(next, 'bad-pin', /Companion manifest SHA-256 differs from the trusted pin\./);
  await acquire(next);
  await restart(next, { TD_QUALIFY_SHA256: old.pin, refusal: 'The profile selects a different companion pin.' });
  await restart(next, { T3CODE_FEATURE_PLUGINS: JSON.stringify({ format: 1, plugins: [] }),
    refusal: 'A configured plugin would bypass the installation.' });
  await acquire(next, 'disable');
  await restart(next, { refusal: 'The selected companion is disabled.' });
}

export async function pinnedUpgrade(t) {
  const { old, next, state, cache, acquire, restart, closePublisher } = await pinnedInstaller(t);
  await acquire(old);
  await restart(old, { reopen: false });
  await writeFile(join(state, 'repo/src/library.ts'), 'export function checkout() { return false; }');
  await acquire(next, 'interrupt');
  await acquire(next, 'corrupt', /Artifact file size or SHA-256 differs from inventory/);
  await acquire(next, 'bad-pin', /differs from the trusted pin/);
  await acquire(next, 'mixed', /Inventory SHA-256 differs from the companion manifest/);
  await acquire(next, 'os', /No companion variant supports/);
  await acquire(next, 'cpu', /No companion variant supports/);
  if (process.platform === 'linux') {
    await acquire(next, 'libc', /No companion variant supports/);
    await acquire(next, 'unknown-libc', /Cannot tell whether this Linux host uses glibc or musl/);
  }
  await acquire(next, 'abi', /No companion variant supports/);
  await restart(old);
  await acquire(next);
  await acquire(next, 'offline');
  await restart(next);
  const addon = join(cache, 'installed', next.inventorySha256, 'files', next.resourceDirectory, 'engine.node.gz');
  const { size } = await stat(addon);
  await rm(addon);
  await writeFile(addon, Buffer.alloc(size), { mode: 0o444 });
  await restart(next, { damaged: true });
  await acquire(old, 'rollback');
  await restart(old);
  await acquire(next);
  await closePublisher();
  await restart(next);
}

// A first release has nothing to upgrade from or roll back to. A failed
// verification must leave the profile without a selection.
export async function pinnedFirstRefusals(t) {
  const { next, acquire } = await pinnedInstaller(t);
  await acquire(next, 'redirect', /Cannot download the plugin file\./);
  await acquire(next, 'bad-pin', /differs from the trusted pin/);
  await acquire(next, 'corrupt', /Artifact file size or SHA-256 differs from inventory/);
  await acquire(next, 'abi', /No companion variant supports/);
}

export async function pinnedFirstInstall(t) {
  const { next, state, acquire, restart, closePublisher } = await pinnedInstaller(t);
  await acquire(next, 'interrupt');
  await acquire(next);
  await acquire(next, 'offline');
  await restart(next, { reopen: false });
  await writeFile(join(state, 'repo/src/library.ts'), 'export function checkout() { return false; }');
  await closePublisher();
  await restart(next);
}
