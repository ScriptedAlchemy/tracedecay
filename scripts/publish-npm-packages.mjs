#!/usr/bin/env node
// Publish exact npm tarballs in the given order, safely on every rerun.
//
//   check   <tarball>...  compare with the registry and change nothing
//   publish <tarball>...  publish what the registry lacks, in the given order
//
// A version is immutable on npm. This script skips a version that already has
// these bytes and stops, before publishing anything, if one has other bytes.
// A package waits until the ones it depends on are readable, so it never becomes
// installable without them. npm takes minutes to show a package, so the others
// do not wait for each other.
//
// Uses Node built-ins and the npm CLI named by NPM_CLI. npm exchanges the
// job's OIDC token itself; no token belongs here.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
// npm processes an accepted package before it shows it. That has taken 11 minutes.
// A job can wait twice: once for the platform packages or first companion
// package, and again for the rest. check-sdk-publish-workflow.py compares the limits.
const visibleWithinMs = Number(process.env.NPM_VISIBLE_WITHIN_MS ?? 30 * 60_000);
const pollMs = Math.min(5_000, visibleWithinMs / 10);

export const integrityOf = bytes => 'sha512-' + createHash('sha512').update(bytes).digest('base64');
// Prereleases never take `latest`.
const distTag = version => version.includes('-') ? 'beta' : 'latest';

async function describe(file) {
  // A relative name keeps a Windows drive letter from reading as a remote host.
  const { stdout } = await run('tar', ['-xOzf', basename(file), 'package/package.json'], { cwd: dirname(file) });
  const { name, version, dependencies, optionalDependencies, peerDependencies } = JSON.parse(stdout);
  const needs = new Set(Object.keys({ ...dependencies, ...optionalDependencies, ...peerDependencies }));
  return { file, name, needs, version, id: `${name}@${version}`, tag: distTag(version), integrity: integrityOf(await readFile(file)) };
}

export async function registryDocument(registry, name) {
  const response = await fetch(new URL(name.replace('/', '%2f'), registry),
    { headers: { accept: 'application/json', 'cache-control': 'no-cache' }, signal: AbortSignal.timeout(60_000) });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`The registry answered HTTP ${response.status} for ${name}.`);
  return response.json();
}

// `new-name`: npm has no such package. `absent`: the version is free.
// `published`: the registry holds these bytes.
const stateOf = async (registry, item) => stateIn(await registryDocument(registry, item.name), item);

function stateIn(document, item) {
  if (!document) return { state: 'new-name' };
  const published = document.versions[item.version]?.dist.integrity;
  if (published === undefined) return { state: 'absent', tagged: document['dist-tags'][item.tag] };
  if (published !== item.integrity)
    throw new Error(`${item.id} is already published with different bytes. Use the original tarball or release a new version.`);
  return { state: 'published' };
}

async function waitUntilPublished(registry, item) {
  const deadline = Date.now() + visibleWithinMs;
  for (;;) {
    // One failed read must not end a long wait. Different bytes still do.
    let unread = '';
    const document = await registryDocument(registry, item.name).catch(error => { unread = ` ${error.message}`; });
    if (stateIn(document, item).state === 'published') return document;
    if (Date.now() > deadline)
      throw new Error(`npm accepted ${item.id}, but the registry does not show it yet.${unread} Rerun this job.`);
    await sleep(pollMs);
  }
}

async function upload(cli, registry, item) {
  const child = spawn(process.execPath, [cli, 'publish', item.file, '--access', 'public', '--tag', item.tag],
    { stdio: ['ignore', 'inherit', 'pipe'] });
  let errors = '';
  child.stderr.setEncoding('utf8').on('data', text => { errors += text; process.stderr.write(text); });
  const [code] = await once(child, 'close');
  // npm refuses a version that an earlier run published before the registry shows
  // it. The caller then waits for that version and compares its bytes.
  if (code !== 0 && !/cannot publish over (the )?previously published version/i.test(errors)
    && (await stateOf(registry, item)).state !== 'published')
    throw new Error(`npm did not publish ${item.id}. Check its trusted publisher: ${process.env.TRUSTED_PUBLISHER
      ?? 'see docs/RELEASE-AUTOMATION.md'}. An unused trusted publisher expires after two days.`);
}

// These packages counted 42 to 44 before they took the application's version.
// Their first stable 1.x release replaces that `latest`, which ends the exception.
const oldCounter = { tagged: '44.0.0', names: new Set(['darwin-arm64', 'linux-x64-glibc', 'win32-x64']
  .map(target => `@tracedecay/t3-companion-${target}`)), versions: new Set(['42.0.0', '43.0.0', '44.0.0']) };
