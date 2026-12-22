import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { canonicalArtifactJson } from '@t3tools/plugin-api/artifacts';
import { companionManifest, companionName, pinnedVariants, sha256, targetKey, workerResources } from '../distribution.mjs';
import { archiveName, checkedPins, fileSha256, packArchive, pinFor, publishRelease, readPins, releaseState, releaseTag,
  requirePinned, selectPin } from '../companion-release.mjs';
import { packageRelease } from '../package.mjs';
import { expectedQuery, isolationCheck, receiptKind, requiredChecks } from '../qualification.mjs';
import { advertisedTargets, packCandidate, stageImmutableCandidate, stageReviewedCandidate, verifyArchive,
  verifyHostedCandidate }
  from '../release-candidate.mjs';
import { traceDecayRelease } from '../src/release.ts';
import { elf, machO, pe, syntheticBuild } from './syntheticTargets.mjs';

const run = promisify(execFile);
const script = join(import.meta.dirname, '../release-candidate.mjs');
const t3 = process.env.T3_ROOT;
const dist = process.env.TD_BUILD_DIST ?? new URL('../dist/', import.meta.url).pathname;

const fixture = async t => {
  const root = await mkdtemp(join(tmpdir(), 'tracedecay-release-candidate-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  return root;
};

// SYNTHETIC FIXTURES. No value here names a real commit, Actions run, runner,
// receipt or production pin. They exercise the record, assembly and review rules.
const workflow = { GITHUB_SHA: 'a'.repeat(40), T3_PIN_SHA: 'b'.repeat(40), GITHUB_RUN_ID: '7',
  GITHUB_RUN_ATTEMPT: '1', GITHUB_REPOSITORY: 'ScriptedAlchemy/tracedecay' };
const source = { traceDecayRevision: workflow.GITHUB_SHA, t3Revision: workflow.T3_PIN_SHA, runId: '7', attempt: '1',
  repository: workflow.GITHUB_REPOSITORY };
const runtimes = { node: '26.14.0', electron: '44.12.2' };
const sdkArchiveSha256 = 'd'.repeat(64);
const pinOf = variant => sha256(canonicalArtifactJson(companionManifest([variant])));
const expectedPeer = { operation: 'symbols', name: 'refund', path: 'src/refund.ts',
  sourceDigest: sha256('export function refund(order: number[]) {\n  return order.length;\n}\n') };

const receiptFor = (variant, kind, versions = runtimes) => ({
  format: 1, kind: receiptKind, result: 'pass', pluginId: variant.release.pluginId, releaseId: variant.release.releaseId,
  target: targetKey(variant), minNapi: variant.minNapi, inventorySha256: variant.inventorySha256,
  companionSha256: pinOf(variant), descriptorSha256: sha256(canonicalArtifactJson(variant.release)),
  resources: Object.fromEntries(workerResources(variant.release).map(resource => [resource.localId, resource.sha256])),
  runtime: { kind, node: kind === 'node' ? versions.node : '24.0.0', ...(kind === 'electron' && { electron: versions.electron }),
    platform: variant.platform, architecture: variant.architecture,
    ...(variant.libc !== undefined && { libc: variant.libc }), napi: 10 },
  checks: [...requiredChecks], query: { ...expectedQuery, ms: 5 },
  isolation: { projects: 2, sharedStage: true, peer: { ...expectedPeer, ms: 5 } },
});

const writeText = async (file, bytes) => {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, bytes);
};

// One producer's handoff, as the workflow uploads it: the single-target
// companion, its pin, both receipts, then the build record from `record`.
async function handoff(directory, variant, receipts, env = workflow) {
  await writeText(join(directory, 'manifest.sha256'), pinOf(variant) + '\n');
  for (const [kind, receipt] of Object.entries(receipts))
    await writeText(join(directory, `${kind}-receipt.json`), canonicalArtifactJson(receipt));
  const target = targetKey(variant);
  await run(process.execPath, [script, 'record', directory, target, ...(target === 'darwin-arm64' ? [sdkArchiveSha256] : [])],
    { env: { PATH: process.env.PATH, ...env } });
  return { build: JSON.parse(await readFile(join(directory, 'build-provenance.json'))),
    inventorySha256: variant.inventorySha256, receipts };
}

function syntheticVariant(platform, architecture, libc, marker) {
  const worker = { platforms: [platform], architectures: [architecture], size: 1, maxInputBytes: 1, maxFrameBytes: 1 };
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

// A reviewable candidate built from three synthetic producer handoffs. The
// T3 artifact store cannot acquire these inventories, so this candidate skips
// the merge. The assembly test below runs the real merge.
async function candidate(root) {
  const built = [syntheticVariant('darwin', 'arm64', undefined, 'a'), syntheticVariant('linux', 'x64', 'glibc', 'b'),
    syntheticVariant('win32', 'x64', undefined, 'c')];
  const variants = built.map(item => item.variant);
  const payloads = { [companionName]: canonicalArtifactJson(companionManifest(variants)),
    ...Object.assign({}, ...built.map(item => item.files)) };
  const pin = sha256(payloads[companionName]);
  const targets = [];
  for (const variant of variants)
    targets.push(await handoff(join(root, 'handoff', targetKey(variant)), variant,
      { node: receiptFor(variant, 'node'), electron: receiptFor(variant, 'electron') }));
  const assets = Object.keys(payloads).sort()
    .map(path => ({ path, size: Buffer.byteLength(payloads[path]), sha256: sha256(payloads[path]) }));
  const provenance = { format: 1, releaseId: variants[0].release.releaseId, source, runtimes, companionSha256: pin,
    targets, assets };
  const incoming = join(root, 'incoming');
  for (const [path, bytes] of Object.entries(payloads)) await writeText(join(incoming, 'assets', path), bytes);
  const write = async change => writeFile(join(incoming, 'provenance.json'),
    canonicalArtifactJson(change ? change(structuredClone(provenance)) : provenance));
  await write();
  return { incoming, payloads, pin, variants, provenance, write, releaseId: provenance.releaseId };
}

async function selfSignedServer(root, handler) {
  const configuration = join(root, 'openssl.cnf');
  const key = join(root, 'key.pem');
  const cert = join(root, 'cert.pem');
  await writeFile(configuration, '[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=server\n'
    + '[dn]\nCN=127.0.0.1\n[server]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\n');
  execFileSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
    '-config', configuration, '-keyout', key, '-out', cert], { stdio: 'pipe' });
  const server = createServer({ key: await readFile(key), cert: await readFile(cert) }, handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, cert, origin: `https://127.0.0.1:${server.address().port}` };
}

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

