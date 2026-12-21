import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { canonicalArtifactJson } from '@t3tools/plugin-api/artifacts';
import { boundedFile, companionName, maxFileBytes, maxMetadataBytes, mergeDistributions, pinnedVariants,
  publish, sha256, stagingPrefix, targetKey } from './distribution.mjs';
import { requireQualified } from './qualification.mjs';

export const advertisedTargets = ['darwin-arm64', 'linux-x64-glibc', 'win32-x64'];
const shaPattern = /^[a-f0-9]{64}$/;
const revisionPattern = /^[a-f0-9]{40}$/;
const releasePattern = /^tracedecay-v[1-9][0-9]*$/;
const metadata = async file => JSON.parse(await boundedFile(file, maxMetadataBytes));
const pinAt = async directory => (await boundedFile(join(directory, 'manifest.sha256'), 65)).toString().trim();
const same = (a, b) => canonicalArtifactJson(a) === canonicalArtifactJson(b);
const writeJson = (file, value) => writeFile(file, canonicalArtifactJson(value), { flag: 'wx', mode: 0o444 });

function workflowSource(env) {
  const { GITHUB_SHA: traceDecayRevision, T3_PIN_SHA: t3Revision, GITHUB_RUN_ID: runId,
    GITHUB_RUN_ATTEMPT: attempt, GITHUB_REPOSITORY: repository } = env;
  if (repository !== 'ScriptedAlchemy/tracedecay' || !revisionPattern.test(traceDecayRevision ?? '')
    || !revisionPattern.test(t3Revision ?? '') || !/^[1-9][0-9]*$/.test(runId ?? '') || !/^[1-9][0-9]*$/.test(attempt ?? ''))
    throw new Error('Provide the TraceDecay and T3 commits and the canonical Actions run and attempt.');
  return { traceDecayRevision, t3Revision, runId, attempt, repository };
}

async function readTarget(directory, target, source, runtimes) {
  const input = { directory: join(directory, 'companion'), pin: await pinAt(directory) };
  const variants = await pinnedVariants(input);
  if (variants.length !== 1 || targetKey(variants[0]) !== target)
    throw new Error(`Expected exactly the ${target} inventory in ${directory}.`);
  const build = await metadata(join(directory, 'build-provenance.json'));
  const { sdkArchiveSha256 } = build;
  if (!same(build, { ...source, target, companionSha256: input.pin, sdkArchiveSha256 })
    || (target === 'darwin-arm64' ? !shaPattern.test(sdkArchiveSha256 ?? '') : sdkArchiveSha256 !== undefined))
    throw new Error(`Build provenance differs for ${target}.`);

  const receipts = {};
  for (const [kind, version] of Object.entries(runtimes)) {
    const receipt = await metadata(join(directory, `${kind}-receipt.json`));
    const observed = kind === 'node' ? receipt.runtime?.node : receipt.runtime?.electron;
    if (observed !== version || receipt.companionSha256 !== input.pin)
      throw new Error(`Expected ${kind} ${version} qualification for ${target}'s exact companion.`);
    requireQualified(variants, [receipt], kind);
    receipts[kind] = receipt;
  }
  return { input, build, receipts, inventorySha256: variants[0].inventorySha256,
    releaseId: variants[0].release.releaseId };
}

async function fileInventory(root, path = '') {
  const stat = await lstat(join(root, path));
  if (stat.isDirectory()) {
    const names = (await readdir(join(root, path))).sort();
    const files = [];
    for (const name of names) files.push(...await fileInventory(root, path ? `${path}/${name}` : name));
    return files;
  }
  if (!stat.isFile()) throw new Error(`Release path is not a regular file: ${path}.`);
  const bytes = await boundedFile(join(root, path), maxFileBytes);
  return [{ path, size: bytes.length, sha256: sha256(bytes) }];
}

