import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { canonicalArtifactJson } from '@t3tools/plugin-api/artifacts';
import { featureResourceDirectory } from '@t3tools/plugin-api/feature-resources';
import { companionManifest, companionName, mergeDistributions, nativeTarget, releaseSnapshot } from '../distribution.mjs';
import { packageRelease } from '../package.mjs';
import { identity } from '../src/schema.ts';
import { traceDecayRelease } from '../src/release.ts';

const dist = new URL('../dist/', import.meta.url).pathname;
const resourceDirectory = featureResourceDirectory(identity.pluginId, identity.releaseId);
const realResources = JSON.parse(await readFile(join(dist, 'resources.json'), 'utf8'));
const t3 = process.env.T3_ROOT;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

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
  return bytes;
}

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
    assert.deepEqual(nativeTarget(gunzipSync(packed)),
      { platform: addon.platforms[0], architecture: addon.architectures[0] });
  }
});

test('a companion holds one release with distinct, explicit targets', () => {
  const resource = (platform, architecture) => [{ localId: 'addon', kind: 'data', path: 'engine.node.gz', size: 1,
    sha256: '0'.repeat(64), platforms: [platform], architectures: [architecture], maxInputBytes: 1, maxFrameBytes: 1 }];
  const variant = (platform, architecture, libc, release = traceDecayRelease('n', 'w', resource(platform, architecture))) =>
    ({ platform, architecture, libc, minNapi: 8, release, inventorySha256: 'a'.repeat(64) });
  const manifest = companionManifest([variant('linux', 'x64', 'glibc'), variant('darwin', 'arm64')]);
  assert.deepEqual(manifest.variants.map(entry => [entry.platform, entry.architecture, entry.libc]),
    [['darwin', 'arm64', undefined], ['linux', 'x64', 'glibc']]);
  assert.equal(canonicalArtifactJson(manifest).includes('"libc":null'), false);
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

// What the paired consumer does after its pin check: select one variant and
// let T3's artifact store install it from the inventory beside the companion.
async function install(distribution, pin, target, destination) {
  const bytes = await readFile(join(distribution, companionName));
  assert.equal(sha256(bytes), pin);
  const manifest = JSON.parse(bytes);
  const matches = manifest.variants.filter(entry => entry.platform === target.platform
    && entry.architecture === target.architecture && entry.libc === target.libc);
  if (matches.length !== 1) throw new Error('No single variant matches this host.');
  const [variant] = matches;
  const lock = { format: 1, plugins: [{ pluginId: manifest.pluginId, releaseId: manifest.releaseId,
    descriptorSha256: sha256(canonicalArtifactJson(variant.release)), inventorySha256: variant.inventorySha256 }] };
  const { ArtifactFiles } = await import(pathToFileURL(join(t3, 'apps/server/src/plugins/artifactFiles.ts')));
  const store = new ArtifactFiles(destination, lock, variant.platform, variant.architecture, join(distribution, 'plugin-artifacts'));
  try {
    const installed = await store.acquire(variant.release);
    return { variant, installed, resources: store.resourceRoot(variant.release) };
  } finally {
    await store.close();
  }
}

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

// A fresh build of the current sources: the real remotes, the given addon and
// the descriptor snapshot build.mjs records with them.
async function build(root, name, platform, architecture, addon) {
  const fixture = join(root, name);
  for (const directory of ['node', 'web']) await cp(join(dist, directory), join(fixture, directory), { recursive: true });
  const resources = join(fixture, 'resources', resourceDirectory);
  await mkdir(resources, { recursive: true });
  const engine = await readFile(join(dist, 'resources', resourceDirectory, 'engine.mjs'));
  await writeFile(join(resources, 'engine.mjs'), engine);
  await writeFile(join(resources, 'engine.node.gz'), addon);
  const declared = realResources.map(entry => {
    const bytes = entry.localId === 'addon' ? addon : engine;
    return { ...entry, size: bytes.length, sha256: sha256(bytes), platforms: [platform], architectures: [architecture] };
  });
  await writeFile(join(fixture, 'resources.json'), JSON.stringify(declared));
  await writeFile(join(fixture, 'release.json'), releaseSnapshot(declared));
  return fixture;
}

test('the package carries a pinned server-only companion and merges per-target builds',
  { skip: !t3 || !realResources.length, timeout: 120000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'tracedecay-companion-'));
    try {
      const realAddon = realResources.find(entry => entry.localId === 'addon');
      const darwinBuild = await build(root, 'darwin-dist', realAddon.platforms[0], realAddon.architectures[0],
        await readFile(join(dist, 'resources', resourceDirectory, realAddon.path)));
      // A build whose bundle implements another descriptor, or none, cannot be packaged.
      const stale = JSON.parse(await readFile(join(darwinBuild, 'release.json'), 'utf8'));
      stale.projectWorkers[0].version -= 1;
      await writeFile(join(darwinBuild, 'release.json'), canonicalArtifactJson(stale));
      await assert.rejects(packageRelease(t3, join(root, 'stale'), { dist: darwinBuild }), /Rebuild before packaging/);
      await rm(join(darwinBuild, 'release.json'));
      await assert.rejects(packageRelease(t3, join(root, 'stale'), { dist: darwinBuild }), /Rebuild before packaging/);
      await assert.rejects(readdir(join(root, 'stale')), /ENOENT/);
      await writeFile(join(darwinBuild, 'release.json'), releaseSnapshot(JSON.parse(
        await readFile(join(darwinBuild, 'resources.json'), 'utf8'))));

      const darwin = join(root, 'darwin');
      const packaged = await packageRelease(t3, darwin, { dist: darwinBuild });
      const [locked] = packaged.lock.plugins;
      assert.deepEqual(packaged.target, { platform: realResources[0].platforms[0],
        architecture: realResources[0].architectures[0], minNapi: 8 });
      assert.deepEqual((await readdir(darwin)).sort(), [companionName, 'plugin-artifacts', 'public']);
      const published = await files(join(darwin, 'public'));
      assert.ok(published.every(file => file.startsWith(`federation/installed/${locked.inventorySha256}/web/`)));
      assert.ok(!published.some(file => /\.node|resources\/|engine\.mjs/.test(file)));
      const installed = join(darwin, 'plugin-artifacts/installed', locked.inventorySha256);
      const inventory = JSON.parse(await readFile(join(installed, 'inventory.json'), 'utf8'));
      for (const name of ['LICENSE', 'NOTICE', 'LICENSE-APACHE-2.0']) {
        const original = await readFile(new URL(name === 'LICENSE-APACHE-2.0' ? '../' + name : '../../../' + name, import.meta.url));
        const path = 'web/' + name;
        assert.equal(inventory.files.find(file => file.path === path)?.sha256, sha256(original));
        assert.deepEqual(await readFile(join(installed, 'files', path)), original);
        assert.deepEqual(await readFile(join(darwin, 'public/federation/installed', locked.inventorySha256, path)), original);
      }
      const manifest = JSON.parse(await readFile(join(darwin, companionName), 'utf8'));
      assert.deepEqual(Object.keys(manifest), ['format', 'pluginId', 'releaseId', 'variants']);
      assert.equal(manifest.variants.length, 1);
      assert.deepEqual(manifest.variants[0].release, packaged.release);
      assert.equal(manifest.variants[0].inventorySha256, locked.inventorySha256);
      assert.equal(sha256(canonicalArtifactJson(manifest.variants[0].release)), locked.descriptorSha256);
      // The existing offline installer output is still the selected distribution.
      const selection = JSON.parse(await readFile(join(darwin, 'plugin-artifacts/selection.json'), 'utf8'));
      assert.deepEqual(JSON.parse(selection.environment.T3CODE_FEATURE_PLUGINS).plugins[0].release, packaged.release);

      const fresh = await install(darwin, packaged.companion.sha256, packaged.target, join(root, 'fresh-store'));
      assert.equal(fresh.installed.digest, locked.inventorySha256);
      assert.equal(sha256(await readFile(join(fresh.resources, realAddon.path))), realAddon.sha256);
      await assert.rejects(install(darwin, packaged.companion.sha256,
        { platform: 'linux', architecture: 'x64', libc: 'glibc' }, join(root, 'unsupported')), /No single variant/);

      const linux = join(root, 'linux');
      const linuxPackage = await packageRelease(t3, linux,
        { dist: await build(root, 'linux-dist', 'linux', 'x64', gzipSync(elf(0x3e, { needed: ['libc.so.6'] }))) });
      assert.deepEqual(linuxPackage.target, { platform: 'linux', architecture: 'x64', libc: 'glibc', minNapi: 8 });

      const merged = join(root, 'merged');
      const combined = await mergeDistributions(t3, merged, [linux, darwin]);
      const mergedManifest = JSON.parse(await readFile(combined.manifest, 'utf8'));
      assert.deepEqual(mergedManifest.variants.map(entry => [entry.platform, entry.libc ?? null]),
        [['darwin', null], ['linux', 'glibc']]);
      assert.deepEqual(mergedManifest.variants.map(entry => entry.release),
        [packaged.release, linuxPackage.release]);
      const linuxInstall = await install(merged, combined.sha256, linuxPackage.target, join(root, 'linux-store'));
      assert.equal(linuxInstall.installed.digest, linuxPackage.lock.plugins[0].inventorySha256);
      const darwinInstall = await install(merged, combined.sha256, packaged.target, join(root, 'darwin-store'));
      assert.equal(darwinInstall.installed.digest, locked.inventorySha256);

      await assert.rejects(mergeDistributions(t3, join(root, 'twice'), [darwin, darwin]), /Duplicate target/);
      await assert.rejects(mergeDistributions(t3, merged, [linux]), /EEXIST/);
      const mixed = join(root, 'mixed');
      await cp(linux, mixed, { recursive: true });
      const changed = JSON.parse(await readFile(join(mixed, companionName), 'utf8'));
      changed.variants[0].release.tools[0].title = 'Changed';
      await rm(join(mixed, companionName));
      await writeFile(join(mixed, companionName), JSON.stringify(changed));
      await assert.rejects(mergeDistributions(t3, join(root, 'mixed-out'), [darwin, mixed]), /different releases/);
      const damaged = join(root, 'damaged');
      await cp(linux, damaged, { recursive: true });
      const helper = join(damaged, 'plugin-artifacts/installed', linuxPackage.lock.plugins[0].inventorySha256,
        'files/resources', resourceDirectory, 'engine.mjs');
      await rm(helper);
      await writeFile(helper, 'throw new Error("unexpected execution");', { mode: 0o444 });
      await assert.rejects(mergeDistributions(t3, join(root, 'damaged-out'), [darwin, damaged]), /differ/);
      await assert.rejects(readdir(join(root, 'damaged-out')), /ENOENT/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
