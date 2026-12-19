import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { canonicalArtifactJson } from '@t3tools/plugin-api/artifacts';
import { featureResourceDirectory } from '@t3tools/plugin-api/feature-resources';
import { boundedFile, buildSnapshot, companionManifest, companionName, hostTarget, installDistribution, mergeDistributions,
  nativeTarget, pinnedVariants, publish, releaseSnapshot, selectVariant, stagingPrefix, supportedTarget, targetKey } from '../distribution.mjs';
import { packageRelease } from '../package.mjs';
import { identity } from '../src/schema.ts';
import { traceDecayRelease } from '../src/release.ts';

const dist = process.env.TD_BUILD_DIST ?? new URL('../dist/', import.meta.url).pathname;
const resourceDirectory = featureResourceDirectory(identity.pluginId, identity.releaseId);
const realResources = JSON.parse(await readFile(join(dist, 'resources.json'), 'utf8'));
const t3 = process.env.T3_ROOT;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

test('a local install promptly refuses a companion that is a named pipe', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tracedecay-companion-pipe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('mkfifo', [join(root, companionName)]);
  const output = join(root, 'install');
  assert.throws(() => execFileSync(process.execPath, [
    new URL('../distribution.mjs', import.meta.url).pathname, 'install', root, output, '0'.repeat(64), root,
  ], { timeout: 4000, stdio: 'pipe' }), error => {
    assert.equal(error.status, 1, error.message);
    assert.match(error.stderr.toString(), /Invalid or oversized file/);
    return true;
  });
  assert.deepEqual(await readdir(root), [companionName]);
});

test('bounded reads and build snapshots accept only regular files, keyed by POSIX paths', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tracedecay-bounded-'));
  t.after(() => rm(root, { recursive: true, force: true }));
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

// A minimal 64-bit little-endian shared object: one load segment, an optional
// interpreter and a dynamic section that names its libraries.
function elf(machine, { needed = [], interpreter } = {}) {
  const strings = Buffer.from(['', ...needed, ''].join('\0'));
  const headers = 64;
  const count = interpreter ? 3 : 2;
  const stringsAt = headers + count * 56;
  const interpreterBytes = Buffer.from(interpreter ? `${interpreter}\0` : '');
  const dynamicAt = stringsAt + strings.length + interpreterBytes.length;
  const entries = [...needed.map((name, index) => [1n, BigInt(1 + needed.slice(0, index).join('\0').length + (index ? 1 : 0))]),
    [5n, BigInt(stringsAt)], [0n, 0n]];
  const bytes = Buffer.alloc(dynamicAt + entries.length * 16);
  bytes.writeUInt32BE(0x7f454c46, 0);
  bytes[4] = 2; bytes[5] = 1; bytes[6] = 1;
  bytes.writeUInt16LE(3, 16);
  bytes.writeUInt16LE(machine, 18);
  bytes.writeBigUInt64LE(BigInt(headers), 32);
  bytes.writeUInt16LE(56, 54);
  bytes.writeUInt16LE(count, 56);
  const program = (index, type, offset, size) => {
    const at = headers + index * 56;
    bytes.writeUInt32LE(type, at);
    bytes.writeBigUInt64LE(BigInt(offset), at + 8);
    bytes.writeBigUInt64LE(BigInt(offset), at + 16);
    bytes.writeBigUInt64LE(BigInt(size), at + 32);
  };
  program(0, 1, 0, bytes.length);
  program(1, 2, dynamicAt, entries.length * 16);
  if (interpreter) program(2, 3, stringsAt + strings.length, interpreterBytes.length);
  strings.copy(bytes, stringsAt);
  interpreterBytes.copy(bytes, stringsAt + strings.length);
  entries.forEach(([tag, value], index) => {
    bytes.writeBigInt64LE(tag, dynamicAt + index * 16);
    bytes.writeBigUInt64LE(value, dynamicAt + index * 16 + 8);
  });
  return bytes;
}

function machO(cpu) {
  const bytes = Buffer.alloc(32);
  bytes.writeUInt32LE(0xfeedfacf, 0);
  bytes.writeUInt32LE(cpu, 4);
  bytes.writeUInt32LE(6, 12);
  return bytes;
}

function pe({ machine = 0x8664, characteristics = 0x2022, magic = 0x20b, offset = 0x80, sections = 1, optional = 240 } = {}) {
  const bytes = Buffer.alloc(offset + 24 + optional + 40);
  bytes.writeUInt16LE(0x5a4d, 0);
  bytes.writeUInt32LE(offset, 0x3c);
  bytes.writeUInt32LE(0x00004550, offset);
  bytes.writeUInt16LE(machine, offset + 4);
  bytes.writeUInt16LE(sections, offset + 6);
  bytes.writeUInt16LE(optional, offset + 20);
  bytes.writeUInt16LE(characteristics, offset + 22);
  bytes.writeUInt16LE(magic, offset + 24);
  return bytes;
}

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
  const ok = [['darwin', 'arm64'], ['darwin', 'x64'], ['linux', 'arm64', 'glibc'], ['linux', 'x64', 'musl'], ['win32', 'x64']];
  for (const [platform, architecture, libc] of ok) assert.ok(supportedTarget({ platform, architecture, libc }), targetKey({ platform, architecture, libc }));
  const bad = [['win32', 'arm64'], ['win32', 'ia32'], ['win32', 'x64', 'glibc'], ['win32', 'x64', 'msvc'], ['darwin', 'x64', 'glibc'],
    ['linux', 'x64'], ['linux', 'x64', 'other'], ['linux', 'ia32', 'glibc'], ['freebsd', 'x64'], ['constructor', 'x64']];
  for (const [platform, architecture, libc] of bad) assert.ok(!supportedTarget({ platform, architecture, libc }), targetKey({ platform, architecture, libc }));
  const original = { platform: Object.getOwnPropertyDescriptor(process, 'platform'), arch: Object.getOwnPropertyDescriptor(process, 'arch') };
  const pretend = (platform, arch) => {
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
    Object.defineProperty(process, 'platform', original.platform);
    Object.defineProperty(process, 'arch', original.arch);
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
  t.after(() => rm(directory, { recursive: true, force: true }));
  const release = traceDecayRelease('http://127.0.0.1:1/unavailable/mf-manifest.json',
    '/unavailable/mf-manifest.json', realResources);
  const [{ platforms: [platform], architectures: [architecture] }] = realResources;
  const inspect = async patch => {
    const manifest = companionManifest([{
      platform, architecture, ...(platform === 'linux' && { libc: 'glibc' }),
      minNapi: 8, release: { ...release, ...patch }, inventorySha256: 'a'.repeat(64),
    }]);
    const bytes = Buffer.from(canonicalArtifactJson(manifest));
    await writeFile(join(directory, companionName), bytes);
    return pinnedVariants({ directory, pin: sha256(bytes) });
  };
  assert.deepEqual((await inspect({}))[0].release, release);
  await assert.rejects(inspect({ hostApiVersion: 'wrong' }), /different feature API version/);
  await assert.rejects(inspect({ effectVersion: '9.5.4' }), /different Effect version/);
});

