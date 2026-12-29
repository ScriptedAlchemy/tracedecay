import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, readlink, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const git = promisify(execFile);
const plugin = import.meta.dirname;

export async function prepareContracts() {
  const workflow = await readFile(join(plugin, '../../.github/workflows/td-remote-t3-bazel.yml'), 'utf8');
  const pin = /^  T3_PIN_SHA: ([a-f0-9]{40})$/m.exec(workflow)?.[1];
  if (!pin) throw new Error('The T3 contract source revision is missing.');
  const cache = join(plugin, 'cache', 't3-contracts');
  const directory = join(cache, pin);
  const manifest = join(directory, 'package.json');
  if (!await exists(manifest)) {
    await mkdir(cache, { recursive: true });
    const temp = await mkdtemp(join(cache, 'fetch-'));
    try {
      const repository = await localCheckout(pin) ?? join(temp, 'repository');
      const run = (...args) => git('git', args, { cwd: repository, timeout: 90_000 });
      if (!await exists(repository)) {
        await mkdir(repository);
        await run('init', '-q');
        await run('remote', 'add', 'origin', 'https://github.com/ScriptedAlchemy/t3code.git');
        // Without file contents this is small. Reading a file below then downloads only that file.
        await run('fetch', '-q', '--depth=1', '--filter=blob:none', 'origin', pin);
      }
      const source = join(temp, 'source');
      const read = async path => (await run('show', `${pin}:${path}`)).stdout;
      const pkg = JSON.parse(await read('packages/contracts/package.json'));
      const entry = pkg.exports?.['./projectCode'];
      if (pkg.name !== '@t3tools/contracts' || entry !== './src/projectCode.ts')
        throw new Error('The pinned T3 SDK must export @t3tools/contracts/projectCode.');
      await mkdir(join(source, 'src'), { recursive: true });
      await Promise.all([
        writeFile(join(source, 'package.json'), JSON.stringify({
          name: pkg.name, version: pkg.version, type: 'module', exports: { './projectCode': entry },
        })),
        writeFile(join(source, 'LICENSE'), await read('LICENSE')),
        writeFile(join(source, 'src/projectCode.ts'), await read('packages/contracts/src/projectCode.ts')),
        writeFile(join(source, 'src/baseSchemas.ts'), await read('packages/contracts/src/baseSchemas.ts')),
      ]);
      await rename(source, directory).catch(async error => {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(error.code) || !await exists(manifest)) throw error;
      });
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }

  const link = join(plugin, 'node_modules', '@t3tools', 'contracts');
  await mkdir(dirname(link), { recursive: true });
  await updatePackageLink(link, async replace => {
    const target = await readlink(link).catch(error => {
      if (error.code !== 'ENOENT' && error.code !== 'EINVAL') throw error;
    });
    // The companion build links the full SDK there. Only replace our own source link.
    if (target) {
      const current = resolve(dirname(link), target);
      if ((dirname(current) === cache && current !== directory) || !await exists(current)) {
        await replace(directory);
      }
    } else if (!await exists(link)) {
      await symlink(directory, link, process.platform === 'win32' ? 'junction' : 'dir').catch(error => {
        if (error.code !== 'EEXIST') throw error;
      });
    }
  });
  return { directory, entry: join(directory, 'src/projectCode.ts'), package: JSON.parse(await readFile(manifest, 'utf8')) };
}

async function replacePackageLink(target, link) {
  const staging = await mkdtemp(join(dirname(link), '.link-'));
  try {
    const replacement = join(staging, 'replacement');
    await symlink(target, replacement, process.platform === 'win32' ? 'junction' : 'dir');
    if (process.platform === 'win32') await rm(link);
    await rename(replacement, link);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function updatePackageLink(link, update) {
  const replace = target => replacePackageLink(target, link);
  if (process.platform !== 'win32') return update(replace);
  // Windows cannot rename a junction over an existing one. Serialize the target check
  // and swap with a named pipe, which the OS releases if the process exits.
  const parent = await realpath(dirname(link));
  const name = createHash('sha256').update(join(parent, basename(link)).toLowerCase()).digest('hex');
  const pipe = `\\\\.\\pipe\\tracedecay-package-link-${name}`;
  for (;;) {
    const lock = createServer(socket => socket.destroy());
    try {
      await once(lock.listen(pipe), 'listening');
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
      await delay(10);
      continue;
    }
    try {
      return await update(replace);
    } finally {
      await new Promise((done, fail) => lock.close(error => error ? fail(error) : done()));
    }
  }
}

/** A T3 checkout that already has the pinned commit saves the download. */
async function localCheckout(pin) {
  const root = process.env.T3_ROOT;
  if (!root) return;
  return git('git', ['cat-file', '-e', pin + '^{commit}'], { cwd: root }).then(() => root, () => undefined);
}

async function exists(path) {
  return lstat(path).then(() => true, error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
}

if (import.meta.main) await prepareContracts();
