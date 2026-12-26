// SYNTHETIC native fixtures. These bytes carry only the headers that identify
// a target. They are not loadable libraries and establish no runtime support.
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { featureResourceDirectory } from '@t3tools/plugin-api/feature-resources';
import { buildSnapshot, nativeTarget, releaseSnapshot, sha256 } from '../distribution.mjs';
import { identity } from '../src/schema.ts';

// A minimal 64-bit little-endian shared object: one load segment, an optional
// interpreter and a dynamic section that names its libraries.
/**
 * @param {number} machine
 * @param {{ needed?: string[], interpreter?: string }} options
 */
export function elf(machine, { needed = [], interpreter } = {}) {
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

export function machO(cpu) {
  const bytes = Buffer.alloc(32);
  bytes.writeUInt32LE(0xfeedfacf, 0);
  bytes.writeUInt32LE(cpu, 4);
  bytes.writeUInt32LE(6, 12);
  return bytes;
}

export function pe({ machine = 0x8664, characteristics = 0x2022, magic = 0x20b, offset = 0x80, sections = 1, optional = 240 } = {}) {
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

// A target build that reuses the emitted remotes and worker helper with a
// synthetic addon. Use it for packaging and merge checks only. Never execute it.
export async function syntheticBuild(dist, root, name, platform, architecture, addon) {
  const resourceDirectory = featureResourceDirectory(identity.pluginId, identity.releaseId);
  const realResources = JSON.parse(await readFile(join(dist, 'resources.json'), 'utf8'));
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