test('a companion holds one release with distinct, explicit targets', () => {
  const resource = (platform, architecture) => [{ localId: 'engine', kind: 'node-worker', path: 'engine.mjs',
    protocol: 'query-v1', size: 1, sha256: '1'.repeat(64), platforms: [platform], architectures: [architecture],
    maxInputBytes: 1, maxFrameBytes: 1 }, { localId: 'addon', kind: 'data', path: 'engine.node.gz', size: 1,
    sha256: '0'.repeat(64), platforms: [platform], architectures: [architecture], maxInputBytes: 1, maxFrameBytes: 1,
    gzip: { size: 1, sha256: '2'.repeat(64) } }];
  const variant = (platform, architecture, libc, release = traceDecayRelease('n', 'w', resource(platform, architecture))) =>
    ({ platform, architecture, libc, minNapi: 8, release, inventorySha256: 'a'.repeat(64) });
  const manifest = companionManifest([variant('linux', 'x64', 'glibc'), variant('darwin', 'arm64')]);
  assert.deepEqual(manifest.variants.map(entry => [entry.platform, entry.architecture, entry.libc]),
    [['darwin', 'arm64', undefined], ['linux', 'x64', 'glibc']]);
  assert.equal(canonicalArtifactJson(manifest).includes('"libc":null'), false);
  const glibc = variant('linux', 'x64', 'glibc');
  const musl = variant('linux', 'x64', 'musl');
  assert.equal(selectVariant([glibc, musl], { ...musl, napi: 8 }), musl);
  assert.throws(() => selectVariant([glibc], { ...musl, napi: 10 }), /compatible artifact/);
  assert.throws(() => selectVariant([glibc], { ...glibc, napi: 7 }), /compatible artifact/);
  // The refusal names what the release offers and the recovery paths.
  assert.throws(() => selectVariant([glibc, variant('darwin', 'arm64')], { platform: 'darwin', architecture: 'x64', napi: 10 }),
    /for darwin-x64, Node-API 10\. This release provides linux-x64-glibc \(Node-API 8\+\), darwin-arm64 \(Node-API 8\+\)\. .*JS-only build/);
  assert.throws(() => companionManifest([{ ...glibc, minNapi: 0 }]), /Invalid variant/);
  assert.throws(() => companionManifest([{ ...glibc, libc: 'other' }]), /Unsupported/);
  assert.throws(() => companionManifest([{ ...glibc, architecture: 'ia32' }]), /Unsupported/);
  const missingExpandedPin = resource('linux', 'x64');
  delete missingExpandedPin[1].gzip;
  assert.throws(() => companionManifest([variant('linux', 'x64', 'glibc', traceDecayRelease('n', 'w', missingExpandedPin))]),
    /expanded addon/);
  const windows = variant('win32', 'x64');
  assert.deepEqual(companionManifest([windows, glibc]).variants.map(targetKey), ['linux-x64-glibc', 'win32-x64']);
  assert.equal(selectVariant([glibc, windows], { platform: 'win32', architecture: 'x64', napi: 8 }), windows);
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
  const other = traceDecayRelease('n', 'w', resource('linux', 'x64'));
  other.tools = [{ ...other.tools[0], title: 'Changed' }];
  assert.throws(() => companionManifest([variant('darwin', 'arm64'), variant('linux', 'x64', 'glibc', other)]),
    /different releases/);
  assert.throws(() => companionManifest([variant('linux', 'x64', 'glibc'), variant('linux', 'x64', 'musl'),
    { ...variant('darwin', 'arm64'), release: { ...variant('darwin', 'arm64').release, releaseId: identity.releaseId + '-different' } }]),
  /different releases/);
});

