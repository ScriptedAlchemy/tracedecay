import type { Dirent } from 'node:fs';
import { opendir, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { physicalPath } from './checkoutRoot.ts';
import * as Effect from 'effect/Effect';
import { drain } from './codeEngines.ts';
import { folderMark } from './repositoryMark.ts';

// Keep a fixed number of readers even when a directory contains thousands
// of subfolders. A failed reader interrupts and drains all its siblings.
const openFolders = 16;
export const readFolders = (count: number, work: (signal: AbortSignal) => Promise<void>) => Effect.forEach(
  Array.from({ length: Math.min(openFolders, count) }), () => drain(work),
  { concurrency: openFolders, discard: true },
);

function holdsRepository(children: readonly Dirent[]) {
  const bare = { HEAD: false, objects: false, refs: false };
  for (const child of children) {
    if (child.name === '.git') return true;
    if (child.name in bare) bare[child.name as keyof typeof bare] = child.name === 'HEAD' ? !child.isDirectory() : child.isDirectory();
  }
  return bare.HEAD && bare.objects && bare.refs;
}
/** A folder that was read. `repository` says that it is one and that nobody looks into it. */
type FolderListing = { readonly directory: string; readonly children: Dirent[]; readonly repository: boolean };
/** How many entries may still be read. */
type Budget = { entries: number };
/**
 * Read the folders of one level together. A folder that lists `.git`, or is a
 * bare repository, is not looked into. One that disappears or is closed to us is left out.
 */
export const readLevel = Effect.fn('TraceDecay.readLevel')(function* (root: string, level: readonly string[], budget: Budget) {
  const listings = new Array<FolderListing | undefined>(level.length);
  let next = 0;
  yield* readFolders(level.length, async signal => {
    while (next < level.length && budget.entries > 0) {
      signal.throwIfAborted();
      const index = next++, directory = level[index]!, children: Dirent[] = []; // `next` was below the length.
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
        const { code } = error as NodeJS.ErrnoException;
        if (!directory || (code !== 'ENOENT' && code !== 'EACCES')) throw error;
      }
    }
  });
  return listings.filter(listing => listing !== undefined);
});
export const below = (directory: string, name: string) => directory ? directory + '/' + name : name;

const maxPointerBytes = 8192, maxSoughtEntries = 200_000;
/** The mark of whatever a folder's `.git` leads to, without asking Git about it. */
const pointedId = Effect.fn('TraceDecay.pointedId')(function* (folder: string) {
  const pointer = join(folder, '.git'), info = yield* drain(() => stat(pointer));
  if (info.isDirectory()) return yield* folderMark(yield* drain(() => physicalPath(pointer)));
  if (!info.isFile() || info.size > maxPointerBytes) return null;
  const [, target] = /^gitdir: ([^]+?)[\r\n]*$/.exec(yield* drain(signal => readFile(pointer, { encoding: 'utf8', signal }))) ?? [];
  return target ? yield* folderMark(yield* drain(() => physicalPath(resolve(folder, target)))) : null;
});
/**
 * Whether the repository with this mark still stands anywhere in the project's
 * folder, open or closed. A copy takes over the land of its original only when
 * that is certainly gone. A folder that cannot be read leaves it unsure.
 */
export const seekCheckout = Effect.fn('TraceDecay.seekCheckout')(function* (root: string, id: string) {
  const budget: Budget = { entries: maxSoughtEntries };
  let level = [''], unsure = false;
  while (level.length) {
    const listings = yield* readLevel(root, level, budget), next: string[] = [];
    unsure ||= listings.length < level.length || budget.entries <= 0;
    for (const { directory, children } of listings) {
      if (children.some(child => child.name === '.git')) {
        const found = yield* pointedId(join(root, directory)).pipe(Effect.catch(error => {
          unsure ||= error.code !== 'ENOENT' && error.code !== 'ENOTDIR';
          return Effect.succeed(null);
        }));
        if (found === id) return 'here' as const;
      }
      for (const child of children) if (child.isDirectory() && child.name !== '.git' && child.name !== 'node_modules') next.push(below(directory, child.name));
    }
    level = next;
  }
  return unsure ? 'unsure' as const : 'gone' as const;
});
