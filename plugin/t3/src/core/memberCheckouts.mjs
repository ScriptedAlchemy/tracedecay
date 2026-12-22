import { realpathSync } from 'node:fs';
import { lstat, opendir, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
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

const leaves = path => path === '..' || path.startsWith('..' + sep) || isAbsolute(path);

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
  return digest(JSON.stringify(leaves(path) ? ['outside', root] : ['inside', path.split(sep).join('/')]));
}

/**
 * What is saved beside the key, to notice another repository at the same place.
 * `id` is the physical Git folder. It outlives a move on the same disk. `commit`
 * recognises a copy on another disk or a new clone, which hold it too. A linked
 * worktree stands beside its repository, so it is known by its own Git folder.
 */
export const checkoutMark = Effect.fn('TraceDecay.checkoutMark')(function* ({ root, commonDirectory }) {
  // The device number is left out. It can change when a drive is mounted again.
  const linked = (yield* entryAt(join(root, '.git')))?.isFile();
  const folder = linked ? (yield* git(root, ['rev-parse', '--path-format=absolute', '--absolute-git-dir'])).trim() : commonDirectory;
  return { id: yield* attempt(() => folderId(folder)), commit: (yield* readHead(root)) ?? null };
});
async function folderId(folder) {
  const { ino, birthtimeNs } = await lstat(folder, { bigint: true });
  return digest(JSON.stringify(['checkout', String(ino), String(birthtimeNs)]));
}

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

/** Whether a repository holds a commit. Only a clear answer counts: a slow or failed read is an error. */
export const holdsCommit = (root, commit) => git(root, ['rev-parse', '--quiet', '--verify', '--end-of-options', commit + '^{commit}']).pipe(
  Effect.as(true), Effect.catchIf(error => error.code === 1, () => Effect.succeed(false)));

/** The folder as the disk spells it, without links. One that cannot be resolved keeps its name. */
const physical = path => {
  try { return realpathSync.native(path); } catch { return path; }
};
const projectFileBytes = 1 << 20;
/** T3 allows comments and trailing commas in this file. */
const lenientJson = text => JSON.parse(text.replace(/^\uFEFF/, '')
  .replace(/("(?:[^"\\]|\\.)*")|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (match, string) => string ? match : ' ')
  .replace(/("(?:[^"\\]|\\.)*")|,(\s*[}\]])/g, (match, string, close) => string ? match : close));

/**
 * Which checkouts the project's own `t3.json` leaves out. T3 applies
 * `ignoreRepositories` to the repositories it finds itself, but not to
 * submodules, so the worker applies it to everything it finds. `base` is the
 * folder that stands for the project's: a linked worktree, or the folder itself.
 * As in T3, a file that is missing or does not parse leaves nothing out. A disk
 * can know one folder by several spellings, so the folders themselves are compared.
 */
export const withheldCheckouts = Effect.fn('TraceDecay.withheldCheckouts')(function* (project, base) {
  const file = join(project, 't3.json');
  // Follow a link, as T3 does. Opening a pipe would wait forever.
  const found = yield* attempt(() => stat(file)).pipe(Effect.catch(error => error.code === 'ENOENT' ? Effect.succeed(null) : Effect.fail(error)));
  if (!found?.isFile()) return () => false;
  if (found.size > projectFileBytes) return yield* Effect.fail(new Error('t3.json is too large to read'));
  base ??= yield* attempt(() => realpath(project));
  const text = yield* attempt(() => readFile(file, 'utf8'));
  const listed = yield* Effect.try(() => lenientJson(text)?.ignoreRepositories).pipe(Effect.orElseSucceed(() => undefined));
  const named = (Array.isArray(listed) ? listed : []).filter(entry => typeof entry === 'string');
  if (!named.length) return () => false;
  const home = physical(project);
  const ignored = new Set(named.flatMap(entry => {
    const place = (from, folder) => {
      const path = relative(from, folder);
      if (!leaves(path)) return join(base, path);
      // An ancestor leaves out the whole project.
      return leaves(relative(folder, from)) ? folder : base;
    };
    const written = place(resolve(project), resolve(project, entry));
    return [written, physical(written), place(home, physical(resolve(project, entry)))];
  }));
  const inside = path => [...ignored].some(entry => path === entry || path.startsWith(entry + sep));
  return path => inside(path) || inside(physical(path));
});

async function holdsBare(folder) {
  const [head, objects, refs] = await Promise.all(['HEAD', 'objects', 'refs'].map(name => lstat(join(folder, name)).catch(error => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  })));
  return !!(head && !head.isDirectory() && objects?.isDirectory() && refs?.isDirectory());
}
export const isBare = folder => attempt(() => holdsBare(folder));