test('record binds a producer handoff to the workflow source and its own companion pin', async t => {
  const root = await fixture(t);
  const { variant } = syntheticVariant('win32', 'x64', undefined, 'r');
  const record = await handoff(join(root, 'win32-x64'), variant, {});
  assert.deepEqual(record.build, { ...source, target: 'win32-x64', companionSha256: pinOf(variant) });
  for (const missing of Object.keys(workflow)) {
    const env = { ...workflow, [missing]: undefined };
    await assert.rejects(handoff(join(root, missing), variant, {}, env), /canonical Actions run and attempt/);
  }
  await assert.rejects(handoff(join(root, 'fork'), variant, {}, { ...workflow, GITHUB_REPOSITORY: 'fork/tracedecay' }),
    /canonical Actions run and attempt/);
});

test('staged companion and asset bytes are acquired over HTTPS before handing off the reviewed pin',
  { timeout: 30_000 }, async t => {
    const root = await fixture(t);
    const { incoming, payloads, pin, provenance, releaseId } = await candidate(root);
    const inventory = `plugin-artifacts/installed/${provenance.targets[0].inventorySha256}/inventory.json`;
    const staging = join(root, 'releases');
    await mkdir(staging);
    await assert.rejects(stageReviewedCandidate(incoming, staging, '0'.repeat(64)), /trusted SHA-256 pin/);
    const { directory } = await stageReviewedCandidate(incoming, staging, pin);
    const canonicalProvenance = canonicalArtifactJson(provenance);
    await writeFile(join(incoming, 'provenance.json'), canonicalProvenance + '\n');
    await stageReviewedCandidate(incoming, staging, pin);
    assert.equal(await readFile(join(directory, 'assets', companionName), 'utf8'), payloads[companionName]);
    const stagedProvenance = await readFile(join(directory, 'provenance.json'), 'utf8');
    assert.equal(stagedProvenance, canonicalProvenance);
    assert.deepEqual(JSON.parse(stagedProvenance), provenance);
    const prefix = '/' + releaseId + '/';
    const paths = [];
    let fault;
    const { server, cert, origin } = await selfSignedServer(root, async (req, res) => {
      paths.push(req.url);
      const path = req.url.slice(prefix.length);
      if (!req.url.startsWith(prefix) || !(path in payloads)) return res.writeHead(404).end();
      if (path === inventory && fault === 'missing') return res.writeHead(404).end();
      if (path === inventory && fault === 'redirect') return res.writeHead(302, { location: prefix + companionName }).end();
      const bytes = await readFile(join(directory, 'assets', path));
      if (path === inventory && fault === 'changed') bytes[0] ^= 1;
      res.end(bytes);
    });
    t.after(() => { server.closeAllConnections(); server.close(); });
    const url = `${origin}${prefix}${companionName}`;
    const verify = (expected = pin) => run(process.execPath, [script, 'verify-hosted', directory, url, expected],
      { env: { PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: cert } });
    await assert.rejects(verify('0'.repeat(64)), /trusted SHA-256 pin/);
    assert.deepEqual(paths, []);
    assert.deepEqual(JSON.parse((await verify()).stdout),
      { manifestUrl: url, releaseId, companionSha256: pin, assets: Object.keys(payloads).length });
    assert.deepEqual(paths.slice().sort(), Object.keys(payloads).sort().map(path => prefix + path));
    for (const [failure, error] of [['missing', /HTTP 404/], ['redirect', /fetch failed/], ['changed', /Staged asset differs/]]) {
      fault = failure;
      await assert.rejects(verify(), error);
    }
    await writeFile(join(incoming, 'assets', inventory), 'changed bytes');
    await assert.rejects(stageReviewedCandidate(incoming, staging, pin), /trusted pin or recorded assets/);
  });

