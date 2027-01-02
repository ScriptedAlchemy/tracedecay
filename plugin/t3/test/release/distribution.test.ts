import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from '@rstest/core';
import * as Schema from 'effect/Schema';
import { gunzipSync, gzipSync } from 'node:zlib';
import { PluginScreenDeclaration } from '@t3tools/contracts';
import { canonicalArtifactJson } from '@t3tools/plugin-api/artifacts';
import { featureResourceDirectory } from '@t3tools/plugin-api/feature-resources';
import { boundedFile, buildSnapshot, companionManifest, companionName, hostTarget, installDistribution, mergeDistributions,
  nativeTarget, pinnedVariants, publish, releaseSnapshot, requireCheckoutReads, requireScreenViews, selectedCompanion, stagingPrefix, supportedTarget, targetKey as keyForTarget } from '../../distribution.ts';
import { packageRelease as packRelease } from '../../package.ts';
import { identity } from '../../src/schema.ts';
import { elf, machO, pe, syntheticBuild } from '../syntheticTargets.mjs';
import { traceDecayRelease } from '../../src/release.ts';

type Target = { platform: string; architecture: string; libc?: string | undefined };
type Resource = NonNullable<Parameters<typeof traceDecayRelease>[2]>[number];
type MutableResource = { -readonly [Key in keyof Resource]: Resource[Key] };
type Variant = Target & { inventorySha256: string; minNapi: number; release: ReturnType<typeof traceDecayRelease> };
type MutableCompanionVariant = Target & { minNapi: number; release: {
  tools: [{ title: string }, ...unknown[]];
  projectWorkers: [{ resources: [{ protocol: string }, ...unknown[]] }, ...unknown[]];
} };
const targetKey = ({ platform, architecture, libc }: Target) => keyForTarget({ platform, architecture, libc });
const packageRelease: (t3: string, output: string, options: { dist: string; expectedTarget?: string }) =>
  ReturnType<typeof packRelease> = packRelease;

const dist = process.env.TD_BUILD_DIST ?? new URL('../../dist/', import.meta.url).pathname;
const resourceDirectory = featureResourceDirectory(identity.pluginId, identity.releaseId);
const realResources: Resource[] = JSON.parse(await readFile(join(dist, 'resources.json'), 'utf8'));
const t3 = process.env.T3_ROOT;
const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');

test('a local install promptly refuses a companion that is a named pipe', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tracedecay-companion-pipe-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  execFileSync('mkfifo', [join(root, companionName)]);
  const output = join(root, 'install');
  assert.throws(() => execFileSync(process.execPath, [
    new URL('../../distribution.ts', import.meta.url).pathname, 'install', root, output, '0'.repeat(64), root,
  ], { timeout: 4000, stdio: 'pipe' }), error => {
    assert.ok(error instanceof Error && 'status' in error && 'stderr' in error && Buffer.isBuffer(error.stderr));
    assert.equal(error.status, 1, error.message);
    assert.match(error.stderr.toString(), /Invalid or oversized file/);
    return true;
  });
  assert.deepEqual(await readdir(root), [companionName]);
});

test('bounded reads and build snapshots accept only regular files, keyed by POSIX paths', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tracedecay-bounded-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'file'), 'abc');
  await symlink('file', join(root, 'link'));
  await mkdir(join(root, 'directory'));
  assert.deepEqual(await boundedFile(join(root, 'file'), 3), Buffer.from('abc'));
  await assert.rejects(boundedFile(join(root, 'file'), 2), /Invalid or oversized/);
  await assert.rejects(boundedFile(join(root, 'directory'), 3), /Invalid or oversized/);
  await assert.rejects(boundedFile(join(root, 'link'), 3));
  await assert.rejects(boundedFile(join(root, 'missing'), 3), { code: 'ENOENT' });
  const dist = join(root, 'dist');
  await mkdir(join(dist, 'node/nested'), { recursive: true });
  await mkdir(join(dist, 'web'));
  await writeFile(join(dist, 'node/nested/entry.js'), 'abc');
  await writeFile(join(dist, 'web/mf-stats.json'), '{}');
  const snapshot = JSON.parse(await buildSnapshot(dist, '{}', { platform: 'win32', architecture: 'x64' }));
  assert.deepEqual(Object.keys(snapshot.files), ['node/nested/entry.js']);
  await symlink('nested/entry.js', join(dist, 'node/alias.js'));
  await assert.rejects(buildSnapshot(dist, '{}', {}));
});

