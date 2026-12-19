import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalArtifactJson } from '@t3tools/plugin-api/artifacts';
import { companionName, hostTarget, selectVariant } from '../distribution.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

async function source(directory, pin) {
  assert.ok(directory && pin, 'Provide both distribution paths and their trusted SHA-256 pins.');
  const bytes = await readFile(join(directory, companionName));
  assert.equal(sha256(bytes), pin);
  const manifest = JSON.parse(bytes);
  const { inventorySha256, release } = selectVariant(manifest.variants, hostTarget());
  const base = '/plugin-artifacts/installed/' + inventorySha256 + '/';
  const inventory = await readFile(join(directory, base, 'inventory.json'));
  assert.equal(sha256(inventory), inventorySha256);
  const { files } = JSON.parse(inventory);
  const paths = [base + 'inventory.json', ...files.map(file => base + 'files/' + file.path)];
  return { directory, bytes, pin, paths, release, inventorySha256 };
}

// Serve the original pinned files on literal loopback. Only the negative controls
// replace a response. All acquisition and retry decisions belong to the T3 CLI.
export async function pinnedUpgrade(t, checkInstalled) {
  const { T3_ROOT, TD_PREVIOUS_DISTRIBUTION, TD_PREVIOUS_SHA256, TD_CANDIDATE_DISTRIBUTION,
    TD_CANDIDATE_SHA256 } = process.env;
  const old = await source(TD_PREVIOUS_DISTRIBUTION, TD_PREVIOUS_SHA256);
  const next = await source(TD_CANDIDATE_DISTRIBUTION, TD_CANDIDATE_SHA256);
  assert.equal(old.release.pluginId, next.release.pluginId);
  assert.notEqual(old.release.releaseId, next.release.releaseId);
  const root = await mkdtemp(join(tmpdir(), 'tracedecay-pinned-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  const home = join(state, 'test-home');
  const cache = join(home, 'userdata', 'feature-artifacts');
  const activation = join(cache, 'activation.json');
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
    if (req.url === '/' + companionName) return res.end(manifest);
    if (!source.paths.includes(req.url)) return res.writeHead(404).end();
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
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = 'https://127.0.0.1:' + server.address().port + '/' + companionName;
  const acquire = async (source, fault, expectedError) => {
    const before = await readFile(activation).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    let manifest = source.bytes;
    let pin = source.pin;
    if (fault === 'bad-pin') pin = '0'.repeat(64);
    if (fault === 'unsupported' || fault === 'abi') {
      const data = JSON.parse(manifest);
      const item = selectVariant(data.variants, hostTarget());
      data.variants = [item];
      if (fault === 'unsupported') {
        item.architecture = process.arch === 'x64' ? 'arm64' : 'x64';
        for (const worker of item.release.projectWorkers)
          for (const resource of worker.resources) resource.architectures = [item.architecture];
      } else item.minNapi = Number(process.versions.napi) + 1;
      manifest = Buffer.from(canonicalArtifactJson(data));
      pin = sha256(manifest);
    }
    request = { source, manifest, fault, paths: [], bytes: 0 };
    const start = performance.now();
    const action = fault === 'rollback' ? ['rollback']
      : [fault === 'offline' ? 'stage' : 'enable', url, '--manifest-sha256', pin];
    const child = spawn(process.execPath, [join(T3_ROOT, 'apps/server/src/bin.ts'),
      'plugins', 'feature', ...action, '--base-dir', home], {
      env: { HOME: root, PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: cert,
        NODE_COMPILE_CACHE: join(root, 'compile-cache') },
      stdio: ['ignore', 'pipe', 'pipe'], signal: t.signal,
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', bytes => { stdout += bytes; });
    child.stderr.on('data', bytes => { stderr += bytes; });
    const done = once(child, 'close');
    if (fault === 'interrupt') {
      await Promise.race([pending.promise, done.then(() => assert.fail(stdout + stderr))]);
      assert.ok(child.kill('SIGKILL'));
      assert.equal((await done)[1], 'SIGKILL');
      assert.equal((await readdir(activation + '.selection-lock')).length, 1);
    } else {
      const [code] = await done;
      assert.equal(code, expectedError ? 1 : 0, stdout + stderr);
      assert.ok(!(await readdir(cache)).some(name => name.includes('.selection-lock')));
      if (expectedError) {
        assert.match(stdout + stderr, expectedError);
        if (fault !== 'corrupt') assert.deepEqual(request.paths, ['/' + companionName]);
      } else {
        const offline = fault === 'offline' || fault === 'rollback';
        assert.deepEqual(request.paths, offline ? [] : ['/' + companionName, ...source.paths]);
        const { active } = JSON.parse(await readFile(activation, 'utf8'));
        assert.deepEqual(active, { format: 2, enabled: true, lockSha256: pin });
        const lock = await readFile(join(cache, 'locks', pin + '.json'));
        assert.deepEqual(lock, source.bytes);
        assert.deepEqual(selectVariant(JSON.parse(lock).variants, hostTarget()).release, source.release);
        const inventory = await readFile(join(cache, 'installed', source.inventorySha256, 'inventory.json'));
        assert.equal(sha256(inventory), source.inventorySha256);
      }
    }
    if (expectedError || fault === 'interrupt') {
      assert.deepEqual(await readFile(activation), before);
      await assert.rejects(readFile(join(cache, 'locks', pin + '.json')), /ENOENT/);
      await assert.rejects(readdir(join(cache, 'installed', source.inventorySha256)), /ENOENT/);
    }
    t.diagnostic(JSON.stringify({ releaseId: source.release.releaseId, step: fault ?? 'install',
      pin, target: hostTarget(), requests: request.paths.length, inventoryAndFileBytes: request.bytes,
      elapsedMs: performance.now() - start }));
  };

  const activate = (source, reopen = true) => checkInstalled(root, join(source.directory, 'plugin-artifacts'), state, {
    TD_INSTALLED_TEST_EXPECT_RELEASE_ID: source.release.releaseId, TD_QUALIFY_SHA256: source.pin,
    ...(reopen && { TD_INSTALLED_TEST_REOPEN: '1', TD_INSTALLED_TEST_WRITER_RELEASE_ID: old.release.releaseId }),
  });
  await acquire(old);
  await activate(old, false);
  await writeFile(join(state, 'repo/src/library.ts'), 'export function checkout() { return false; }');
  await acquire(next, 'interrupt');
  await acquire(next, 'corrupt', /Artifact file size or SHA-256 differs from inventory/);
  await acquire(next, 'bad-pin', /differs from the trusted pin/);
  await acquire(next, 'unsupported', /No companion variant supports/);
  await acquire(next, 'abi', /No companion variant supports/);
  await activate(old);
  await acquire(next);
  await acquire(next, 'offline');
  await activate(next);
  await acquire(old, 'rollback');
  await activate(old);
  assert.deepEqual(request.paths, []);
}
