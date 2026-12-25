// Release identity and npm packages of the T3 companion.
// This module and its import use Node built-ins only: the job that may publish
// runs them without installing any third-party package.
import { execFile } from 'node:child_process';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { integrityOf } from '../../scripts/publish-npm-packages.mjs';

const run = promisify(execFile);
const pinsFile = join(import.meta.dirname, 'companion-pins.json');
export const npmRegistry = 'https://registry.npmjs.org/';
const maxPackageBytes = 256 * 1024 * 1024;
const downloadTimeoutMs = 10 * 60_000;
export const npmCli = process.env.TD_NPM_CLI ?? join(dirname(process.execPath), process.platform === 'win32'
  ? 'node_modules/npm/bin/npm-cli.js' : '../lib/node_modules/npm/bin/npm-cli.js');

export const advertisedTargets = ['darwin-arm64', 'linux-x64-glibc', 'win32-x64'];
const manifestName = 'federation-artifacts.json';
const installed = 'plugin-artifacts/installed';

// Release `tracedecay-v41` is version 41.0.0 of one package per target. npm
// never lets a published version change.
const releaseNumber = releaseId => Number(releaseId.slice('tracedecay-v'.length));
export const packageName = target => `@tracedecay/t3-companion-${target}`;
const packageVersion = releaseId => `${releaseId.slice('tracedecay-v'.length)}.0.0`;
export const packageFile = (releaseId, target) => `tracedecay-t3-companion-${target}-${packageVersion(releaseId)}.tgz`;
const packageUrl = (registry, releaseId, target) => new URL(
  `${packageName(target)}/-/t3-companion-${target}-${packageVersion(releaseId)}.tgz`, registry);

export const pinShape = {
  releaseId: /^tracedecay-v[1-9][0-9]*$/,
  traceDecayRevision: /^[a-f0-9]{40}$/,
  companionSha256: /^[a-f0-9]{64}$/,
};
const integrityShape = /^sha512-[A-Za-z0-9+/]{86}==$/;
const fieldsOf = value => Object.keys(value ?? {}).sort().join();
export const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);

export function checkedPin(pin) {
  if (fieldsOf(pin) !== [...Object.keys(pinShape), 'packages'].sort().join()
    || Object.entries(pinShape).some(([field, pattern]) => !matches(pin[field], pattern))
    || fieldsOf(pin.packages) !== advertisedTargets.join()
    || Object.values(pin.packages).some(integrity => !matches(integrity, integrityShape)))
    throw new Error('A companion pin needs exactly a release ID, commit, companion SHA-256 and one npm integrity for each target.');
  return pin;
}

// Releases are listed oldest first. The entry before a release is the one its
// upgrade starts from.
export function checkedPins(pins) {
  if (fieldsOf(pins) !== 'format,releases' || pins.format !== 1 || !Array.isArray(pins.releases))
    throw new Error('Invalid companion pin file.');
  pins.releases.forEach((pin, index) => {
    checkedPin(pin);
    if (index && releaseNumber(pin.releaseId) <= releaseNumber(pins.releases[index - 1].releaseId))
      throw new Error(`Companion release IDs must increase and never repeat: ${pin.releaseId}.`);
  });
  return pins;
}

export const readPins = async () => checkedPins(JSON.parse(await readFile(pinsFile, 'utf8')));

export function selectPin({ releases }, releaseId) {
  const index = releases.findIndex(pin => pin.releaseId === releaseId);
  return { pin: releases[index], previous: index < 0 ? releases.at(-1) : releases[index - 1] };
}

export function requirePinned(pins, built) {
  const { pin } = selectPin(pins, built.releaseId);
  if (!pin) throw new Error(`No reviewed pin names ${built.releaseId}. Commit its pin before publishing.`);
  for (const field of Object.keys(pinShape))
    if (pin[field] !== built[field]) throw new Error(`The reviewed pin for ${built.releaseId} names a different ${field}.`);
  for (const target of advertisedTargets)
    if (pin.packages[target] !== built.packages[target])
      throw new Error(`The reviewed pin for ${built.releaseId} names a different ${target} package.`);
  return pin;
}

// What a companion is built from. Tests, documentation and the pins themselves never ship.
const companionSources = ['plugin/t3', 'crates', 'dashboard/src', 'dashboard/scripts/bramblewick-index', 'dashboard/package.json',
  'pnpm-lock.yaml', 'Cargo.toml', 'Cargo.lock', 'MODULE.bazel', 'rust-toolchain.toml', 'LICENSE', 'NOTICE',
  ':(exclude)plugin/t3/companion-pins.json', ':(exclude)plugin/t3/test', ':(exclude,glob)crates/*/tests/**',
  ':(exclude,glob)crates/*/benches/**', ':(exclude,glob)**/*.md', ':(exclude,glob)**/*.test.*'];

// Commits share an ID until a pin publishes it. From then on, the first change to what ships takes the next ID.
export async function requireUnusedReleaseId({ releases }, releaseId, root) {
  const last = releases.at(-1);
  if (!last || releaseNumber(releaseId) > releaseNumber(last.releaseId)) return;
  if (releaseId !== last.releaseId) throw new Error(`${releaseId} is older than the published ${last.releaseId}.`);
  const git = (...args) => run('git', args, { cwd: root });
  const revision = last.traceDecayRevision;
  await git('cat-file', '-e', `${revision}^{commit}`)
    .catch(() => git('fetch', '--quiet', '--no-tags', '--depth=1', 'origin', revision))
    .catch(() => { throw new Error(`Cannot read the published commit ${revision}. Fetch it and check again.`); });
  await git('diff', '--quiet', revision, '--', ...companionSources).catch(error => {
    if (error.code !== 1) throw error;
    throw new Error(`${releaseId} is published with other contents. Set releaseId in plugin/t3/src/schema.ts to `
      + `tracedecay-v${releaseNumber(releaseId) + 1}.`);
  });
}