test('staging refuses missing, rewritten or unqualified provenance even under the correct pin', async t => {
  const root = await fixture(t);
  const staging = join(root, 'releases');
  await mkdir(staging);
  const built = await candidate(root);
  const { incoming, pin, variants } = built;
  const stage = () => stageReviewedCandidate(incoming, staging, pin);
  const refused = async (change, error) => {
    await built.write(change);
    await assert.rejects(stage(), error);
  };
  const target = (index, change) => record => {
    record.targets[index] = change(record.targets[index]);
    return record;
  };
  await rm(join(incoming, 'provenance.json'));
  await assert.rejects(stage(), /ENOENT/);
  await built.write();
  await stage();
  const sourceError = /canonical Actions run and attempt/;
  const runtimeError = /exact Node and Electron versions/;
  const targetsError = /one qualified record for each/;
  for (const [field, error] of [['source', sourceError], ['runtimes', runtimeError], ['targets', targetsError]])
    await refused(record => ({ ...record, [field]: undefined }), error);
  await refused(record => ({ ...record, targets: [] }), targetsError);
  await refused(record => ({ ...record, targets: record.targets.slice(1) }), targetsError);
  await refused(record => ({ ...record, targets: [...record.targets, record.targets[0]] }), targetsError);
  // The workflow environment names are not provenance fields.
  await refused(record => ({ ...record, source: workflow }), sourceError);
  await refused(record => ({ ...record, source: { ...source, extra: 'field' } }), sourceError);
  for (const [field, value] of Object.entries({ traceDecayRevision: [source.traceDecayRevision],
    t3Revision: [source.t3Revision], runId: Number(source.runId), attempt: Number(source.attempt) })) {
    await refused(record => {
      record.source[field] = value;
      for (const item of record.targets) item.build[field] = value;
      return record;
    }, sourceError);
  }
  await refused(record => ({ ...record, source: { ...source, traceDecayRevision: 'e'.repeat(40) } }),
    /Build provenance differs for darwin-arm64/);
  await refused(record => ({ ...record, source: { ...source, attempt: '2' } }), /Build provenance differs/);
  await refused(record => ({ ...record, runtimes: { ...runtimes, node: '26.99.0' } }), /Expected node 26.99.0 qualification/);
  await refused(record => ({ ...record, runtimes: { ...runtimes, electron: '45.0.0' } }), /Expected electron 45.0.0/);
  await refused(record => ({ ...record, runtimes: { ...runtimes, browser: '1.0.0' } }), runtimeError);
  await refused(record => ({ ...record, runtimes: { ...runtimes, node: [runtimes.node] } }), runtimeError);
  await refused(record => ({ ...record, runtimes: { ...runtimes, electron: [runtimes.electron] } }), runtimeError);
  await refused(record => ({ ...record, companionSha256: '0'.repeat(64) }), /trusted pin or recorded assets/);
  await refused(record => ({ ...record, reviewed: true }), /trusted pin or recorded assets/);
  await refused(record => ({ ...record, targets: [record.targets[1], record.targets[0], record.targets[2]] }),
    /darwin-arm64 record differs from the pinned inventory/);
  await refused(target(2, item => ({ ...item, inventorySha256: 'f'.repeat(64) })), /win32-x64 record differs/);
  await refused(target(1, item => ({ ...item, note: 'extra' })), /linux-x64-glibc record differs/);
  // Every per-target pin must be the variant's own single-target companion.
  const forged = 'f'.repeat(64);
  await refused(target(0, item => ({ ...item, build: { ...item.build, companionSha256: forged },
    receipts: { node: { ...item.receipts.node, companionSha256: forged },
      electron: { ...item.receipts.electron, companionSha256: forged } } })), /Build provenance differs for darwin-arm64/);
  await refused(target(1, item => ({ ...item, build: { ...item.build, companionSha256: pinOf(variants[2]) } })),
    /Build provenance differs for linux-x64-glibc/);
  await refused(target(2, item => ({ ...item, receipts: { ...item.receipts,
    node: { ...item.receipts.node, companionSha256: pinOf(variants[0]) } } })), /Expected node .* win32-x64/);
  await refused(target(1, item => ({ ...item, build: { ...item.build, runId: '8' } })), /Build provenance differs/);
  await refused(target(1, item => ({ ...item, build: { ...item.build, sdkArchiveSha256 } })), /Build provenance differs/);
  await refused(target(0, item => ({ ...item, build: { ...item.build, sdkArchiveSha256: undefined } })),
    /Build provenance differs/);
  await refused(target(0, item => ({ ...item, build: { ...item.build, sdkArchiveSha256: [sdkArchiveSha256] } })),
    /Build provenance differs for darwin-arm64/);
  await refused(target(1, item => ({ ...item, receipts: { node: item.receipts.node } })),
    /Expected exactly the node and electron receipts/);
  await refused(target(1, item => ({ ...item, receipts: { ...item.receipts, browser: item.receipts.node } })),
    /Expected exactly the node and electron receipts/);
  await refused(target(2, item => ({ ...item, receipts: { ...item.receipts,
    electron: receiptFor(variants[2], 'electron', { ...runtimes, electron: '43.0.0' }) } })), /Expected electron 44.12.2/);
  await refused(target(0, item => ({ ...item, receipts: { ...item.receipts,
    electron: { ...item.receipts.electron, result: 'fail' } } })), /Unqualified targets: darwin-arm64/);
  await refused(target(0, item => ({ ...item, receipts: { ...item.receipts, electron: { ...item.receipts.electron,
    checks: item.receipts.electron.checks.filter(check => check !== isolationCheck) } } })), /Unqualified targets: darwin-arm64/);
  // A receipt from the right runtime for another target cannot stand in.
  await refused(target(1, item => ({ ...item, receipts: { ...item.receipts,
    node: { ...receiptFor(variants[0], 'node'), companionSha256: pinOf(variants[1]) } } })), /Unqualified targets: linux-x64-glibc/);
  assert.deepEqual(await readdir(staging), [built.releaseId]);
});

