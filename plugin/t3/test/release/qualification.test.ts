import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from '@rstest/core';
import { canonicalArtifactJson } from '@t3tools/plugin-api/artifacts';
import { companionName, hostTarget, pinnedVariants, targetKey } from '../../distribution.mjs';
import { checkDistribution, expectedImpact, expectedQuery, isolationCheck, probeRuntime, qualifyDistribution, receiptKind, requireQualified, requiredChecks }
  from '../../qualification.mjs';
import { traceDecayRelease } from '../../src/release.ts';

const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const resources = (platform: 'darwin' | 'linux' | 'win32', architecture: 'arm64' | 'x64'): Parameters<typeof traceDecayRelease>[2] => [{ localId: 'engine', kind: 'node-worker', path: 'engine.mjs',
  protocol: 'query-v3', size: 1, sha256: '1'.repeat(64), platforms: [platform], architectures: [architecture],
  maxInputBytes: 65536, maxFrameBytes: 65536 }, { localId: 'addon', kind: 'data', path: 'engine.node.gz', size: 1,
  sha256: '0'.repeat(64), platforms: [platform], architectures: [architecture], maxInputBytes: 65536, maxFrameBytes: 65536,
  gzip: { size: 1, sha256: '2'.repeat(64) } }];
const variant = (platform: 'darwin' | 'linux' | 'win32', architecture: 'arm64' | 'x64', libc: string | undefined, inventory: string) => ({ platform, architecture, libc, minNapi: 8,
  release: traceDecayRelease('n', 'w', resources(platform, architecture)), inventorySha256: inventory.repeat(64) });
const expectedPeer = { operation: 'symbols', name: 'refund', path: 'src/refund.ts',
  sourceDigest: sha256('export function refund(order: number[]) {\n  return order.length;\n}\n'), ms: 3, firstReplyMs: 1 };
const receiptFor = (item: ReturnType<typeof variant>, runtime: Record<string, unknown> = {}) => ({
  format: 1, kind: receiptKind, result: 'pass', pluginId: item.release.pluginId, releaseId: item.release.releaseId,
  target: targetKey(item), inventorySha256: item.inventorySha256, minNapi: item.minNapi,
  impact: expectedImpact, query: { ...expectedQuery, ms: 5, firstReplyMs: 2 }, resources: { engine: '1'.repeat(64), addon: '0'.repeat(64) },
  descriptorSha256: sha256(canonicalArtifactJson(item.release)), checks: [...requiredChecks],
  isolation: { projects: 2, sharedStage: true, peer: expectedPeer },
  runtime: { kind: 'node', node: '26.14.0', platform: item.platform, architecture: item.architecture, libc: item.libc, napi: 10, ...runtime },
});

