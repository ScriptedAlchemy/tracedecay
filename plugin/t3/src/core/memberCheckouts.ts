import { lstat, readFile, stat } from 'node:fs/promises';
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import * as Effect from 'effect/Effect';
import { physicalPath, physicalPathSync } from './checkoutRoot.ts';
import { git, gitLines, type ProcessError } from './git.ts';
import { drain } from './codeEngines.ts';
import { queryCheckout, type CheckoutIdentity } from './standaloneIdentity.ts';
import { folderMark, isLinked } from './repositoryMark.ts';
import { below, readFolders, readLevel } from './seekCheckout.ts';
import { HostFiles, hostExclusions } from './hostFiles.ts';
import { logicalPath } from './workerSources.ts';

// A project's folder can hold other checkouts: repositories, and submodules of
// the checkout at its root. Each is read as its own checkout. A `.git` entry can
// name any repository on disk, so it admits nothing by itself. T3 applies the
// same rule: the repository sits inside the folder, or names the folder back.

export type ClosedReason = 'missing' | 'outside' | 'not-initialised' | 'unproven' | 'worktree' | 'unreadable' | 'limit' | 'bare' | 'not-listed';
/** Whether the project leaves out the checkout at a canonical path. */
export type Withheld = (path: string) => boolean;
export type MemberProof = { readonly checkout?: CheckoutIdentity; readonly closed?: ClosedReason };
export type MemberRow = MemberProof & { readonly path: string; readonly kind: 'repository' | 'submodule' };
/** `repository` is the physical Git folder that a checkout shares with its worktrees. */
export type CheckoutMark = { readonly id: string; readonly repository: string; readonly linked?: true };
type Candidate = readonly [path: string, kind: MemberRow['kind']];
type Limits = { readonly files: number; readonly entries: number };

/** As many repositories as T3 tracks in one project. */
export const maxMembers = 128;
/** The most files a folder without Git is surveyed for. Files nearest the top come first. */
export const maxFolderFiles = 20_000;
const maxFolderEntries = 4 * maxFolderFiles;
/** How far below a checkout ignored repositories are looked for, as in T3. Git reports the others itself. */
const scanDepth = 2;

const visible = (name: string) => !name.startsWith('.') && name !== 'node_modules';
const readable = (path: string) => logicalPath(path) && !path.includes('\uFFFD');
const entryAt = (path: string) => drain(() => lstat(path)).pipe(Effect.catch(error =>
  error.code === 'ENOENT' || error.code === 'ENOTDIR' ? Effect.succeed(null) : Effect.fail(error)));

const gitPath = (cwd: string, args: readonly string[]) => git(cwd, args, { requireUtf8: true }).pipe(Effect.map(stdout => gitLines(stdout)[0] ?? ''));

const leaves = (path: string) => path === '..' || path.startsWith('..' + sep) || isAbsolute(path);

/**
 * What recognises a checkout: its physical Git folder. A linked worktree shares
 * the repository's, so it is known by its own and has land of its own beside it.
 */
export const checkoutMark = Effect.fn('TraceDecay.checkoutMark')(function* ({ root, commonDirectory }: Pick<CheckoutIdentity, 'root' | 'commonDirectory'>) {
  const repository = yield* folderMark(commonDirectory);
  if (!(yield* isLinked(root, commonDirectory))) return { id: repository, repository } satisfies CheckoutMark;
  const own = yield* gitPath(root, ['rev-parse', '--path-format=absolute', '--absolute-git-dir']);
  return { id: yield* folderMark(yield* drain(() => physicalPath(own))), repository, linked: true } satisfies CheckoutMark;
});

