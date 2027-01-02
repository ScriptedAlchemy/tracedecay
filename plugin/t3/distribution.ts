import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdtemp, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { featureSdk, type ArtifactStaging, type ArtifactStore } from './sdk.ts';
import * as Digest from 'effect/crypto/Digest';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { PluginScreenDeclaration } from '@t3tools/contracts';
import { canonicalArtifactJson } from '@t3tools/plugin-api/artifacts';
import { decodeFeaturePluginSelection, type FeaturePluginRelease } from '@t3tools/plugin-api/feature-release';
import {
  CompanionLibc, companionHostTarget, decodeCompanionManifest, expandFeatureWorkerResource, FEATURE_COMPANION_MANIFEST,
  NodeApiVersion, readPinnedCompanionVariant, validateCompanionHostCompatibility, verifyCompanionPin,
} from '@t3tools/plugin-api/feature-installation';
import * as HostProcess from '@t3tools/shared/HostProcess';
import { detectLinuxLibc } from '@t3tools/shared/linuxLibc';
import { FeatureProjectWorkerResource } from '@t3tools/plugin-api/feature-project-workers';
import { featureResourceDirectory } from '@t3tools/plugin-api/feature-resources';
import { advertisedTargets } from './companion-release.ts';
import { identity } from './src/schema.ts';
import { traceDecayRelease } from './src/release.ts';

// Server-only companion for an execution host. It sits beside public/ and
// plugin-artifacts/, never inside public/, and its pin covers these exact bytes.
export const companionName = FEATURE_COMPANION_MANIFEST;
export const maxFileBytes = 64 * 1024 * 1024;
export const maxMetadataBytes = 8 * 1024 * 1024;
const maxAddonBytes = 192 * 1024 * 1024;
/** A machine that an addon runs on. Only Linux has a choice of C library. */
export type Target = { readonly platform: string; readonly architecture: string; readonly libc?: string | undefined };
/** What the header of an addon says that it was built for. */
export type NativeTarget = { readonly platform: 'darwin' | 'linux' | 'win32'; readonly architecture: 'arm64' | 'x64'; readonly libc?: 'glibc' | 'musl' };
/** One target of a companion: its release and the inventory of its files. */
export type Variant = Target & { readonly minNapi: number; readonly release: FeaturePluginRelease; readonly inventorySha256: string };
/** A distribution and the digest that its companion manifest has to have. */
export type Pinned = { readonly directory: string; readonly pin: string };
export const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');

const canRefuseLinksAtOpen = constants.O_NOFOLLOW !== undefined;

export async function boundedFile(file: string, limit: number) {
  const named = canRefuseLinksAtOpen ? undefined : await lstat(file);
  if (named && !named.isFile()) throw new Error(`Invalid or oversized file: ${file}`);
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limit || (named && (named.dev !== stat.dev || named.ino !== stat.ino)))
      throw new Error(`Invalid or oversized file: ${file}`);
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length !== stat.size) throw new Error(`File changed while reading: ${file}`);
    return bytes.subarray(0, length);
  } finally {
    await handle.close();
  }
}

export const readAddon = (file: string) => boundedFile(file, maxAddonBytes);
export const targetKey = ({ platform, architecture, libc }: Target) => [platform, architecture, libc].filter(Boolean).join('-');

const runInstallation = <A, E>(effect: Effect.Effect<A, E, Digest.Digest>) => Effect.runPromise(Effect.provide(effect, Digest.layerWebCrypto));

export async function unpackAddon(bytes: Uint8Array, { gzip }: { readonly gzip?: FeatureProjectWorkerResource['gzip'] | undefined }) {
  if (!gzip) throw new Error('The expanded addon size and SHA-256 pin are required.');
  if (gzip.size > maxAddonBytes) throw new Error('The expanded addon exceeds the TraceDecay size limit.');
  const expanded = await runInstallation(expandFeatureWorkerResource(bytes, gzip));
  return Buffer.from(expanded.buffer, expanded.byteOffset, expanded.byteLength);
}

const supported: Readonly<Record<string, { readonly architectures: readonly string[]; readonly libcs: readonly Target['libc'][] }>> = {
  darwin: { architectures: ['arm64', 'x64'], libcs: [undefined] },
  linux: { architectures: ['arm64', 'x64'], libcs: ['glibc', 'musl'] },
  win32: { architectures: ['x64'], libcs: [undefined] },
};
const supportedMachine = (platform: string, architecture: string) =>
  Object.hasOwn(supported, platform) && !!supported[platform]?.architectures.includes(architecture);