/** The checkout at `path` below a canonical `root`, or the reason it stays closed. */
export const proveMember = Effect.fn('TraceDecay.proveMember')(function* (root, path) {
  const folder = join(root, path);
  const entry = yield* entryAt(folder);
  if (!entry) return { closed: 'missing' };
  if (entry.isSymbolicLink() || (yield* attempt(() => realpath(folder))) !== folder) return { closed: 'outside' };
  const pointer = entry.isDirectory() && (yield* entryAt(join(folder, '.git')));
  if (!pointer) return { closed: entry.isDirectory() && (yield* isBare(folder)) ? 'bare' : 'not-initialised' };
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

const readIndex = root => git(root, ['ls-files', '--stage', '-z']).pipe(Effect.map(listed => {
  const modules = new Set(), tracked = [];
  for (const row of listed.split('\0')) if (row) {
    const path = row.slice(row.indexOf('\t') + 1);
    if (row.startsWith('160000 ')) modules.add(path);
    else tracked.push(path);
  }
  return { modules, tracked };
}));
/** Submodule paths come from the index, so they are known even when nothing is checked out. */
export const submodulePaths = root => Effect.map(readIndex(root), index => index.modules);

/** Follow submodules of submodules. Every step must be recorded by the checkout before it. */
export const submoduleCheckout = Effect.fn('TraceDecay.submoduleCheckout')(function* (root, steps, withheld) {
  let checkout = null;
  for (const path of steps) {
    if (withheld(join(root, path)) || !(yield* submodulePaths(root)).has(path)) return null;
    ({ checkout = null } = yield* proveMember(root, path));
    if (!checkout) return null;
    root = checkout.root;
  }
  return checkout;
});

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

/**
 * Folders that Git looks through although they hold a repository of their own.
 * It does so once it tracks a file inside, however deep the folder stands. Git
 * examines every one of these files itself, so one more look per folder is little.
 * A bare repository that is tracked belongs to this checkout, unless it is ignored.
 */
async function trackedRepositories(root, paths, withheld, signal) {
  const folders = new Set();
  for (const path of paths)
    for (let end = path.lastIndexOf('/'); end > 0; end = path.lastIndexOf('/', end - 1)) {
      const folder = path.slice(0, end);
      if (folders.has(folder)) break;
      folders.add(folder);
    }
  const found = [], waiting = folders.values();
  await Promise.all(Array.from({ length: openFolders }, async () => {
    for (const folder of waiting) {
      signal.throwIfAborted();
      if (await lstat(join(root, folder, '.git')).then(() => true, error => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'EACCES') return false;
        throw error;
      }) || (withheld(join(root, folder)) && await holdsBare(join(root, folder)))) found.push(folder);
    }
  }));
  return found;
}

const prove = Effect.fn('TraceDecay.proveMembers')(function* (root, candidates, withheld) {
  const paths = [...new Map(candidates)].filter(([path]) => readable(path)).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  // One that is left out says nothing but its name, and is not opened to find out.
  return yield* Effect.forEach(paths, ([path, kind], index) => withheld(join(root, path)) ? Effect.succeed({ path, kind, closed: 'not-listed' })
    : index >= maxMembers ? Effect.succeed({ path, kind, closed: 'limit' })
    : Effect.map(proveMember(root, path), proof => ({ path, kind, ...proof })), { concurrency: 4 });
});

