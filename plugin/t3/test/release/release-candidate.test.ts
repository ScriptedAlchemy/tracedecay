import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import type { RequestListener } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { rs, test, type TestContext } from '@rstest/core';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { canonicalArtifactJson } from '@t3tools/plugin-api/artifacts';
import { companionManifest, companionName, pinnedVariants, sha256, targetKey, workerResources } from '../../distribution.mjs';
import { advertisedTargets, checkedPins, packageFile, packageName, readPins, requirePinned, selectPin }
  from '../../companion-release.mjs';
import { packageRelease as packRelease } from '../../package.mjs';
import { expectedImpact, expectedQuery, isolationCheck, receiptKind, requiredChecks } from '../../qualification.mjs';
import { packCandidate, stageImmutableCandidate, stageReviewedCandidate, verifyHostedCandidate, verifyPackages }
  from '../../release-candidate.mjs';
import { traceDecayRelease } from '../../src/release.ts';
import { identity } from '../../src/schema.ts';
import { elf, machO, pe, syntheticBuild } from '../syntheticTargets.mjs';

type Variant = Omit<Awaited<ReturnType<typeof pinnedVariants>>[number], 'directory'>;
type Target = Awaited<ReturnType<typeof handoff>>;
type Provenance = {
  format: number;
  releaseId: string;
  source: Record<string, unknown>;
  runtimes: typeof runtimes;
  companionSha256: string;
  targets: Target[];
  assets: { path: string; size: number; sha256: string }[];
};
type Change = (record: Provenance) => unknown;
const packageRelease: (t3: string, output: string, options: { dist: string; expectedTarget: string }) =>
  ReturnType<typeof packRelease> = packRelease;

const run = promisify(execFile);
const script = join(import.meta.dirname, '../../release-candidate.mjs');
const t3 = process.env.T3_ROOT;
const dist = process.env.TD_BUILD_DIST ?? new URL('../../dist/', import.meta.url).pathname;

const fixture = async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'tracedecay-release-candidate-'));
  t.onTestFinished(() => rm(root, { force: true, recursive: true }));
  return root;
};

// SYNTHETIC FIXTURES. No value here names a real commit, Actions run, runner,
// receipt or production pin. They exercise the record, assembly and review rules.
const workflow = { ENGINE_REVISION: 'e'.repeat(40), GITHUB_SHA: 'a'.repeat(40), T3_PIN_SHA: 'b'.repeat(40), GITHUB_RUN_ID: '7',
  GITHUB_RUN_ATTEMPT: '1', GITHUB_REPOSITORY: 'ScriptedAlchemy/tracedecay' };
const source = { traceDecayRevision: workflow.GITHUB_SHA, t3Revision: workflow.T3_PIN_SHA, runId: '7', attempt: '1',
  repository: workflow.GITHUB_REPOSITORY };
const runtimes = { node: '26.14.0', electron: '44.12.2' };
const sdkArchiveSha256 = 'd'.repeat(64);
const pinOf = (variant: Variant) => sha256(canonicalArtifactJson(companionManifest([variant])));
const expectedPeer = { operation: 'symbols', name: 'refund', path: 'src/refund.ts',
  sourceDigest: sha256('export function refund(order: number[]) {\n  return order.length;\n}\n') };

const receiptFor = (variant: Variant, kind: 'node' | 'electron', versions = runtimes) => ({
  format: 1, kind: receiptKind, result: 'pass', pluginId: variant.release.pluginId, releaseId: variant.release.releaseId,
  target: targetKey(variant), minNapi: variant.minNapi, inventorySha256: variant.inventorySha256,
  companionSha256: pinOf(variant), descriptorSha256: sha256(canonicalArtifactJson(variant.release)),
  resources: Object.fromEntries(workerResources(variant.release).map(resource => [resource.localId, resource.sha256])),
  runtime: { kind, node: kind === 'node' ? versions.node : '24.0.0', ...(kind === 'electron' && { electron: versions.electron }),
    platform: variant.platform, architecture: variant.architecture,
    ...(variant.libc !== undefined && { libc: variant.libc }), napi: 10 },
  checks: [...requiredChecks], impact: expectedImpact, query: { ...expectedQuery, ms: 5, firstReplyMs: 2 },
  isolation: { projects: 2, sharedStage: true, peer: { ...expectedPeer, ms: 5, firstReplyMs: 2 } },
});

