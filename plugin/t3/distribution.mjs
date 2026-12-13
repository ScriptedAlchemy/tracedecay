import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { canonicalArtifactJson } from '@t3tools/plugin-api/artifacts';
import { featureResourceDirectory } from '@t3tools/plugin-api/feature-resources';
import { traceDecayRelease } from './src/release.ts';

// Server-only companion for an execution host. It sits beside public/ and
// plugin-artifacts/, never inside public/, and its pin covers these exact bytes.
export const companionName = 'federation-artifacts.json';
const maxAddonBytes = 192 * 1024 * 1024;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function elfLibc(bytes) {
  const phoff = Number(bytes.readBigUInt64LE(32));
  const phentsize = bytes.readUInt16LE(54);
  const headers = Array.from({ length: bytes.readUInt16LE(56) }, (_, index) => {
    const at = phoff + index * phentsize;
    return { type: bytes.readUInt32LE(at), offset: Number(bytes.readBigUInt64LE(at + 8)),
      address: Number(bytes.readBigUInt64LE(at + 16)), size: Number(bytes.readBigUInt64LE(at + 32)) };
  });
  const text = start => {
    const end = bytes.indexOf(0, start);
    if (start >= bytes.length || end < 0) throw new Error('Invalid ELF string.');
    return bytes.toString('latin1', start, end);
  };
  const names = [];
  for (const header of headers.filter(header => header.type === 3)) names.push(text(header.offset));
  const dynamic = headers.find(header => header.type === 2);
  if (dynamic) {
    const needed = [];
    let table;
    for (let at = dynamic.offset; at + 16 <= dynamic.offset + dynamic.size; at += 16) {
      const tag = bytes.readBigInt64LE(at);
      if (tag === 0n) break;
      if (tag === 1n) needed.push(Number(bytes.readBigUInt64LE(at + 8)));
      if (tag === 5n) table = Number(bytes.readBigUInt64LE(at + 8));
    }
    const load = headers.find(header => header.type === 1 && table >= header.address
      && table < header.address + header.size);
    if (needed.length && !load) throw new Error('Invalid ELF dynamic string table.');
    for (const offset of needed) names.push(text(table - load.address + load.offset + offset));
  }
  const glibc = names.some(name => name === 'libc.so.6' || /\/ld-linux[^/]*\.so\.\d$/.test(name));
  const musl = names.some(name => /^libc\.musl-[a-z0-9_]+\.so\.1$/.test(name) || /\/ld-musl-[^/]+\.so\.1$/.test(name));
  if (glibc === musl) throw new Error('Cannot determine the C library of the Linux addon.');
  return glibc ? 'glibc' : 'musl';
}

// The runtime identity comes from the addon bytes, not from the packaging host.
export function nativeTarget(bytes) {
  if (bytes.length >= 32 && bytes.readUInt32LE(0) === 0xfeedfacf) {
    const architecture = { 0x0100000c: 'arm64', 0x01000007: 'x64' }[bytes.readUInt32LE(4)];
    if (architecture) return { platform: 'darwin', architecture };
  }
  if (bytes.length >= 64 && bytes.readUInt32BE(0) === 0x7f454c46 && bytes[4] === 2 && bytes[5] === 1) {
    const architecture = { 0xb7: 'arm64', 0x3e: 'x64' }[bytes.readUInt16LE(18)];
    if (architecture) return { platform: 'linux', architecture, libc: elfLibc(bytes) };
  }
  throw new Error('The addon is not a supported 64-bit Darwin or Linux arm64/x64 library.');
}

// Node-API level the addon is compiled against, from its napi crate feature.
export async function addonNapiLevel() {
  const manifest = await readFile(new URL('../../crates/tracedecay-engine-node/Cargo.toml', import.meta.url), 'utf8');
  const features = /^napi\s*=\s*\{[^}]*features\s*=\s*\[([^\]]*)\]/m.exec(manifest)?.[1] ?? '';
  const levels = [...features.matchAll(/"napi(\d+)"/g)].map(match => Number(match[1]));
  if (!levels.length) throw new Error('The addon declares no Node-API level.');
  return Math.max(...levels);
}

// The release descriptor for a build's resources, before installation fills in
// its artifact entries. build.mjs records it beside the bundle it compiled.
export const releaseSnapshot = resources => canonicalArtifactJson(traceDecayRelease(
  'http://127.0.0.1:1/unavailable/mf-manifest.json', '/unavailable/mf-manifest.json', resources));

