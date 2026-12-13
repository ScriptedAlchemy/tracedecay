import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { canonicalArtifactJson } from '@t3tools/plugin-api/artifacts';
import { boundedFile, nativeTarget, pinnedVariants, selectVariant, targetKey, workerResources } from './distribution.mjs';

// A target may be advertised only after its exact inventory ran on a matching
// host. The receipt binds that run to the inventory and descriptor, which a
// merge preserves, so a combined companion can be checked against it.
export const receiptKind = 'tracedecay-target-qualification';
export const requiredChecks = Object.freeze(['companion-pin', 'inventory', 'addon-header', 'worker-query']);
const maxMetadataBytes = 8 * 1024 * 1024;
const maxFileBytes = 64 * 1024 * 1024;
const maxAddonBytes = 192 * 1024 * 1024;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const run = promisify(execFile);

// Same rules as hostTarget(), evaluated inside the runtime that will host the worker.
const probeSource = `const r={platform:process.platform,architecture:process.arch,napi:Number(process.versions.napi),
node:process.versions.node,electron:process.versions.electron};if(process.platform==='linux'){const p=process.report.getReport();
if(p.header.glibcVersionRuntime){r.libc='glibc';r.glibc=p.header.glibcVersionRuntime}
else if(p.sharedObjects.some(n=>/\\/(ld-musl-|libc\\.musl-)/.test(n)))r.libc='musl'}console.log(JSON.stringify(r))`;

const runtimeEnvironment = (home, electron) => ({
  PATH: '/usr/bin:/bin', HOME: home, TMPDIR: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  ...(electron && { ELECTRON_RUN_AS_NODE: '1' }),
});

export async function probeRuntime(runtime, { electron = false, home = tmpdir() } = {}) {
  const { stdout } = await run(runtime, ['-e', probeSource], { env: runtimeEnvironment(home, electron), timeout: 30000 });
  const host = JSON.parse(stdout);
  if (electron !== (typeof host.electron === 'string')) throw new Error('The runtime kind differs from its versions.');
  if (host.platform === 'linux' && !host.libc) throw new Error('Cannot determine the runtime C library.');
  return host;
}

const fixture = 'export function checkout(cart: number[]) {\n  return total(cart);\n}\nexport function total(cart: number[]) {\n  return cart.length;\n}\n';
export const expectedQuery = Object.freeze({ operation: 'symbols', name: 'checkout', path: 'src/checkout.ts', sourceDigest: sha256(fixture) });

async function syntheticRepository(directory) {
  await mkdir(join(directory, 'src'), { recursive: true });
  await writeFile(join(directory, 'src/checkout.ts'), fixture);
  const env = { ...runtimeEnvironment(directory, false), GIT_AUTHOR_NAME: 'q', GIT_AUTHOR_EMAIL: 'q@example.invalid',
    GIT_COMMITTER_NAME: 'q', GIT_COMMITTER_EMAIL: 'q@example.invalid' };
  for (const args of [['init', '-q'], ['add', '.'], ['commit', '-qm', 'fixture']]) await run('git', args, { cwd: directory, env });
}

