import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { canonicalArtifactJson } from '@t3tools/plugin-api/artifacts';
import { companionManifest, companionName, sha256 } from '../distribution.mjs';
import { stageImmutableCandidate, stageReviewedCandidate } from '../release-candidate.mjs';
import { traceDecayRelease } from '../src/release.ts';

const fixture = async t => {
  const root = await mkdtemp(join(tmpdir(), 'tracedecay-release-candidate-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  return root;
};

test('immutable staging retries identical bytes, rejects replacements and discards failed writes', async t => {
  const root = await fixture(t);
  const output = join(root, 'tracedecay-fixture');
  const stage = bytes => stageImmutableCandidate(output, async directory => {
    await writeFile(join(directory, 'asset'), bytes);
  });
  await assert.rejects(stageImmutableCandidate(output, async directory => {
    await writeFile(join(directory, 'asset'), 'incomplete');
    throw new Error('failed verification');
  }), /failed verification/);
  assert.deepEqual(await readdir(root), []);
  await Promise.all([stage('original'), stage('original')]);
  await stage('original');
  await assert.rejects(stage('different'), /already exists with different bytes/);
  assert.equal(await readFile(join(output, 'asset'), 'utf8'), 'original');
  assert.deepEqual(await readdir(root), ['tracedecay-fixture']);
});

function variant(platform, architecture, libc, marker) {
  const worker = { platforms: [platform], architectures: [architecture], size: 1,
    maxInputBytes: 1, maxFrameBytes: 1 };
  const release = traceDecayRelease('http://127.0.0.1:1/node/mf-manifest.json', '/unavailable/mf-manifest.json', [
    { ...worker, localId: 'engine', kind: 'node-worker', path: 'engine.mjs', protocol: 'query-v1', sha256: '1'.repeat(64) },
    { ...worker, localId: 'addon', kind: 'data', path: 'engine.node.gz', sha256: '2'.repeat(64),
      gzip: { size: 1, sha256: '3'.repeat(64) } },
  ]);
  const payload = 'disposable hosted asset fixture: ' + marker;
  const path = 'node/mf-manifest.json';
  const inventory = canonicalArtifactJson({ files: [{ path, size: Buffer.byteLength(payload), sha256: sha256(payload) }] });
  const inventorySha256 = sha256(inventory);
  const prefix = `plugin-artifacts/installed/${inventorySha256}`;
  return { variant: { platform, architecture, libc, minNapi: 8, release, inventorySha256 },
    files: { [`${prefix}/inventory.json`]: inventory, [`${prefix}/files/${path}`]: payload } };
}

test('staged companion and asset bytes are acquired over HTTPS before handing off the reviewed pin',
  { timeout: 30_000 }, async t => {
    const root = await fixture(t);
    const incoming = join(root, 'incoming');
    const variants = [variant('darwin', 'arm64', undefined, 'a'), variant('linux', 'x64', 'glibc', 'b'),
      variant('win32', 'x64', undefined, 'c')];
    const companion = companionManifest(variants.map(item => item.variant));
    const inventory = `plugin-artifacts/installed/${variants[0].variant.inventorySha256}/inventory.json`;
    const payloads = { [companionName]: canonicalArtifactJson(companion), ...Object.assign({}, ...variants.map(item => item.files)) };
    const pathsByName = Object.keys(payloads).sort();
    for (const [path, bytes] of Object.entries(payloads)) {
      const file = join(incoming, 'assets', path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, bytes);
    }
    const pin = sha256(payloads[companionName]);
    const provenance = { format: 1, releaseId: companion.releaseId, companionSha256: pin,
      assets: pathsByName.map(path => ({ path, size: Buffer.byteLength(payloads[path]), sha256: sha256(payloads[path]) })) };
    await writeFile(join(incoming, 'provenance.json'), canonicalArtifactJson(provenance));
    const staging = join(root, 'releases');
    await mkdir(staging);
    await assert.rejects(stageReviewedCandidate(incoming, staging, '0'.repeat(64)), /trusted SHA-256 pin/);
    const { directory } = await stageReviewedCandidate(incoming, staging, pin);
    await stageReviewedCandidate(incoming, staging, pin);
    assert.equal(await readFile(join(directory, 'assets', companionName), 'utf8'), payloads[companionName]);
    const configuration = join(root, 'openssl.cnf');
    const key = join(root, 'key.pem');
    const cert = join(root, 'cert.pem');
    await writeFile(configuration, '[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=server\n'
      + '[dn]\nCN=127.0.0.1\n[server]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\n');
    execFileSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
      '-config', configuration, '-keyout', key, '-out', cert], { stdio: 'pipe' });
    const prefix = '/' + companion.releaseId + '/';
    const paths = [];
    let fault;
    const server = createServer({ key: await readFile(key), cert: await readFile(cert) }, async (req, res) => {
      paths.push(req.url);
      const path = req.url.slice(prefix.length);
      if (!req.url.startsWith(prefix) || !(path in payloads)) return res.writeHead(404).end();
      if (path === inventory && fault === 'missing') return res.writeHead(404).end();
      if (path === inventory && fault === 'redirect') return res.writeHead(302, { location: prefix + companionName }).end();
      const bytes = await readFile(join(directory, 'assets', path));
      if (path === inventory && fault === 'changed') bytes[0] ^= 1;
      res.end(bytes);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const url = `https://127.0.0.1:${server.address().port}${prefix}${companionName}`;
    const verify = (expected = pin) => promisify(execFile)(process.execPath,
      [join(import.meta.dirname, '../release-candidate.mjs'), 'verify-hosted', directory, url, expected],
      { env: { PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: cert } });
    await assert.rejects(verify('0'.repeat(64)), /trusted SHA-256 pin/);
    assert.deepEqual(paths, []);
    assert.deepEqual(JSON.parse((await verify()).stdout),
      { manifestUrl: url, releaseId: companion.releaseId, companionSha256: pin, assets: pathsByName.length });
    assert.deepEqual(paths.slice().sort(), pathsByName.map(path => prefix + path));
    for (const [failure, error] of [['missing', /HTTP 404/], ['redirect', /fetch failed/], ['changed', /Staged asset differs/]]) {
      fault = failure;
      await assert.rejects(verify(), error);
    }
    await writeFile(join(incoming, 'assets', inventory), 'changed bytes');
    await assert.rejects(stageReviewedCandidate(incoming, staging, pin), /recorded assets/);
  });
