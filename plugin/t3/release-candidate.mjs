import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { canonicalArtifactJson } from '@t3tools/plugin-api/artifacts';
import { boundedFile, companionManifest, companionName, maxFileBytes, maxMetadataBytes, mergeDistributions,
  pinnedVariants, publish, sha256, stagingPrefix, targetKey } from './distribution.mjs';
import { advertisedTargets, checkedPin, matches, npmRegistry, openPackages, packPackages, pinnedTargets, pinShape } from './companion-release.mjs';
import { requireQualified } from './qualification.mjs';

const { releaseId: releasePattern, traceDecayRevision: revisionPattern, companionSha256: shaPattern } = pinShape;
const positiveIntegerPattern = /^[1-9][0-9]*$/;
const versionPattern = /^\d+\.\d+\.\d+$/;
const metadata = async file => JSON.parse(await boundedFile(file, maxMetadataBytes));
const pinAt = async directory => (await boundedFile(join(directory, 'manifest.sha256'), 65)).toString().trim();
const same = (a, b) => canonicalArtifactJson(a) === canonicalArtifactJson(b);
const writeJson = (file, value) => writeFile(file, canonicalArtifactJson(value), { flag: 'wx', mode: 0o444 });

const sourceFields = ['attempt', 'repository', 'runId', 't3Revision', 'traceDecayRevision'];

// One source record names the TraceDecay commit, the T3 SDK commit and the
// Actions run attempt. Assembly reads it from the workflow environment, review
// reads the same normalized fields back from provenance.json.
function checkedSource(source) {
  const { traceDecayRevision, t3Revision, runId, attempt, repository } = source ?? {};
  if (!same(Object.keys(source ?? {}).sort(), sourceFields) || repository !== 'ScriptedAlchemy/tracedecay'
    || !matches(traceDecayRevision, revisionPattern) || !matches(t3Revision, revisionPattern)
    || !matches(runId, positiveIntegerPattern) || !matches(attempt, positiveIntegerPattern))
    throw new Error('Provide the TraceDecay and T3 commits and the canonical Actions run and attempt.');
  return { traceDecayRevision, t3Revision, runId, attempt, repository };
}

const workflowSource = env => checkedSource({ traceDecayRevision: env.GITHUB_SHA, t3Revision: env.T3_PIN_SHA,
  runId: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT, repository: env.GITHUB_REPOSITORY });

function checkedRuntimes(runtimes) {
  const { node, electron } = runtimes ?? {};
  if (!same(Object.keys(runtimes ?? {}).sort(), ['electron', 'node'])
    || !matches(node, versionPattern) || !matches(electron, versionPattern))
    throw new Error('Record the exact Node and Electron versions that T3 declares.');
  return { node, electron };
}

// The SHA-256 of the single-target companion a producer packaged and
// qualified. Merging keeps each variant unchanged, so this is recomputed from
// the merged variant rather than taken from the build or receipt records.
const singleTargetPin = variant => sha256(canonicalArtifactJson(companionManifest([variant])));

// Assembly and review apply this one rule to every pinned variant. The record
// must name exactly this inventory, its original single-target pin and the
// run's source. Each runtime needs a passing receipt at the recorded version
// for that same pin, inventory, descriptor and native resources.
function requireQualifiedTarget(variant, record, source, runtimes) {
  const target = targetKey(variant);
  const companionSha256 = singleTargetPin(variant);
  const { build, inventorySha256, receipts } = record ?? {};
  const { sdkArchiveSha256, engineRevision } = build ?? {};
  if (!same(record, { build, inventorySha256, receipts }) || inventorySha256 !== variant.inventorySha256)
    throw new Error(`The ${target} record differs from the pinned inventory ${variant.inventorySha256}.`);
  // A run may reuse an engine that an earlier commit compiled from the same inputs. The record says which.
  if (!same(build, { ...source, target, companionSha256, sdkArchiveSha256, engineRevision }) || !matches(engineRevision, revisionPattern)
    || (target === 'darwin-arm64' ? !matches(sdkArchiveSha256, shaPattern) : sdkArchiveSha256 !== undefined))
    throw new Error(`Build provenance differs for ${target}.`);
  if (!same(Object.keys(receipts ?? {}).sort(), Object.keys(runtimes).sort()))
    throw new Error(`Expected exactly the ${Object.keys(runtimes).join(' and ')} receipts for ${target}.`);
  for (const [kind, version] of Object.entries(runtimes)) {
    const receipt = receipts[kind];
    if (receipt?.runtime?.[kind] !== version || receipt.companionSha256 !== companionSha256)
      throw new Error(`Expected ${kind} ${version} qualification for ${target}'s exact companion.`);
    requireQualified([variant], [receipt], kind);
  }
}