test('a Windows x64 DLL is recognised from its PE header and nothing weaker', () => {
  assert.deepEqual(nativeTarget(pe()), { platform: 'win32', architecture: 'x64' });
  assert.equal(targetKey(nativeTarget(pe())), 'win32-x64');
  assert.throws(() => nativeTarget(pe({ machine: 0xaa64 })), /not a supported Windows x64/);
  assert.throws(() => nativeTarget(pe({ machine: 0x014c })), /not a supported Windows x64/);
  assert.throws(() => nativeTarget(pe({ characteristics: 0x0022 })), /PE32\+ x64 DLL/);
  assert.throws(() => nativeTarget(pe({ characteristics: 0x2020 })), /PE32\+ x64 DLL/);
  assert.throws(() => nativeTarget(pe({ magic: 0x10b })), /PE32\+ x64 DLL/);
  assert.throws(() => nativeTarget(pe({ sections: 0 })), /PE32\+ x64 DLL/);
  assert.throws(() => nativeTarget(pe({ optional: 64 })), /PE32\+ x64 DLL/);
  const outside = pe();
  outside.writeUInt32LE(outside.length, 0x3c);
  assert.throws(() => nativeTarget(outside), /Invalid PE header/);
  assert.throws(() => nativeTarget(pe({ offset: 0x20 })), /Invalid PE header/);
  const wrongSignature = pe();
  wrongSignature.writeUInt32LE(0, 0x80);
  assert.throws(() => nativeTarget(wrongSignature), /Invalid PE header/);
  assert.throws(() => nativeTarget(pe().subarray(0, 0x80 + 24 + 100)), /Invalid PE header/);
  assert.throws(() => nativeTarget(pe().subarray(0, 0x80 + 24 + 240)), /Invalid PE header/);
  assert.throws(() => nativeTarget(pe().subarray(0, 0x80 + 10)), /Invalid PE header/);
  assert.throws(() => nativeTarget(pe().subarray(0, 0x30)), /not a supported/);
  assert.throws(() => nativeTarget(Buffer.concat([Buffer.from('MZ'), Buffer.alloc(0x100)])), /Invalid PE header/);
});

test('one predicate defines the supported targets for host, binary and companion', () => {
  const ok: [string, string, string?][] = [['darwin', 'arm64'], ['darwin', 'x64'], ['linux', 'arm64', 'glibc'], ['linux', 'x64', 'musl'], ['win32', 'x64']];
  for (const [platform, architecture, libc] of ok) assert.ok(supportedTarget({ platform, architecture, libc }), targetKey({ platform, architecture, libc }));
  const bad: [string, string, string?][] = [['win32', 'arm64'], ['win32', 'ia32'], ['win32', 'x64', 'glibc'], ['win32', 'x64', 'msvc'], ['darwin', 'x64', 'glibc'],
    ['linux', 'x64'], ['linux', 'x64', 'other'], ['linux', 'ia32', 'glibc'], ['freebsd', 'x64'], ['constructor', 'x64']];
  for (const [platform, architecture, libc] of bad) assert.ok(!supportedTarget({ platform, architecture, libc }), targetKey({ platform, architecture, libc }));
  const original = { platform: Object.getOwnPropertyDescriptor(process, 'platform'), arch: Object.getOwnPropertyDescriptor(process, 'arch') };
  assert.ok(original.platform && original.arch);
  const pretend = (platform: string, arch: string) => {
    Object.defineProperty(process, 'platform', { ...original.platform, value: platform });
    Object.defineProperty(process, 'arch', { ...original.arch, value: arch });
  };
  try {
    pretend('win32', 'x64');
    const host = hostTarget();
    assert.deepEqual({ ...host, napi: undefined }, { platform: 'win32', architecture: 'x64', napi: undefined });
    assert.equal(targetKey(host), 'win32-x64');
    assert.ok('libc' in host === false && host.napi >= 8);
    pretend('win32', 'arm64');
    assert.throws(hostTarget, /Unsupported execution host: win32-arm64/);
    pretend('freebsd', 'x64');
    assert.throws(hostTarget, /Unsupported execution host: freebsd-x64/);
  } finally {
    Object.defineProperty(process, 'platform', original.platform!);
    Object.defineProperty(process, 'arch', original.arch!);
  }
});