export async function stageImmutableCandidate(output, produce) {
  try {
    return await publish(output, produce);
  } catch (error) {
    if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
  }
  const stage = await mkdtemp(join(dirname(output), stagingPrefix()));
  try {
    const result = await produce(stage);
    if (!same(await fileInventory(stage), await fileInventory(output)))
      throw new Error(`Release ID ${basename(output)} already exists with different bytes.`);
    return result;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export async function assembleCandidate(t3, inputs, outputRoot, env = process.env) {
  const source = workflowSource(env);
  const node = (await metadata(join(t3, 'package.json'))).engines.node;
  const electron = (await metadata(join(t3, 'apps/desktop/package.json'))).dependencies.electron;
  if (process.versions.node !== node || !/^\d+\.\d+\.\d+$/.test(electron ?? ''))
    throw new Error('Assemble with the pinned T3 SDK and Node runtime.');
  const names = (await readdir(inputs)).sort();
  if (!same(names, advertisedTargets)) throw new Error(`Expected target artifacts for ${advertisedTargets.join(', ')}.`);
  const targets = await Promise.all(advertisedTargets.map(target =>
    readTarget(join(inputs, target), target, source, { node, electron })));
  const [{ releaseId }] = targets;
  if (!releasePattern.test(releaseId)) throw new Error('Invalid TraceDecay release ID.');
  const directory = join(outputRoot, releaseId);
  const evidence = await stageImmutableCandidate(directory, async stage => {
    const merged = join(stage, 'merged');
    const { sha256: companionSha256 } = await mergeDistributions(t3, merged, targets.map(item => item.input));
    const assets = join(stage, 'assets');
    await mkdir(join(assets, 'plugin-artifacts'), { recursive: true });
    await rename(join(merged, companionName), join(assets, companionName));
    await rename(join(merged, 'plugin-artifacts/installed'), join(assets, 'plugin-artifacts/installed'));
    await rm(merged, { recursive: true });
    const provenance = {
      format: 1, releaseId, source, runtimes: { node, electron }, companionSha256,
      targets: targets.map(({ build, inventorySha256, receipts }) => ({ build, inventorySha256, receipts })),
      assets: await fileInventory(assets),
    };
    await writeJson(join(stage, 'provenance.json'), provenance);
    return provenance;
  });
  return { directory, releaseId, companionSha256: evidence.companionSha256 };
}

async function reviewedCandidate(directory, trustedPin) {
  const evidence = await metadata(join(directory, 'provenance.json'));
  const root = join(directory, 'assets');
  const variants = await pinnedVariants({ directory: root, pin: trustedPin });
  const { releaseId } = variants[0].release;
  if (evidence.format !== 1 || !releasePattern.test(releaseId) || evidence.releaseId !== releaseId
    || !same(variants.map(targetKey), advertisedTargets))
    throw new Error('The reviewed candidate has an unexpected release ID or target inventory.');
  const assets = await fileInventory(root);
  const companion = assets.find(file => file.path === companionName);
  if (companion?.sha256 !== trustedPin || evidence.companionSha256 !== trustedPin || !same(assets, evidence.assets))
    throw new Error('The local candidate differs from its trusted pin or recorded assets.');
  const remaining = new Map(assets.map(file => [file.path, file]));
  remaining.delete(companionName);
  for (const { inventorySha256 } of variants) {
    const prefix = `plugin-artifacts/installed/${inventorySha256}`;
    const path = `${prefix}/inventory.json`;
    const bytes = await boundedFile(join(root, path), maxMetadataBytes);
    if (sha256(bytes) !== inventorySha256) throw new Error(`Inventory differs from the pinned companion: ${path}.`);
    remaining.delete(path);
    for (const entry of JSON.parse(bytes).files) {
      const file = `${prefix}/files/${entry.path}`;
      const staged = remaining.get(file);
      if (!staged || staged.sha256 !== entry.sha256 || staged.size !== entry.size)
        throw new Error(`Recorded inventory differs from the staged asset: ${file}.`);
      remaining.delete(file);
    }
  }
  if (remaining.size) throw new Error('Candidate contains assets outside the pinned inventories.');
  return { evidence, assets, companion };
}

export async function stageReviewedCandidate(directory, outputRoot, trustedPin) {
  const { evidence } = await reviewedCandidate(directory, trustedPin);
  const { releaseId } = evidence;
  const output = join(outputRoot, releaseId);
  await stageImmutableCandidate(output, async stage => {
    await cp(join(directory, 'assets'), join(stage, 'assets'), { recursive: true, force: false, errorOnExist: true });
    await writeJson(join(stage, 'provenance.json'), evidence);
    await reviewedCandidate(stage, trustedPin);
  });
  return { directory: output, releaseId };
}

async function verifyHostedFile(base, file) {
  const url = new URL(file.path.split('/').map(encodeURIComponent).join('/'), base);
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(60_000) });
  if (!response.ok || !response.body) throw new Error(`Cannot read staged asset ${file.path} (HTTP ${response.status}).`);
  let size = 0;
  const hash = createHash('sha256');
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > file.size) throw new Error(`Staged asset differs: ${file.path}.`);
    hash.update(chunk);
  }
  if (size !== file.size || hash.digest('hex') !== file.sha256) throw new Error(`Staged asset differs: ${file.path}.`);
}

export async function verifyHostedCandidate(directory, manifestUrl, trustedPin) {
  const manifest = new URL(manifestUrl);
  if (manifest.protocol !== 'https:' || manifest.username || manifest.password || manifest.search || manifest.hash
    || !manifest.pathname.endsWith('/' + companionName))
    throw new Error('Use the credential-free HTTPS companion URL.');
  const { evidence, assets, companion } = await reviewedCandidate(directory, trustedPin);
  if (!manifest.pathname.endsWith(`/${evidence.releaseId}/${companionName}`))
    throw new Error('The HTTPS companion URL must use the reviewed release ID.');
  const base = new URL('.', manifest);
  await verifyHostedFile(base, companion);
  for (const file of assets.filter(file => file !== companion)) await verifyHostedFile(base, file);
  return { manifestUrl: manifest.href, releaseId: evidence.releaseId, companionSha256: trustedPin, assets: assets.length };
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'record' && [2, 3].includes(args.length)) {
    const [directory, target, sdkArchiveSha256] = args;
    const companionSha256 = await pinAt(directory);
    await writeJson(join(directory, 'build-provenance.json'),
      { ...workflowSource(process.env), target, companionSha256, sdkArchiveSha256 });
  } else if (command === 'assemble' && args.length === 3) {
    const [t3, inputs, outputRoot] = args.map(path => resolve(path));
    console.log(JSON.stringify(await assembleCandidate(t3, inputs, outputRoot)));
  } else if (command === 'stage' && args.length === 3) {
    console.log(JSON.stringify(await stageReviewedCandidate(...args)));
  } else if (command === 'verify-hosted' && args.length === 3) {
    console.log(JSON.stringify(await verifyHostedCandidate(...args)));
  } else {
    throw new Error('Usage: release-candidate.mjs record <target-folder> <target> [sdk-archive-sha256]\n'
      + '       release-candidate.mjs assemble <t3-root> <target-inputs> <output-root>\n'
      + '       release-candidate.mjs stage <candidate> <output-root> <trusted-sha256>\n'
      + '       release-candidate.mjs verify-hosted <candidate> <manifest-https-url> <trusted-sha256>');
  }
}