export const supportedTarget = ({ platform, architecture, libc }: Target) =>
  supportedMachine(platform, architecture) && !!supported[platform]?.libcs.includes(libc);

export type HostTarget = {
  readonly platform: NodeJS.Platform; readonly architecture: NodeJS.Architecture; readonly libc?: 'glibc' | 'musl'; readonly napi: number;
};
export function hostTarget(): HostTarget {
  const { platform, arch: architecture } = process;
  if (!supportedMachine(platform, architecture))
    throw new Error(`Unsupported execution host: ${platform}-${architecture}. TraceDecay supports ${advertisedTargets.join(', ')}.`);
  const libc = detectLinuxLibc();
  const target = Effect.runSync(companionHostTarget.pipe(
    Effect.provideService(HostProcess.Platform, platform),
    Effect.provideService(HostProcess.Architecture, architecture),
    Effect.provideService(CompanionLibc, libc),
  ));
  return { platform, architecture, napi: Number(process.versions.napi), ...(target.libc && { libc: target.libc }) };
}

const peSignature = 0x00004550;
const peAmd64 = 0x8664;
const pe32Plus = 0x20b;
const peExecutableDll = 0x2002;
function peTarget(bytes: Buffer): NativeTarget {
  const pe = bytes.readUInt32LE(0x3c);
  if (pe < 0x40 || pe + 24 > bytes.length || bytes.readUInt32LE(pe) !== peSignature)
    throw new Error('Invalid PE header.');
  const sections = bytes.readUInt16LE(pe + 6);
  const optional = bytes.readUInt16LE(pe + 20);
  const characteristics = bytes.readUInt16LE(pe + 22);
  if (bytes.readUInt16LE(pe + 4) !== peAmd64) throw new Error('The addon is not a supported Windows x64 library.');
  if (!sections || optional < 112 || pe + 24 + optional + sections * 40 > bytes.length
    || bytes.readUInt16LE(pe + 24) !== pe32Plus || (characteristics & peExecutableDll) !== peExecutableDll)
    throw new Error('Invalid PE header: expected a PE32+ x64 DLL.');
  return { platform: 'win32', architecture: 'x64' };
}

function elfLibc(bytes: Buffer) {
  const phoff = Number(bytes.readBigUInt64LE(32));
  const phentsize = bytes.readUInt16LE(54);
  if (phentsize !== 56 || phoff + phentsize * bytes.readUInt16LE(56) > bytes.length)
    throw new Error('Invalid ELF program headers.');
  const headers = Array.from({ length: bytes.readUInt16LE(56) }, (_, index) => {
    const at = phoff + index * phentsize;
    return { type: bytes.readUInt32LE(at), offset: Number(bytes.readBigUInt64LE(at + 8)),
      address: Number(bytes.readBigUInt64LE(at + 16)), size: Number(bytes.readBigUInt64LE(at + 32)) };
  });
  if (headers.some(header => header.offset + header.size > bytes.length))
    throw new Error('Invalid ELF segment.');
  const text = (start: number) => {
    const end = bytes.indexOf(0, start);
    if (start >= bytes.length || end < 0) throw new Error('Invalid ELF string.');
    return bytes.toString('latin1', start, end);
  };
  const names: string[] = [];
  for (const header of headers.filter(header => header.type === 3)) names.push(text(header.offset));
  const dynamic = headers.find(header => header.type === 2);
  if (dynamic) {
    const needed: number[] = [];
    let table: number | undefined;
    for (let at = dynamic.offset; at + 16 <= dynamic.offset + dynamic.size; at += 16) {
      const tag = bytes.readBigInt64LE(at);
      if (tag === 0n) break;
      if (tag === 1n) needed.push(Number(bytes.readBigUInt64LE(at + 8)));
      if (tag === 5n) table = Number(bytes.readBigUInt64LE(at + 8));
    }
    const load = headers.find(header => header.type === 1 && table !== undefined && table >= header.address
      && table < header.address + header.size);
    if (needed.length && !load) throw new Error('Invalid ELF dynamic string table.');
    if (load && table !== undefined) for (const offset of needed) names.push(text(table - load.address + load.offset + offset));
  }
  const glibc = names.some(name => name === 'libc.so.6' || /\/ld-linux[^/]*\.so\.\d$/.test(name));
  const musl = names.some(name => /^libc\.musl-[a-z0-9_]+\.so\.1$/.test(name) || /\/ld-musl-[^/]+\.so\.1$/.test(name));
  if (glibc === musl) throw new Error('Cannot determine the C library of the Linux addon.');
  return glibc ? 'glibc' : 'musl';
}