test('staging binds every asset to the pinned inventories, not only to provenance', async t => {
  const root = await fixture(t);
  const staging = join(root, 'releases');
  await mkdir(staging);
  const built = await candidate(root);
  const { incoming, pin, provenance } = built;
  const stage = () => stageReviewedCandidate(incoming, staging, pin);
  const listed = (path, bytes) => ({ path, size: Buffer.byteLength(bytes), sha256: sha256(bytes) });
  const withAsset = (path, bytes) => record => ({ ...record,
    assets: [...record.assets.filter(asset => asset.path !== path), listed(path, bytes)]
      .sort((a, b) => (a.path < b.path ? -1 : 1)) });

  // An extra file that provenance lists still lies outside every pinned inventory.
  const extra = `plugin-artifacts/installed/${provenance.targets[0].inventorySha256}/files/node/extra.js`;
  await writeText(join(incoming, 'assets', extra), 'extra');
  await built.write(withAsset(extra, 'extra'));
  await assert.rejects(stage(), /assets outside the pinned inventories/);
  await rm(join(incoming, 'assets', extra));

  // Changed bytes with a matching provenance entry still differ from the pinned inventory.
  const file = `plugin-artifacts/installed/${provenance.targets[1].inventorySha256}/files/node/mf-manifest.json`;
  const original = await readFile(join(incoming, 'assets', file));
  await writeFile(join(incoming, 'assets', file), 'replaced remote entry');
  await built.write(withAsset(file, 'replaced remote entry'));
  await assert.rejects(stage(), new RegExp(`Recorded inventory differs from the staged asset: ${file}`));
  await writeFile(join(incoming, 'assets', file), original);

  // A recorded size or digest that disagrees with the unchanged bytes.
  const entry = provenance.assets.find(asset => asset.path === file);
  for (const wrong of [{ size: entry.size + 1 }, { sha256: '0'.repeat(64) }]) {
    await built.write(record => ({ ...record,
      assets: record.assets.map(asset => (asset.path === file ? { ...asset, ...wrong } : asset)) }));
    await assert.rejects(stage(), /trusted pin or recorded assets/);
  }
  await built.write();
  await stage();
  assert.deepEqual(await readdir(staging), [built.releaseId]);
});