/** The folder as the disk spells it, without links. One that cannot be resolved keeps its name. */
const physical = (path: string) => {
  try { return physicalPathSync(path); } catch { return path; }
};
const projectFileBytes = 1 << 20;
/** T3 allows comments and trailing commas in this file. */
const lenientJson = (text: string): unknown => JSON.parse(text.replace(/^\uFEFF/, '')
  .replace(/("(?:[^"\\]|\\.)*")|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (match, string?: string) => string ? match : ' ')
  .replace(/("(?:[^"\\]|\\.)*")|,(\s*[}\]])/g, (match, string: string | undefined, close: string) => string ? match : close));

/**
 * Which checkouts the project's own `t3.json` leaves out in standalone.
 * `base` is the project's folder or the linked worktree standing in for it.
 * As in T3, a file that is missing or does not parse leaves nothing out. A disk
 * can know one folder by several spellings, so the folders themselves are compared.
 */
export const withheldCheckouts = Effect.fn('TraceDecay.withheldCheckouts')(function* (project: string, base?: string) {
  const file = join(project, 't3.json');
  // Follow a link, as T3 does. Opening a pipe would wait forever.
  const found = yield* drain(() => stat(file)).pipe(Effect.catch(error => error.code === 'ENOENT' ? Effect.succeed(null) : Effect.fail(error)));
  const nothing: Withheld = () => false;
  if (!found?.isFile()) return nothing;
  if (found.size > projectFileBytes) return yield* Effect.fail(new Error('t3.json is too large to read'));
  const top = base ?? (yield* drain(() => physicalPath(project)));
  const text = yield* drain(signal => readFile(file, { encoding: 'utf8', signal }));
  const listed: unknown = yield* Effect.try(() => (lenientJson(text) as { readonly ignoreRepositories?: unknown } | null)?.ignoreRepositories).pipe(Effect.orElseSucceed(() => undefined));
  const named = (Array.isArray(listed) ? listed : []).filter((entry): entry is string => typeof entry === 'string');
  if (!named.length) return nothing;
  const home = physical(project);
  const ignored = new Set(named.flatMap(entry => {
    const place = (from: string, folder: string) => {
      const path = relative(from, folder);
      if (!leaves(path)) return join(top, path);
      // An ancestor leaves out the whole project.
      return leaves(relative(folder, from)) ? folder : top;
    };
    const written = place(resolve(project), resolve(project, entry));
    return [written, physical(written), place(home, physical(resolve(project, entry)))];
  }));
  const inside: Withheld = path => [...ignored].some(entry => path === entry || path.startsWith(entry + sep));
  const withheld: Withheld = path => inside(path) || inside(physical(path));
  return withheld;
});

/** The local predicate only exists in standalone reads. */
export const localExclusions = (project: string, base?: string) => Effect.flatMap(HostFiles, host =>
  host ? Effect.succeed(undefined) : withheldCheckouts(project, base));

const excludedCandidates = Effect.fn('TraceDecay.excludedCandidates')(function* (root: string, paths: readonly string[], withheld: Withheld | undefined) {
  if (withheld) return new Set(paths.filter(path => withheld(join(root, path))));
  const host = yield* HostFiles;
  return yield* hostExclusions(host, root, paths);
});

/** Node's name for why a file could not be read. It rejects with an Error every time. */
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code ?? '';
async function holdsBare(folder: string) {
  try {
    return !(await lstat(join(folder, 'HEAD'))).isDirectory() &&
      (await lstat(join(folder, 'objects'))).isDirectory() && (await lstat(join(folder, 'refs'))).isDirectory();
  } catch (error) {
    if (codeOf(error) === 'ENOENT' || codeOf(error) === 'ENOTDIR') return false;
    throw error;
  }
}
export const isBare = (folder: string) => drain(() => holdsBare(folder));

/** The checkout at `path` below a canonical `root`, or the reason it stays closed. */
export const proveMember = Effect.fn('TraceDecay.proveMember')(function* (root: string, path: string): Effect.fn.Return<MemberProof, ProcessError> {
  const folder = join(root, path);
  const entry = yield* entryAt(folder);
  if (!entry) return { closed: 'missing' };
  if (entry.isSymbolicLink() || (yield* drain(() => physicalPath(folder))) !== folder) return { closed: 'outside' };
  const pointer = entry.isDirectory() && (yield* entryAt(join(folder, '.git')));
  if (!pointer) return { closed: entry.isDirectory() && (yield* isBare(folder)) ? 'bare' : 'not-initialised' };
  if (pointer.isSymbolicLink()) return { closed: 'unproven' };
  const checkout = yield* queryCheckout(folder);
  if (checkout.root !== folder) return { closed: 'unproven' };
  if (pointer.isDirectory())
    return checkout.commonDirectory === join(folder, '.git') ? { checkout } : { closed: 'unproven' };
  const own = yield* gitPath(folder, ['rev-parse', '--path-format=absolute', '--absolute-git-dir']);
  if ((yield* drain(() => physicalPath(own))) !== checkout.commonDirectory) return { closed: 'worktree' };
  // A submodule's repository names its folder in core.worktree.
  const named = yield* gitPath(own, ['--git-dir', own, 'rev-parse', '--show-toplevel']);
  return (yield* drain(() => physicalPath(named))) === folder ? { checkout } : { closed: 'unproven' };
}, Effect.catch(error => error.code === 'ETIMEDOUT' ? Effect.fail(error) : Effect.succeed<MemberProof>({ closed: 'unreadable' })));

export const checkoutIndex = (root: string) => git(root, ['ls-files', '--stage', '-z']).pipe(Effect.map(listed => {
  const modules = new Set<string>(), tracked: string[] = [];
  for (const row of listed.split('\0')) if (row) {
    const path = row.slice(row.indexOf('\t') + 1);
    if (row.startsWith('160000 ')) modules.add(path);
    else tracked.push(path);
  }
  return { modules, tracked };
}));
/** Submodule paths come from the index, so they are known even when nothing is checked out. */
export const submodulePaths = (root: string) => Effect.map(checkoutIndex(root), index => index.modules);

/** Follow submodules of submodules. Every step must be recorded by the checkout before it. */
export const submoduleCheckout = Effect.fn('TraceDecay.submoduleCheckout')(function* (root: string, steps: readonly string[], withheld: Withheld | undefined) {
  let checkout: CheckoutIdentity | null = null, prefix = '';
  const candidates = steps.map(path => prefix = below(prefix, path));
  const excluded = yield* excludedCandidates(root, candidates, withheld);
  for (const [index, path] of steps.entries()) {
    if (excluded.has(candidates[index]!) || !(yield* submodulePaths(root)).has(path)) return null;
    ({ checkout = null } = yield* proveMember(root, path));
    if (!checkout) return null;
    root = checkout.root;
  }
  return checkout;
});

/** Folders below `root` that hold a repository of their own, whether or not Git ignores them. */
const scanRepositories = Effect.fn('TraceDecay.scanRepositories')(function* (root: string) {
  const found: string[] = [], budget = { entries: maxFolderFiles };
  let level = [''];
  for (let depth = 0; depth <= scanDepth && level.length; depth++) {
    const next: string[] = [];
    for (const { directory, children, repository } of yield* readLevel(root, level, budget)) {
      if (repository) found.push(directory);
      // A hidden folder can be a repository. It is never looked through for others.
      else if (depth < scanDepth && (!directory || visible(directory.slice(directory.lastIndexOf('/') + 1))))
        for (const child of children) if (child.isDirectory() && child.name !== '.git' && child.name !== 'node_modules')
          next.push(below(directory, child.name));
    }
    level = next;
  }
  return { found, partial: budget.entries <= 0 };
});

function ancestorFolders(paths: Iterable<string>) {
  const folders = new Set<string>();
  for (const path of paths)
    for (let end = path.lastIndexOf('/'); end > 0; end = path.lastIndexOf('/', end - 1)) {
      const folder = path.slice(0, end);
      if (folders.has(folder)) break;
      folders.add(folder);
    }
  return folders;
}

/**
 * Folders that Git looks through although they hold a repository of their own.
 * It does so once it tracks a file inside, however deep the folder stands. Git
 * examines every one of these files itself, so one more look per folder is little.
 * A bare repository that is tracked belongs to this checkout, unless it is ignored.
 */
const trackedRepositories = Effect.fn('TraceDecay.trackedRepositories')(function* (root: string, paths: readonly string[], withheld: Withheld | undefined) {
  const folders = ancestorFolders(paths);
  const found: string[] = [], bare: string[] = [], waiting = folders.values();
  yield* readFolders(folders.size, async signal => {
    for (const folder of waiting) {
      signal.throwIfAborted();
      if (await lstat(join(root, folder, '.git')).then(() => true, error => {
        if (['ENOENT', 'ENOTDIR', 'EACCES'].includes(codeOf(error))) return false;
        throw error;
      })) found.push(folder);
      else if ((!withheld || withheld(join(root, folder))) && await holdsBare(join(root, folder))) bare.push(folder);
    }
  });
  return { found, bare };
});

const prove = Effect.fn('TraceDecay.proveMembers')(function* (root: string, candidates: readonly Candidate[], excluded: ReadonlySet<string>) {
  const paths = [...new Map(candidates)].filter(([path]) => readable(path)).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const depth = (path: string) => path.split('/').length;
  const nearest = paths.filter(([path]) => !excluded.has(path)).sort(([a], [b]) => depth(a) - depth(b));
  // When proof slots are scarce, prefer ordinary repositories and indexed submodules
  // over broken markers and linked worktrees. Only proveMember can admit a checkout.
  if (nearest.length > maxMembers) {
    const likely = new Set<string>();
    const waiting = nearest.values();
    yield* readFolders(nearest.length, async signal => {
      for (const [path, kind] of waiting) {
        signal.throwIfAborted();
        const marker = join(root, path, '.git');
        try {
          const entry = await lstat(marker);
          if (entry.isDirectory() ? await holdsBare(marker) : entry.isFile() && kind === 'submodule') likely.add(path);
        } catch (error) {
          if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(codeOf(error))) throw error;
        }
      }
    });
    nearest.sort(([a], [b]) => Number(likely.has(b)) - Number(likely.has(a)));
  }
  const selected = new Set(nearest.slice(0, maxMembers).map(([path]) => path));
  // Excluded paths never enter the ranking or the Git proof.
  return yield* Effect.forEach(paths, ([path, kind]): Effect.Effect<MemberRow, ProcessError> => excluded.has(path) ? Effect.succeed({ path, kind, closed: 'not-listed' })
    : !selected.has(path) ? Effect.succeed({ path, kind, closed: 'limit' })
    : Effect.map(proveMember(root, path), proof => ({ path, kind, ...proof })), { concurrency: 4 });
});