test('only targets with a host-native receipt for their exact inventory can be advertised', () => {
  const mac = variant('darwin', 'arm64', undefined, 'a');
  const linux = variant('linux', 'x64', 'glibc', 'b');
  const musl = variant('linux', 'arm64', 'musl', 'c');
  assert.deepEqual(requireQualified([mac, linux], [receiptFor(mac), receiptFor(linux), receiptFor(linux, { kind: 'electron', electron: '44.10.1' })]),
    [{ target: 'darwin-arm64', runtimes: ['node'] }, { target: 'linux-x64-glibc', runtimes: ['node', 'electron'] }]);
  assert.throws(() => requireQualified([mac, linux, musl], [receiptFor(mac), receiptFor(linux)]),
    /Unqualified targets: linux-arm64-musl \(c{64}\)/);
  assert.throws(() => requireQualified([mac], []), /Unqualified targets: darwin-arm64/);
  const refused = (receipt: unknown, why: string) => assert.throws(() => requireQualified([linux], [receipt]), /Unqualified/, why);
  assert.throws(() => requireQualified([mac], [receiptFor(mac)], 'electron'), /Unqualified/);
  refused(receiptFor(linux, { kind: 'other' }), 'unknown runtime');
  refused(receiptFor(linux, { kind: 'electron' }), 'missing Electron version');
  refused({ ...receiptFor(linux), minNapi: 1 }, 'different target ABI');
  refused({ ...receiptFor(linux), resources: undefined }, 'missing worker hashes');
  refused({ ...receiptFor(linux), query: undefined }, 'missing query');
  refused({ ...receiptFor(linux), impact: undefined }, 'missing impact');
  refused({ ...receiptFor(linux), impact: { ...expectedImpact, caller: 'refund' } }, 'wrong caller');
  refused({ ...receiptFor(linux), checks: requiredChecks.filter(check => check !== 'worker-impact') }, 'no impact check');
  refused({ ...receiptFor(linux), query: { ...expectedQuery, ms: 5 } }, 'missing first reply');
  refused({ ...receiptFor(linux), query: { ...expectedQuery, ms: 5, firstReplyMs: 6 } }, 'reply after exit');
  refused({ ...receiptFor(linux), query: { ...receiptFor(linux).query, sourceDigest: '9'.repeat(64) } }, 'wrong source bytes');
  refused({ ...receiptFor(linux), checks: requiredChecks.join(',') }, 'checks string');
  refused(receiptFor(mac), 'another target');
  refused({ ...receiptFor(linux), inventorySha256: 'd'.repeat(64) }, 'other inventory bytes');
  refused({ ...receiptFor(linux), descriptorSha256: 'd'.repeat(64) }, 'other descriptor');
  refused({ ...receiptFor(linux), releaseId: 'tracedecay-other' }, 'other release');
  refused({ ...receiptFor(linux), result: 'fail' }, 'failed run');
  refused({ ...receiptFor(linux), kind: 'other' }, 'unknown receipt');
  refused({ ...receiptFor(linux), checks: requiredChecks.filter(check => check !== 'worker-query') }, 'no query');
  refused(receiptFor(linux, { libc: 'musl' }), 'ran under musl');
  refused(receiptFor(linux, { architecture: 'arm64' }), 'ran on another CPU');
  refused(receiptFor(linux, { platform: 'darwin', libc: undefined }), 'ran on another OS');
  refused(receiptFor(linux, { platform: 'linux-x64-glibc', architecture: undefined, libc: undefined }),
    'target label in place of runtime fields');
  assert.throws(() => requireQualified([mac], [receiptFor(mac, { libc: '' })]), /Unqualified targets: darwin-arm64/);
  refused(receiptFor(linux, { napi: 7 }), 'runtime below the addon Node-API level');
  refused({ ...receiptFor(linux), runtime: undefined }, 'no runtime');
});

test('qualification requires independent queries for two projects on the same stage', () => {
  const linux = variant('linux', 'x64', 'glibc', 'b');
  const receipt = receiptFor(linux);
  const { isolation } = receipt;
  const { peer } = isolation;
  const checks = receipt.checks.filter(check => check !== isolationCheck);
  const check = (record: unknown) => requireQualified([linux], [record], 'node');
  assert.deepEqual(check(receipt), [{ target: targetKey(linux), runtimes: ['node'] }]);
  for (const invalid of [
    { ...receipt, checks, isolation: undefined },
    { ...receipt, checks },
    { ...receipt, isolation: undefined },
    { ...receipt, isolation: { ...isolation, projects: 1 } },
    { ...receipt, isolation: { ...isolation, sharedStage: false } },
    { ...receipt, isolation: { ...isolation, peer: receipt.query } },
    { ...receipt, isolation: { ...isolation, peer: { ...peer, firstReplyMs: -1 } } },
    { ...receipt, isolation: { ...isolation, peer: { ...peer, sourceDigest: receipt.query.sourceDigest } } },
  ]) assert.throws(() => check(invalid), /Unqualified/);
});

const distribution = process.env.TD_QUALIFY_DISTRIBUTION;
const pin = process.env.TD_QUALIFY_SHA256;

