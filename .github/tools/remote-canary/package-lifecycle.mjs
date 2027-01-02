import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { workerResources } from '../../../plugin/t3/distribution.ts';
import { packageRelease } from '../../../plugin/t3/package.ts';

const { T3_ROOT, FEATURE_SDK, TRACEDECAY_ENGINE_ADDON, RUNNER_TEMP } = process.env;
for (const name of ['T3_ROOT', 'FEATURE_SDK', 'TRACEDECAY_ENGINE_ADDON'])
  assert.ok(process.env[name], `Set ${name} for the native package lifecycle test.`);

const stage = await realpath(await mkdtemp(join(tmpdir(), 'td-package-lifecycle-')));
try {
  const candidate = join(stage, 'candidate');
  const previous = join(stage, 'previous');
  const dist = resolve('plugin/t3/dist');
  const { release, companion } = await packageRelease(T3_ROOT, candidate, { dist });
  const [, addon] = workerResources(release);

  // Build a distinct test release without touching the candidate's sources, imports or output.
  const cwd = join(stage, 'consumer');
  const schema = 'plugin/t3/src/schema.ts';
  const omit = new Set([resolve(schema), resolve('plugin/t3/node_modules'), resolve('plugin/t3/test'), dist]);
  for (const path of [
    'LICENSE', 'NOTICE', 'engine/node/BUILD.bazel',
    'dashboard/src', 'dashboard/scripts/bramblewick-index', 'plugin/t3',
    'scripts/publish-npm-packages.mjs',
  ]) {
    await cp(resolve(path), join(cwd, path), { recursive: true, filter: file => !omit.has(file) });
  }
  await symlink(resolve('dashboard/node_modules'), join(cwd, 'dashboard/node_modules'), 'dir');
  const source = await readFile(schema, 'utf8');
  const priorId = `${release.releaseId}-fixture-prior`;
  const fixture = source.replace(`releaseId: '${release.releaseId}'`, `releaseId: '${priorId}'`);
  assert.notEqual(fixture, source, 'Could not assign the prior fixture its own release ID.');
  await writeFile(join(cwd, schema), fixture, { flag: 'wx' });

  const sdk = resolve(FEATURE_SDK);
  execFileSync(process.execPath, ['plugin/t3/build.ts', sdk, '--engine', '--addon',
    resolve(TRACEDECAY_ENGINE_ADDON), '--addon-sha256', addon.gzip.sha256], { cwd, stdio: 'inherit' });
  const prior = JSON.parse(execFileSync(process.execPath, ['plugin/t3/package.ts', sdk, previous],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }));
  console.log(`Candidate ${release.releaseId} SHA-256 ${companion.sha256}`);
  console.log(`Prior test fixture ${priorId} SHA-256 ${prior.sha256}`);
  execFileSync('bash', ['.github/tools/remote-canary/node-test.sh', 'plugin/t3/test/release/package.test.ts'], {
    stdio: 'inherit', env: { ...process.env, TD_BUILD_DIST: dist,
      TD_PREVIOUS_DISTRIBUTION: previous, TD_PREVIOUS_SHA256: prior.sha256,
      TD_CANDIDATE_DISTRIBUTION: candidate, TD_CANDIDATE_SHA256: companion.sha256 },
  });
  // pack.sh upgrades from this release and rolls back to it. The job removes its temporary folder.
  if (RUNNER_TEMP) await cp(previous, join(RUNNER_TEMP, 'previous-companion'), { recursive: true });
} finally {
  await rm(stage, { recursive: true, force: true });
}
