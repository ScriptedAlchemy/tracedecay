import { execFile } from 'node:child_process';
import { access, chmod, constants, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { canonicalArtifactJson } from '@t3tools/plugin-api/artifacts';
import { classifyLinuxLibc } from '@t3tools/shared/linuxLibc';
import { windowsGit } from './src/core/git.ts';
import { addonNapiLevel, boundedFile, maxFileBytes, maxMetadataBytes, nativeTarget, pinnedVariants, readAddon,
  readWorkerResource, selectedCompanion, sha256, targetKey, unpackAddon, workerResources, type HostTarget, type Variant }
  from './distribution.ts';
import type { HostReads } from './src/core/hostFiles.ts';
import type { ProjectCodeQueryResult } from './src/core/projectCode.ts';

// A target may be advertised only after its exact inventory ran on a matching
// host. The receipt binds that run to the inventory and descriptor, which a
// merge preserves, so a combined companion can be checked against it.
export const receiptKind = 'tracedecay-target-qualification';
export const isolationCheck = 'project-isolation';
export const requiredChecks = Object.freeze(['companion-pin', 'inventory', 'addon-header', 'worker-query', 'worker-search', 'worker-impact', isolationCheck]);
const run = promisify(execFile);

// Same rules as hostTarget(), evaluated inside the runtime that will host the worker.
const probeSource = `const r={platform:process.platform,architecture:process.arch,napi:Number(process.versions.napi),
node:process.versions.node,electron:process.versions.electron};if(process.platform==='linux' && process.report){
process.report.excludeNetwork=true;const {header,sharedObjects}=process.report.getReport();
r.libcReport={header:{glibcVersionRuntime:header.glibcVersionRuntime},sharedObjects}}
console.log(JSON.stringify(r))`;

const windows = process.platform === 'win32';
let resolvedRuntimePath: string | undefined;
const runtimePath = () => resolvedRuntimePath ??= windows ? dirname(windowsGit()) : '/usr/bin:/bin';
const runtimeEnvironment = (home: string, electron: boolean) => ({
  PATH: runtimePath(), HOME: home, TMPDIR: home, GIT_CONFIG_GLOBAL: windows ? 'NUL' : devNull, GIT_CONFIG_NOSYSTEM: '1',
  ...(windows && { SystemRoot: process.env.SystemRoot, USERPROFILE: home, TEMP: home, TMP: home }),
  ...(electron && { ELECTRON_RUN_AS_NODE: '1' }),
});

// True when the restricted PATH itself offers a `node`, so the run cannot show
// independence from a system Node.
const systemNode = async () => (await Promise.all(runtimePath().split(delimiter).map(directory =>
  access(join(directory, windows ? 'node.exe' : 'node'), constants.X_OK).then(() => true, () => false)))).some(Boolean);

/** The machine and the versions that a runtime gives for itself. */
type Host = { -readonly [Field in keyof HostTarget]: HostTarget[Field] } & { readonly node: string; readonly electron?: string; glibc?: string | undefined };
type LibcReport = Parameters<typeof classifyLinuxLibc>[0] & { readonly header: { readonly glibcVersionRuntime?: string } };

export async function probeRuntime(runtime: string, { electron = false, home = tmpdir() } = {}): Promise<Host> {
  const { stdout } = await run(runtime, ['-e', probeSource], { env: runtimeEnvironment(home, electron), timeout: 30000 });
  const { libcReport, ...host }: Host & { readonly libcReport?: LibcReport } = JSON.parse(stdout);
  if (electron !== (typeof host.electron === 'string')) throw new Error('The runtime kind differs from its versions.');
  if (host.platform === 'linux') {
    const libc = classifyLinuxLibc(libcReport ?? {});
    if (!libc) throw new Error('Cannot determine the runtime C library.');
    host.libc = libc;
    if (libc === 'glibc') host.glibc = libcReport?.header.glibcVersionRuntime;
  }
  return host;
}

const fixture = 'export function checkout(cart: number[]) {\n  return total(cart);\n}\nexport function total(cart: number[]) {\n  return cart.length;\n}\n';
export const expectedQuery = Object.freeze({ operation: 'symbols', name: 'checkout', path: 'src/checkout.ts', sourceDigest: sha256(fixture) });
export const expectedImpact = Object.freeze({ operation: 'impact', name: 'total', caller: 'checkout',
  path: expectedQuery.path, sourceDigest: expectedQuery.sourceDigest });
// A second project runs at the same time from the same staged files. Neither may see the other's symbols.
const peerFixture = 'export function refund(order: number[]) {\n  return order.length;\n}\n';
const expectedPeer = { operation: 'symbols', name: 'refund', path: 'src/refund.ts', sourceDigest: sha256(peerFixture) };
const projects = [{ ...expectedQuery, source: fixture }, { ...expectedPeer, source: peerFixture }] as const;

async function syntheticRepository(directory: string, { path, source }: { readonly path: string; readonly source: string }) {
  await mkdir(join(directory, 'src'), { recursive: true });
  const files = new Map([[path, Buffer.from(source)]]);
  // Put the declaration beyond the initial 64 files so both runtimes exercise Git discovery.
  for (let i = 0; i < 65; i++) files.set('a' + i + '.ts', Buffer.from('export const filler' + i + ' = 0;\n'));
  await Promise.all([...files].map(([name, bytes]) => writeFile(join(directory, name), bytes)));
  const env = { ...runtimeEnvironment(directory, false), GIT_AUTHOR_NAME: 'q', GIT_AUTHOR_EMAIL: 'q@example.invalid',
    GIT_COMMITTER_NAME: 'q', GIT_COMMITTER_EMAIL: 'q@example.invalid' };
  for (const args of [['init', '-q'], ['add', '.'], ['commit', '-qm', 'fixture']]) await run('git', args, { cwd: directory, env });
  return files;
}

/** A line of the worker under test, which may leave out any part of its answer. */
type WorkerFrame = { readonly id: number; readonly read?: HostReads; readonly value?: Partial<typeof ProjectCodeQueryResult.Type> };

// Qualify the staged binary and exact bytes with fixtures owned by this process.
async function workerQuery(
  runtime: string, electron: boolean, resources: string, repository: string, home: string, timeoutMs: number, name: string, sources: ReadonlyMap<string, Buffer>,
) {
  const queries: object[] = [{ operation: 'symbols', name }, { operation: 'search', text: name, limit: 20 }];
  if (name === expectedQuery.name) queries.push({ operation: 'impact', symbol: { name: expectedImpact.name, filePath: expectedImpact.path } });
  const started = performance.now();
  const pending = run(runtime, [join(resources, 'engine.mjs')], {
    cwd: resources, env: runtimeEnvironment(home, electron), timeout: timeoutMs,
    killSignal: 'SIGKILL', maxBuffer: queries.length * 65_537,
  });
  const frames = [{ format: 1, project: { projectId: 'qualification', workspaceRoot: repository } },
    ...queries.map((projectCode, index) => ({ id: index + 1, worktreePath: null, input: { projectCode } }))];
  // A child has both pipes, unless the system had no file descriptor left for them.
  const stdin = pending.child.stdin!, stdout = pending.child.stdout!;
  stdin.on('error', () => pending.child.kill());
  let firstReplyMs: number | undefined;
  const replies: WorkerFrame[] = [];
  const send = (frame: object) => stdin.write(JSON.stringify(frame) + '\n');
  createInterface({ input: stdout }).on('line', line => {
    let frame: WorkerFrame;
    try { frame = JSON.parse(line); } catch { return pending.child.kill(); }
    const read = frame.read?.checkoutBytes;
    if (read) {
      let budget = read.maxBytes;
      const results = read.files.map(file => {
        const bytes = sources.get(file.path);
        if (!bytes) return { state: 'missing' };
        const size = bytes.length, version = sha256(bytes);
        if (file.version === version) return { state: 'unchanged', size, version };
        if (read.validateOnly) return { state: 'changed' };
        if (size > budget) return { state: 'oversized', size, reason: 'budget' };
        budget -= size;
        send({ id: frame.id, read: { checkoutBytes: { data: bytes.toString('base64') } } });
        return { state: 'read', size, version, sha256: version };
      });
      return send({ id: frame.id, read: { checkoutBytes: { state: 'ready', results } } });
    }
    // Git tracks every file of the fixture, so T3's file index has nothing to add.
    if (frame.read) return send({ id: frame.id, read: { state: 'ready', kind: 'snapshot', files: [], more: false, gaps: [], observedAt: new Date().toISOString() } });
    firstReplyMs ??= Math.round(performance.now() - started);
    replies.push(frame);
    if (replies.length === queries.length) stdin.end();
  });
  frames.forEach(send);
  await pending;
  if (firstReplyMs === undefined || replies.length !== queries.length || replies.some((reply, index) => reply.id !== index + 1))
    throw new Error('The worker did not return one reply per request.');
  return { value: replies[0]?.value, search: replies[1]?.value, impact: replies[2]?.value, firstReplyMs,
    ms: Math.round(performance.now() - started) };
}

/** What is checked of a target's `inventory.json`. */
type Inventory = {
  readonly pluginId: string; readonly releaseId: string; readonly platforms: readonly string[]; readonly architectures: readonly string[];
  readonly targets: { readonly resources: string }; readonly files: readonly { readonly path: string; readonly sha256: string }[];
};

export async function qualifyDistribution(directory: string, pin: string, { runtime = process.execPath, electron = false, timeoutMs = 60000 } = {}) {
  const work = await mkdtemp(join(tmpdir(), 'tracedecay-qualify-'));
  try {
    const host = await probeRuntime(runtime, { electron, home: work });
    const { selected: variant } = await selectedCompanion({ directory, pin }, host);
    if (variant.minNapi !== await addonNapiLevel()) throw new Error('The companion Node-API level differs from the addon build.');
    const { release, inventorySha256 } = variant;
    const installed = join(directory, 'plugin-artifacts/installed', inventorySha256);
    const inventoryBytes = await boundedFile(join(installed, 'inventory.json'), maxMetadataBytes);
    const inventory: Inventory = JSON.parse(inventoryBytes.toString());
    if (sha256(inventoryBytes) !== inventorySha256 || inventory.pluginId !== release.pluginId
      || inventory.releaseId !== release.releaseId || inventory.platforms.join() !== variant.platform
      || inventory.architectures.join() !== variant.architecture)
      throw new Error('The inventory differs from its companion variant.');
    const staged = join(work, 'resources');
    await mkdir(staged);
    const declared: Record<string, string> = {};
    const resources = workerResources(release);
    for (const resource of resources) {
      const path = `${inventory.targets.resources}/${resource.path}`;
      const bytes = await readWorkerResource(join(installed, 'files', path), resource);
      if (inventory.files.find(file => file.path === path)?.sha256 !== resource.sha256)
        throw new Error(`The ${resource.localId} bytes differ from the worker declaration.`);
      const addon = resource.localId === 'addon' ? await unpackAddon(bytes, resource) : undefined;
      if (addon && targetKey(nativeTarget(addon)) !== targetKey(variant))
        throw new Error('The addon differs from its companion target.');
      await writeFile(join(staged, addon ? 'engine.node' : resource.path), addon ?? bytes,
        { flag: 'wx', mode: 0o400 });
      declared[resource.localId] = resource.sha256;
    }
    // Both workers share the staged files read-only, as two projects share a host
    // stage. Each has its own repository and home for worker state.
    const stagedFiles = { 'engine.mjs': declared.engine, 'engine.node': resources[1].gzip.sha256 };
    if (!windows) await chmod(staged, 0o500);
    const settlements = await Promise.allSettled(projects.map(async (project, index) => {
      const root = join(work, `project-${index}`);
      await mkdir(join(root, 'home'), { recursive: true });
      const sources = await syntheticRepository(join(root, 'repository'), project);
      return workerQuery(runtime, electron, staged, join(root, 'repository'), join(root, 'home'), timeoutMs, project.name, sources);
    }));
    const results = settlements.map((settlement, index) => {
      if (settlement.status === 'rejected') throw settlement.reason;
      const { value, search, impact, firstReplyMs, ms } = settlement.value;
      const project = projects[index]!; // Each project settled once.
      const node = value?.nodes?.find(entry => entry.name === project.name && entry.path === project.path);
      const digest = value?.sourceDigests?.find(entry => entry.path === project.path);
      if (value?.operation !== 'symbols' || !node || digest?.verified !== true || digest.digest !== project.sourceDigest)
        throw new Error(`The worker query failed: ${JSON.stringify(value ?? null).slice(0, 512)}`);
      const match = search?.matches?.find(entry => entry.symbol.name === project.name && entry.symbol.path === project.path);
      const searched = search?.sourceDigests?.find(entry => entry.path === project.path);
      if (search?.operation !== 'search' || search.checkoutPath !== value.checkoutPath || !match
        || searched?.verified !== true || searched.digest !== project.sourceDigest)
        throw new Error(`The worker search failed: ${JSON.stringify(search ?? null).slice(0, 512)}`);
      const foreign = projects.filter(other => other !== project);
      const foreignSymbol = (entry: { readonly name: string; readonly path: string }) => foreign.some(other => entry.name === other.name || entry.path === other.path);
      if (value.nodes?.some(foreignSymbol) || search.matches?.some(entry => foreignSymbol(entry.symbol)))
        throw new Error('A worker returned symbols from another project.');
      if (project.name === expectedQuery.name) {
        const target = impact?.nodes?.find(entry => entry.name === expectedImpact.name && entry.path === project.path);
        const cited = impact?.sourceDigests?.find(entry => entry.path === project.path);
        if (impact?.operation !== 'impact' || impact.checkoutPath !== value.checkoutPath || impact.selection?.state !== 'matched'
          || !target?.id || !node.id || !impact.nodes?.some(entry => entry.id === node.id && entry.name === project.name)
          || !impact.edges?.some(edge => edge.kind === 'calls' && edge.source === node.id && edge.target === target.id)
          || cited?.verified !== true || cited.digest !== project.sourceDigest || impact.nodes?.some(foreignSymbol))
          throw new Error('The worker did not verify the impact of total on checkout.');
      }
      return { path: node.path, sourceDigest: digest.digest, ms, firstReplyMs };
    });
    const names = (await readdir(staged)).sort();
    if (names.join() !== Object.keys(stagedFiles).sort().join())
      throw new Error(`A worker changed the shared stage: ${names.join(', ')}`);
    for (const [name, digest] of Object.entries(stagedFiles)) {
      const path = join(staged, name);
      const bytes = name === 'engine.node' ? await readAddon(path) : await boundedFile(path, maxFileBytes);
      if (sha256(bytes) !== digest) throw new Error(`A worker changed the shared ${name}.`);
    }
    const [first, peer] = results;
    return {
      format: 1, kind: receiptKind, result: 'pass', pluginId: release.pluginId, releaseId: release.releaseId,
      target: targetKey(variant), minNapi: variant.minNapi, inventorySha256,
      descriptorSha256: sha256(canonicalArtifactJson(release)), companionSha256: pin, resources: declared,
      runtime: { kind: electron ? 'electron' : 'node', ...host }, checks: [...requiredChecks],
      environment: { path: runtimePath(), systemNode: await systemNode() },
      query: { operation: 'symbols', name: 'checkout', ...first },
      impact: expectedImpact,
      isolation: { projects: projects.length, sharedStage: true, peer: { operation: 'symbols', name: projects[1].name, ...peer } },
    };
  } finally {
    if (!windows) await chmod(join(work, 'resources'), 0o700).catch(() => {});
    await rm(work, { recursive: true, force: true });
  }
}

type Answered = Readonly<Record<string, unknown>>;
type Runtime = { readonly kind?: unknown; readonly node?: unknown; readonly electron?: unknown; readonly platform?: unknown; readonly architecture?: unknown;
  readonly libc?: unknown; readonly napi?: unknown };
type ValidRuntime = Runtime & { readonly kind: 'node' | 'electron' };
/** A receipt as it was read. Nothing in it is known until it is compared. */
export type Receipt = {
  readonly format?: unknown; readonly kind?: unknown; readonly result?: unknown; readonly pluginId?: unknown; readonly releaseId?: unknown;
  readonly target?: unknown; readonly inventorySha256?: unknown; readonly descriptorSha256?: unknown; readonly companionSha256?: unknown;
  readonly minNapi?: unknown; readonly runtime?: Runtime; readonly resources?: Answered; readonly query?: Answered; readonly impact?: Answered;
  readonly checks?: readonly unknown[]; readonly isolation?: { readonly projects?: unknown; readonly sharedStage?: unknown; readonly peer?: Answered };
};

const whole = (value: unknown): value is number => Number.isSafeInteger(value);

function validRuntime(runtime: Runtime | undefined): runtime is ValidRuntime {
  if (!runtime || typeof runtime.node !== 'string' || !runtime.node) return false;
  if (runtime.kind === 'node') return runtime.electron === undefined;
  return runtime.kind === 'electron' && typeof runtime.electron === 'string' && runtime.electron.length > 0;
}

const matchesQuery = (query: Answered | undefined, expected: object): query is Answered => Object.entries(expected).every(([key, value]) => query?.[key] === value);
const timedQuery = (query: Answered | undefined, expected: object) => matchesQuery(query, expected)
  && whole(query.firstReplyMs) && query.firstReplyMs >= 0
  && whole(query.ms) && query.ms >= query.firstReplyMs;

function validIsolation({ isolation }: Receipt) {
  return isolation?.projects === projects.length && isolation.sharedStage === true
    && timedQuery(isolation.peer, expectedPeer);
}

const passes = (receipt: Receipt | undefined, variant: Variant): receipt is Receipt & { readonly runtime: ValidRuntime } =>
  receipt?.format === 1 && receipt.kind === receiptKind && receipt.result === 'pass'
  && receipt.pluginId === variant.release.pluginId && receipt.releaseId === variant.release.releaseId
  && receipt.target === targetKey(variant) && receipt.inventorySha256 === variant.inventorySha256
  && receipt.descriptorSha256 === sha256(canonicalArtifactJson(variant.release))
  && receipt.minNapi === variant.minNapi
  && validRuntime(receipt.runtime)
  && receipt.runtime.platform === variant.platform
  && receipt.runtime.architecture === variant.architecture
  && receipt.runtime.libc === variant.libc
  && workerResources(variant.release).every(file => receipt.resources?.[file.localId] === file.sha256)
  && timedQuery(receipt.query, expectedQuery)
  && matchesQuery(receipt.impact, expectedImpact)
  && whole(receipt.runtime.napi) && receipt.runtime.napi >= variant.minNapi
  && Array.isArray(receipt.checks) && requiredChecks.every(check => receipt.checks?.includes(check))
  && validIsolation(receipt);

// Refuse to advertise any variant without a passing host-native receipt for its exact bytes.
export function requireQualified(variants: readonly Variant[], receipts: readonly unknown[], runtimeKind?: string) {
  const eligible = (receipts as readonly (Receipt | undefined)[]).filter(receipt => !runtimeKind || receipt?.runtime?.kind === runtimeKind);
  const unqualified = variants.filter(variant => !eligible.some(receipt => passes(receipt, variant)));
  if (unqualified.length)
    throw new Error(`Unqualified targets: ${unqualified.map(variant =>
      `${targetKey(variant)} (${variant.inventorySha256})`).join(', ')}. Run plugin/t3/qualification.ts on a matching host.`);
  return variants.map(variant => ({ target: targetKey(variant),
    runtimes: eligible.filter(receipt => passes(receipt, variant)).map(receipt => receipt.runtime.kind) }));
}

export const readReceipts = (files: readonly string[]): Promise<unknown[]> => Promise.all(files.map(async file =>
  JSON.parse((await boundedFile(resolve(file), maxMetadataBytes)).toString())));

export async function checkDistribution(directory: string, pin: string, receipts: readonly unknown[], runtimeKind?: string) {
  return requireQualified(await pinnedVariants({ directory, pin }), receipts, runtimeKind);
}

if (import.meta.main) {
  const [command = '', directory, pin = '', ...rest] = process.argv.slice(2);
  const usage = 'Usage: node plugin/t3/qualification.ts smoke <distribution> <sha256> [--runtime <executable> [--electron]]\n'
    + '       node plugin/t3/qualification.ts check <distribution> <sha256> [--require node|electron] <receipt.json> [...]';
  if (!['smoke', 'check'].includes(command) || !directory || !/^[a-f0-9]{64}$/.test(pin)) throw new Error(usage);
  if (command === 'smoke') {
    const runtimeAt = rest.indexOf('--runtime');
    const options: { electron: boolean; runtime?: string } = { electron: rest.includes('--electron') };
    if (runtimeAt >= 0) options.runtime = resolve(rest[runtimeAt + 1] ?? '');
    if (rest.length !== (runtimeAt >= 0 ? 2 : 0) + (options.electron ? 1 : 0)) throw new Error(usage);
    console.log(canonicalArtifactJson(await qualifyDistribution(resolve(directory), pin, options)));
  } else {
    let kind: string | undefined;
    if (rest[0] === '--require') {
      kind = rest[1];
      if (!['node', 'electron'].includes(kind ?? '')) throw new Error(usage);
      rest.splice(0, 2);
    }
    if (!rest.length) throw new Error(usage);
    console.log(JSON.stringify(await checkDistribution(resolve(directory), pin, await readReceipts(rest), kind)));
  }
}