test.skipIf(!distribution || !pin)('the shipped worker answers a native query on this host and fails closed on changed bytes',
  { timeout: 180000 }, async () => {
    assert.ok(distribution && pin);
    const actualHost = hostTarget();
    const { napi, ...fields } = actualHost;
    const host = { ...fields, libc: 'libc' in fields ? fields.libc : undefined };
    const runtime = await probeRuntime(process.execPath);
    assert.equal(targetKey(runtime), targetKey(host));
    assert.equal(runtime.napi, napi);
    const receipt = await qualifyDistribution(distribution, pin);
    assert.equal(receipt.result, 'pass');
    assert.equal(receipt.target, targetKey(host));
    assert.equal(receipt.runtime.kind, 'node');
    assert.equal(receipt.query.path, 'src/checkout.ts');
    // A second project ran at the same time from the same read-only stage.
    assert.ok(receipt.checks.includes(isolationCheck));
    assert.deepEqual([receipt.isolation.projects, receipt.isolation.sharedStage, receipt.isolation.peer.path],
      [2, true, 'src/refund.ts']);
    assert.notEqual(receipt.isolation.peer.sourceDigest, receipt.query.sourceDigest);
    assert.ok(receipt.checks.includes('worker-search'));
    assert.ok(receipt.checks.includes('worker-impact'));
    assert.deepEqual(receipt.impact, { operation: 'impact', name: 'total', caller: 'checkout',
      path: receipt.query.path, sourceDigest: receipt.query.sourceDigest });
    if (process.platform !== 'win32') assert.equal(receipt.environment.path, '/usr/bin:/bin');
    const variants = await pinnedVariants({ directory: distribution, pin });
    const selected = variants.filter(item => targetKey(item) === targetKey(host));
    assert.deepEqual(requireQualified(selected, [receipt]), [{ target: targetKey(host), runtimes: ['node'] }]);
    const others = variants.filter(item => targetKey(item) !== targetKey(host));
    if (others.length)
      await assert.rejects(checkDistribution(distribution, pin, [receipt]), error =>
        error instanceof Error &&
        error.message.startsWith('Unqualified targets: ') && others.every(item => error.message.includes(targetKey(item))));
    else assert.equal((await checkDistribution(distribution, pin, [receipt])).length, 1);
    await assert.rejects(qualifyDistribution(distribution, '0'.repeat(64)), /SHA-256 differs from the trusted pin/);

    // Private copies only. A changed addon or helper must stop before the worker runs.
    const root = await mkdtemp(join(tmpdir(), 'tracedecay-qualify-test-'));
    try {
      const wrongAbi = join(root, 'wrong-abi');
      await mkdir(wrongAbi);
      await symlink(join(distribution, 'plugin-artifacts'), join(wrongAbi, 'plugin-artifacts'),
        process.platform === 'win32' ? 'junction' : 'dir');
      const wrongManifest: { variants: ReturnType<typeof variant>[] } = JSON.parse(await readFile(join(distribution, companionName), 'utf8'));
      const target = wrongManifest.variants.find(item => targetKey(item) === receipt.target);
      assert.ok(target);
      target.minNapi = 1;
      const wrongBytes = canonicalArtifactJson(wrongManifest);
      await writeFile(join(wrongAbi, companionName), wrongBytes);
      await assert.rejects(qualifyDistribution(wrongAbi, sha256(wrongBytes)), /Node-API level differs/);

      const installed = join('plugin-artifacts/installed', receipt.inventorySha256);
      const inventory = JSON.parse(await readFile(join(distribution, installed, 'inventory.json'), 'utf8'));
      for (const [name, pattern] of [['engine.node.gz', /addon bytes differ/], ['engine.mjs', /engine bytes differ/]] as const) {
        const copy = join(root, name);
        await cp(distribution, copy, { recursive: true });
        const file = join(copy, installed, 'files', inventory.targets.resources, name);
        const bytes = await readFile(file);
        const offset = bytes.length >> 1;
        const initial = bytes[offset];
        assert.ok(initial !== undefined);
        bytes[offset] = initial ^ 1;
        await chmod(file, 0o600);
        await writeFile(file, bytes);
        await assert.rejects(qualifyDistribution(copy, pin), pattern);
      }
      const unsupported = join(root, 'unsupported');
      await cp(distribution, unsupported, { recursive: true });
      await rm(join(unsupported, installed), { recursive: true });
      await assert.rejects(qualifyDistribution(unsupported, pin), /ENOENT/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