// Drive the shipped helper over query-v1 exactly as a T3 worker host would.
async function workerQuery(runtime, electron, resources, repository, home, timeoutMs) {
  const child = spawn(runtime, [join(resources, 'engine.mjs')], {
    cwd: resources, env: runtimeEnvironment(home, electron), stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
  const exited = new Promise(done => child.once('close', done));
  const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
  try {
    child.stdin.write(JSON.stringify({ format: 1, project: { projectId: 'qualification', workspaceRoot: repository } }) + '\n');
    child.stdin.write(JSON.stringify({ id: 1, worktreePath: null,
      input: { projectCode: { operation: 'symbols', name: 'checkout' } } }) + '\n');
    const started = performance.now();
    for await (const line of createInterface({ input: child.stdout })) {
      const reply = JSON.parse(line);
      if (reply.id !== 1) continue;
      return { value: reply.value, ms: Math.round(performance.now() - started) };
    }
    throw new Error(`The worker exited without a reply: ${stderr.trim()}`);
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    child.kill('SIGTERM');
    await exited;
  }
}

export async function qualifyDistribution(directory, pin, { runtime = process.execPath, electron = false, timeoutMs = 60000 } = {}) {
  const variants = await pinnedVariants({ directory, pin });
  const work = await mkdtemp(join(tmpdir(), 'tracedecay-qualify-'));
  try {
    const host = await probeRuntime(runtime, { electron, home: work });
    const variant = selectVariant(variants, host);
    const { release, inventorySha256 } = variant;
    const installed = join(directory, 'plugin-artifacts/installed', inventorySha256);
    const inventoryBytes = await boundedFile(join(installed, 'inventory.json'), maxMetadataBytes);
    const inventory = JSON.parse(inventoryBytes);
    if (sha256(inventoryBytes) !== inventorySha256 || inventory.pluginId !== release.pluginId
      || inventory.releaseId !== release.releaseId || inventory.platforms.join() !== variant.platform
      || inventory.architectures.join() !== variant.architecture)
      throw new Error('The inventory differs from its companion variant.');
    const staged = join(work, 'resources');
    await mkdir(staged);
    const declared = {};
    for (const resource of workerResources(release)) {
      const path = `${inventory.targets.resources}/${resource.path}`;
      const bytes = await boundedFile(join(installed, 'files', path), maxFileBytes);
      if (bytes.length !== resource.size || sha256(bytes) !== resource.sha256
        || inventory.files.find(file => file.path === path)?.sha256 !== resource.sha256)
        throw new Error(`The ${resource.localId} bytes differ from the worker declaration.`);
      if (resource.localId === 'addon'
        && targetKey(nativeTarget(gunzipSync(bytes, { maxOutputLength: maxAddonBytes }))) !== targetKey(variant))
        throw new Error('The addon differs from its companion target.');
      await writeFile(join(staged, resource.path), bytes, { flag: 'wx', mode: 0o400 });
      declared[resource.localId] = resource.sha256;
    }
    const repository = join(work, 'repository');
    await syntheticRepository(repository);
    const { value, ms } = await workerQuery(runtime, electron, staged, repository, work, timeoutMs);
    const node = value?.nodes?.find(entry => entry.name === 'checkout' && entry.path === 'src/checkout.ts');
    const digest = value?.sourceDigests?.find(entry => entry.path === 'src/checkout.ts');
    if (value?.operation !== 'symbols' || !node || digest?.verified !== true || digest.digest !== expectedQuery.sourceDigest)
      throw new Error(`The worker query failed: ${JSON.stringify(value ?? null).slice(0, 512)}`);
    return {
      format: 1, kind: receiptKind, result: 'pass', pluginId: release.pluginId, releaseId: release.releaseId,
      target: targetKey(variant), minNapi: variant.minNapi, inventorySha256,
      descriptorSha256: sha256(canonicalArtifactJson(release)), companionSha256: pin, resources: declared,
      runtime: { kind: electron ? 'electron' : 'node', ...host }, checks: [...requiredChecks],
      query: { operation: 'symbols', name: 'checkout', path: node.path, sourceDigest: digest.digest, ms },
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

function validRuntime(runtime) {
  if (!runtime || typeof runtime.node !== 'string' || !runtime.node) return false;
  if (runtime.kind === 'node') return runtime.electron === undefined;
  return runtime.kind === 'electron' && typeof runtime.electron === 'string' && runtime.electron.length > 0;
}

const passes = (receipt, variant) => receipt?.format === 1 && receipt.kind === receiptKind && receipt.result === 'pass'
  && receipt.pluginId === variant.release.pluginId && receipt.releaseId === variant.release.releaseId
  && receipt.target === targetKey(variant) && receipt.inventorySha256 === variant.inventorySha256
  && receipt.descriptorSha256 === sha256(canonicalArtifactJson(variant.release))
  && receipt.minNapi === variant.minNapi
  && validRuntime(receipt.runtime) && targetKey(receipt.runtime) === targetKey(variant)
  && workerResources(variant.release).every(file => receipt.resources?.[file.localId] === file.sha256)
  && Object.entries(expectedQuery).every(([key, value]) => receipt.query?.[key] === value)
  && Number.isSafeInteger(receipt.runtime.napi) && receipt.runtime.napi >= variant.minNapi
  && Array.isArray(receipt.checks) && requiredChecks.every(check => receipt.checks.includes(check));

// Refuse to advertise any variant without a passing host-native receipt for its exact bytes.
export function requireQualified(variants, receipts, runtimeKind) {
  const eligible = receipts.filter(receipt => !runtimeKind || receipt?.runtime?.kind === runtimeKind);
  const unqualified = variants.filter(variant => !eligible.some(receipt => passes(receipt, variant)));
  if (unqualified.length)
    throw new Error(`Unqualified targets: ${unqualified.map(variant =>
      `${targetKey(variant)} (${variant.inventorySha256})`).join(', ')}. Run plugin/t3/qualification.mjs on a matching host.`);
  return variants.map(variant => ({ target: targetKey(variant),
    runtimes: eligible.filter(receipt => passes(receipt, variant)).map(receipt => receipt.runtime.kind) }));
}

export const readReceipts = files => Promise.all(files.map(async file =>
  JSON.parse(await boundedFile(resolve(file), maxMetadataBytes))));

export async function checkDistribution(directory, pin, receipts, runtimeKind) {
  return requireQualified(await pinnedVariants({ directory, pin }), receipts, runtimeKind);
}

if (import.meta.main) {
  const [command, directory, pin, ...rest] = process.argv.slice(2);
  const usage = 'Usage: node plugin/t3/qualification.mjs smoke <distribution> <sha256> [--runtime <executable> [--electron]]\n'
    + '       node plugin/t3/qualification.mjs check <distribution> <sha256> [--require node|electron] <receipt.json> [...]';
  if (!['smoke', 'check'].includes(command) || !directory || !/^[a-f0-9]{64}$/.test(pin ?? '')) throw new Error(usage);
  if (command === 'smoke') {
    const runtimeAt = rest.indexOf('--runtime');
    const options = { electron: rest.includes('--electron') };
    if (runtimeAt >= 0) options.runtime = resolve(rest[runtimeAt + 1] ?? '');
    if (rest.length !== (runtimeAt >= 0 ? 2 : 0) + (options.electron ? 1 : 0)) throw new Error(usage);
    console.log(canonicalArtifactJson(await qualifyDistribution(resolve(directory), pin, options)));
  } else {
    let kind;
    if (rest[0] === '--require') {
      kind = rest[1];
      if (!['node', 'electron'].includes(kind)) throw new Error(usage);
      rest.splice(0, 2);
    }
    if (!rest.length) throw new Error(usage);
    console.log(JSON.stringify(await checkDistribution(resolve(directory), pin, await readReceipts(rest), kind)));
  }
}