test('hosted verification reviews provenance and the release ID before any HTTPS request', async t => {
  const root = await fixture(t);
  const staging = join(root, 'releases');
  await mkdir(staging);
  const built = await candidate(root);
  const { directory } = await stageReviewedCandidate(built.incoming, staging, built.pin);
  const fetched = [];
  t.mock.method(globalThis, 'fetch', async url => {
    fetched.push(String(url));
    throw new Error('unexpected request');
  });
  const url = releaseId => `https://127.0.0.1:1/${releaseId}/${companionName}`;
  await assert.rejects(verifyHostedCandidate(directory, url('tracedecay-v1'), built.pin), /must use the reviewed release ID/);
  await assert.rejects(verifyHostedCandidate(directory, `http://127.0.0.1:1/${built.releaseId}/${companionName}`, built.pin),
    /credential-free HTTPS/);
  // A staged release whose provenance was later rewritten is not verified against the origin.
  const tampered = join(root, 'tampered');
  await cp(directory, tampered, { recursive: true });
  const provenance = join(tampered, 'provenance.json');
  await rm(provenance, { force: true });
  await writeFile(provenance, canonicalArtifactJson({ ...built.provenance, targets: [] }));
  await assert.rejects(verifyHostedCandidate(tampered, url(built.releaseId), built.pin), /one qualified record for each/);
  assert.deepEqual(fetched, []);
  await assert.rejects(verifyHostedCandidate(directory, url(built.releaseId), built.pin), /unexpected request/);
  assert.equal(fetched.length, 1);
});

const pinOfRelease = (number, change = {}) => ({ ...pinFor({ releaseId: `tracedecay-v${number}`,
  traceDecayRevision: 'a'.repeat(40), companionSha256: 'b'.repeat(64), archiveSha256: 'c'.repeat(64) }), ...change });

test('the pin file accepts only complete, increasing release pins', async () => {
  assert.ok(await readPins());
  const pins = (...releases) => ({ format: 1, releases });
  const both = checkedPins(pins(pinOfRelease(40), pinOfRelease(41)));
  assert.equal(selectPin(both, 'tracedecay-v41').previous.releaseId, 'tracedecay-v40');
  assert.equal(selectPin(both, 'tracedecay-v40').previous, undefined);
  assert.equal(selectPin(both, 'tracedecay-v42').previous.releaseId, 'tracedecay-v41');
  for (const releases of [[pinOfRelease(40), pinOfRelease(40)], [pinOfRelease(41), pinOfRelease(40)]])
    assert.throws(() => checkedPins(pins(...releases)), /must increase and never repeat/);
  for (const change of [{ companionSha256: 'B'.repeat(64) }, { archiveSha256: undefined }, { traceDecayRevision: 'a' },
    { releaseId: 'v40' }, { url: 'https://example.com/tracedecay-v40-companion.tar' }, { note: 'extra' }])
    assert.throws(() => checkedPins(pins(pinOfRelease(40, change))), /A companion pin needs exactly/);
  const { url: _url, ...built } = pinOfRelease(41);
  assert.equal(requirePinned(both, built).releaseId, 'tracedecay-v41');
  assert.throws(() => requirePinned(both, { ...built, releaseId: 'tracedecay-v42' }), /No reviewed pin names tracedecay-v42/);
  for (const [field, value] of [['companionSha256', 'd'.repeat(64)], ['archiveSha256', 'd'.repeat(64)],
    ['traceDecayRevision', 'd'.repeat(40)]])
    assert.throws(() => requirePinned(both, { ...built, [field]: value }), new RegExp(`names a different ${field}`));
});