// The runtime identity comes from the addon bytes, not from the packaging host.
export function nativeTarget(bytes: Buffer): NativeTarget {
  type Machines = Readonly<Record<number, NativeTarget['architecture'] | undefined>>;
  if (bytes.length >= 32 && bytes.readUInt32LE(0) === 0xfeedfacf && [6, 8].includes(bytes.readUInt32LE(12))) {
    const architecture = ({ 0x0100000c: 'arm64', 0x01000007: 'x64' } as Machines)[bytes.readUInt32LE(4)];
    if (architecture) return { platform: 'darwin', architecture };
  }
  if (bytes.length >= 64 && bytes.readUInt32BE(0) === 0x7f454c46 && bytes[4] === 2 && bytes[5] === 1 && bytes.readUInt16LE(16) === 3) {
    const architecture = ({ 0xb7: 'arm64', 0x3e: 'x64' } as Machines)[bytes.readUInt16LE(18)];
    if (architecture) return { platform: 'linux', architecture, libc: elfLibc(bytes) };
  }
  if (bytes.length >= 0x40 && bytes.readUInt16LE(0) === 0x5a4d) return peTarget(bytes);
  throw new Error('The addon is not a supported 64-bit Darwin or Linux arm64/x64, or Windows x64, library.');
}

// Node-API level the addon is compiled against, from the define of its C host.
export async function addonNapiLevel() {
  const build = await readFile(new URL('../../engine/node/BUILD.bazel', import.meta.url), 'utf8');
  const levels = [...build.matchAll(/"NAPI_VERSION=(\d+)"/g)].map(match => Number(match[1]));
  const [level] = levels;
  if (level === undefined || levels.length !== 1) throw new Error('The addon declares no single Node-API level.');
  return level;
}

// The release descriptor for a build's resources, before installation fills in
// its artifact entries. build.ts records it beside the bundle it compiled.
export const releaseSnapshot = (resources: readonly FeatureProjectWorkerResource[]) => canonicalArtifactJson(traceDecayRelease(
  'http://127.0.0.1:1/unavailable/mf-manifest.json', '/unavailable/mf-manifest.json', resources));

// Bind the emitted remotes and the build-time ABI to the same worker declaration.
// A later package step must never combine the chunks of two different builds.
export async function buildSnapshot(dist: string, release: string, target: object | null) {
  const files: Record<string, string> = {};
  for (const directory of ['node', 'web']) {
    const root = join(dist, directory);
    for (const name of await readdir(root, { recursive: true })) {
      if (name.endsWith('mf-stats.json')) continue;
      const file = join(root, name);
      if ((await lstat(file)).isDirectory()) continue;
      files[directory + '/' + name.split(sep).join('/')] = sha256(await boundedFile(file, maxFileBytes));
    }
  }
  return canonicalArtifactJson({ descriptorSha256: sha256(release), target, files });
}

type Resource = FeatureProjectWorkerResource;
export function workerResources(release: Pick<FeaturePluginRelease, 'releaseId' | 'projectWorkers'>): [engine: Resource, addon: Resource & { readonly gzip: NonNullable<Resource['gzip']> }] {
  const resources = (release.projectWorkers ?? []).flatMap(worker => worker.resources ?? []);
  const engine = resources.find(resource => resource.localId === 'engine');
  const addon = resources.find(resource => resource.localId === 'addon');
  // A published release keeps the protocol it was built with. An upgrade starts from it.
  const protocols: readonly Resource['protocol'][] = release.releaseId === identity.releaseId ? ['query-v3'] : ['query-v1', 'query-v2', 'query-v3'];
  if (resources.length !== 2 || engine?.kind !== 'node-worker' || !protocols.includes(engine.protocol)
    || engine.path !== 'engine.mjs' || addon?.kind !== 'data' || addon.path !== 'engine.node.gz')
    throw new Error('Expected the query-v3 engine and its compressed addon.');
  if (!addon.gzip) throw new Error('The expanded addon size and SHA-256 pin are required.');
  return [engine, addon as Resource & { readonly gzip: NonNullable<Resource['gzip']> }];
}

export async function readWorkerResource(file: string, resource: Pick<Resource, 'localId' | 'size' | 'sha256'>) {
  const bytes = await boundedFile(file, maxFileBytes);
  if (bytes.length !== resource.size || sha256(bytes) !== resource.sha256)
    throw new Error(`The ${resource.localId} bytes differ from the worker declaration.`);
  return bytes;
}