/** Every checkout directly inside a Git checkout. `listedAsUntracked` is what Git lists as such. */
export const checkoutMembers = Effect.fn('TraceDecay.checkoutMembers')(function* (
  root: string, withheld: Withheld | undefined, listedAsUntracked?: Iterable<string>, index?: Effect.Success<ReturnType<typeof checkoutIndex>>,
) {
  const untracked = [...listedAsUntracked ?? (yield* git(root, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0')];
  const nested: string[] = [];
  for (const path of untracked) {
    // Git ends the name of a repository it does not track with a separator. It lists the files of a bare one.
    if (path.endsWith('/')) nested.push(path.slice(0, -1));
    else if (path.endsWith('/HEAD') && (yield* isBare(join(root, path.slice(0, -5))))) nested.push(path.slice(0, -5));
  }
  const { modules, tracked } = index ?? (yield* checkoutIndex(root));
  const { found, partial } = yield* scanRepositories(root);
  const trackedPlaces = yield* trackedRepositories(root, [...tracked, ...untracked.filter(path => !path.endsWith('/'))], withheld);
  found.push(...trackedPlaces.found);
  const candidates = [...new Set([...modules, ...nested, ...found, ...trackedPlaces.bare])].filter(readable);
  const excluded = yield* excludedCandidates(root, candidates, withheld);
  found.push(...trackedPlaces.bare.filter(path => excluded.has(path)));
  const outer = [...modules, ...nested, ...found];
  const inside = (path: string) => outer.some(other => path !== other && path.startsWith(other + '/'));
  const rows = yield* prove(root, [...nested, ...found].filter(path => !inside(path)).map((path): Candidate => [path, 'repository'])
    .concat([...modules].map((path): Candidate => [path, 'submodule'])), excluded);
  // Files this checkout tracks inside a folder that turns out to be no usable repository are still its own.
  const own = ({ path, closed }: MemberRow) => closed && closed !== 'not-listed' && tracked.some(file => file.startsWith(path + '/'));
  // A linked worktree belongs to its own repository, which already lists it.
  return { rows: rows.filter(row => row.closed !== 'worktree' && !own(row)), partial: partial || rows.some(row => row.closed === 'limit') };
});

/** Forget every path below a member. A folder can be tracked first and become a repository later. */
export function dropMemberFiles(paths: Set<string>, members: ReadonlyMap<string, unknown>) {
  if (members.size) for (const path of paths) if (!members.has(path) && insideMember(path, members)) paths.delete(path);
}
/** Whether a path is a member's folder or stands in one. */
export function insideMember(path: string, members: ReadonlyMap<string, unknown>) {
  for (let end = path.length; end > 0; end = path.lastIndexOf('/', end - 1)) if (members.has(path.slice(0, end))) return true;
  return false;
}

/** Whether Git tracks a file below a folder. What the outer checkout tracks is its own, whatever the folder looks like. */
export const tracksInside = (root: string, directory: string) => git(root, ['--literal-pathspecs', 'ls-files', '--cached', '-z', '--', directory + '/'])
  .pipe(Effect.map(listed => listed.length > 0));

/** The files of a small sample that do not stand inside another checkout or a bare repository. */
export const ownSample = Effect.fn('TraceDecay.ownSample')(function* <File extends { readonly path: string }>(root: string, files: readonly File[], withheld: Withheld | undefined) {
  const taken = new Map([['.', false]]);
  let candidates: ReadonlySet<string> | undefined, excluded: ReadonlySet<string> | undefined;
  if (!withheld) {
    const repositories = yield* Effect.filter(ancestorFolders(files.map(file => file.path)), directory => Effect.gen(function* () {
      const folder = join(root, directory);
      return !!(yield* entryAt(join(folder, '.git'))) || (yield* isBare(folder));
    }), { concurrency: 16 });
    candidates = new Set(repositories);
    excluded = yield* excludedCandidates(root, repositories, withheld);
  }
  const another = Effect.fn('TraceDecay.anotherRepository')(function* (directory: string) {
    const folder = join(root, directory);
    if (candidates ? !candidates.has(directory) : !(yield* entryAt(join(folder, '.git'))) && !(yield* isBare(folder))) return false;
    return (withheld ? withheld(folder) : !!excluded?.has(directory)) ||
      !!(yield* proveMember(root, directory)).checkout || !(yield* tracksInside(root, directory));
  });
  const inside: (directory: string) => Effect.Effect<boolean, Error> = Effect.fn('TraceDecay.insideMember')(function* (directory) {
    if (!taken.has(directory)) taken.set(directory, (yield* inside(posix.dirname(directory))) || (yield* another(directory)));
    return taken.get(directory)!; // The line above put it there.
  });
  return yield* Effect.filter(files, file => Effect.map(inside(posix.dirname(file.path)), taken => !taken));
});

/**
 * Files of a folder without Git, breadth first, stopping at each checkout inside
 * it. Hidden names, `node_modules` and links are left out.
 */
const walkFolder = Effect.fn('TraceDecay.walkFolder')(function* (root: string, limits: Limits) {
  const files: string[] = [], empty: string[] = [], repositories: string[] = [], budget = { entries: limits.entries };
  let level = [''];
  while (level.length) {
    const next: string[] = [];
    for (const { directory, children, repository } of yield* readLevel(root, level, budget)) {
      if (repository) {
        repositories.push(directory);
        continue;
      }
      if (directory && !children.length) {
        if (files.length + empty.length === limits.files) return { files, empty, repositories, limited: true };
        empty.push(directory);
      }
      for (const child of children.sort((a, b) => a.name < b.name ? -1 : 1)) {
        const path = below(directory, child.name);
        if (!visible(child.name) || !readable(path)) continue;
        if (child.isDirectory()) next.push(path);
        else if (child.isFile()) {
          if (files.length + empty.length === limits.files) return { files, empty, repositories, limited: true };
          files.push(path);
        }
      }
    }
    level = next;
  }
  return { files, empty, repositories, limited: budget.entries <= 0 };
});

export const folderCensus = Effect.fn('TraceDecay.folderCensus')(function* (
  root: string, withheld: Withheld | undefined, limits: Limits = { files: maxFolderFiles, entries: maxFolderEntries },
) {
  const { files, empty, repositories, limited } = yield* walkFolder(root, limits);
  const excluded = yield* excludedCandidates(root, repositories.filter(readable), withheld);
  return { files, empty, limited, rows: yield* prove(root, repositories.map((path): Candidate => [path, 'repository']), excluded) };
});