test('native target identity comes from the addon bytes', async () => {
  assert.deepEqual(nativeTarget(machO(0x0100000c)), { platform: 'darwin', architecture: 'arm64' });
  assert.deepEqual(nativeTarget(machO(0x01000007)), { platform: 'darwin', architecture: 'x64' });
  assert.deepEqual(nativeTarget(elf(0x3e, { needed: ['libgcc_s.so.1', 'libc.so.6'] })),
    { platform: 'linux', architecture: 'x64', libc: 'glibc' });
  assert.deepEqual(nativeTarget(elf(0xb7, { needed: ['libc.musl-aarch64.so.1'] })),
    { platform: 'linux', architecture: 'arm64', libc: 'musl' });
  assert.deepEqual(nativeTarget(elf(0x3e, { needed: ['libc.so'], interpreter: '/lib/ld-musl-x86_64.so.1' })),
    { platform: 'linux', architecture: 'x64', libc: 'musl' });
  assert.throws(() => nativeTarget(elf(0x3e, { needed: ['libm.so.6'] })), /C library/);
  assert.throws(() => nativeTarget(elf(0x3e, { needed: ['libc.so.6', 'libc.musl-x86_64.so.1'] })), /C library/);
  assert.throws(() => nativeTarget(elf(0x28, { needed: ['libc.so.6'] })), /not a supported/);
  assert.throws(() => nativeTarget(Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 2])), /not a supported/);
  assert.throws(() => nativeTarget(elf(0x3e, { needed: ['libc.so.6'] }).subarray(0, 100)));
  const addon = realResources.find(entry => entry.localId === 'addon');
  if (addon) {
    const packed = await readFile(join(dist, 'resources', resourceDirectory, addon.path));
    const { napi, ...host } = hostTarget();
    assert.ok(napi >= 8);
    assert.deepEqual(nativeTarget(gunzipSync(packed)), host);
    assert.deepEqual([host.platform, host.architecture], [addon.platforms[0], addon.architectures[0]]);
  }
});

test('companion inspection checks SDK versions without activating the release', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'td-companion-versions-'));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const release = traceDecayRelease('http://127.0.0.1:1/unavailable/mf-manifest.json',
    '/unavailable/mf-manifest.json', realResources);
  const [resource] = realResources;
  assert.ok(resource?.platforms && resource.architectures);
  const [platform] = resource.platforms;
  const [architecture] = resource.architectures;
  const inspect = async (patch: { hostApiVersion?: string; effectVersion?: string }) => {
    const manifest = companionManifest([{
      platform, architecture, ...(platform === 'linux' && { libc: 'glibc' }),
      minNapi: 8, release: { ...release, ...patch }, inventorySha256: 'a'.repeat(64),
    }]);
    const bytes = Buffer.from(canonicalArtifactJson(manifest));
    await writeFile(join(directory, companionName), bytes);
    return pinnedVariants({ directory, pin: sha256(bytes) });
  };
  assert.deepEqual((await inspect({}))[0]?.release, release);
  await assert.rejects(inspect({ hostApiVersion: 'wrong' }), /different version of T3 Code \(feature API\)/);
  await assert.rejects(inspect({ effectVersion: '9.5.4' }), /different version of T3 Code \(Effect\)/);
});

