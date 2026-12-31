#!/usr/bin/env node
// Decide what the T3 companion release workflow publishes, from public records.
//
//   resolve <tag> [run-id]  find the tag's commit and its qualified remotes run
//   previous <tag>          print the pin of the release that an upgrade starts from
//
// The standalone release and the remotes run finish in either order. Each starts
// the workflow when it is done. `resolve` answers `state=waiting` while the other
// one can still finish, so the later one publishes. It fails when no remotes run
// can qualify the tag any more. Nothing here writes to GitHub or npm.
//
// Uses Node built-ins and the GitHub CLI, which reads GH_TOKEN.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { advertisedTargets, checkedPin, downloadPackage, manifestName, matches, npmRegistry, packageName, packageVersion, pinShape }
  from '../plugin/t3/companion-release.mjs';
import { companionState } from './companion-state.mjs';
import { integrityOf, registryDocument } from './publish-npm-packages.mjs';

const run = promisify(execFile);
const repository = 'ScriptedAlchemy/tracedecay';
const remotes = 'td-remote-t3-bazel.yml';
export const companionAsset = 't3-companion.json';
// The assembly job needs every producer and every test of the run. The offline
// jobs are named as well, because a run from before they existed also assembles.
export const requiredJobs = ['Assemble the qualified T3 release candidate',
  ...advertisedTargets.filter(target => target !== 'darwin-arm64').map(target => `Installed T3 companion without network (${target})`)];

const releaseOf = tag => {
  const releaseId = `tracedecay-${tag}`;
  if (!matches(releaseId, pinShape.releaseId)) throw new Error(`Not a release tag: ${tag}. Expected vX.Y.Z or vX.Y.Z-beta.N.`);
  return releaseId;
};

// A stable version is newer than each of its betas.
const orderOf = version => {
  const [core, beta] = version.split('-beta.');
  return [...core.split('.').map(Number), beta === undefined ? Infinity : Number(beta)];
};
export const compareVersions = (a, b) => {
  const [left, right] = [orderOf(a), orderOf(b)];
  const index = left.findIndex((part, i) => part !== right[i]);
  return index < 0 ? 0 : left[index] - right[index];
};

async function member(file, name) {
  const { stdout } = await run('tar', ['-xOzf', file, `package/${name}`], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
  return stdout;
}

// Everything that reads the outside world, so tests can stand in for it.
export const services = {
  // `missing` turns a 404 into undefined. Any other failure stops the run.
  async github(path, { missing = false } = {}) {
    const url = `${process.env.GITHUB_API_URL ?? 'https://api.github.com'}/repos/${repository}/${path}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(60_000),
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${process.env.GH_TOKEN}` } });
    if (missing && response.status === 404) return undefined;
    if (!response.ok) throw new Error(`GitHub answered HTTP ${response.status} for ${path}.`);
    return response.json();
  },
  document: target => registryDocument(npmRegistry, packageName(target)),
  download: (releaseId, target) => downloadPackage(npmRegistry, releaseId, target),
  // Only this repository's companion workflow on master, on a GitHub-hosted runner, may have published it.
  async attest(file, name, version) {
    const response = await fetch(`${npmRegistry}-/npm/v1/attestations/${name.replace('/', '%2f')}@${version}`,
      { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`npm has no attestation for ${name}@${version} (HTTP ${response.status}).`);
    const bundles = (await response.json()).attestations
      .filter(({ predicateType }) => predicateType === 'https://slsa.dev/provenance/v1');
    const bundle = `${file}.jsonl`;
    await writeFile(bundle, bundles.map(item => JSON.stringify(item.bundle) + '\n').join(''));
    await run('gh', ['attestation', 'verify', file, '--bundle', bundle, '--digest-alg', 'sha512', '--repo', repository,
      '--source-ref', 'refs/heads/master', '--deny-self-hosted-runners',
      '--signer-workflow', `${repository}/.github/workflows/t3-companion-release.yml`]);
  },
};

const publishedAt = (document, version) => document?.versions[version]?.dist;