async function verifyResources(directory: string, release: FeaturePluginRelease) {
  const [engine, addon] = workerResources(release);
  const entries = await readdir(directory);
  if (entries.length !== 2 || !entries.includes(engine.path) || !entries.includes(addon.path))
    throw new Error('Unexpected native resource files. Rebuild before packaging.');
  await readWorkerResource(join(directory, engine.path), engine);
  const bytes = await readWorkerResource(join(directory, addon.path), addon);
  const target = nativeTarget(await unpackAddon(bytes, addon));
  for (const resource of [engine, addon]) {
    if (resource.platforms.join() !== target.platform || resource.architectures.join() !== target.architecture)
      throw new Error(`The addon targets ${targetKey(target)}, not its declared resources.`);
  }
  return target;
}

export async function distributionTarget(dist: string, files = dist) {
  const resources: readonly Resource[] = JSON.parse((await boundedFile(join(dist, 'resources.json'), maxMetadataBytes)).toString('utf8'));
  if (!resources.length) throw new Error('Build the native release with --engine before packaging.');
  const snapshot = releaseSnapshot(resources);
  if ((await boundedFile(join(dist, 'release.json'), maxMetadataBytes).catch(missing))?.toString('utf8') !== snapshot)
    throw new Error('Different release descriptor. Rebuild before packaging.');
  const release: FeaturePluginRelease = JSON.parse(snapshot);
  const directory = join(files, 'resources', featureResourceDirectory(release.pluginId, release.releaseId));
  const target = { ...await verifyResources(directory, release), minNapi: await addonNapiLevel() };
  if ((await boundedFile(join(dist, 'native-build.json'), maxMetadataBytes).catch(missing))?.toString('utf8')
    !== await buildSnapshot(files, snapshot, target))
    throw new Error('Missing or changed remotes, worker declaration or ABI. Rebuild before packaging.');
  return { release, target };
}

function missing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== 'ENOENT') throw error;
}

// Targets can change the addon bytes and installed web entry. The helper and protocol stay fixed.
const releaseShape = (release: FeaturePluginRelease) => canonicalArtifactJson({
  ...release,
  artifacts: { ...release.artifacts, web: { ...release.artifacts.web, entry: undefined } },
  projectWorkers: release.projectWorkers?.map(worker => ({
    ...worker,
    resources: worker.resources?.map(resource => ({
      ...resource, platforms: undefined, architectures: undefined,
      ...(resource.localId === 'addon' && { size: undefined, sha256: undefined, gzip: resource.gzip && {} }),
    })),
  })),
});

export function companionManifest<Input extends Variant>(variants: readonly Input[]) {
  const [first] = variants;
  if (!first) throw new Error('A companion manifest needs at least one variant.');
  const keys = new Set<string>();
  const shape = releaseShape(first.release);
  for (const variant of variants) {
    const { release } = variant;
    const declared = workerResources(release);
    if (release.pluginId !== first.release.pluginId || release.releaseId !== first.release.releaseId
      || releaseShape(release) !== shape)
      throw new Error('Variants belong to different releases.');
    if (keys.has(targetKey(variant))) throw new Error(`Duplicate target ${targetKey(variant)}.`);
    keys.add(targetKey(variant));
    if ((variant.platform === 'linux') !== (variant.libc !== undefined))
      throw new Error('Linux variants require libc; Darwin and Windows variants omit it.');
    if (!supportedTarget(variant)) throw new Error('Unsupported variant target.');
    if (declared.some(resource => resource.platforms.join() !== variant.platform
      || resource.architectures.join() !== variant.architecture))
      throw new Error('Variant worker resources differ from its target.');
    if (!/^[a-f0-9]{64}$/.test(variant.inventorySha256) || !Number.isSafeInteger(variant.minNapi) || variant.minNapi < 1)
      throw new Error('Invalid variant.');
  }
  const ordered = [...variants].sort((a, b) => (targetKey(a) < targetKey(b) ? -1 : 1));
  return { format: 1, pluginId: first.release.pluginId, releaseId: first.release.releaseId,
    variants: ordered.map(({ platform, architecture, libc, minNapi, release, inventorySha256 }) =>
      ({ platform, architecture, libc, minNapi, release, inventorySha256 })) };
}