test('a T3 host without checkout byte reads or screen views refuses the release', async t => {
  // The prior host protocol shared the file index alone.
  assert.throws(() => requireCheckoutReads(Schema.optionalKey(Schema.Literal('query-v2'))), /query-v3.*Update T3 first/);
  requireCheckoutReads();
  const earlier = Object.fromEntries(Object.entries(PluginScreenDeclaration.fields).filter(([name]) => name !== 'view'));
  assert.throws(() => requireScreenViews({ fields: earlier }), /live view.*Update T3 first/);
  requireScreenViews();
  const directory = await mkdtemp(join(tmpdir(), 'td-companion-host-'));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const { napi: _, ...host } = hostTarget();
  const shared: Pick<Resource, 'size' | 'platforms' | 'architectures' | 'maxInputBytes' | 'maxFrameBytes'> = { size: 1,
    platforms: [host.platform as 'linux'], architectures: [host.architecture as 'x64'], maxInputBytes: 65536, maxFrameBytes: 65536 };
  const read = async (protocol: string, releaseId?: string) => {
    const built = traceDecayRelease('http://127.0.0.1:1/unavailable/mf-manifest.json', '/unavailable/mf-manifest.json', [
      { ...shared, localId: 'engine', kind: 'node-worker', path: 'engine.mjs', sha256: '1'.repeat(64), protocol: protocol as 'query-v3' },
      { ...shared, localId: 'addon', kind: 'data', path: 'engine.node.gz', sha256: '0'.repeat(64), gzip: { size: 1, sha256: '2'.repeat(64) } }]);
    const release = releaseId === undefined ? built : { ...built, releaseId };
    const bytes = canonicalArtifactJson(companionManifest([{ ...host, minNapi: 8, release, inventorySha256: 'a'.repeat(64) }]));
    await writeFile(join(directory, companionName), bytes);
    return { release, variants: await pinnedVariants({ directory, pin: sha256(bytes) }) };
  };
  const { release, variants } = await read('query-v3');
  assert.deepEqual(variants[0]?.release, release);
  await assert.rejects(read('query-v1'), /query-v3|Invalid companion manifest/);
  await assert.rejects(read('query-v2'), /query-v3|Invalid companion manifest/);
  // The rehearsal upgrades from a published release, which keeps its own protocol.
  for (const protocol of ['query-v1', 'query-v2']) {
    const published = await read(protocol, 'tracedecay-v1.0.0-beta.1');
    assert.deepEqual(published.variants[0]?.release, published.release);
  }
  await assert.rejects(read('query-v0', 'tracedecay-v1.0.0-beta.1'), /query-v3|Invalid companion manifest/);
});