// Read one published package after checking its integrity and who published it.
async function readPublished(api, releaseId, target, dist) {
  const directory = await mkdtemp(join(tmpdir(), 'td-companion-'));
  try {
    const bytes = await api.download(releaseId, target);
    if (integrityOf(bytes) !== dist.integrity) throw new Error(`The ${target} package of ${releaseId} differs from its npm integrity.`);
    const file = join(directory, 'package.tgz');
    await writeFile(file, bytes);
    await api.attest(file, packageName(target), packageVersion(releaseId));
    const provenance = JSON.parse(await member(file, 'provenance.json'));
    const companionSha256 = createHash('sha256').update(await member(file, manifestName)).digest('hex');
    if (provenance.releaseId !== releaseId || provenance.companionSha256 !== companionSha256)
      throw new Error(`The ${target} package of ${releaseId} carries provenance for another companion.`);
    return provenance;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const documentsOf = async api => new Map(await Promise.all(advertisedTargets.map(async target => [target, await api.document(target)])));

async function everyArtifact(api, runId) {
  const found = [];
  for (let page = 1; ; page++) {
    const { artifacts } = await api.github(`actions/runs/${runId}/artifacts?per_page=100&page=${page}`);
    found.push(...artifacts);
    if (artifacts.length < 100) return found;
  }
}

// The newest attempt that passed and still has its packages. A rerun of one
// failed job copies earlier results but uploads no packages of its own.
async function qualifiedAttempt(api, item, only) {
  const kept = new Set((await everyArtifact(api, item.id)).filter(({ expired }) => !expired).map(({ name }) => name));
  for (let attempt = only ?? item.run_attempt; attempt >= (only ?? 1); attempt--) {
    if (!advertisedTargets.every(target => kept.has(`companion-${attempt}-${target}`))) continue;
    const { jobs } = await api.github(`actions/runs/${item.id}/attempts/${attempt}/jobs?per_page=100`);
    if (requiredJobs.every(name => {
      const named = jobs.filter(job => job.name === name);
      return named.length === 1 && named[0].conclusion === 'success';
    })) return attempt;
  }
}

// The run starts the companion workflow itself, so it is still in progress then.
// Its assembly has ended by that time, even when an earlier job failed.
async function canStillQualify(api, item) {
  if (item.status === 'completed') return false;
  const { jobs } = await api.github(`actions/runs/${item.id}/attempts/${item.run_attempt}/jobs?per_page=100`);
  return !jobs.some(({ name, conclusion }) => name === requiredJobs[0] && conclusion);
}

export async function resolvePublication(tag, requestedRun, api = services) {
  const releaseId = releaseOf(tag);
  const version = packageVersion(releaseId);
  if (requestedRun && !/^[1-9][0-9]*$/.test(requestedRun)) throw new Error('The run ID must be a number.');
  // Only the commit that the release tag names may ship, and only from master.
  const { sha: commit } = await api.github(`commits/tags/${tag}`);
  if (!matches(commit, pinShape.traceDecayRevision)) throw new Error(`Cannot read the commit of ${tag}.`);
  if (!['ahead', 'identical'].includes((await api.github(`compare/${commit}...master`)).status))
    throw new Error(`The commit of ${tag} is not on master.`);
  const { content } = await api.github(`contents/version.txt?ref=${commit}`);
  if (Buffer.from(content, 'base64').toString().trim() !== version) throw new Error(`The commit of ${tag} has another version.`);

  // This lookup never returns a draft.
  const release = await api.github(`releases/tags/${tag}`, { missing: true });
  if (release?.assets.some(({ name, state }) => name === companionAsset && state === 'uploaded'))
    return { state: 'done', reason: `${tag} already has ${companionAsset}, which is added last.` };
  const { qualified, running, exact } = release ? await qualifiedRun(api, tag, releaseId, version, commit, requestedRun)
    : { running: false };
  switch (companionState(Boolean(release), Boolean(qualified), running)) {
    case 'ready':
      return { state: 'ready', commit, ...qualified };
    case 'waiting':
      return { state: 'waiting', reason: release
        ? `${tag} has no qualified companion run yet. "TraceDecay T3 remotes" starts this workflow again when it ends.`
        : `${tag} is not public yet. Its standalone release starts this workflow again.` };
  }
  if (exact) throw new Error(`Run ${exact} is not a qualified companion run of ${tag} that still has its packages.`);
  throw new Error(`The T3 companion of ${tag} is not published: no "TraceDecay T3 remotes" run qualified it, and none is running. Start that workflow on the tag.`);
}

// The newest remotes run of this commit that qualified it, and whether another
// can still qualify it. A requested or npm-recorded run is the only candidate,
// and it cannot be waited for.
async function qualifiedRun(api, tag, releaseId, version, commit, requestedRun) {
  // Resume from the run attested by npm. While an accepted package is hidden,
  // the publisher checks the first package's bytes before uploading any others.
  let recorded;
  for (const [target, document] of await documentsOf(api)) {
    const dist = publishedAt(document, version);
    if (!dist) continue;
    ({ source: recorded } = await readPublished(api, releaseId, target, dist));
    if (recorded.traceDecayRevision !== commit) throw new Error(`npm holds ${version} from another commit.`);
    break;
  }
  if (recorded && requestedRun && recorded.runId !== requestedRun)
    throw new Error(`npm already holds packages of ${version} from run ${recorded.runId}. Only that run can finish it.`);

  const exact = recorded?.runId ?? requestedRun;
  const runs = exact ? [await api.github(`actions/runs/${exact}`)]
    : (await api.github(`actions/workflows/${remotes}/runs?event=workflow_dispatch&head_sha=${commit}&per_page=100`)).workflow_runs;
  let running = false;
  for (const item of runs.toSorted((a, b) => b.id - a.id)) {
    if (item.path !== `.github/workflows/${remotes}` || item.event !== 'workflow_dispatch' || item.head_sha !== commit
      || item.head_repository?.full_name !== repository || ![tag, 'master'].includes(item.head_branch)) continue;
    const attempt = await qualifiedAttempt(api, item, recorded && Number(recorded.attempt));
    if (attempt) return { qualified: { run_id: item.id, attempt }, running, exact };
    running ||= await canStillQualify(api, item);
  }
  return { running: running && !exact, exact };
}

// npm and its attestations say what the previous release was. A version that
// lacks one of its own targets was never finished, so nobody upgrades from it.
export async function previousPin(tag, api = services) {
  const current = packageVersion(releaseOf(tag));
  const documents = await documentsOf(api);
  const versions = new Set([...documents.values()].flatMap(document => Object.entries(document?.versions ?? {})
    .filter(([version, { deprecated, dist }]) => !deprecated && dist.attestations && matches(`tracedecay-v${version}`, pinShape.releaseId)
      && compareVersions(version, current) < 0)
    .map(([version]) => version)));
  for (const version of [...versions].sort(compareVersions).reverse()) {
    const releaseId = `tracedecay-v${version}`;
    const dists = new Map([...documents].map(([target, document]) => [target, publishedAt(document, version)]).filter(([, dist]) => dist));
    const records = new Map();
    const read = async target => records.set(target, await readPublished(api, releaseId, target, dists.get(target)));
    const [first] = dists.keys();
    await read(first);
    const { companionSha256, source, targets } = records.get(first);
    const expected = targets.map(({ build }) => build.target).sort();
    if (expected.some(target => !dists.has(target))) continue;
    for (const target of expected) {
      if (target !== first) await read(target);
      if (records.get(target).companionSha256 !== companionSha256) throw new Error(`The packages of ${releaseId} differ in their companion.`);
    }
    return checkedPin({ releaseId, traceDecayRevision: source.traceDecayRevision, companionSha256,
      packages: Object.fromEntries(expected.map(target => [target, dists.get(target).integrity])) });
  }
}

if (import.meta.main) {
  const [command, tag, runId, ...rest] = process.argv.slice(2);
  try {
    if (command === 'resolve' && tag && !rest.length) {
      const { reason, ...result } = await resolvePublication(tag, runId);
      if (reason) console.error(`::notice title=T3 companion::${reason}`);
      for (const [key, value] of Object.entries(result)) console.log(`${key}=${value}`);
    } else if (command === 'previous' && tag && runId === undefined) {
      const pin = await previousPin(tag);
      console.log(`previous=${pin ? JSON.stringify(pin) : ''}`);
    } else {
      throw new Error('Usage: companion-publication.mjs resolve <tag> [run-id]\n       companion-publication.mjs previous <tag>');
    }
  } catch (error) {
    console.error(`${process.env.GITHUB_ACTIONS ? '::error title=T3 companion::' : ''}${error.message}`);
    process.exitCode = 1;
  }
}
