import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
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
      const run = (...args: string[]) => git('git', args, { cwd: repository, timeout: 90_000 });
      if (!await exists(repository)) {
        await mkdir(repository);
        await run('init', '-q');
        await run('remote', 'add', 'origin', 'https://github.com/ScriptedAlchemy/t3code.git');
        // Without file contents this is small. Reading a file below then downloads only that file.
        await run('fetch', '-q', '--depth=1', '--filter=blob:none', 'origin', pin);
      }
      const source = join(temp, 'source');
      const read = async (path: string) => (await run('show', `${pin}:${path}`)).stdout;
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
      await rename(source, directory).catch(async (error: NodeJS.ErrnoException) => {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(error.code ?? '') || !await exists(manifest)) throw error;
      });
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }

  const link = join(plugin, 'node_modules', '@t3tools', 'contracts');
  await mkdir(dirname(link), { recursive: true });
  const target = await readlink(link).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT' && error.code !== 'EINVAL') throw error;
  });
  // The companion build links the full SDK there. Only replace our own source link.
  if (target) {
    const current = resolve(dirname(link), target);
    if ((dirname(current) === cache && current !== directory) || !await exists(current)) {
      await replacePackageLink(directory, link);
    }
  } else if (!await exists(link)) {
    await symlink(directory, link, process.platform === 'win32' ? 'junction' : 'dir').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
  }
  return { directory, entry: join(directory, 'src/projectCode.ts'), package: JSON.parse(await readFile(manifest, 'utf8')) };
}

export async function replacePackageLink(target: string, link: string): Promise<void> {
  if (process.platform === 'win32') return refreshJunction(target, link);
  const staging = await mkdtemp(join(dirname(link), '.link-'));
  try {
    const replacement = join(staging, 'replacement');
    await symlink(target, replacement, 'dir');
    await rename(replacement, link);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function refreshJunction(target: string, link: string) {
  // Windows cannot rename over a junction. Another refresh may fill the gap after removal.
  const expected = target.toLowerCase();
  const readTarget = async () => readlink(link).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  const pointsAtTarget = (current: string | void) => current !== undefined && resolve(dirname(link), current).toLowerCase() === expected;
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const current = await readTarget();
      if (pointsAtTarget(current)) return;
      if (current !== undefined) await rm(link, { force: true });
      await symlink(target, link, 'junction');
      return;
    } catch (error) {
      if (!['EEXIST', 'ENOENT', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      lastError = error;
    }
  }
  if (!pointsAtTarget(await readTarget())) throw lastError;
}

/** A T3 checkout that already has the pinned commit saves the download. */
async function localCheckout(pin: string) {
  const root = process.env.T3_ROOT;
  if (!root) return;
  return git('git', ['cat-file', '-e', pin + '^{commit}'], { cwd: root }).then(() => root, () => undefined);
}

async function exists(path: string) {
  return lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
}

if (import.meta.main) await prepareContracts();