test('a companion holds one release with distinct, explicit targets', () => {
  const resource = (platform: 'linux' | 'darwin' | 'win32', architecture: 'x64' | 'arm64'): [MutableResource, MutableResource] => [{ localId: 'engine', kind: 'node-worker', path: 'engine.mjs',
    protocol: 'query-v3', size: 1, sha256: '1'.repeat(64), platforms: [platform], architectures: [architecture],
    maxInputBytes: 65536, maxFrameBytes: 65536 }, { localId: 'addon', kind: 'data', path: 'engine.node.gz', size: 1,
    sha256: '0'.repeat(64), platforms: [platform], architectures: [architecture], maxInputBytes: 65536, maxFrameBytes: 65536,
    gzip: { size: 1, sha256: '2'.repeat(64) } }];
  const variant = (platform: 'linux' | 'darwin' | 'win32', architecture: 'x64' | 'arm64', libc?: string, release: unknown = traceDecayRelease('n', 'w', resource(platform, architecture))) =>
    ({ platform, architecture, libc, minNapi: 8, release, inventorySha256: 'a'.repeat(64) }) as Variant;
  const manifest = companionManifest([variant('linux', 'x64', 'glibc'), variant('darwin', 'arm64')]);
  assert.deepEqual(manifest.variants.map((entry: Target) => [entry.platform, entry.architecture, entry.libc]),
    [['darwin', 'arm64', undefined], ['linux', 'x64', 'glibc']]);
  assert.equal(canonicalArtifactJson(manifest).includes('"libc":null'), false);
  const glibc = variant('linux', 'x64', 'glibc');
  assert.throws(() => companionManifest([{ ...glibc, minNapi: 0 }]), /Invalid variant/);
  assert.throws(() => companionManifest([{ ...glibc, libc: 'other' }]), /Unsupported/);
  assert.throws(() => companionManifest([{ ...glibc, architecture: 'ia32' }]), /Unsupported/);
  const missingExpandedPin = resource('linux', 'x64');
  delete missingExpandedPin[1].gzip;
  assert.throws(() => companionManifest([variant('linux', 'x64', 'glibc', traceDecayRelease('n', 'w', missingExpandedPin))]),
    /expanded addon/);
  const windows = variant('win32', 'x64');
  assert.deepEqual(companionManifest([windows, glibc]).variants.map(targetKey), ['linux-x64-glibc', 'win32-x64']);
  assert.throws(() => companionManifest([variant('win32', 'x64', 'msvc')]), /require libc/);
  assert.throws(() => companionManifest([variant('win32', 'arm64')]), /Unsupported/);
  assert.throws(() => companionManifest([windows, variant('win32', 'x64')]), /Duplicate target/);
  assert.throws(() => companionManifest([variant('win32', 'x64', undefined, traceDecayRelease('n', 'w', resource('linux', 'x64')))]),
    /resources differ/);
  assert.throws(() => companionManifest([variant('linux', 'x64')]), /require libc/);
  assert.throws(() => companionManifest([variant('darwin', 'arm64', 'glibc')]), /require libc/);
  assert.throws(() => companionManifest([variant('darwin', 'arm64'), variant('darwin', 'arm64')]), /Duplicate target/);
  assert.throws(() => companionManifest([variant('darwin', 'x64', undefined, traceDecayRelease('n', 'w', resource('darwin', 'arm64')))]),
    /resources differ/);
  const original = traceDecayRelease('n', 'w', resource('linux', 'x64'));
  const tool = original.tools?.[0];
  assert.ok(tool);
  const other = { ...original, tools: [{ ...tool, title: 'Changed' }] };
  assert.throws(() => companionManifest([variant('darwin', 'arm64'), variant('linux', 'x64', 'glibc', other)]),
    /different releases/);
  assert.throws(() => companionManifest([variant('linux', 'x64', 'glibc'), variant('linux', 'x64', 'musl'),
    { ...variant('darwin', 'arm64'), release: { ...traceDecayRelease('n', 'w', resource('darwin', 'arm64')), releaseId: identity.releaseId + '-different' } }]),
  /different releases/);
});

test('a pinned companion selects Linux libc and Node-API through the T3 installer API', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'td-companion-selection-'));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const platform = 'linux' as const;
  const architecture = 'x64' as const;
  const common = { platforms: [platform] as [typeof platform], architectures: [architecture] as [typeof architecture],
    size: 1, maxInputBytes: 65536, maxFrameBytes: 65536, sha256: 'a'.repeat(64) };
  const release = traceDecayRelease('http://127.0.0.1:1/unavailable/mf-manifest.json', '/unavailable/mf-manifest.json', [
    { ...common, localId: 'engine', kind: 'node-worker', path: 'engine.mjs', protocol: 'query-v3' },
    { ...common, localId: 'addon', kind: 'data', path: 'engine.node.gz', gzip: { size: 1, sha256: 'b'.repeat(64) } },
  ]);
  const glibc = { platform, architecture, libc: 'glibc' as const, minNapi: 8, release, inventorySha256: '1'.repeat(64) };
  const musl = { ...glibc, libc: 'musl' as const, inventorySha256: '2'.repeat(64) };
  const bytes = canonicalArtifactJson(companionManifest([musl, glibc]));
  const input = { directory, pin: sha256(bytes) };
  await writeFile(join(directory, companionName), bytes);
  assert.equal((await selectedCompanion(input, { ...glibc, napi: 8 })).selected.inventorySha256, glibc.inventorySha256);
  assert.equal((await selectedCompanion(input, { ...musl, napi: 8 })).selected.inventorySha256, musl.inventorySha256);
  await assert.rejects(selectedCompanion(input, { platform, architecture, napi: 8 }), /Cannot tell whether this Linux host uses glibc or musl/);
  await assert.rejects(selectedCompanion(input, { ...glibc, napi: 7 }), /No companion variant supports linux\/x64\/glibc with Node-API 7/);
  await assert.rejects(selectedCompanion(input, { ...musl, architecture: 'arm64', napi: 8 }), /No companion variant supports/);
  await assert.rejects(selectedCompanion(input, { ...glibc, platform: 'freebsd', napi: 8 }), /Unsupported execution host/);
  await assert.rejects(selectedCompanion({ ...input, pin: '0'.repeat(64) }, { ...glibc, napi: 8 }),
    /SHA-256 differs from the trusted pin/);

  await writeFile(join(directory, companionName), bytes + '\n');
  await assert.rejects(selectedCompanion({ directory, pin: sha256(bytes + '\n') }, { ...glibc, napi: 8 }), /not canonical/);
});