export async function writeCompanion(directory: string, variants: readonly Variant[]) {
  const bytes = Buffer.from(canonicalArtifactJson(companionManifest(variants)));
  if (bytes.length > maxMetadataBytes) throw new Error('The companion exceeds the host metadata limit.');
  await writeFile(join(directory, companionName), bytes, { flag: 'wx', mode: 0o444 });
  return { manifest: join(directory, companionName), sha256: sha256(bytes), size: bytes.length };
}

// Staging names carry this machine and process so a later run can reclaim the
// directory of a killed installer without touching a live one.
export const stagingPrefix = (pid: number | string = process.pid) =>
  `.tracedecay-package-${sha256(hostname()).slice(0, 12)}-${pid}-`;

const running = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

async function reclaimAbandoned(parent: string) {
  const pattern = new RegExp(`^${stagingPrefix('(\\d+)').replaceAll('.', '\\.')}[^/]+$`);
  for (const name of await readdir(parent).catch(missing) ?? []) {
    const pid = Number(pattern.exec(name)?.[1]);
    if (pid > 0 && pid !== process.pid && !running(pid)) await rm(join(parent, name), { recursive: true, force: true });
  }
}

// Only a complete, verified directory becomes visible to consumers.
export async function publish<Companion extends object | void>(
  output: string, produce: (directory: string) => Promise<Companion>,
): Promise<Companion & { readonly manifest: string }> {
  const refuseExisting = async () => {
    if (await lstat(output).catch(missing))
      throw Object.assign(new Error(`EEXIST: choose a new directory: ${output}`), { code: 'EEXIST' });
  };
  await refuseExisting();
  await reclaimAbandoned(dirname(output));
  const directory = await mkdtemp(join(dirname(output), stagingPrefix()));
  try {
    const companion = await produce(directory);
    await refuseExisting();
    await rename(directory, output);
    return { ...companion, manifest: join(output, companionName) };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const selectionFor = (release: unknown) => ({ format: 1, plugins: [{ enabled: true, release }] });

/**
 * The hosted engine needs T3-owned checkout byte reads and the T3 file index. A
 * host whose schema lacks the protocol refuses the release anyway, but its message names only a field.
 */
export function requireCheckoutReads(protocol: Schema.Constraint = FeatureProjectWorkerResource.fields.protocol) {
  if (!Schema.is(protocol)('query-v3'))
    throw new Error('This T3 does not provide checkout reads to plugins (query-v3), which TraceDecay requires. Update T3 first, or keep the TraceDecay release that is installed.');
}

/** The world is the live view of a T3 screen. An earlier host refuses the field too, and also names only that. */
export function requireScreenViews(declaration: { readonly fields: object } = PluginScreenDeclaration) {
  if (!('view' in declaration.fields))
    throw new Error('This T3 cannot show a plugin screen’s live view, which TraceDecay requires. Update T3 first, or keep the TraceDecay release that is installed.');
}

export function decodeRelease(release: unknown, mismatch: string): FeaturePluginRelease {
  requireCheckoutReads();
  requireScreenViews();
  const selection = decodeFeaturePluginSelection(selectionFor(release));
  const decoded = selection.plugins[0]!.release; // `selectionFor` puts one in.
  if (canonicalArtifactJson(decoded) !== canonicalArtifactJson(release)) throw new Error(mismatch);
  return decoded;
}

export async function stageSelection(stage: ArtifactStaging, directory: string, store: string, variant: Omit<Variant, 'minNapi'>) {
  const { release, platform, architecture, inventorySha256 } = variant;
  const environment = {
    T3CODE_PLUGIN_ARTIFACT_STORE: store,
    T3CODE_PLUGIN_ARTIFACT_LOCK: canonicalArtifactJson(stage.pluginArtifactLock(release, inventorySha256)),
    T3CODE_FEATURE_PLUGINS: canonicalArtifactJson(selectionFor(release)),
  };
  await stage.stageInstalledPluginWebArtifacts(join(directory, 'public'), environment, platform, architecture);
  await stage.stageInstalledPluginStore(join(directory, 'plugin-artifacts'), environment, platform, architecture);
}

async function inspectCompanion(bytes: Buffer, directory: string) {
  requireCheckoutReads();
  requireScreenViews();
  const manifest = await Effect.runPromise(decodeCompanionManifest(bytes));
  if (manifest.pluginId !== identity.pluginId) throw new Error('Invalid TraceDecay companion.');
  const canonical = companionManifest(manifest.variants);
  if (!bytes.equals(Buffer.from(canonicalArtifactJson(canonical))))
    throw new Error('Companion is not canonical or mixes release identities.');
  for (const variant of manifest.variants) {
    workerResources(variant.release);
    await Effect.runPromise(validateCompanionHostCompatibility(variant));
  }
  return canonical.variants.map(variant => ({ ...variant, directory }));
}

export async function pinnedVariants({ directory, pin }: Pinned) {
  const bytes = await boundedFile(join(directory, companionName), maxMetadataBytes);
  await runInstallation(verifyCompanionPin(bytes, pin));
  return inspectCompanion(bytes, directory);
}

export async function selectedCompanion({ directory, pin }: Pinned, host: HostTarget = hostTarget()) {
  if (!supportedMachine(host.platform, host.architecture))
    throw new Error(`Unsupported execution host: ${targetKey(host)}.`);
  const bytes = await boundedFile(join(directory, companionName), maxMetadataBytes);
  const selected = await runInstallation(readPinnedCompanionVariant(bytes, pin).pipe(
    Effect.provideService(HostProcess.Platform, host.platform),
    Effect.provideService(HostProcess.Architecture, host.architecture),
    Effect.provideService(CompanionLibc, host.libc),
    Effect.provideService(NodeApiVersion, host.napi),
  ));
  return { variants: await inspectCompanion(bytes, directory), selected: { ...selected, directory } };
}

// Import only the selected inventory. The seed can be read-only and need not have
// a selection, public web copy or writable lease directories.
type Located = Variant & { readonly directory: string };
async function stageVariants(t3: string, output: string, variants: readonly Located[], selected?: Located) {
  const sdk = await featureSdk(t3);
  const { ArtifactFiles }: ArtifactStore = await import(sdk.artifacts.href);
  const stage: ArtifactStaging = await import(sdk.staging.href);
  const minNapi = await addonNapiLevel();
  return publish(output, async directory => {
    const store = join(directory, selected ? 'seed' : 'plugin-artifacts');
    for (const variant of selected ? [selected] : variants) {
      const { release, platform, architecture, inventorySha256 } = variant;
      if (variant.minNapi !== minNapi) throw new Error('The companion Node-API level differs from the addon build.');
      const lock = stage.pluginArtifactLock(release, inventorySha256);
      const artifacts = new ArtifactFiles(store, lock, platform, architecture, join(variant.directory, 'plugin-artifacts'));
      try {
        const { inventory } = await artifacts.acquire(release);
        if (inventory.platforms.join() !== platform || inventory.architectures.join() !== architecture
          || inventory.targets.node !== 'node/mf-manifest.json' || inventory.targets.web !== 'web/mf-manifest.json'
          || inventory.targets.resources !== 'resources/' + featureResourceDirectory(release.pluginId, release.releaseId))
          throw new Error('Inventory differs from its declared target.');
        const target = await verifyResources(artifacts.resourceRoot(release), release);
        if (targetKey(target) !== targetKey(variant)) throw new Error('Addon differs from its companion target.');
        if (!selected) await artifacts.stageWeb(release, join(directory, 'public'));
      } finally {
        await artifacts.close();
      }
    }
    if (selected) {
      await stageSelection(stage, directory, store, selected);
      await rm(store, { recursive: true });
    }
    return writeCompanion(directory, variants);
  });
}

export async function mergeDistributions(t3: string, output: string, inputs: readonly Pinned[]) {
  const variants = (await Promise.all(inputs.map(pinnedVariants))).flat();
  companionManifest(variants);
  return stageVariants(t3, output, variants);
}

// `host` defaults to this process. Pass another target only to check refusal.
export async function installDistribution(t3: string, output: string, input: Pinned, host?: HostTarget) {
  const { variants, selected } = await selectedCompanion(input, host);
  return stageVariants(t3, output, variants, selected);
}

if (import.meta.main) {
  const [command, t3, output, ...args] = process.argv.slice(2);
  if (!command || !['merge', 'install'].includes(command) || !t3 || !output || !args.length || args.length % 2
    || (command === 'install' && args.length !== 2))
    throw new Error('Usage: node plugin/t3/distribution.ts <merge|install> <t3-root> <new-directory> <sha256> <distribution> [...]');
  // Pairs of a pin and a distribution, at least one.
  const inputs: Pinned[] = [];
  for (let i = 0; i < args.length; i += 2) inputs.push({ pin: args[i]!, directory: resolve(args[i + 1]!) });
  const result = command === 'merge' ? await mergeDistributions(t3, resolve(output), inputs)
    : await installDistribution(t3, resolve(output), inputs[0]!);
  console.log(JSON.stringify(result));
}
