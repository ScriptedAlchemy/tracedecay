import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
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
  const previous = join(root, 'previous');
  const candidate = join(root, 'candidate');
  const pending = Promise.withResolvers();
  let request;
  const server = createServer(async (req, res) => {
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
  const url = 'http://127.0.0.1:' + server.address().port + '/' + companionName;
  const staging = async () => (await readdir(root)).filter(name => name.startsWith('.plugin-install-'));
  const acquire = async (source, output, fault, expectedError) => {
    let manifest = source.bytes;
    let pin = source.pin;
    if (fault === 'bad-pin') pin = '0'.repeat(64);
    if (fault === 'unsupported' || fault === 'abi') {
      const data = JSON.parse(manifest);
      for (const item of data.variants) {
        if (fault === 'unsupported') item.architecture = process.arch === 'x64' ? 'arm64' : 'x64';
        else item.minNapi = Number(process.versions.napi) + 1;
      }
      manifest = Buffer.from(canonicalArtifactJson(data));
      pin = sha256(manifest);
    }
    request = { source, manifest, fault, paths: [], bytes: 0 };
    const start = performance.now();
    const child = spawn(process.execPath, [join(T3_ROOT, 'scripts/install-plugin-artifacts.ts'),
      '--manifest', url, '--sha256', pin, '--output', output], {
      env: { HOME: root, PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'], signal: t.signal,
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', bytes => { stdout += bytes; });
    child.stderr.on('data', bytes => { stderr += bytes; });
    const done = once(child, 'close');
    if (fault === 'interrupt') {
      await Promise.race([pending.promise, done.then(() => assert.fail(stdout + stderr))]);
      assert.ok(child.kill('SIGKILL'));
      assert.equal((await done)[1], 'SIGKILL');
      assert.equal((await staging()).length, 1);
    } else {
      const [code] = await done;
      assert.equal(code, expectedError ? 1 : 0, stdout + stderr);
      assert.deepEqual(await staging(), []);
      if (expectedError) {
        assert.match(stdout + stderr, expectedError);
        if (fault !== 'corrupt') assert.deepEqual(request.paths, ['/' + companionName]);
      } else {
        const { release, lock } = JSON.parse(stdout);
        assert.deepEqual(release, source.release);
        assert.deepEqual(lock.plugins, [{ pluginId: release.pluginId, releaseId: release.releaseId,
          descriptorSha256: sha256(canonicalArtifactJson(release)), inventorySha256: source.inventorySha256 }]);
        assert.deepEqual(request.paths, fault === 'offline' ? [] : ['/' + companionName, ...source.paths]);
        assert.deepEqual(await readFile(join(output, companionName)), source.bytes);
      }
    }
    if (expectedError || fault === 'interrupt') await assert.rejects(readdir(output), /ENOENT/);
    t.diagnostic(JSON.stringify({ releaseId: source.release.releaseId, step: fault ?? 'install',
      pin, target: hostTarget(), requests: request.paths.length, inventoryAndFileBytes: request.bytes,
      elapsedMs: performance.now() - start }));
  };

  const activate = (output, source, reopen = true) => checkInstalled(root, join(output, 'plugin-artifacts'), state, {
    TD_INSTALLED_TEST_EXPECT_RELEASE_ID: source.release.releaseId, TD_QUALIFY_SHA256: source.pin,
    ...(reopen && { TD_INSTALLED_TEST_REOPEN: '1', TD_INSTALLED_TEST_WRITER_RELEASE_ID: old.release.releaseId }),
  });
  await acquire(old, previous);
  await activate(previous, old, false);
  await writeFile(join(state, 'repo/src/library.ts'), 'export function checkout() { return false; }');
  await acquire(next, candidate, 'interrupt');
  await acquire(next, candidate, 'corrupt', /Artifact integrity check failed/);
  await acquire(next, candidate, 'bad-pin', /trusted SHA-256 pin/);
  await acquire(next, candidate, 'unsupported', /No compatible artifact/);
  await acquire(next, candidate, 'abi', /No compatible artifact/);
  await activate(previous, old);
  await acquire(next, candidate);
  await acquire(next, candidate, 'offline');
  await activate(candidate, next);
  await activate(previous, old);
  assert.deepEqual(request.paths, []);
  assert.ok(!(await readdir(root)).some(name => name.endsWith('.selection-lock')));
}
