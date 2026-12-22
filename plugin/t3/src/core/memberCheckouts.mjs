import { lstat, opendir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import * as Effect from 'effect/Effect';
import { git } from './git.mjs';
import { queryCheckout } from './standaloneIdentity.ts';
import { drain } from './codeEngines.mjs';
import { digest, logicalPath, readHead } from './workerSources.mjs';

// A project's folder can hold other checkouts: repositories, and submodules of
// the checkout at its root. Each is read as its own checkout. A `.git` entry can
// name any repository on disk, so it admits nothing by itself. T3 applies the
// same rule: the repository sits inside the folder, or names the folder back.

/** As many repositories as T3 tracks in one project. */
export const maxMembers = 128;
/** The most files a folder without Git is surveyed for. Files nearest the top come first. */
export const maxFolderFiles = 20_000;
const maxFolderEntries = 4 * maxFolderFiles;
/** How far below a checkout ignored repositories are looked for, as in T3. Git reports the others itself. */
const scanDepth = 2;

const visible = name => !name.startsWith('.') && name !== 'node_modules';
const readable = path => logicalPath(path) && !path.includes('\uFFFD');
const attempt = work => Effect.tryPromise({ try: work, catch: error => error });
const entryAt = path => attempt(() => lstat(path)).pipe(Effect.catch(error =>
  error.code === 'ENOENT' || error.code === 'ENOTDIR' ? Effect.succeed(null) : Effect.fail(error)));

/**
 * The key a checkout's land and map are saved under: where it stands in its
 * project. The project's own folder is ''. A checkout inside it is known by its
 * path from that folder, so moving the project keeps every key, and a nested
 * repository keeps its key when it becomes a submodule. A checkout elsewhere is
 * known by its full path, whatever happens to the project's folder. Both roots
 * must be canonical.
 */
export function memberKey(project, root) {
  const path = relative(project, root);
  if (!path) return '';
  const outside = path === '..' || path.startsWith('..' + sep) || isAbsolute(path);
  return digest(JSON.stringify(outside ? ['outside', root] : ['inside', path.split(sep).join('/')]));
}

/**
 * What is saved beside the key, to notice another repository at the same place.
 * `id` is the physical Git folder. It outlives a move on the same disk. `commit`
 * recognises a copy on another disk or a new clone, which hold it too.
 */
export const checkoutMark = Effect.fn('TraceDecay.checkoutMark')(function* ({ root, commonDirectory }) {
  // The device number is left out. It can change when a drive is mounted again.
  const { ino, birthtimeNs } = yield* attempt(() => lstat(commonDirectory, { bigint: true }));
  return { id: digest(JSON.stringify(['checkout', String(ino), String(birthtimeNs)])), commit: (yield* readHead(root)) ?? null };
});

/** Whether a repository holds a commit. Only a clear answer counts: a slow or failed read is an error. */
export const holdsCommit = (root, commit) => git(root, ['rev-parse', '--quiet', '--verify', '--end-of-options', commit + '^{commit}']).pipe(
  Effect.as(true), Effect.catchIf(error => error.code === 1, () => Effect.succeed(false)));

/** The checkout at `path` below a canonical `root`, or the reason it stays closed. */
export const proveMember = Effect.fn('TraceDecay.proveMember')(function* (root, path) {
  const folder = join(root, path);
  const stat = yield* entryAt(folder);
  if (!stat) return { closed: 'missing' };
  if (stat.isSymbolicLink() || (yield* attempt(() => realpath(folder))) !== folder) return { closed: 'outside' };
  const pointer = stat.isDirectory() && (yield* entryAt(join(folder, '.git')));
  if (!pointer) return { closed: 'not-initialised' };
  if (pointer.isSymbolicLink()) return { closed: 'unproven' };
  const checkout = yield* queryCheckout(folder);
  if (checkout.root !== folder) return { closed: 'unproven' };
  if (pointer.isDirectory())
    return checkout.commonDirectory === join(folder, '.git') ? { checkout } : { closed: 'unproven' };
  const own = (yield* git(folder, ['rev-parse', '--path-format=absolute', '--absolute-git-dir'])).trim();
  if ((yield* attempt(() => realpath(own))) !== checkout.commonDirectory) return { closed: 'worktree' };
  // A submodule's repository names its folder in core.worktree.
  const named = (yield* git(own, ['--git-dir', own, 'rev-parse', '--show-toplevel'])).trim();
  return (yield* attempt(() => realpath(named))) === folder ? { checkout } : { closed: 'unproven' };
}, Effect.catch(error => error.code === 'ETIMEDOUT' ? Effect.fail(error) : Effect.succeed({ closed: 'unreadable' })));

/** Submodule paths come from the index, so they are known even when nothing is checked out. */
export const submodulePaths = root => git(root, ['ls-files', '--stage', '-z']).pipe(Effect.map(listed =>
  new Set(listed.split('\0').flatMap(row => row.startsWith('160000 ') ? [row.slice(row.indexOf('\t') + 1)] : []))));

/** Follow submodules of submodules. Every step must be recorded by the checkout before it. */
export const submoduleCheckout = Effect.fn('TraceDecay.submoduleCheckout')(function* (root, steps) {
  let checkout = null;
  for (const path of steps) {
    if (!(yield* submodulePaths(root)).has(path)) return null;
    ({ checkout = null } = yield* proveMember(root, path));
    if (!checkout) return null;
    root = checkout.root;
  }
  return checkout;
});

const openFolders = 16;
/**
 * Read the folders of one level together. A folder that lists `.git` is another
 * checkout, and is not looked into. One that disappears or is closed to us is left out.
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
        listings[index] = { directory, children, repository: !!directory && children.some(child => child.name === '.git') };
      } catch (error) {
        signal.throwIfAborted();
        if (!directory || (error.code !== 'ENOENT' && error.code !== 'EACCES')) throw error;
      }
    }
  }));
  return listings.filter(Boolean);
}
const below = (directory, name) => directory ? directory + '/' + name : name;

/** Folders below `root` that hold a repository of their own, whether or not Git ignores them. */
async function scanRepositories(root, signal) {
  const found = [], budget = { entries: maxFolderFiles };
  let level = [''];
  for (let depth = 0; depth <= scanDepth && level.length; depth++) {
    const next = [];
    for (const { directory, children, repository } of await readLevel(root, level, budget, signal)) {
      if (repository) found.push(directory);
      // A hidden folder can be a repository. It is never looked through for others.
      else if (depth < scanDepth && (!directory || visible(directory.slice(directory.lastIndexOf('/') + 1))))
        for (const child of children) if (child.isDirectory() && child.name !== '.git' && child.name !== 'node_modules')
          next.push(below(directory, child.name));
    }
    level = next;
  }
  return { found, partial: budget.entries <= 0 };
}

const prove = Effect.fn('TraceDecay.proveMembers')(function* (root, candidates) {
  const paths = [...new Map(candidates)].filter(([path]) => readable(path)).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return yield* Effect.forEach(paths, ([path, kind], index) => index >= maxMembers
    ? Effect.succeed({ path, kind, closed: 'limit' })
    : Effect.map(proveMember(root, path), proof => ({ path, kind, ...proof })), { concurrency: 4 });
});

/** Every checkout directly inside a Git checkout. `nested` holds folders that Git itself reported as repositories. */
export const checkoutMembers = Effect.fn('TraceDecay.checkoutMembers')(function* (root, nested) {
  nested ??= (yield* git(root, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0')
    .filter(path => path.endsWith('/')).map(path => path.slice(0, -1));
  const modules = yield* submodulePaths(root);
  const { found, partial } = yield* drain(signal => scanRepositories(root, signal));
  const outer = [...modules, ...nested, ...found];
  const inside = path => outer.some(other => path !== other && path.startsWith(other + '/'));
  const rows = yield* prove(root, [...nested, ...found].filter(path => !inside(path)).map(path => [path, 'repository'])
    .concat([...modules].map(path => [path, 'submodule'])));
  // A linked worktree belongs to its own repository, which already lists it.
  return { rows: rows.filter(row => row.closed !== 'worktree'), partial: partial || rows.some(row => row.closed === 'limit') };
});

/**
 * Files of a folder without Git, breadth first, stopping at each checkout inside
 * it. Hidden names, `node_modules` and links are left out.
 */
async function walkFolder(root, signal) {
  const files = [], repositories = [], budget = { entries: maxFolderEntries };
  let level = [''];
  while (level.length) {
    const next = [];
    for (const { directory, children, repository } of await readLevel(root, level, budget, signal)) {
      if (repository) {
        repositories.push(directory);
        continue;
      }
      for (const child of children.sort((a, b) => a.name < b.name ? -1 : 1)) {
        const path = below(directory, child.name);
        if (!visible(child.name) || !readable(path)) continue;
        if (child.isDirectory()) next.push(path);
        else if (child.isFile()) {
          if (files.length === maxFolderFiles) return { files, repositories, limited: true };
          files.push(path);
        }
      }
    }
    level = next;
  }
  return { files, repositories, limited: budget.entries <= 0 };
}

export const folderCensus = Effect.fn('TraceDecay.folderCensus')(function* (root) {
  const { files, repositories, limited } = yield* drain(signal => walkFolder(root, signal));
  return { files, limited, rows: yield* prove(root, repositories.map(path => [path, 'repository'])) };
});