test('publishing reclaims staging left by a killed installer and keeps a live one', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tracedecay-publish-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const exited = spawn(process.execPath, ['-e', '']);
  await new Promise(done => exited.once('close', done));
  const live = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']);
  t.after(() => live.kill('SIGKILL'));
  const abandoned = join(root, stagingPrefix(exited.pid) + 'abc');
  const running = join(root, stagingPrefix(live.pid) + 'abc');
  const foreign = join(root, '.tracedecay-package-000000000000-1-abc');
  for (const directory of [abandoned, running, foreign]) {
    await mkdir(join(directory, 'seed'), { recursive: true });
    await writeFile(join(directory, 'seed/partial'), 'x');
  }
  await publish(join(root, 'out'), async directory => {
    assert.ok(basename(directory).startsWith(stagingPrefix()));
    await writeFile(join(directory, companionName), '{}');
    return {};
  });
  assert.deepEqual((await readdir(root)).sort(), [basename(foreign), basename(running), 'out'].sort());
  await assert.rejects(publish(join(root, 'out'), async () => ({})), /EEXIST/);
});

async function files(root) {
  const found = [];
  const walk = async directory => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) await walk(join(directory, entry.name));
      else found.push(join(directory, entry.name).slice(root.length + 1));
    }
  };
  await walk(root);
  return found;
}

// Synthetic second target for merge checks only. Never execute this inventory.
async function build(root, name, platform, architecture, addon) {
  const fixture = join(root, name);
  for (const directory of ['node', 'web']) await cp(join(dist, directory), join(fixture, directory), { recursive: true });
  const resources = join(fixture, 'resources', resourceDirectory);
  await mkdir(resources, { recursive: true });
  const engine = await readFile(join(dist, 'resources', resourceDirectory, 'engine.mjs'));
  await writeFile(join(resources, 'engine.mjs'), engine);
  await writeFile(join(resources, 'engine.node.gz'), addon);
  const unpacked = gunzipSync(addon);
  const declared = realResources.map(entry => {
    const bytes = entry.localId === 'addon' ? addon : engine;
    return { ...entry, size: bytes.length, sha256: sha256(bytes), platforms: [platform], architectures: [architecture],
      ...(entry.gzip && { gzip: { size: unpacked.length, sha256: sha256(unpacked) } }) };
  });
  await writeFile(join(fixture, 'resources.json'), JSON.stringify(declared));
  const snapshot = releaseSnapshot(declared);
  await writeFile(join(fixture, 'release.json'), snapshot);
  await writeFile(join(fixture, 'native-build.json'), await buildSnapshot(fixture, snapshot,
    { ...nativeTarget(unpacked), minNapi: 8 }));
  return fixture;
}