test('publishing reclaims staging left by a killed installer and keeps a live one', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tracedecay-publish-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const exited = spawn(process.execPath, ['-e', '']);
  await new Promise(done => exited.once('close', done));
  const live = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']);
  t.onTestFinished(() => { live.kill('SIGKILL'); });
  const abandoned = join(root, stagingPrefix(exited.pid) + 'abc');
  const running = join(root, stagingPrefix(live.pid) + 'abc');
  const foreign = join(root, '.tracedecay-package-000000000000-1-abc');
  for (const directory of [abandoned, running, foreign]) {
    await mkdir(join(directory, 'seed'), { recursive: true });
    await writeFile(join(directory, 'seed/partial'), 'x');
  }
  await publish(join(root, 'out'), async (directory: string) => {
    assert.ok(basename(directory).startsWith(stagingPrefix()));
    await writeFile(join(directory, companionName), '{}');
    return {};
  });
  assert.deepEqual((await readdir(root)).sort(), [basename(foreign), basename(running), 'out'].sort());
  await assert.rejects(publish(join(root, 'out'), async () => ({})), /EEXIST/);
});

async function files(root: string) {
  const found: string[] = [];
  const walk = async (directory: string) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) await walk(join(directory, entry.name));
      else found.push(join(directory, entry.name).slice(root.length + 1));
    }
  };
  await walk(root);
  return found;
}

