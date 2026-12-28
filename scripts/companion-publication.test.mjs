import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { advertisedTargets, checkedPin, manifestName } from '../plugin/t3/companion-release.mjs';
import { companionAsset, compareVersions, previousPin, requiredJobs, resolvePublication } from './companion-publication.mjs';
import { integrityOf } from './publish-npm-packages.mjs';

const run = promisify(execFile);
const commit = 'a'.repeat(40);
const tag = 'v1.0.0-beta.10';
const without = (...left) => advertisedTargets.filter(target => !left.includes(target));

// GitHub and npm as the scripts see them. Tests change one fact at a time.
async function world(t) {
  const root = await mkdtemp(join(tmpdir(), 'td-publication-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const documents = new Map();
  const tarballs = new Map();
  const attested = new Set();
  const remotesRun = (id, change = {}) => ({ id, path: '.github/workflows/td-remote-t3-bazel.yml', event: 'workflow_dispatch',
    head_sha: commit, head_branch: tag, head_repository: { full_name: 'ScriptedAlchemy/tracedecay' }, run_attempt: 1, status: 'completed', ...change });
  const state = { ancestry: 'ahead', version: '1.0.0-beta.10', release: { assets: [] }, runs: [remotesRun(7)],
    // `run/attempt` to its uploaded targets and to jobs that did not succeed.
    uploads: { '7/1': advertisedTargets }, failed: {}, unfinished: {}, expired: false };

  // Publish `version` for some targets. `targets` is what the release advertises.
  const publish = async (version, { targets = advertisedTargets, only = targets, runId = '7', attempt = '1', revision = commit,
    signed = true, companion = version } = {}) => {
    const releaseId = `tracedecay-v${version}`;
    const companionSha256 = createHash('sha256').update(companion).digest('hex');
    for (const target of only) {
      const directory = join(root, `${version}-${target}`);
      await mkdir(join(directory, 'package'), { recursive: true });
      await writeFile(join(directory, 'package', manifestName), companion);
      await writeFile(join(directory, 'package/provenance.json'), JSON.stringify({ releaseId, companionSha256, target,
        source: { runId, attempt, traceDecayRevision: revision }, targets: targets.map(name => ({ build: { target: name } })) }));
      await run('tar', ['-czf', 'package.tgz', 'package'], { cwd: directory });
      const bytes = await readFile(join(directory, 'package.tgz'));
      tarballs.set(`${releaseId} ${target}`, bytes);
      if (signed) attested.add(integrityOf(bytes));
      if (!documents.has(target)) documents.set(target, { versions: {} });
      documents.get(target).versions[version] = { dist: { integrity: integrityOf(bytes), attestations: {} } };
    }
  };
  const api = {
    async github(path, { missing } = {}) {
      if (path === `commits/tags/${tag}`) return { sha: commit };
      if (path === `compare/${commit}...master`) return { status: state.ancestry };
      if (path === `contents/version.txt?ref=${commit}`) return { content: Buffer.from(state.version + '\n').toString('base64') };
      if (path === `releases/tags/${tag}`) { assert.ok(missing); return state.release; }
      if (path.startsWith('actions/workflows/td-remote-t3-bazel.yml/runs?')) {
        assert.match(path, new RegExp(`event=workflow_dispatch&head_sha=${commit}`));
        return { workflow_runs: state.runs };
      }
      const [, id, rest] = path.match(/^actions\/runs\/(\d+)(.*)$/);
      if (!rest) return state.runs.find(item => item.id === Number(id));
      if (rest.startsWith('/artifacts')) return { artifacts: Object.entries(state.uploads).filter(([key]) => key.startsWith(`${id}/`))
        .flatMap(([key, targets]) => targets.map(target => ({ name: `companion-${key.split('/')[1]}-${target}`, expired: state.expired }))) };
      const attempt = rest.match(/^\/attempts\/(\d+)\/jobs/)[1];
      const conclusion = name => state.unfinished[`${id}/${attempt}`]?.includes(name) ? null
        : state.failed[`${id}/${attempt}`]?.includes(name) ? 'failure' : 'success';
      return { jobs: requiredJobs.map(name => ({ name, conclusion: conclusion(name) })) };
    },
    document: async target => documents.get(target),
    download: async (releaseId, target) => tarballs.get(`${releaseId} ${target}`),
    async attest(file) {
      if (!attested.has(integrityOf(await readFile(file)))) throw new Error('no trusted attestation');
    },
  };
  return { api, state, documents, tarballs, publish, remotesRun, resolve: runId => resolvePublication(tag, runId, api) };
}

test('publication starts only when the standalone release is public and the remotes passed', async t => {
  const { state, resolve } = await world(t);
  assert.deepEqual(await resolve(), { state: 'ready', commit, run_id: 7, attempt: 1 });
  const { release, runs } = state;
  state.release = undefined;
  assert.equal((await resolve()).state, 'waiting');
  Object.assign(state, { release, runs: [] });
  await assert.rejects(resolve(), /is not published/);
  state.runs = runs;
  for (const job of requiredJobs) {
    state.failed = { '7/1': [job] };
    await assert.rejects(resolve(), /is not published/, job);
    await assert.rejects(resolve('7'), /not a qualified companion run/);
  }
  state.failed = {};
  state.expired = true;
  await assert.rejects(resolve(), /is not published/);
  state.expired = false;
  state.release = { assets: [{ name: companionAsset, state: 'starter' }] };
  assert.equal((await resolve()).state, 'ready');
  state.release = { assets: [{ name: companionAsset, state: 'uploaded' }] };
  assert.equal((await resolve()).state, 'done');
});

test('it waits only while a remotes run can still qualify the tag', async t => {
  const { state, resolve, remotesRun } = await world(t);
  const [assembly] = requiredJobs;
  state.uploads = {};
  state.runs = [remotesRun(7, { status: 'in_progress' })];
  state.unfinished = { '7/1': [assembly] };
  assert.equal((await resolve()).state, 'waiting');
  // The run that starts this workflow is still in progress, but its assembly has ended.
  Object.assign(state, { unfinished: {}, failed: { '7/1': [assembly] } });
  await assert.rejects(resolve(), /is not published/);
  // A fresh run can replace the failed one.
  state.runs = [remotesRun(7), remotesRun(9, { status: 'queued' })];
  state.unfinished = { '9/1': [assembly] };
  assert.equal((await resolve()).state, 'waiting');
});

test('a tag must name its own version on master', async t => {
  const { state, resolve, api } = await world(t);
  for (const bad of ['v1', '1.0.0', 'v1.0.0-rc.1', 'v1.0.0-beta.1/../x', 'v1.0.0\nstate=ready'])
    await assert.rejects(resolvePublication(bad, undefined, api), /Not a release tag/);
  await assert.rejects(resolve('7;id'), /must be a number/);
  state.ancestry = 'diverged';
  await assert.rejects(resolve(), /not on master/);
  Object.assign(state, { ancestry: 'identical', version: '1.0.0-beta.9' });
  await assert.rejects(resolve(), /another version/);
});

test('only a dispatched remotes run of the same commit in this repository can supply packages', async t => {
  const { state, resolve, remotesRun } = await world(t);
  for (const change of [{ path: '.github/workflows/ci.yml' }, { event: 'pull_request' }, { head_sha: 'b'.repeat(40) },
    { head_branch: 'feature' }, { head_repository: { full_name: 'fork/tracedecay' } }]) {
    state.runs = [remotesRun(7, change)];
    await assert.rejects(resolve(), /is not published/, JSON.stringify(change));
    await assert.rejects(resolve('7'), /not a qualified companion run/);
  }
});

test('a rerun that uploaded no packages falls back to the attempt that did', async t => {
  const { state, resolve, remotesRun } = await world(t);
  state.runs = [remotesRun(7, { run_attempt: 3 })];
  assert.equal((await resolve()).attempt, 1);
  state.uploads['7/2'] = without('darwin-arm64');
  assert.equal((await resolve()).attempt, 1);
  state.uploads['7/3'] = advertisedTargets;
  assert.equal((await resolve()).attempt, 3);
});

test('a partial npm publication is finished from the run that started it', async t => {
  const { state, resolve, publish, remotesRun, tarballs } = await world(t);
  state.runs = [remotesRun(9), remotesRun(7, { run_attempt: 2 })];
  Object.assign(state.uploads, { '9/1': advertisedTargets, '7/2': advertisedTargets });
  assert.equal((await resolve()).run_id, 9);
  await publish('1.0.0-beta.10', { only: ['win32-x64'] });
  assert.deepEqual(await resolve(), { state: 'ready', commit, run_id: 7, attempt: 1 });
  await assert.rejects(resolve('9'), /already holds packages of 1.0.0-beta.10 from run 7/);
  state.expired = true;
  await assert.rejects(resolve(), /still has its packages/);
  state.expired = false;
  await publish('1.0.0-beta.10', { only: ['win32-x64'], revision: 'b'.repeat(40) });
  await assert.rejects(resolve(), /from another commit/);
  await publish('1.0.0-beta.10', { only: ['win32-x64'], signed: false, companion: 'unsigned' });
  await assert.rejects(resolve(), /no trusted attestation/);
  tarballs.set('tracedecay-v1.0.0-beta.10 win32-x64', Buffer.from('other'));
  await assert.rejects(resolve(), /differs from its npm integrity/);
});

test('the previous release comes from complete attested packages below the new version', async t => {
  const { api, documents, publish } = await world(t);
  assert.equal(await previousPin(tag, api), undefined);
  // It predates Linux arm64, and its own packages say so.
  const three = without('linux-arm64-glibc');
  await publish('1.0.0-beta.2', { targets: three, revision: 'c'.repeat(40) });
  const pin = checkedPin(await previousPin(tag, api));
  assert.deepEqual([pin.releaseId, pin.traceDecayRevision, Object.keys(pin.packages)], ['tracedecay-v1.0.0-beta.2', 'c'.repeat(40), three]);
  for (const target of three) assert.equal(pin.packages[target], documents.get(target).versions['1.0.0-beta.2'].dist.integrity);

  // Newer versions, including those of the old counter, are not earlier releases.
  for (const version of ['44.0.0', '1.0.0', '1.0.0-beta.10']) await publish(version);
  // A release that never finished has nothing to upgrade from.
  await publish('1.0.0-beta.9', { only: without('win32-x64') });
  assert.equal((await previousPin(tag, api)).releaseId, 'tracedecay-v1.0.0-beta.2');
  assert.equal((await previousPin('v1.0.0', api)).releaseId, 'tracedecay-v1.0.0-beta.10');
  assert.equal((await previousPin('v1.0.1-beta.1', api)).releaseId, 'tracedecay-v1.0.0');

  await publish('1.0.0-beta.8');
  documents.get('darwin-arm64').versions['1.0.0-beta.8'].deprecated = 'broken';
  for (const target of without('darwin-arm64')) documents.get(target).versions['1.0.0-beta.8'].deprecated = 'broken';
  assert.equal((await previousPin(tag, api)).releaseId, 'tracedecay-v1.0.0-beta.2');
  await publish('1.0.0-beta.7', { signed: false });
  await assert.rejects(previousPin(tag, api), /no trusted attestation/);
});

test('versions sort by number, and a stable version follows its betas', () => {
  const sorted = ['1.0.0-beta.9', '1.0.0-beta.10', '1.0.0', '1.0.1-beta.1', '1.0.1', '1.10.0'];
  assert.deepEqual(sorted.toReversed().sort(compareVersions), sorted);
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
});