// Read what a build declared, prove the current sources describe the same
// release, and prove the addon matches its resources.
export async function distributionTarget(dist) {
  const resources = JSON.parse(await readFile(join(dist, 'resources.json'), 'utf8'));
  if (!resources.length) throw new Error('Build the native release with --engine before packaging.');
  const built = await readFile(join(dist, 'release.json'), 'utf8').catch(error => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  const snapshot = releaseSnapshot(resources);
  if (built !== snapshot)
    throw new Error('dist/ was built from a different release descriptor than src/. Rebuild before packaging.');
  const release = JSON.parse(snapshot);
  const platforms = new Set(resources.flatMap(entry => entry.platforms));
  const architectures = new Set(resources.flatMap(entry => entry.architectures));
  const addons = resources.filter(entry => entry.localId === 'addon');
  if (platforms.size !== 1 || architectures.size !== 1 || addons.length !== 1)
    throw new Error('A distribution carries exactly one addon for one platform and architecture.');
  const packed = await readFile(join(dist, 'resources', featureResourceDirectory(release.pluginId, release.releaseId), addons[0].path));
  if (packed.length !== addons[0].size || sha256(packed) !== addons[0].sha256)
    throw new Error('The addon differs from its resource declaration.');
  const target = nativeTarget(gunzipSync(packed, { maxOutputLength: maxAddonBytes }));
  if (target.platform !== [...platforms][0] || target.architecture !== [...architectures][0])
    throw new Error(`The addon targets ${target.platform}-${target.architecture}, not its declared resources.`);
  return { release, target: { ...target, minNapi: await addonNapiLevel() } };
}

const targetKey = variant => [variant.platform, variant.architecture, variant.libc ?? ''].join('-');
// Two variants may differ only in their installed web entry and worker resources.
const releaseShape = release => canonicalArtifactJson({
  ...release,
  artifacts: { ...release.artifacts, web: { ...release.artifacts.web, entry: undefined } },
  projectWorkers: release.projectWorkers.map(worker => ({ ...worker, resources: undefined })),
});

export function companionManifest(variants) {
  const [first] = variants;
  if (!first) throw new Error('A companion manifest needs at least one variant.');
  const keys = new Set();
  for (const variant of variants) {
    const { release } = variant;
    if (release.pluginId !== first.release.pluginId || release.releaseId !== first.release.releaseId
      || releaseShape(release) !== releaseShape(first.release))
      throw new Error('Variants belong to different releases.');
    if (keys.has(targetKey(variant))) throw new Error(`Duplicate target ${targetKey(variant)}.`);
    keys.add(targetKey(variant));
    if ((variant.platform === 'linux') !== (variant.libc !== undefined))
      throw new Error('Linux variants require libc and Darwin variants omit it.');
    const declared = release.projectWorkers.flatMap(worker => worker.resources ?? []);
    if (!declared.length || declared.some(resource => resource.platforms.join() !== variant.platform
      || resource.architectures.join() !== variant.architecture))
      throw new Error('Variant worker resources differ from its target.');
    if (!/^[a-f0-9]{64}$/.test(variant.inventorySha256) || !Number.isSafeInteger(variant.minNapi))
      throw new Error('Invalid variant.');
  }
  const ordered = [...variants].sort((a, b) => (targetKey(a) < targetKey(b) ? -1 : 1));
  return { format: 1, pluginId: first.release.pluginId, releaseId: first.release.releaseId,
    variants: ordered.map(({ platform, architecture, libc, minNapi, release, inventorySha256 }) =>
      ({ platform, architecture, libc, minNapi, release, inventorySha256 })) };
}

export async function writeCompanion(directory, variants) {
  const bytes = Buffer.from(canonicalArtifactJson(companionManifest(variants)));
  await writeFile(join(directory, companionName), bytes, { flag: 'wx', mode: 0o444 });
  return { manifest: join(directory, companionName), sha256: sha256(bytes), size: bytes.length };
}

// Combine single-target distributions of one release. T3's own artifact store
// re-verifies every inventory and file while seeding the new directory.
export async function mergeDistributions(t3, output, inputs) {
  const { ArtifactFiles } = await import(pathToFileURL(resolve(t3, 'apps/server/src/plugins/artifactFiles.ts')));
  const sources = await Promise.all(inputs.map(async input => ({ input,
    manifest: JSON.parse(await readFile(join(input, companionName), 'utf8')) })));
  const variants = sources.flatMap(({ input, manifest }) => {
    if (manifest.format !== 1 || !Array.isArray(manifest.variants)) throw new Error(`${input}: unknown companion format.`);
    return manifest.variants.map(variant => ({ ...variant, input }));
  });
  companionManifest(variants);
  await mkdir(output);
  try {
    for (const variant of variants) {
      const lock = { format: 1, plugins: [{ pluginId: variant.release.pluginId, releaseId: variant.release.releaseId,
        descriptorSha256: sha256(canonicalArtifactJson(variant.release)), inventorySha256: variant.inventorySha256 }] };
      const store = new ArtifactFiles(join(output, 'plugin-artifacts'), lock, variant.platform, variant.architecture,
        join(variant.input, 'plugin-artifacts'));
      try {
        await store.stageWeb(variant.release, join(output, 'public'));
      } finally {
        await store.close();
      }
    }
    return await writeCompanion(output, variants);
  } catch (error) {
    // This call created the directory, so a failed merge leaves nothing behind.
    await rm(output, { recursive: true, force: true });
    throw error;
  }
}

if (import.meta.main) {
  const [command, t3, output, ...inputs] = process.argv.slice(2);
  if (command !== 'merge' || !t3 || !output || !inputs.length)
    throw new Error('Usage: node plugin/t3/distribution.mjs merge <t3-root> <new-directory> <distribution>...');
  console.log(JSON.stringify(await mergeDistributions(t3, resolve(output), inputs.map(input => resolve(input)))));
}