test.skipIf(!t3 || !realResources.length)('the package carries a pinned server-only companion and merges per-target builds',
  { timeout: 120000 }, async () => {
    assert.ok(t3);
    const root = await mkdtemp(join(tmpdir(), 'tracedecay-companion-'));
    try {
      const realAddon = realResources.find(entry => entry.localId === 'addon');
      assert.ok(realAddon);
      const localBuild = join(root, 'local-dist');
      await cp(dist, localBuild, { recursive: true });
      // A build whose bundle implements another descriptor, or none, cannot be packaged.
      const stale = JSON.parse(await readFile(join(localBuild, 'release.json'), 'utf8'));
      stale.projectWorkers[0].version -= 1;
      await writeFile(join(localBuild, 'release.json'), canonicalArtifactJson(stale));
      await assert.rejects(packageRelease(t3, join(root, 'stale'), { dist: localBuild }), /Rebuild before packaging/);
      await rm(join(localBuild, 'release.json'));
      await assert.rejects(packageRelease(t3, join(root, 'stale'), { dist: localBuild }), /Rebuild before packaging/);
      await assert.rejects(readdir(join(root, 'stale')), /ENOENT/);
      await writeFile(join(localBuild, 'release.json'), releaseSnapshot(JSON.parse(
        await readFile(join(localBuild, 'resources.json'), 'utf8'))));

      const local = join(root, 'local');
      const { napi, ...host } = hostTarget();
      const packaged = await packageRelease(t3, local, { dist: localBuild, expectedTarget: targetKey(host) });
      const [locked] = packaged.lock.plugins;
      assert.deepEqual(packaged.target, { ...host, minNapi: 8 });
      assert.deepEqual((await readdir(local)).sort(), [companionName, 'plugin-artifacts', 'public']);
      await assert.rejects(packageRelease(t3, join(root, 'mismatch'),
        { dist: localBuild, expectedTarget: 'win32-x64' }), /Expected win32/);
      for (const path of ['node/remoteEntry.js', 'web/remoteEntry.js', 'resources/' + resourceDirectory + '/engine.mjs']) {
        const file = join(localBuild, path);
        await rm(file);
        await writeFile(file, 'changed');
        await assert.rejects(packageRelease(t3, join(root, 'mixed-build'), { dist: localBuild }),
          /Rebuild before packaging|differ from the worker/);
        await cp(join(dist, path), file);
      }
      const published = await files(join(local, 'public'));
      assert.ok(published.every(file => file.startsWith(`federation/installed/${locked.inventorySha256}/web/`)));
      assert.ok(!published.some(file => /\.node|resources\/|engine\.mjs/.test(file)));
      const installed = join(local, 'plugin-artifacts/installed', locked.inventorySha256);
      const inventory: { files: { path: string; sha256: string }[] } = JSON.parse(await readFile(join(installed, 'inventory.json'), 'utf8'));
      for (const name of ['LICENSE', 'NOTICE', 'LICENSE-APACHE-2.0']) {
        const original = await readFile(new URL(name === 'LICENSE-APACHE-2.0' ? '../../' + name : '../../../../' + name, import.meta.url));
        const path = 'web/' + name;
        assert.equal(inventory.files.find(file => file.path === path)?.sha256, sha256(original));
        assert.deepEqual(await readFile(join(installed, 'files', path)), original);
        assert.deepEqual(await readFile(join(local, 'public/federation/installed', locked.inventorySha256, path)), original);
      }
      const manifest = JSON.parse(await readFile(join(local, companionName), 'utf8'));
      assert.deepEqual(Object.keys(manifest), ['format', 'pluginId', 'releaseId', 'variants']);
      assert.equal(manifest.variants.length, 1);
      assert.deepEqual(manifest.variants[0].release, packaged.release);
      assert.equal(manifest.variants[0].inventorySha256, locked.inventorySha256);
      assert.equal(sha256(canonicalArtifactJson(manifest.variants[0].release)), locked.descriptorSha256);
      // The existing offline installer output is still the selected distribution.
      const selection = JSON.parse(await readFile(join(local, 'plugin-artifacts/selection.json'), 'utf8'));
      assert.deepEqual(JSON.parse(selection.environment.T3CODE_FEATURE_PLUGINS).plugins[0].release, packaged.release);

      await writeFile(join(localBuild, 'resources', resourceDirectory, 'foreign.node.gz'), 'extra');
      await assert.rejects(packageRelease(t3, join(root, 'unexpected'), { dist: localBuild }), /Unexpected native resource/);
      const source = { directory: local, pin: packaged.companion.sha256 };
      const fresh = join(root, 'fresh');
      await assert.rejects(installDistribution(t3, fresh, { ...source, pin: '0'.repeat(64) }), /SHA-256 differs from the trusted pin/);
      assert.equal((await installDistribution(t3, fresh, source)).sha256, source.pin);
      const freshStore = join(fresh, 'plugin-artifacts');
      assert.deepEqual(JSON.parse(await readFile(join(freshStore, 'lock.json'), 'utf8')), packaged.lock);
      assert.equal(sha256(await readFile(join(freshStore, 'installed', locked.inventorySha256,
        'files/resources', resourceDirectory, realAddon.path))), realAddon.sha256);
      const installedSelection = await readFile(join(freshStore, 'selection.json'));
      await assert.rejects(installDistribution(t3, fresh, { ...source, pin: '0'.repeat(64) }),
        /SHA-256 differs from the trusted pin/);
      assert.deepEqual(await readFile(join(freshStore, 'selection.json')), installedSelection);
      await assert.rejects(installDistribution(t3, fresh, source), /EEXIST/);
      const raced = join(root, 'raced');
      const attempts = await Promise.allSettled([
        installDistribution(t3, raced, source), installDistribution(t3, raced, source),
      ]);
      assert.deepEqual(attempts.map(result => result.status).sort(), ['fulfilled', 'rejected']);
      const refused = attempts.find(result => result.status === 'rejected');
      assert.ok(refused);
      assert.match(refused.reason.code, /^(EEXIST|ENOTEMPTY)$/);
      assert.deepEqual(JSON.parse(await readFile(join(raced, 'plugin-artifacts', 'lock.json'), 'utf8')), packaged.lock);

      const other = join(root, 'other');
      const arch = host.architecture === 'x64' ? 'arm64' : 'x64';
      const synthetic = gzipSync(elf(arch === 'x64' ? 0x3e : 0xb7, { needed: ['libc.so.6'] }));
      const otherPackage = await packageRelease(t3, other,
        { dist: await syntheticBuild(dist, root, 'other-dist', 'linux', arch, synthetic) });
      assert.deepEqual(otherPackage.target, { platform: 'linux', architecture: arch, libc: 'glibc', minNapi: 8 });
      const foreign = { directory: other, pin: otherPackage.companion.sha256 };
      await assert.rejects(installDistribution(t3, join(root, 'unsupported'), foreign), /No companion variant supports/);
      const merged = join(root, 'merged');
      const combined = await mergeDistributions(t3, merged, [foreign, source]);
      const mergedManifest: { variants: Variant[] } = JSON.parse(await readFile(combined.manifest, 'utf8'));
      assert.deepEqual(mergedManifest.variants.map(targetKey), [targetKey(host), targetKey(otherPackage.target)].sort());
      assert.deepEqual((await selectedCompanion({ directory: merged, pin: combined.sha256 }, { ...host, napi })).selected.release,
        packaged.release);
      const otherDigest = otherPackage.lock.plugins[0].inventorySha256;
      assert.deepEqual(mergedManifest.variants.find(item => item.inventorySha256 === otherDigest)?.release, otherPackage.release);
      assert.equal(sha256(await readFile(join(merged, 'plugin-artifacts/installed', otherDigest,
        'files/resources', resourceDirectory, realAddon.path))), sha256(synthetic));
      // A missing foreign inventory must not interfere with this host's offline install.
      await rm(join(merged, 'plugin-artifacts/installed', otherDigest), { recursive: true });
      const chosen = join(root, 'chosen');
      assert.equal((await installDistribution(t3, chosen, { directory: merged, pin: combined.sha256 })).sha256, combined.sha256);
      assert.deepEqual(await readdir(join(chosen, 'plugin-artifacts/installed')), [locked.inventorySha256]);
      await assert.rejects(mergeDistributions(t3, join(root, 'twice'), [source, source]), /Duplicate target/);
      await assert.rejects(mergeDistributions(t3, merged, [foreign]), /EEXIST/);
      await assert.rejects(mergeDistributions(t3, join(root, 'bad-pin'), [{ ...foreign, pin: source.pin }]), /SHA-256 differs from the trusted pin/);

      const changed = async (edit: (manifest: { releaseId: string }, variant: MutableCompanionVariant) => void, pattern: RegExp) => {
        const directory = await mkdtemp(join(root, 'mixed-'));
        await cp(other, directory, { recursive: true });
        const file = join(directory, companionName);
        const value: { releaseId: string; variants: [MutableCompanionVariant, ...MutableCompanionVariant[]] } =
          JSON.parse(await readFile(file, 'utf8'));
        edit(value, value.variants[0]);
        const bytes = canonicalArtifactJson(value);
        await rm(file);
        await writeFile(file, bytes);
        await assert.rejects(mergeDistributions(t3, join(root, 'mixed-out'), [source, { directory, pin: sha256(bytes) }]), pattern);
        await assert.rejects(readdir(join(root, 'mixed-out')), /ENOENT/);
      };
      await changed(value => { value.releaseId = 'different'; }, /share one release/);
      await changed((_, variant) => { variant.release.tools[0].title = 'Changed'; }, /different releases/);
      await changed((_, variant) => { variant.libc = 'musl'; }, /companion target/);
      await changed((_, variant) => { variant.minNapi = 7; }, /Node-API/);
      await changed((_, variant) => { variant.release.projectWorkers[0].resources[0].protocol = 'other'; }, /Invalid companion manifest/);
      const helper = join(other, 'plugin-artifacts/installed', otherDigest, 'files/resources', resourceDirectory, 'engine.mjs');
      await rm(helper);
      await writeFile(helper, 'throw new Error("unexpected execution");', { mode: 0o444 });
      await assert.rejects(mergeDistributions(t3, join(root, 'damaged-out'), [source, foreign]), /differ/);
      await assert.rejects(readdir(join(root, 'damaged-out')), /ENOENT/);
      assert.ok(!(await readdir(root)).some(name => name.startsWith('.tracedecay-package-')));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