const replacesOldCounter = ({ name, tag, tagged, version }) => tag === 'latest' && tagged === oldCounter.tagged
  && oldCounter.names.has(name) && /^1\.\d+\.\d+$/.test(version);

function refuseSuperseded(item, semver) {
  if (item.tagged && semver.gt(item.tagged, item.version) && !replacesOldCounter(item))
    throw new Error(`${item.name}@${item.tag} is already ${item.tagged}. `
      + `Publishing ${item.version} would move it back.`);
}

function verifyTag(document, { name, tag }, semver, candidate) {
  const counted = version => oldCounter.names.has(name) && oldCounter.versions.has(version);
  const highest = Object.keys(document.versions)
    .filter(version => semver.valid(version) && distTag(version) === tag && !counted(version))
    .sort(semver.rcompare)[0];
  // A pending upload can repair a rolled-back tag only if it beats every release on the channel.
  if (candidate && (!highest || semver.gt(candidate, highest))) return;
  const tagged = document['dist-tags'][tag];
  if (highest && (!semver.valid(tagged) || counted(tagged) || semver.lt(tagged, highest)))
    throw new Error(`${name}@${tag} is ${tagged ?? 'missing'}, but npm has ${highest}. `
      + `An npm owner can repair it with: npm dist-tag add ${name}@${highest} ${tag}`);
}

async function publishPackages(command, files, cli = process.env.NPM_CLI) {
  if (!cli) throw new Error('Set NPM_CLI to the reviewed npm-cli.js.');
  const semver = createRequire(resolve(cli))('semver');
  const registry = (await run(process.execPath, [cli, 'config', 'get', 'registry'])).stdout.trim();
  const items = await Promise.all(files.map(file => describe(resolve(file))));
  const inspect = async item => {
    const document = await registryDocument(registry, item.name);
    Object.assign(item, stateIn(document, item));
    if (item.state === 'absent') {
      refuseSuperseded(item, semver);
      verifyTag(document, item, semver, item.version);
    }
  };
  // Decide about every package before changing any of them.
  for (const item of items) await inspect(item);
  const unnamed = items.filter(item => item.state === 'new-name');
  if (unnamed.length)
    throw new Error(`npm has no package named ${unnamed.map(item => item.name).join(', ')}. An npm owner must create each name `
      + 'before checking. Connect its GitHub OIDC trusted publisher in the two days before first publication. Keep the workflow tokenless. See docs/RELEASE-AUTOMATION.md.');
  if (command === 'check') return items;
  // Independent packages can still publish after a failure. A rerun then has less to do.
  const failures = [];
  const settle = work => work.catch(error => { failures.push(error); return false; });
  const publishItem = async item => {
    if (item.state === 'published') return;
    const needed = items.filter(({ name }) => item.needs.has(name));
    await Promise.all(needed.filter(({ state }) => state !== 'published').map(async one => {
      if (one.state !== 'published-now') throw new Error(`${item.id} was not published because ${one.id} is missing.`);
      await waitUntilPublished(registry, one);
    }));
    // Another release can finish while this one waits for the registry, so ask again right before publishing.
    await inspect(item);
    if (item.state === 'published') return;
    await upload(cli, registry, item);
    item.state = 'published-now';
  };
  for (const item of items) {
    if (item === items[0] && process.env.NPM_WAIT_FOR_FIRST_PACKAGE === '1') {
      // The first companion package binds this version to one run, even when npm hides an accepted upload.
      await publishItem(item);
      await waitUntilPublished(registry, item);
    } else {
      await settle(publishItem(item));
    }
  }
  // Reading before an upload leaves a race. Check once npm shows the bytes, including on reruns.
  await Promise.all(items.filter(({ state }) => state === 'published' || state === 'published-now').map(item => settle((async () => {
    verifyTag(await waitUntilPublished(registry, item), item, semver);
  })())));
  if (failures.length) throw new Error([...new Set(failures.map(({ message }) => message))].join('\n'));
  return items;
}

if (import.meta.main) {
  const [command, ...files] = process.argv.slice(2);
  if (!['check', 'publish'].includes(command) || !files.length)
    throw new Error('Usage: publish-npm-packages.mjs <check|publish> <tarball>...');
  try {
    const lines = (await publishPackages(command, files)).map(({ id, tag, state }) => `${id} (${tag}): ${state}`);
    console.log(lines.join('\n'));
    if (process.env.GITHUB_STEP_SUMMARY)
      await appendFile(process.env.GITHUB_STEP_SUMMARY, lines.map(line => `- ${line}\n`).join(''));
  } catch (error) {
    console.error(`${process.env.GITHUB_ACTIONS ? '::error title=npm publication::' : ''}${error.message}`);
    process.exitCode = 1;
  }
}
