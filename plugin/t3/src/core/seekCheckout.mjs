import { lstat, opendir, readFile, realpath, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { drain } from './codeEngines.mjs';
import { digest } from './workerSources.mjs';

// Taken unchanged from `memberCheckouts.mjs` on t3/multi-repo-projects (47c1ac35b9),
// where the land of a repository follows the same rule. Keep one copy when they merge.
async function folderId(folder) {
  const { ino, birthtimeNs } = await lstat(folder, { bigint: true });
  return digest(JSON.stringify(['checkout', String(ino), String(birthtimeNs)]));
}

const openFolders = 16;
function holdsRepository(children) {
  const bare = { HEAD: false, objects: false, refs: false };
  for (const child of children) {
    if (child.name === '.git') return true;
    if (child.name in bare) bare[child.name] = child.name === 'HEAD' ? !child.isDirectory() : child.isDirectory();
  }
  return bare.HEAD && bare.objects && bare.refs;
}
/**
 * Read the folders of one level together. A folder that lists `.git`, or is a
 * bare repository, is not looked into. One that disappears or is closed to us is left out.
 */
async function readLevel(root, level, budget, signal) {
  const listings = new Array(level.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(openFolders, level.length) }, async () => {
    while (next < level.length && budget.entries > 0) {
      const index = next++, directory = level[index], children = [];
      try {
        for await (const child of await opendir(join(root, directory))) {
          signal.throwIfAborted();
          if (budget.entries-- <= 0) break;
          children.push(child);
        }
        // Half a listing could miss `.git` and show another checkout's files as loose ones.
        if (directory && budget.entries <= 0) return;
        listings[index] = { directory, children, repository: !!directory && holdsRepository(children) };
      } catch (error) {
        signal.throwIfAborted();
        if (!directory || (error.code !== 'ENOENT' && error.code !== 'EACCES')) throw error;
      }
    }
  }));
  return listings.filter(Boolean);
}
const below = (directory, name) => directory ? directory + '/' + name : name;

const maxPointerBytes = 8192, maxSoughtEntries = 200_000;
/** The mark of whatever a folder's `.git` leads to, without asking Git about it. */
async function pointedId(folder) {
  const pointer = join(folder, '.git'), info = await stat(pointer);
  if (info.isDirectory()) return folderId(await realpath(pointer));
  if (!info.isFile() || info.size > maxPointerBytes) return null;
  const [, target] = /^gitdir: (.+?)\s*$/.exec(await readFile(pointer, 'utf8')) ?? [];
  return target ? folderId(await realpath(resolve(folder, target))) : null;
}
async function seek(root, id, signal) {
  const budget = { entries: maxSoughtEntries };
  let level = [''], unsure = false;
  while (level.length) {
    const listings = await readLevel(root, level, budget, signal), next = [];
    unsure ||= listings.length < level.length || budget.entries <= 0;
    for (const { directory, children } of listings) {
      if (children.some(child => child.name === '.git')) {
        const found = await pointedId(join(root, directory)).catch(error => {
          unsure ||= error.code !== 'ENOENT' && error.code !== 'ENOTDIR';
        });
        if (found === id) return 'here';
      }
      for (const child of children) if (child.isDirectory() && child.name !== '.git' && child.name !== 'node_modules') next.push(below(directory, child.name));
    }
    level = next;
  }
  return unsure ? 'unsure' : 'gone';
}
/**
 * Whether the repository with this mark still stands anywhere in the project's
 * folder, open or closed. A copy takes over the land of its original only when
 * that is certainly gone. A folder that cannot be read leaves it unsure.
 */
export const seekCheckout = (project, id) => drain(signal => seek(project, id, signal));