// `directory` is a reviewed candidate: provenance.json beside assets/. Each
// package unpacks to a directory that T3 installs from, holding the shared
// manifest and provenance and only its own target's files.
export async function packPackages(directory, output, { releaseId, variants }) {
  const packages = {};
  for (const { target, platform, architecture, libc, inventorySha256 } of variants) {
    const stage = await mkdtemp(join(output, '.companion-'));
    try {
      await cp(join(directory, 'assets', manifestName), join(stage, manifestName));
      await cp(join(directory, 'provenance.json'), join(stage, 'provenance.json'));
      await cp(join(directory, 'assets', installed, inventorySha256), join(stage, installed, inventorySha256), { recursive: true });
      await writeFile(join(stage, 'package.json'), JSON.stringify({
        name: packageName(target), version: packageVersion(releaseId),
        description: `TraceDecay companion ${releaseId} for T3 Code on ${target}. T3 installs it under a pinned SHA-256.`,
        license: 'MIT', homepage: 'https://github.com/ScriptedAlchemy/tracedecay/blob/master/plugin/t3/DISTRIBUTION.md',
        // npm checks this address against the workflow that publishes the package.
        repository: { type: 'git', url: 'git+https://github.com/ScriptedAlchemy/tracedecay.git' },
        publishConfig: { access: 'public' },
        os: [platform], cpu: [architecture], ...(libc && { libc: [libc] }),
        files: [manifestName, 'provenance.json', 'plugin-artifacts'],
      }, null, 2) + '\n');
      await run(process.execPath, [npmCli, 'pack', '--ignore-scripts', '--offline', '--silent',
        '--pack-destination', resolve(output)], { cwd: stage });
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
    packages[target] = integrityOf(await readFile(join(output, packageFile(releaseId, target))));
  }
  return packages;
}

async function download(url) {
  if (url.protocol !== 'https:' || url.username || url.password)
    throw new Error('Read companion packages from an HTTPS registry without credentials.');
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(downloadTimeoutMs) });
  if (!response.ok || !response.body) throw new Error(`Cannot read ${url} (HTTP ${response.status}).`);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxPackageBytes) throw new Error(`${url} exceeds its size limit.`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Read all targets of a pinned release and lay them out as the candidate they
// came from. `source` is a registry address or a directory of tarballs. No
// tarball is unpacked before it matches its pin.
export async function openPackages(pin, source, output) {
  checkedPin(pin);
  const registry = /^[a-z][a-z0-9+.-]+:\/\//i.test(source) ? source : undefined;
  if (await lstat(output).catch(() => undefined)) throw new Error(`Choose a new directory: ${output}`);
  const stage = await mkdtemp(join(dirname(resolve(output)), '.companion-'));
  try {
    const content = join(stage, 'content');
    await mkdir(join(content, 'assets', installed), { recursive: true });
    for (const target of advertisedTargets) {
      const bytes = registry ? await download(packageUrl(registry, pin.releaseId, target))
        : await readFile(join(source, packageFile(pin.releaseId, target)));
      if (integrityOf(bytes) !== pin.packages[target])
        throw new Error(`The ${target} companion package differs from its pinned integrity.`);
      const directory = join(stage, target);
      await mkdir(directory);
      await writeFile(join(directory, 'package.tgz'), bytes);
      // Relative paths keep a Windows drive letter from reading as a remote host.
      await run('tar', ['-xzf', 'package.tgz'], { cwd: directory });
      for (const [name, place] of [[manifestName, 'assets/' + manifestName], ['provenance.json', 'provenance.json']]) {
        const shared = await readFile(join(directory, 'package', name));
        if (target === advertisedTargets[0]) await writeFile(join(content, place), shared);
        else if (!shared.equals(await readFile(join(content, place))))
          throw new Error(`The companion packages carry different copies of ${name}.`);
      }
      for (const name of await readdir(join(directory, 'package', installed)))
        await rename(join(directory, 'package', installed, name), join(content, 'assets', installed, name));
    }
    await rename(content, output);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [command, file, directory, ...rest] = process.argv.slice(2);
  if (command !== 'compare' || !directory || rest.length)
    throw new Error('Usage: companion-release.mjs compare <pin.json> <packages-directory>');
  const built = checkedPin(JSON.parse(await readFile(file, 'utf8')));
  for (const target of advertisedTargets)
    if (integrityOf(await readFile(join(directory, packageFile(built.releaseId, target)))) !== built.packages[target])
      throw new Error(`The ${target} package differs from its pin.`);
  const pins = await readPins();
  const { pin, previous } = selectPin(pins, built.releaseId);
  if (pin) requirePinned(pins, built);
  const report = { pinned: pin !== undefined, pin: JSON.stringify(built), previous: previous ? JSON.stringify(previous) : '',
    packages: advertisedTargets.map(target => packageFile(built.releaseId, target)).join(' ') };
  process.stdout.write(Object.entries(report).map(([key, value]) => `${key}=${value}\n`).join(''));
}