async function readTarget(directory, target, source, runtimes) {
  const input = { directory: join(directory, 'companion'), pin: await pinAt(directory) };
  const variants = await pinnedVariants(input);
  if (variants.length !== 1 || targetKey(variants[0]) !== target)
    throw new Error(`Expected exactly the ${target} inventory in ${directory}.`);
  const [variant] = variants;
  const receipts = {};
  for (const kind of Object.keys(runtimes)) receipts[kind] = await metadata(join(directory, `${kind}-receipt.json`));
  const record = { build: await metadata(join(directory, 'build-provenance.json')),
    inventorySha256: variant.inventorySha256, receipts };
  requireQualifiedTarget(variant, record, source, runtimes);
  return { input, record, releaseId: variant.release.releaseId };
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

// The single shape of provenance.json, written by assembly and rebuilt by review.
const provenanceRecord = ({ releaseId, source, runtimes, companionSha256, targets, assets }) =>
  ({ format: 1, releaseId, source, runtimes, companionSha256, targets, assets });

export async function assembleCandidate(t3, inputs, outputRoot, env = process.env) {
  const source = workflowSource(env);
  const node = (await metadata(join(t3, 'package.json'))).engines.node;
  const electron = (await metadata(join(t3, 'apps/desktop/package.json'))).dependencies.electron;
  if (process.versions.node !== node) throw new Error('Assemble with the pinned T3 SDK and Node runtime.');
  const runtimes = checkedRuntimes({ node, electron });
  const names = (await readdir(inputs)).sort();
  if (!same(names, advertisedTargets)) throw new Error(`Expected target artifacts for ${advertisedTargets.join(', ')}.`);
  const targets = await Promise.all(advertisedTargets.map(target =>
    readTarget(join(inputs, target), target, source, runtimes)));
  const [{ releaseId }] = targets;
  if (!matches(releaseId, releasePattern)) throw new Error('Invalid TraceDecay release ID.');
  const directory = join(outputRoot, releaseId);
  const evidence = await stageImmutableCandidate(directory, async stage => {
    const merged = join(stage, 'merged');
    const { sha256: companionSha256 } = await mergeDistributions(t3, merged, targets.map(item => item.input));
    const assets = join(stage, 'assets');
    await mkdir(join(assets, 'plugin-artifacts'), { recursive: true });
    await rename(join(merged, companionName), join(assets, companionName));
    await rename(join(merged, 'plugin-artifacts/installed'), join(assets, 'plugin-artifacts/installed'));
    await rm(merged, { recursive: true });
    const provenance = provenanceRecord({ releaseId, source, runtimes, companionSha256,
      targets: targets.map(item => item.record), assets: await fileInventory(assets) });
    await writeJson(join(stage, 'provenance.json'), provenance);
    // Assembly output must already pass the review that staging repeats.
    await reviewedCandidate(stage, companionSha256);
    return provenance;
  });
  return { directory, releaseId, companionSha256: evidence.companionSha256 };
}

// Review proves that provenance.json is internally consistent with the bytes
// under the trusted pin: every pinned variant has exactly one record naming its
// inventory, its recomputed single-target pin, the run's source and passing
// receipts for both runtimes, and every asset belongs to a pinned inventory.
// It cannot show that the records came from that Actions run or from trusted
// runners. That authority comes from where the candidate was downloaded.
// A new release must carry every advertised target. A published one carries the
// targets that its pin names.
async function reviewedCandidate(directory, trustedPin, expectedTargets = advertisedTargets) {
  const evidence = await metadata(join(directory, 'provenance.json'));
  const root = join(directory, 'assets');
  const variants = await pinnedVariants({ directory: root, pin: trustedPin });
  const { releaseId } = variants[0].release;
  if (evidence.format !== 1 || !matches(releaseId, releasePattern) || evidence.releaseId !== releaseId
    || !same(variants.map(targetKey), expectedTargets))
    throw new Error('The reviewed candidate has an unexpected release ID or target inventory.');
  const source = checkedSource(evidence.source);
  const runtimes = checkedRuntimes(evidence.runtimes);
  const { targets } = evidence;
  if (!Array.isArray(targets) || targets.length !== variants.length)
    throw new Error(`Expected one qualified record for each of ${expectedTargets.join(', ')}.`);
  variants.forEach((variant, index) => requireQualifiedTarget(variant, targets[index], source, runtimes));
  const assets = await fileInventory(root);
  const companion = assets.find(file => file.path === companionName);
  if (companion?.sha256 !== trustedPin
    || !same(evidence, provenanceRecord({ releaseId, source, runtimes, companionSha256: trustedPin, targets, assets })))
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
  return { evidence, assets, companion, variants };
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

// Pack the reviewed candidate as one npm package per target and write the pin
// that the rehearsal, the publisher and the GitHub release all use.
export async function packCandidate(directory, output, trustedPin) {
  const { evidence, variants } = await reviewedCandidate(directory, trustedPin);
  const { releaseId, source: { traceDecayRevision } } = evidence;
  const packages = await packPackages(directory, output, { releaseId,
    variants: variants.map(variant => ({ ...variant, target: targetKey(variant) })) });
  const pin = checkedPin({ releaseId, traceDecayRevision, companionSha256: trustedPin, packages });
  await writeFile(join(output, 'pin.json'), JSON.stringify(pin, null, 2) + '\n', { flag: 'wx' });
  return pin;
}

// Read a pinned release from npm, or a run's local packages, and repeat the
// whole review on the received bytes. `output` can then be installed offline.
export async function verifyPackages(pin, source, output) {
  await openPackages(pin, source, output);
  try {
    const { evidence, assets } = await reviewedCandidate(output, pin.companionSha256, pinnedTargets(pin));
    if (evidence.releaseId !== pin.releaseId || evidence.source.traceDecayRevision !== pin.traceDecayRevision)
      throw new Error('The companion packages belong to another release or commit.');
    return { source, releaseId: evidence.releaseId, companionSha256: pin.companionSha256, assets: assets.length,
      directory: join(output, 'assets') };
  } catch (error) {
    await rm(output, { recursive: true, force: true });
    throw error;
  }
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
    const { ENGINE_REVISION: engineRevision } = process.env;
    if (!matches(engineRevision, revisionPattern)) throw new Error('Set ENGINE_REVISION to the commit that compiled the engine.');
    await writeJson(join(directory, 'build-provenance.json'),
      { ...workflowSource(process.env), target, companionSha256, sdkArchiveSha256, engineRevision });
  } else if (command === 'assemble' && args.length === 3) {
    const [t3, inputs, outputRoot] = args.map(path => resolve(path));
    console.log(JSON.stringify(await assembleCandidate(t3, inputs, outputRoot)));
  } else if (command === 'stage' && args.length === 3) {
    console.log(JSON.stringify(await stageReviewedCandidate(...args)));
  } else if (command === 'pack' && args.length === 3) {
    console.log(JSON.stringify(await packCandidate(...args)));
  } else if (command === 'verify-packages' && [2, 3].includes(args.length)) {
    const [pin, output, source = npmRegistry] = args;
    console.log(JSON.stringify(await verifyPackages(await metadata(pin), source, output)));
  } else if (command === 'verify-hosted' && args.length === 3) {
    console.log(JSON.stringify(await verifyHostedCandidate(...args)));
  } else {
    throw new Error('Usage: release-candidate.mjs record <target-folder> <target> [sdk-archive-sha256]\n'
      + '       release-candidate.mjs assemble <t3-root> <target-inputs> <output-root>\n'
      + '       release-candidate.mjs stage <candidate> <output-root> <trusted-sha256>\n'
      + '       release-candidate.mjs pack <candidate> <output-folder> <trusted-sha256>\n'
      + '       release-candidate.mjs verify-packages <pin.json> <new-folder> [registry-url-or-folder]\n'
      + '       release-candidate.mjs verify-hosted <candidate> <manifest-https-url> <trusted-sha256>');
  }
}