/** Every checkout directly inside a Git checkout. `untracked` is what Git lists as such. */
export const checkoutMembers = Effect.fn('TraceDecay.checkoutMembers')(function* (root, withheld, untracked) {
  untracked = [...untracked ?? (yield* git(root, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0')];
  const nested = [];
  for (const path of untracked) {
    // Git ends the name of a repository it does not track with a separator. It lists the files of a bare one.
    if (path.endsWith('/')) nested.push(path.slice(0, -1));
    else if (path.endsWith('/HEAD') && (yield* isBare(join(root, path.slice(0, -5))))) nested.push(path.slice(0, -5));
  }
  const { modules, tracked } = yield* readIndex(root);
  const { found, partial } = yield* drain(signal => scanRepositories(root, signal));
  found.push(...yield* drain(signal => trackedRepositories(root, [...tracked, ...untracked.filter(path => !path.endsWith('/'))], withheld, signal)));
  const outer = [...modules, ...nested, ...found];
  const inside = path => outer.some(other => path !== other && path.startsWith(other + '/'));
  const rows = yield* prove(root, [...nested, ...found].filter(path => !inside(path)).map(path => [path, 'repository'])
    .concat([...modules].map(path => [path, 'submodule'])), withheld);
  // Files this checkout tracks inside a folder that turns out to be no usable repository are still its own.
  const own = ({ path, closed }) => closed && closed !== 'not-listed' && tracked.some(file => file.startsWith(path + '/'));
  // A linked worktree belongs to its own repository, which already lists it.
  return { rows: rows.filter(row => row.closed !== 'worktree' && !own(row)), partial: partial || rows.some(row => row.closed === 'limit') };
});

/** Forget every path below a member. A folder can be tracked first and become a repository later. */
export function dropMemberFiles(paths, members) {
  if (members.size) for (const path of paths) if (!members.has(path) && insideMember(path, members)) paths.delete(path);
}
/** Whether a path is a member's folder or stands in one. */
export function insideMember(path, members) {
  for (let end = path.length; end > 0; end = path.lastIndexOf('/', end - 1)) if (members.has(path.slice(0, end))) return true;
  return false;
}

/** Whether Git tracks a file below a folder. What the outer checkout tracks is its own, whatever the folder looks like. */
export const tracksInside = (root, directory) => git(root, ['--literal-pathspecs', 'ls-files', '--cached', '-z', '--', directory + '/'])
  .pipe(Effect.map(listed => listed.length > 0));

/** The files of a small sample that do not stand inside another checkout or a bare repository. */
export const ownSample = Effect.fn('TraceDecay.ownSample')(function* (root, files, withheld) {
  const taken = new Map([['.', false]]);
  const another = Effect.fn('TraceDecay.anotherRepository')(function* (directory) {
    const folder = join(root, directory);
    if (!(yield* entryAt(join(folder, '.git'))) && !(yield* isBare(folder))) return false;
    return withheld(folder) || !!(yield* proveMember(root, directory)).checkout || !(yield* tracksInside(root, directory));
  });
  const inside = Effect.fn('TraceDecay.insideMember')(function* (directory) {
    if (!taken.has(directory)) taken.set(directory, (yield* inside(posix.dirname(directory))) || (yield* another(directory)));
    return taken.get(directory);
  });
  return yield* Effect.filter(files, file => Effect.map(inside(posix.dirname(file.path)), taken => !taken));
});

/**
 * Files of a folder without Git, breadth first, stopping at each checkout inside
 * it. Hidden names, `node_modules` and links are left out.
 */
async function walkFolder(root, limits, signal) {
  const files = [], repositories = [], budget = { entries: limits.entries };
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
          if (files.length === limits.files) return { files, repositories, limited: true };
          files.push(path);
        }
      }
    }
    level = next;
  }
  return { files, repositories, limited: budget.entries <= 0 };
}

export const folderCensus = Effect.fn('TraceDecay.folderCensus')(function* (root, withheld, limits = { files: maxFolderFiles, entries: maxFolderEntries }) {
  const { files, repositories, limited } = yield* drain(signal => walkFolder(root, limits, signal));
  return { files, limited, rows: yield* prove(root, repositories.map(path => [path, 'repository']), withheld) };
});