test('a packed candidate has reproducible bytes and is reviewed again after an HTTPS download',
  { timeout: 60_000 }, async t => {
    const root = await fixture(t);
    const { incoming, pin: companionSha256, releaseId } = await candidate(root);
    const outputs = [join(root, 'packed-1'), join(root, 'packed-2')];
    for (const output of outputs) {
      await mkdir(output);
      await utimes(join(incoming, 'provenance.json'), new Date(), new Date(outputs.indexOf(output) * 1e6));
      await packCandidate(incoming, output, companionSha256);
    }
    const archive = join(outputs[0], archiveName(releaseId));
    const pin = JSON.parse(await readFile(join(outputs[0], 'pin.json')));
    assert.deepEqual(pin, JSON.parse(await readFile(join(outputs[1], 'pin.json'))));
    assert.equal(await fileSha256(archive), pin.archiveSha256);
    await assert.rejects(packCandidate(incoming, root, '0'.repeat(64)), /trusted SHA-256 pin/);

    // GitHub answers with a redirect to its storage host.
    let fault;
    const { server, cert, origin } = await selfSignedServer(root, async (req, res) => {
      if (req.url === '/release.tar') return res.writeHead(302, { location: '/storage' }).end();
      if (fault === 'missing') return res.writeHead(404).end();
      const bytes = await readFile(archive);
      if (fault === 'changed') bytes[600] ^= 1;
      res.end(fault === 'truncated' ? bytes.subarray(0, 4096) : bytes);
    });
    t.after(() => { server.closeAllConnections(); server.close(); });
    const output = join(root, 'opened');
    const verify = (source = `${origin}/release.tar`, archiveSha256 = pin.archiveSha256, companion = companionSha256) =>
      run(process.execPath, [script, 'verify-hosted', source, archiveSha256, companion, output],
        { env: { PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: cert } });
    for (const [failure, error] of [['missing', /HTTP 404/], ['changed', /archive differs from its trusted/],
      ['truncated', /archive differs from its trusted/]]) {
      fault = failure;
      await assert.rejects(verify(), error);
      assert.equal(existsSync(output), false);
    }
    fault = undefined;
    await assert.rejects(verify(undefined, '0'.repeat(64)), /archive differs from its trusted/);
    await assert.rejects(verify(undefined, undefined, '0'.repeat(64)), /companion differs from the trusted/);
    await assert.rejects(verify('http://127.0.0.1:1/release.tar'), /credential-free HTTPS/);
    assert.equal(existsSync(output), false);
    const opened = JSON.parse((await verify()).stdout);
    assert.deepEqual([opened.releaseId, opened.companionSha256, opened.directory],
      [releaseId, companionSha256, join(output, 'assets')]);
    await stageReviewedCandidate(output, outputs[1], companionSha256);
    await assert.rejects(verify(), /Choose a new directory/);
    // A dry run opens its local archive with the same command.
    await rm(output, { recursive: true });
    assert.deepEqual(JSON.parse((await verify(archive)).stdout), { ...opened, source: archive });
    assert.deepEqual((await readdir(root)).filter(name => name.startsWith('.companion-')), []);
  });

// Keeps releases the way GitHub does: drafts have no tag, publishing creates
// it, and asset digests come from the bytes received.
async function releaseHost(t, { immutable = true } = {}) {
  const host = { releases: [], tags: {}, writes: [], immutable };
  let nextId = 1;
  const server = createHttpServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname.replace('/repos/ScriptedAlchemy/tracedecay', '');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const reply = (status, value) => res.writeHead(status, { 'content-type': 'application/json' }).end(value && JSON.stringify(value));
    if (req.method !== 'GET') host.writes.push(`${req.method} ${path}`);
    const release = host.releases.find(item => path.startsWith(`/releases/${item.id}`));
    if (req.method === 'GET' && path === '/releases')
      return reply(200, host.releases.slice((url.searchParams.get('page') - 1) * 100, url.searchParams.get('page') * 100));
    if (req.method === 'GET' && path.startsWith('/git/ref/tags/')) {
      const sha = host.tags[path.slice('/git/ref/tags/'.length)];
      return sha ? reply(200, { object: { sha } }) : reply(404, {});
    }
    if (req.method === 'POST' && path === '/releases') {
      const created = { ...JSON.parse(body), id: nextId++, assets: [] };
      created.upload_url = `http://127.0.0.1:${server.address().port}/repos/ScriptedAlchemy/tracedecay/releases/${created.id}/assets{?name,label}`;
      host.releases.push(created);
      return reply(201, created);
    }
    if (req.method === 'DELETE') {
      for (const item of host.releases) item.assets = item.assets.filter(asset => !path.endsWith(`/assets/${asset.id}`));
      return reply(204);
    }
    if (req.method === 'POST' && host.failUpload) return reply(502, {});
    if (req.method === 'POST') {
      const stored = host.corrupt ? body.subarray(1) : body;
      release.assets.push({ id: nextId++, name: url.searchParams.get('name'), state: 'uploaded', size: stored.length,
        digest: `sha256:${sha256(stored)}` });
      return reply(201, release.assets.at(-1));
    }
    Object.assign(release, JSON.parse(body), { immutable: host.immutable });
    host.tags[release.tag_name] = release.target_commitish;
    return reply(200, release);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return Object.assign(host, { options: { api: `http://127.0.0.1:${server.address().port}`, token: 'synthetic' } });
}

async function pinnedArchive(root) {
  const { incoming, pin: companionSha256, releaseId } = await candidate(root);
  const archive = join(root, archiveName(releaseId));
  const { archiveSha256, size } = await packArchive(incoming, archive);
  const pin = pinFor({ releaseId, traceDecayRevision: source.traceDecayRevision, companionSha256, archiveSha256 });
  return { archive, pin, size, releaseId, tag: releaseTag(releaseId), pins: { format: 1, releases: [pin] } };
}