const writeText = async (file: string, bytes: string | Buffer) => {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, bytes);
};

// One producer's handoff, as the workflow uploads it: the single-target
// companion, its pin, both receipts, then the build record from `record`.
async function handoff<Receipts extends Partial<Record<'node' | 'electron', ReturnType<typeof receiptFor>>>>(
  directory: string, variant: Variant, receipts: Receipts, env: NodeJS.ProcessEnv = workflow,
) {
  await writeText(join(directory, 'manifest.sha256'), pinOf(variant) + '\n');
  for (const [kind, receipt] of Object.entries(receipts))
    await writeText(join(directory, `${kind}-receipt.json`), canonicalArtifactJson(receipt));
  const target = targetKey(variant);
  await run(process.execPath, [script, 'record', directory, target, ...(target === 'darwin-arm64' ? [sdkArchiveSha256] : [])],
    { env: { PATH: process.env.PATH, ...env } });
  const build: Record<string, unknown> = JSON.parse(await readFile(join(directory, 'build-provenance.json'), 'utf8'));
  return { build,
    inventorySha256: variant.inventorySha256, receipts };
}

function syntheticVariant(platform: 'darwin' | 'linux' | 'win32', architecture: 'arm64' | 'x64', libc: string | undefined, marker: string) {
  const worker = { platforms: [platform] as const, architectures: [architecture] as const, size: 1, maxInputBytes: 1, maxFrameBytes: 1 };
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

// A reviewable candidate built from four synthetic producer handoffs. The
// T3 artifact store cannot acquire these inventories, so this candidate skips
// the merge. The assembly test below runs the real merge.
async function candidate(root: string) {
  const built = [syntheticVariant('darwin', 'arm64', undefined, 'a'), syntheticVariant('linux', 'arm64', 'glibc', 'd'),
    syntheticVariant('linux', 'x64', 'glibc', 'b'),
    syntheticVariant('win32', 'x64', undefined, 'c')];
  const [mac, arm, linux, windows] = built;
  const variants = [mac!.variant, arm!.variant, linux!.variant, windows!.variant] as const;
  const payloads: Record<string, string> = { [companionName]: canonicalArtifactJson(companionManifest(variants)),
    ...Object.assign({}, ...built.map(item => item.files)) };
  const pin = sha256(payloads[companionName]!);
  const targets: Provenance['targets'] = [];
  for (const variant of variants)
    targets.push(await handoff(join(root, 'handoff', targetKey(variant)), variant,
      { node: receiptFor(variant, 'node'), electron: receiptFor(variant, 'electron') }));
  const assets = Object.keys(payloads).sort()
    .map(path => ({ path, size: Buffer.byteLength(payloads[path]!), sha256: sha256(payloads[path]!) }));
  const provenance: Provenance = { format: 1, releaseId: variants[0].release.releaseId, source, runtimes, companionSha256: pin,
    targets, assets };
  const incoming = join(root, 'incoming');
  for (const [path, bytes] of Object.entries(payloads)) await writeText(join(incoming, 'assets', path), bytes);
  const write = async (change?: Change) => writeFile(join(incoming, 'provenance.json'),
    canonicalArtifactJson(change ? change(structuredClone(provenance)) : provenance));
  await write();
  return { incoming, payloads, pin, variants, provenance, write, releaseId: provenance.releaseId };
}

async function selfSignedServer(root: string, handler: RequestListener) {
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
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { server, cert, origin: `https://127.0.0.1:${address.port}` };
}

test('immutable staging retries identical bytes, rejects replacements and discards failed writes', async t => {
  const root = await fixture(t);
  const output = join(root, 'tracedecay-fixture');
  const stage = (bytes: string) => stageImmutableCandidate(output, async (directory: string) => {
    await writeFile(join(directory, 'asset'), bytes);
  });
  await assert.rejects(stageImmutableCandidate(output, async (directory: string) => {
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
  assert.deepEqual(record.build, { ...source, target: 'win32-x64', companionSha256: pinOf(variant),
    engineRevision: workflow.ENGINE_REVISION });
  for (const missing of Object.keys(workflow)) {
    const env = { ...workflow, [missing]: undefined };
    await assert.rejects(handoff(join(root, missing), variant, {}, env), /canonical Actions run and attempt|Set ENGINE_REVISION/);
  }
  await assert.rejects(handoff(join(root, 'fork'), variant, {}, { ...workflow, GITHUB_REPOSITORY: 'fork/tracedecay' }),
    /canonical Actions run and attempt/);
});

test('staged companion and asset bytes are acquired over HTTPS before handing off the reviewed pin',
  { timeout: 30_000 }, async t => {
    const root = await fixture(t);
    const { incoming, payloads, pin, provenance, releaseId } = await candidate(root);
    const inventory = `plugin-artifacts/installed/${provenance.targets[0]!.inventorySha256}/inventory.json`;
    const staging = join(root, 'releases');
    await mkdir(staging);
    await assert.rejects(stageReviewedCandidate(incoming, staging, '0'.repeat(64)), /trusted SHA-256 pin/);
    const { directory } = await stageReviewedCandidate(incoming, staging, pin);
    const canonicalProvenance = canonicalArtifactJson(provenance);
    await writeFile(join(incoming, 'provenance.json'), canonicalProvenance + '\n');
    await stageReviewedCandidate(incoming, staging, pin);
    assert.equal(await readFile(join(directory, 'assets', companionName), 'utf8'), payloads[companionName]!);
    const stagedProvenance = await readFile(join(directory, 'provenance.json'), 'utf8');
    assert.equal(stagedProvenance, canonicalProvenance);
    assert.deepEqual(JSON.parse(stagedProvenance), provenance);
    const prefix = '/' + releaseId + '/';
    const paths: string[] = [];
    let fault: 'missing' | 'redirect' | 'changed' | 'truncated' | undefined;
    const { server, cert, origin } = await selfSignedServer(root, async (req, res) => {
      assert.ok(req.url);
      paths.push(req.url);
      const path = req.url.slice(prefix.length);
      if (!req.url.startsWith(prefix) || !(path in payloads)) return res.writeHead(404).end();
      if (path === inventory && fault === 'missing') return res.writeHead(404).end();
      if (path === inventory && fault === 'redirect') return res.writeHead(302, { location: prefix + companionName }).end();
      const bytes = await readFile(join(directory, 'assets', path));
      if (path === inventory && fault === 'changed') bytes[0] = bytes[0]! ^ 1;
      res.end(bytes);
    });
    t.onTestFinished(() => { server.closeAllConnections(); server.close(); });
    const url = `${origin}${prefix}${companionName}`;
    const verify = (expected = pin) => run(process.execPath, [script, 'verify-hosted', directory, url, expected],
      { env: { PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: cert } });
    await assert.rejects(verify('0'.repeat(64)), /trusted SHA-256 pin/);
    assert.deepEqual(paths, []);
    assert.deepEqual(JSON.parse((await verify()).stdout),
      { manifestUrl: url, releaseId, companionSha256: pin, assets: Object.keys(payloads).length });
    assert.deepEqual(paths.slice().sort(), Object.keys(payloads).sort().map(path => prefix + path));
    for (const [failure, error] of [['missing', /HTTP 404/], ['redirect', /fetch failed/], ['changed', /Staged asset differs/]] as const) {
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
  const refused = async (change: Change, error: RegExp) => {
    await built.write(change);
    await assert.rejects(stage(), error);
  };
  const target = (index: number, change: (item: Target) => unknown): Change => (record: Provenance) => ({ ...record,
    targets: record.targets.map((item, i) => i === index ? change(item) : item),
  });
  await rm(join(incoming, 'provenance.json'));
  await assert.rejects(stage(), /ENOENT/);
  await built.write();
  await stage();
  const sourceError = /canonical Actions run and attempt/;
  const runtimeError = /exact Node and Electron versions/;
  const targetsError = /one qualified record for each/;
  for (const [field, error] of [['source', sourceError], ['runtimes', runtimeError], ['targets', targetsError]] as const)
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
  await refused(record => ({ ...record, targets: [record.targets[1], record.targets[0], ...record.targets.slice(2)] }),
    /darwin-arm64 record differs from the pinned inventory/);
  await refused(target(3, item => ({ ...item, inventorySha256: 'f'.repeat(64) })), /win32-x64 record differs/);
  await refused(target(1, item => ({ ...item, note: 'extra' })), /linux-arm64-glibc record differs/);
  // Every per-target pin must be the variant's own single-target companion.
  const forged = 'f'.repeat(64);
  await refused(target(0, item => ({ ...item, build: { ...item.build, companionSha256: forged },
    receipts: { node: { ...item.receipts.node, companionSha256: forged },
      electron: { ...item.receipts.electron, companionSha256: forged } } })), /Build provenance differs for darwin-arm64/);
  await refused(target(1, item => ({ ...item, build: { ...item.build, companionSha256: pinOf(variants[3]) } })),
    /Build provenance differs for linux-arm64-glibc/);
  await refused(target(3, item => ({ ...item, receipts: { ...item.receipts,
    node: { ...item.receipts.node, companionSha256: pinOf(variants[0]) } } })), /Expected node .* win32-x64/);
  await refused(target(1, item => ({ ...item, build: { ...item.build, runId: '8' } })), /Build provenance differs/);
  await refused(target(1, item => ({ ...item, build: { ...item.build, sdkArchiveSha256 } })), /Build provenance differs/);
  for (const engineRevision of [undefined, 'main'])
    await refused(target(1, item => ({ ...item, build: { ...item.build, engineRevision } })), /Build provenance differs/);
  await refused(target(0, item => ({ ...item, build: { ...item.build, sdkArchiveSha256: undefined } })),
    /Build provenance differs/);
  await refused(target(0, item => ({ ...item, build: { ...item.build, sdkArchiveSha256: [sdkArchiveSha256] } })),
    /Build provenance differs for darwin-arm64/);
  await refused(target(1, item => ({ ...item, receipts: { node: item.receipts.node } })),
    /Expected exactly the node and electron receipts/);
  await refused(target(1, item => ({ ...item, receipts: { ...item.receipts, browser: item.receipts.node } })),
    /Expected exactly the node and electron receipts/);
  await refused(target(3, item => ({ ...item, receipts: { ...item.receipts,
    electron: receiptFor(variants[3], 'electron', { ...runtimes, electron: '43.0.0' }) } })), /Expected electron 44.12.2/);
  await refused(target(0, item => ({ ...item, receipts: { ...item.receipts,
    electron: { ...item.receipts.electron, result: 'fail' } } })), /Unqualified targets: darwin-arm64/);
  await refused(target(0, item => ({ ...item, receipts: { ...item.receipts, electron: { ...item.receipts.electron,
    checks: item.receipts.electron!.checks.filter(check => check !== isolationCheck) } } })), /Unqualified targets: darwin-arm64/);
  // A receipt from the right runtime for another target cannot stand in.
  await refused(target(1, item => ({ ...item, receipts: { ...item.receipts,
    node: { ...receiptFor(variants[0], 'node'), companionSha256: pinOf(variants[1]) } } })), /Unqualified targets: linux-arm64-glibc/);
  assert.deepEqual(await readdir(staging), [built.releaseId]);
});

test('staging binds every asset to the pinned inventories, not only to provenance', async t => {
  const root = await fixture(t);
  const staging = join(root, 'releases');
  await mkdir(staging);
  const built = await candidate(root);
  const { incoming, pin, provenance } = built;
  const stage = () => stageReviewedCandidate(incoming, staging, pin);
  const listed = (path: string, bytes: string | Buffer) => ({ path, size: Buffer.byteLength(bytes), sha256: sha256(bytes) });
  const withAsset = (path: string, bytes: string | Buffer) => (record: Provenance) => ({ ...record,
    assets: [...record.assets.filter(asset => asset.path !== path), listed(path, bytes)]
      .sort((a, b) => (a.path < b.path ? -1 : 1)) });

  // An extra file that provenance lists still lies outside every pinned inventory.
  const extra = `plugin-artifacts/installed/${provenance.targets[0]!.inventorySha256}/files/node/extra.js`;
  await writeText(join(incoming, 'assets', extra), 'extra');
  await built.write(withAsset(extra, 'extra'));
  await assert.rejects(stage(), /assets outside the pinned inventories/);
  await rm(join(incoming, 'assets', extra));

  // Changed bytes with a matching provenance entry still differ from the pinned inventory.
  const file = `plugin-artifacts/installed/${provenance.targets[1]!.inventorySha256}/files/node/mf-manifest.json`;
  const original = await readFile(join(incoming, 'assets', file));
  await writeFile(join(incoming, 'assets', file), 'replaced remote entry');
  await built.write(withAsset(file, 'replaced remote entry'));
  await assert.rejects(stage(), new RegExp(`Recorded inventory differs from the staged asset: ${file}`));
  await writeFile(join(incoming, 'assets', file), original);

  // A recorded size or digest that disagrees with the unchanged bytes.
  const entry = provenance.assets.find(asset => asset.path === file);
  assert.ok(entry);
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
  const fetched: string[] = [];
  rs.spyOn(globalThis, 'fetch').mockImplementation(async url => {
    fetched.push(String(url));
    throw new Error('unexpected request');
  });
  const url = (releaseId: string) => `https://127.0.0.1:1/${releaseId}/${companionName}`;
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

const integrity = (letter: string) => 'sha512-' + letter.repeat(86) + '==';
const pinOfRelease = (number: number, change: Record<string, unknown> = {}) => ({ releaseId: `tracedecay-v1.0.0-beta.${number}`, traceDecayRevision: 'a'.repeat(40),
  companionSha256: 'b'.repeat(64), packages: Object.fromEntries(advertisedTargets.map(target => [target, integrity('c')])),
  ...change });

test('the pin file accepts only complete release pins, each once', async () => {
  const historical = (await readPins()).releases.find((pin: { releaseId: string }) => pin.releaseId === 'tracedecay-v1.0.0-beta.152');
  assert.ok(historical);
  assert.throws(() => checkedPins({ format: 1, releases: [{ ...historical, companionSha256: 'a'.repeat(64) }] }),
    /A companion pin needs exactly/);
  checkedPins({ format: 1, releases: [pinOfRelease(152)] });
  assert.throws(() => checkedPins({ format: 1, releases: [{ ...historical, releaseId: 'tracedecay-v1.0.0-beta.153' }] }),
    /A companion pin needs exactly/);
  const pins = (...releases: unknown[]) => ({ format: 1, releases });
  const both = checkedPins(pins(pinOfRelease(40), pinOfRelease(41)));
  assert.equal(selectPin(both, 'tracedecay-v1.0.0-beta.41').previous.releaseId, 'tracedecay-v1.0.0-beta.40');
  assert.equal(selectPin(both, 'tracedecay-v1.0.0-beta.40').previous, undefined);
  assert.equal(selectPin(both, 'tracedecay-v1.0.0-beta.42').previous.releaseId, 'tracedecay-v1.0.0-beta.41');
  // List order counts, not the version: a stable release may follow a beta of any number.
  assert.equal(selectPin(checkedPins(pins(pinOfRelease(41), pinOfRelease(40))), 'tracedecay-v1.0.0').previous.releaseId, 'tracedecay-v1.0.0-beta.40');
  assert.throws(() => checkedPins(pins(pinOfRelease(40), pinOfRelease(41), pinOfRelease(40))), /must never repeat/);
  const { packages } = pinOfRelease(40);
  const { 'win32-x64': _, ...partial } = packages;
  for (const change of [{ companionSha256: 'B'.repeat(64) }, { packages: undefined }, { packages: partial },
    { packages: { ...packages, 'linux-x64-musl': integrity('c') } }, { packages: { ...packages, 'win32-x64': 'sha1-c' } },
    { traceDecayRevision: 'a' }, { releaseId: 'tracedecay-v40' }, { releaseId: 'tracedecay-v1.0.0+x' }, { note: 'extra' }])
    assert.throws(() => checkedPins(pins(pinOfRelease(40, change))), /A companion pin needs exactly/);
  const built = pinOfRelease(41);
  assert.equal(requirePinned(both, built).releaseId, 'tracedecay-v1.0.0-beta.41');
  assert.throws(() => requirePinned(both, { ...built, releaseId: 'tracedecay-v1.0.0-beta.42' }), /No reviewed pin names tracedecay-v1.0.0-beta.42/);
  for (const [field, value] of [['companionSha256', 'd'.repeat(64)], ['traceDecayRevision', 'd'.repeat(40)]] as const)
    assert.throws(() => requirePinned(both, { ...built, [field]: value }), new RegExp(`names a different ${field}`));
  assert.throws(() => requirePinned(both, { ...built, packages: { ...packages, 'win32-x64': integrity('d') } }),
    /names a different win32-x64 package/);
});

test('the companion carries the version that Release Please set', async () => {
  const root = join(import.meta.dirname, '../../../..');
  const version = (await readFile(join(root, 'version.txt'), 'utf8')).trim();
  assert.equal(identity.releaseId, 'tracedecay-v' + version);
  // Release Please rewrites only a line that carries this mark.
  assert.match(await readFile(join(root, 'plugin/t3/src/schema.ts'), 'utf8'), /releaseId: '.*', \/\/ x-release-please-version$/m);
  for (const config of ['release-please-config.json', 'release-please-config-stable.json']) {
    const { packages } = JSON.parse(await readFile(join(root, config), 'utf8'));
    assert.ok(packages['.']['extra-files'].some((file: { type: string; path: string }) => file.type === 'generic' && file.path === 'plugin/t3/src/schema.ts'), config);
  }
});

test('a packed candidate has reproducible packages and is reviewed again after a registry download',
  { timeout: 120_000 }, async t => {
    const root = await fixture(t);
    const { incoming, pin: companionSha256, releaseId, variants } = await candidate(root);
    const outputs = [join(root, 'packed-1'), join(root, 'packed-2')];
    for (const output of outputs) {
      await mkdir(output);
      await utimes(join(incoming, 'provenance.json'), new Date(), new Date(outputs.indexOf(output) * 1e6));
      await packCandidate(incoming, output, companionSha256);
    }
    const pinFile = join(outputs[0]!, 'pin.json');
    const pin = JSON.parse(await readFile(pinFile, 'utf8'));
    assert.deepEqual(pin, JSON.parse(await readFile(join(outputs[1]!, 'pin.json'), 'utf8')));
    await assert.rejects(packCandidate(incoming, root, '0'.repeat(64)), /trusted SHA-256 pin/);

    // Nobody downloads another target's files, and npm refuses other hosts.
    const file = (target: string) => packageFile(releaseId, target);
    for (const variant of variants) {
      const target = targetKey(variant);
      const { stdout } = await run('tar', ['-tzf', file(target)], { cwd: outputs[0]! });
      const inventory = `package/plugin-artifacts/installed/${variant.inventorySha256}`;
      assert.deepEqual(stdout.trim().split('\n').sort(), ['package/federation-artifacts.json', 'package/package.json',
        `${inventory}/files/node/mf-manifest.json`, `${inventory}/inventory.json`, 'package/provenance.json'].sort());
      const manifest = JSON.parse((await run('tar', ['-xOzf', file(target), 'package/package.json'], { cwd: outputs[0]! })).stdout);
      assert.deepEqual([manifest.name, manifest.version, manifest.os, manifest.cpu, manifest.libc],
        [packageName(target), releaseId.replace('tracedecay-v', ''), [variant.platform], [variant.architecture],
          variant.libc && [variant.libc]]);
    }

    let fault: 'missing' | 'redirect' | 'changed' | 'truncated' | undefined;
    const { server, cert, origin } = await selfSignedServer(root, async (req, res) => {
      const target = advertisedTargets.find(name => req.url?.startsWith(`/@tracedecay/t3-companion-${name}/-/`));
      if (!target || fault === 'missing') return res.writeHead(404).end();
      if (fault === 'redirect') return res.writeHead(302, { location: '/elsewhere' }).end();
      const bytes = await readFile(join(outputs[0]!, file(target)));
      if (fault === 'changed' && target === 'win32-x64') bytes[60] = bytes[60]! ^ 1;
      res.end(fault === 'truncated' ? bytes.subarray(0, 512) : bytes);
    });
    t.onTestFinished(() => { server.closeAllConnections(); server.close(); });
    const output = join(root, 'opened');
    const verify = async (source = origin + '/', change = {}) => {
      const changed = join(root, 'pin-under-test.json');
      await writeFile(changed, JSON.stringify({ ...pin, ...change }));
      return run(process.execPath, [script, 'verify-packages', changed, output, source],
        { env: { PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: cert } });
    };
    for (const [failure, error] of [['missing', /HTTP 404/], ['redirect', /fetch failed/],
      ['changed', /win32-x64 companion package differs/], ['truncated', /companion package differs from its pinned/]] as const) {
      fault = failure;
      await assert.rejects(verify(), error);
      assert.equal(existsSync(output), false);
    }
    fault = undefined;
    await assert.rejects(verify(undefined, { packages: { ...pin.packages, 'darwin-arm64': integrity('d') } }),
      /darwin-arm64 companion package differs/);
    await assert.rejects(verify(undefined, { companionSha256: '0'.repeat(64) }), /companion differs from the trusted/);
    await assert.rejects(verify(undefined, { traceDecayRevision: 'f'.repeat(40) }), /belong to another release or commit/);
    await assert.rejects(verify('http://127.0.0.1:1/'), /HTTPS registry without credentials/);
    assert.equal(existsSync(output), false);
    const opened = JSON.parse((await verify()).stdout);
    assert.deepEqual([opened.releaseId, opened.companionSha256, opened.directory],
      [releaseId, companionSha256, join(output, 'assets')]);
    await stageReviewedCandidate(output, outputs[1]!, companionSha256);
    await assert.rejects(verify(), /Choose a new directory/);
    // A dry run opens its local packages with the same command.
    await rm(output, { recursive: true });
    assert.deepEqual(JSON.parse((await verify(outputs[0]!)).stdout), { ...opened, source: outputs[0]! });
    assert.deepEqual((await readdir(root)).filter(name => name.startsWith('.companion-')), []);

    // The publishing job compares the packages it received with their pin. It reads the pins beside its
    // script, so give a copy its own. The committed ones already name this release once it is published.
    const automation = join(root, 'automation');
    for (const path of ['plugin/t3/companion-release.mjs', 'scripts/publish-npm-packages.mjs'])
      await cp(join(import.meta.dirname, '../../../..', path), join(automation, path));
    const publish = (...releases: unknown[]) => writeFile(join(automation, 'plugin/t3/companion-pins.json'), JSON.stringify({ format: 1, releases }));
    const compare = (directory: string) => run(process.execPath,
      [join(automation, 'plugin/t3/companion-release.mjs'), 'compare', pinFile, directory]);
    await publish();
    assert.match((await compare(outputs[0]!)).stdout, /^pinned=false\npin=\{.*\}\nprevious=\npackages=.*darwin-arm64.*win32-x64/);
    await publish(pin);
    assert.match((await compare(outputs[0]!)).stdout, /^pinned=true\n/);
    await publish({ ...pin, traceDecayRevision: 'f'.repeat(40) });
    await assert.rejects(compare(outputs[0]!), /names a different traceDecayRevision/);
    await publish();
    await writeFile(join(outputs[1]!, file('linux-x64-glibc')), 'other bytes');
    await assert.rejects(compare(outputs[1]!), /linux-x64-glibc package differs from its pin/);
  });

// Targets merge only when they carry the same worker. macOS builds against an
// SDK unpacked outside the checkout, the others against T3 sources inside it.
test('the worker bundle does not depend on where the T3 packages were unpacked', { timeout: 120_000 }, async t => {
  const root = await realpath(await fixture(t));
  const checkout = join(import.meta.dirname, '../../../..');
  const copy = join(root, 'checkout');
  const effect = await realpath(join(checkout, 'plugin/t3/node_modules/effect'));
  for (const path of ['plugin/t3/src', 'plugin/t3/engine.mjs', 'plugin/t3/bundleWorker.mjs', 'dashboard/scripts', 'dashboard/package.json'])
    await cp(join(checkout, path), join(copy, path), { recursive: true });
  await symlink(await realpath(join(checkout, 'dashboard/node_modules')), join(copy, 'dashboard/node_modules'), 'junction');
  await mkdir(join(copy, 'plugin/t3/node_modules'));
  const { bundleWorker } = await import(pathToFileURL(join(copy, 'plugin/t3/bundleWorker.mjs')).href);
  const digests = [];
  for (const packages of [join(root, 'sdk'), join(copy, 't3code')]) {
    await cp(effect, join(packages, 'effect'), { recursive: true });
    const link = join(copy, 'plugin/t3/node_modules/effect');
    await rm(link, { force: true });
    await symlink(join(packages, 'effect'), link, 'junction');
    const worker = await bundleWorker();
    digests.push(sha256(worker));
    // Every reader would parse and retain the compiler's own source. Its license stays readable.
    assert.ok(!worker.includes('function createSourceFile('));
    assert.ok(worker.includes('Copyright (c) Microsoft Corporation.'));
  }
  assert.equal(digests[0], digests[1]);
});

// The real merge needs the emitted remotes and worker helper, so this runs
// where a native build exists, as in the macOS remotes job.
const nativeBuild = existsSync(join(dist, 'native-build.json'));
test.skipIf(!t3 || !nativeBuild)('assembly merges qualified handoffs, and a new run or attempt cannot restage the release ID',
  { timeout: 180_000 }, async t => {
    const root = await fixture(t);
    assert.ok(t3);
    const t3Runtimes = { node: JSON.parse(await readFile(join(t3, 'package.json'), 'utf8')).engines.node,
      electron: JSON.parse(await readFile(join(t3, 'apps/desktop/package.json'), 'utf8')).dependencies.electron };
    assert.equal(process.versions.node, t3Runtimes.node, 'Run assembly under the Node version T3 declares.');
    const addons: Record<string, [string, string, Buffer]> = { 'darwin-arm64': ['darwin', 'arm64', machO(0x0100000c)],
      'linux-arm64-glibc': ['linux', 'arm64', elf(0xb7, { needed: ['libc.so.6'] })],
      'linux-x64-glibc': ['linux', 'x64', elf(0x3e, { needed: ['libc.so.6'] })], 'win32-x64': ['win32', 'x64', pe()] };
    const inputs = (attempt: number) => join(root, `inputs-${attempt}`);
    const pins: Record<string, string> = {};
    for (const target of advertisedTargets) {
      const [platform, architecture, addon] = addons[target]!;
      const build = await syntheticBuild(dist, root, `build-${target}`, platform, architecture, gzipSync(addon));
      const companion = join(inputs(1), target, 'companion');
      await mkdir(dirname(companion), { recursive: true });
      const packaged = await packageRelease(t3, companion, { dist: build, expectedTarget: target });
      pins[target] = packaged.companion.sha256;
      const [variant] = await pinnedVariants({ directory: companion, pin: pins[target]! });
      assert.equal(pinOf(variant!), pins[target]);
      await handoff(join(inputs(1), target), variant!,
        { node: receiptFor(variant!, 'node', t3Runtimes), electron: receiptFor(variant!, 'electron', t3Runtimes) });
    }
    const assemble = (directory: string, output: string, env = workflow) =>
      run(process.execPath, [script, 'assemble', t3, directory, output], { env: { PATH: process.env.PATH, ...env } });

    // A handoff whose build record names another run is refused before merging.
    const linux = join(inputs(1), 'linux-x64-glibc');
    const record = await readFile(join(linux, 'build-provenance.json'));
    await rm(join(linux, 'build-provenance.json'));
    await writeFile(join(linux, 'build-provenance.json'), canonicalArtifactJson({ ...JSON.parse(record.toString()), runId: '8' }));
    await mkdir(join(root, 'refused'));
    await assert.rejects(assemble(inputs(1), join(root, 'refused')), /Build provenance differs for linux-x64-glibc/);
    await rm(join(linux, 'build-provenance.json'));
    await writeFile(join(linux, 'build-provenance.json'), record);
    assert.deepEqual(await readdir(join(root, 'refused')), []);

    await mkdir(join(root, 'candidates-1'));
    const assembled = JSON.parse((await assemble(inputs(1), join(root, 'candidates-1'))).stdout);
    const provenance: Provenance = JSON.parse(await readFile(join(assembled.directory, 'provenance.json'), 'utf8'));
    assert.deepEqual(provenance.source, source);
    assert.deepEqual(provenance.runtimes, t3Runtimes);
    assert.deepEqual(provenance.targets.map(item => item.build.target), advertisedTargets);
    assert.deepEqual(provenance.targets.map(item => item.build.companionSha256), advertisedTargets.map(target => pins[target]));
    const packed = join(root, 'packed');
    await mkdir(packed);
    const pin = await packCandidate(assembled.directory, packed, assembled.companionSha256);
    const opened = await verifyPackages(pin, packed, join(root, 'opened'));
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
      const [variant] = await pinnedVariants({ directory: join(directory, 'companion'), pin: pins[target]! });
      await handoff(directory, variant!, { node: receiptFor(variant!, 'node', t3Runtimes),
        electron: receiptFor(variant!, 'electron', t3Runtimes) }, retry);
    }
    await assert.rejects(assemble(inputs(2), join(root, 'candidates-1'), retry), /already exists with different bytes/);
    await mkdir(join(root, 'candidates-2'));
    const second = JSON.parse((await assemble(inputs(2), join(root, 'candidates-2'), retry)).stdout);
    assert.equal(second.companionSha256, assembled.companionSha256);
    await assert.rejects(stageReviewedCandidate(second.directory, staging, second.companionSha256),
      /already exists with different bytes/);
  });