test('the package carries a pinned server-only companion and merges per-target builds',
  { skip: !t3 || !realResources.length, timeout: 120000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'tracedecay-companion-'));
    try {
      const realAddon = realResources.find(entry => entry.localId === 'addon');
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
      const inventory = JSON.parse(await readFile(join(installed, 'inventory.json'), 'utf8'));
      for (const name of ['LICENSE', 'NOTICE', 'LICENSE-APACHE-2.0']) {
        const original = await readFile(new URL(name === 'LICENSE-APACHE-2.0' ? '../' + name : '../../../' + name, import.meta.url));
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
      await assert.rejects(installDistribution(t3, fresh, { ...source, pin: '0'.repeat(64) }), /trusted SHA-256/);
      assert.equal((await installDistribution(t3, fresh, source)).sha256, source.pin);
      const freshStore = join(fresh, 'plugin-artifacts');
      assert.deepEqual(JSON.parse(await readFile(join(freshStore, 'lock.json'))), packaged.lock);
      assert.equal(sha256(await readFile(join(freshStore, 'installed', locked.inventorySha256,
        'files/resources', resourceDirectory, realAddon.path))), realAddon.sha256);
      await assert.rejects(installDistribution(t3, fresh, source), /EEXIST/);
      const raced = join(root, 'raced');
      const attempts = await Promise.allSettled([
        installDistribution(t3, raced, source), installDistribution(t3, raced, source),
      ]);
      assert.deepEqual(attempts.map(result => result.status).sort(), ['fulfilled', 'rejected']);
      assert.match(attempts.find(result => result.status === 'rejected').reason.code, /^(EEXIST|ENOTEMPTY)$/);
      assert.deepEqual(JSON.parse(await readFile(join(raced, 'plugin-artifacts', 'lock.json'))), packaged.lock);

      const other = join(root, 'other');
      const arch = host.architecture === 'x64' ? 'arm64' : 'x64';
      const synthetic = gzipSync(elf(arch === 'x64' ? 0x3e : 0xb7, { needed: ['libc.so.6'] }));
      const otherPackage = await packageRelease(t3, other,
        { dist: await build(root, 'other-dist', 'linux', arch, synthetic) });
      assert.deepEqual(otherPackage.target, { platform: 'linux', architecture: arch, libc: 'glibc', minNapi: 8 });
      const foreign = { directory: other, pin: otherPackage.companion.sha256 };
      await assert.rejects(installDistribution(t3, join(root, 'unsupported'), foreign), /compatible artifact/);
      const merged = join(root, 'merged');
      const combined = await mergeDistributions(t3, merged, [foreign, source]);
      const mergedManifest = JSON.parse(await readFile(combined.manifest));
      assert.deepEqual(mergedManifest.variants.map(targetKey), [targetKey(host), targetKey(otherPackage.target)].sort());
      assert.deepEqual(selectVariant(mergedManifest.variants, { ...host, napi }).release, packaged.release);
      const otherDigest = otherPackage.lock.plugins[0].inventorySha256;
      assert.deepEqual(mergedManifest.variants.find(item => item.inventorySha256 === otherDigest).release, otherPackage.release);
      assert.equal(sha256(await readFile(join(merged, 'plugin-artifacts/installed', otherDigest,
        'files/resources', resourceDirectory, realAddon.path))), sha256(synthetic));
      // A missing foreign inventory must not interfere with this host's offline install.
      await rm(join(merged, 'plugin-artifacts/installed', otherDigest), { recursive: true });
      const chosen = join(root, 'chosen');
      assert.equal((await installDistribution(t3, chosen, { directory: merged, pin: combined.sha256 })).sha256, combined.sha256);
      assert.deepEqual(await readdir(join(chosen, 'plugin-artifacts/installed')), [locked.inventorySha256]);
      await assert.rejects(mergeDistributions(t3, join(root, 'twice'), [source, source]), /Duplicate target/);
      await assert.rejects(mergeDistributions(t3, merged, [foreign]), /EEXIST/);
      await assert.rejects(mergeDistributions(t3, join(root, 'bad-pin'), [{ ...foreign, pin: source.pin }]), /trusted SHA-256/);

      const changed = async (edit, pattern) => {
        const directory = await mkdtemp(join(root, 'mixed-'));
        await cp(other, directory, { recursive: true });
        const file = join(directory, companionName);
        const value = JSON.parse(await readFile(file));
        edit(value, value.variants[0]);
        const bytes = canonicalArtifactJson(value);
        await rm(file);
        await writeFile(file, bytes);
        await assert.rejects(mergeDistributions(t3, join(root, 'mixed-out'), [source, { directory, pin: sha256(bytes) }]), pattern);
        await assert.rejects(readdir(join(root, 'mixed-out')), /ENOENT/);
      };
      await changed(value => { value.releaseId = 'different'; }, /mixes release/);
      await changed((_, variant) => { variant.release.tools[0].title = 'Changed'; }, /different releases/);
      await changed((_, variant) => { variant.libc = 'musl'; }, /companion target/);
      await changed((_, variant) => { variant.minNapi = 7; }, /Node-API/);
      await changed((_, variant) => { variant.release.projectWorkers[0].resources[0].protocol = 'other'; }, /query-v1/);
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