test('publication needs the reviewed pin, publishes once and is safe to rerun', async t => {
  const root = await fixture(t);
  const { archive, pin, pins, size, releaseId, tag } = await pinnedArchive(root);
  const host = await releaseHost(t);
  // Unrelated releases fill the first page.
  host.releases.push(...Array.from({ length: 100 }, (_, id) => ({ id: `other-${id}`, tag_name: `v1.0.0-beta.${id}`, assets: [] })));
  const publish = (file = archive, reviewed = pins) => publishRelease(reviewed, releaseId, file, host.options);
  await assert.rejects(publish(archive, { format: 1, releases: [] }), /No reviewed pin names/);
  const changed = join(root, 'changed.tar');
  await writeFile(changed, 'other bytes');
  await assert.rejects(publish(changed), /differs from its reviewed pin/);
  assert.deepEqual(host.writes, []);
  assert.deepEqual(await releaseState(pin, size, host.options), { state: 'unused' });

  // An upload that fails leaves a draft, which the rerun resumes.
  host.failUpload = true;
  await assert.rejects(publish(), /HTTP 502/);
  host.failUpload = false;
  const draft = host.releases.at(-1);
  assert.equal(draft.draft, true);
  draft.assets.push({ id: 'partial', name: archiveName(releaseId), state: 'starter', size: 0 });
  assert.deepEqual(await publish(), { state: 'published', url: pin.url });
  assert.equal(host.releases.filter(release => release.tag_name === tag).length, 1);
  assert.deepEqual([draft.draft, draft.prerelease, draft.make_latest, draft.assets.length], [false, true, 'false', 1]);
  assert.equal(host.tags[tag], pin.traceDecayRevision);
  const writes = host.writes.length;
  assert.deepEqual(await publish(), { state: 'published', url: pin.url });
  assert.equal(host.writes.length, writes);
});

test('a used release ID is never published again with other bytes', async t => {
  const root = await fixture(t);
  const { archive, pin, pins, releaseId, tag } = await pinnedArchive(root);
  const asset = async () => ({ id: 'asset', name: archiveName(releaseId), state: 'uploaded', size: (await stat(archive)).size,
    digest: `sha256:${pin.archiveSha256}` });
  const refused = async (prepare, error) => {
    const host = await releaseHost(t);
    await prepare(host);
    await assert.rejects(publishRelease(pins, releaseId, archive, host.options), error);
    assert.deepEqual(host.writes, []);
  };
  const existing = (host, change, tagged = true) => {
    host.releases.push({ id: 'existing', tag_name: tag, draft: false, immutable: true,
      target_commitish: pin.traceDecayRevision, assets: [], ...change });
    if (tagged) host.tags[tag] = pin.traceDecayRevision;
  };
  const different = /already published with different bytes/;
  await refused(async host => existing(host, { assets: [{ ...await asset(), digest: `sha256:${'0'.repeat(64)}` }] }), different);
  await refused(host => existing(host, {}), different);
  await refused(async host => existing(host, { assets: [await asset(), { ...await asset(), name: 'extra' }] }), different);
  await refused(async host => existing(host, { assets: [await asset()], immutable: false }), /does not report it as immutable/);
  await refused(host => { host.tags[tag] = 'f'.repeat(40); }, /already names another commit/);
  await refused(host => { host.tags[tag] = pin.traceDecayRevision; }, /was used before/);
  const draft = /holds a different commit or bytes/;
  await refused(host => existing(host, { draft: true, target_commitish: 'f'.repeat(40) }, false), draft);
  await refused(async host => existing(host, { draft: true, assets: [{ ...await asset(), size: 1 }] }, false), draft);
  await refused(host => { existing(host, { draft: true }, false); existing(host, { draft: true }, false); }, /Several drafts/);

  // Damaged storage is caught while the release is still a draft.
  const corrupt = await releaseHost(t);
  corrupt.corrupt = true;
  await assert.rejects(publishRelease(pins, releaseId, archive, corrupt.options), /different commit or bytes/);
  assert.equal(corrupt.releases[0].draft, true);
  assert.deepEqual(corrupt.tags, {});
  const mutable = await releaseHost(t, { immutable: false });
  await assert.rejects(publishRelease(pins, releaseId, archive, mutable.options), /does not report it as immutable/);
});

test('the publish command stops before any request until the operator confirms immutable releases', async () => {
  await assert.rejects(run(process.execPath, [join(import.meta.dirname, '../companion-release.mjs'), 'publish', 'tracedecay-v40', 'x'],
    { env: { PATH: process.env.PATH } }), /Turn on immutable releases/);
});

// The real merge needs the emitted remotes and worker helper, so this runs
// where a native build exists, as in the macOS remotes job.
const nativeBuild = existsSync(join(dist, 'native-build.json'));
test('assembly merges qualified handoffs, and a new run or attempt cannot restage the release ID',
  { skip: !t3 || !nativeBuild, timeout: 180_000 }, async t => {
    const root = await fixture(t);
    const t3Runtimes = { node: JSON.parse(await readFile(join(t3, 'package.json'))).engines.node,
      electron: JSON.parse(await readFile(join(t3, 'apps/desktop/package.json'))).dependencies.electron };
    assert.equal(process.versions.node, t3Runtimes.node, 'Run assembly under the Node version T3 declares.');
    const addons = { 'darwin-arm64': ['darwin', 'arm64', machO(0x0100000c)],
      'linux-x64-glibc': ['linux', 'x64', elf(0x3e, { needed: ['libc.so.6'] })], 'win32-x64': ['win32', 'x64', pe()] };
    const inputs = attempt => join(root, `inputs-${attempt}`);
    const pins = {};
    for (const target of advertisedTargets) {
      const [platform, architecture, addon] = addons[target];
      const build = await syntheticBuild(dist, root, `build-${target}`, platform, architecture, gzipSync(addon));
      const companion = join(inputs(1), target, 'companion');
      await mkdir(dirname(companion), { recursive: true });
      const packaged = await packageRelease(t3, companion, { dist: build, expectedTarget: target });
      pins[target] = packaged.companion.sha256;
      const [variant] = await pinnedVariants({ directory: companion, pin: pins[target] });
      assert.equal(pinOf(variant), pins[target]);
      await handoff(join(inputs(1), target), variant,
        { node: receiptFor(variant, 'node', t3Runtimes), electron: receiptFor(variant, 'electron', t3Runtimes) });
    }
    const assemble = (directory, output, env = workflow) =>
      run(process.execPath, [script, 'assemble', t3, directory, output], { env: { PATH: process.env.PATH, ...env } });

    // A handoff whose build record names another run is refused before merging.
    const linux = join(inputs(1), 'linux-x64-glibc');
    const record = await readFile(join(linux, 'build-provenance.json'));
    await rm(join(linux, 'build-provenance.json'));
    await writeFile(join(linux, 'build-provenance.json'), canonicalArtifactJson({ ...JSON.parse(record), runId: '8' }));
    await mkdir(join(root, 'refused'));
    await assert.rejects(assemble(inputs(1), join(root, 'refused')), /Build provenance differs for linux-x64-glibc/);
    await rm(join(linux, 'build-provenance.json'));
    await writeFile(join(linux, 'build-provenance.json'), record);
    assert.deepEqual(await readdir(join(root, 'refused')), []);

    await mkdir(join(root, 'candidates-1'));
    const assembled = JSON.parse((await assemble(inputs(1), join(root, 'candidates-1'))).stdout);
    const provenance = JSON.parse(await readFile(join(assembled.directory, 'provenance.json')));
    assert.deepEqual(provenance.source, source);
    assert.deepEqual(provenance.runtimes, t3Runtimes);
    assert.deepEqual(provenance.targets.map(item => item.build.target), advertisedTargets);
    assert.deepEqual(provenance.targets.map(item => item.build.companionSha256), advertisedTargets.map(target => pins[target]));
    const packed = join(root, 'packed');
    await mkdir(packed);
    const { archive, pin } = await packCandidate(assembled.directory, packed, assembled.companionSha256);
    const opened = await verifyArchive(archive, pin.archiveSha256, pin.companionSha256, join(root, 'opened'));
    assert.deepEqual([opened.releaseId, pin.traceDecayRevision], [assembled.releaseId, source.traceDecayRevision]);
    const staging = join(root, 'releases');
    await mkdir(staging);
    const staged = await stageReviewedCandidate(assembled.directory, staging, assembled.companionSha256);
    assert.equal(staged.releaseId, assembled.releaseId);

    // The same handoffs recorded by attempt 2 produce identical assets but different provenance.
    const retry = { ...workflow, GITHUB_RUN_ATTEMPT: '2' };
    for (const target of advertisedTargets) {
      const directory = join(inputs(2), target);
      await cp(join(inputs(1), target), directory, { recursive: true });
      await rm(join(directory, 'build-provenance.json'));
      const [variant] = await pinnedVariants({ directory: join(directory, 'companion'), pin: pins[target] });
      await handoff(directory, variant, { node: receiptFor(variant, 'node', t3Runtimes),
        electron: receiptFor(variant, 'electron', t3Runtimes) }, retry);
    }
    await assert.rejects(assemble(inputs(2), join(root, 'candidates-1'), retry), /already exists with different bytes/);
    await mkdir(join(root, 'candidates-2'));
    const second = JSON.parse((await assemble(inputs(2), join(root, 'candidates-2'), retry)).stdout);
    assert.equal(second.companionSha256, assembled.companionSha256);
    await assert.rejects(stageReviewedCandidate(second.directory, staging, second.companionSha256),
      /already exists with different bytes/);
  });
