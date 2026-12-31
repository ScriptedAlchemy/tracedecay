// Git looks into every folder of a checkout to find untracked files, which takes
// a second or more when there are thousands. The last listing still holds while
// everything it was made from is the same: the index, the ignore rules, and the
// change time of each folder Git looked into. A program cannot set a change time.
// Whatever this cannot prove, Git lists again.
import { lstatSync, type BigIntStats } from 'node:fs';
import { readdir, statfs } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { setImmediate as breathe } from 'node:timers/promises';
import * as Clock from 'effect/Clock';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import { physicalPath } from './checkoutRoot.ts';
import { retainedCheckouts } from './codeEngines.ts';
import { git, gitLines, type ProcessError } from './git.ts';
import { HostFiles, hostNames, type CheckoutHost } from './hostFiles.ts';
import { readerIdleTime } from './standaloneQuerySession.ts';

/** Listing a large checkout on a busy machine can take over 5 seconds. T3 gives a whole code query 18. */
const fullListing = { timeoutMs: 10_000 };
// A kernel can stamp two changes up to 10 ms apart with the same time.
const settledMs = 100;
const mostFolders = 256;
/** Local Linux file systems that stamp a folder when its entries change: ext, XFS, Btrfs, tmpfs, overlay, ZFS and F2FS. */
const stamping = new Set([0xef53, 0x58465342, 0x9123683e, 0x01021994, 0x794c7630, 0x2fc12fc1, 0xf2f52010]);

/** The names in the index, and which of them are submodules or links. */
type Index = { readonly cached: readonly string[]; readonly modules: ReadonlySet<string>; readonly links: ReadonlySet<string> };
/** `note` says why `others` can lack a file. */
export type Listing = Index & { readonly others: readonly string[]; readonly note?: string };
/** The state of the files outside the checkout that decide what Git lists, from before Git listed anything. */
type Rules = { readonly started: number; readonly files: readonly string[]; readonly rules: readonly string[] };
type Known = Listing & { readonly listed: ReadonlySet<string>; readonly known: Set<string>; readonly files: readonly string[] };
/** A listing with what proves that it still holds. `stamps` has one for each of `folders`. */
type Kept = Known & { readonly folders: readonly string[]; readonly stamps: string[]; readonly rules: readonly string[]; readonly dev: bigint };

const listings = new Map<string, Kept>();
/** Checkouts that `--directory` cannot describe, so that Git does not look through them twice each time. */
const plainOnly = new Set<string>();
let idle: NodeJS.Timeout | undefined;

const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const inside = (folder: string, name: string) => folder ? folder + '/' + name : name;
const names = (text: string) => text.split('\0').filter(Boolean);
const list = (root: string, which: readonly string[], folders?: readonly string[]) => git(root, [...folders ? ['--literal-pathspecs'] : [], 'ls-files', '-z', ...which,
  ...folders ? ['--', ...folders] : []], fullListing).pipe(Effect.map(names));

/** The index: its names, and which of them are submodules or links. */
const readIndex = (root: string) => list(root, ['--stage']).pipe(Effect.map((rows): Index => {
  const cached: string[] = [], modules = new Set<string>(), links = new Set<string>();
  for (const row of rows) {
    const path = row.slice(row.indexOf('\t') + 1);
    cached.push(path);
    if (row.startsWith('160000')) modules.add(path);
    if (row.startsWith('120000')) links.add(path);
  }
  return { cached, modules, links };
}));

const stampsFolders = (root: string) => Effect.promise(async () => {
  try {
    if (process.platform === 'linux') return stamping.has((await statfs(root)).type);
    // The system volume of a Mac is always APFS. The number of a file system is not fixed.
    return process.platform === 'darwin' && (await statfs(root)).type === (await statfs('/')).type;
  } catch { return false; }
});

const look = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const stampOf = (stat: BigIntStats | undefined) => stat ? `${stat.mode}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : '';

/** Reads the state of every folder and rule file. Synchronous calls take a third of the time here. */
const observe = (root: string, folders: readonly string[], files: readonly string[]) => Effect.tryPromise(async signal => {
  const seen: { folders: string[]; rules: string[]; stats: (BigIntStats | undefined)[]; newest: bigint; plain: boolean } =
    { folders: [], rules: [], stats: [], newest: 0n, plain: true };
  const note = (stat: BigIntStats | undefined) => { if (stat && stat.ctimeNs > seen.newest) seen.newest = stat.ctimeNs; };
  const rule = (path: string) => {
    const stat = look(path);
    note(stat);
    if (stat && !stat.isFile()) seen.plain = false;
    seen.rules.push(stampOf(stat));
  };
  // The checkout's own `.git` names the repository. Ordinary Git work changes the times of a folder.
  const pointer = look(join(root, '.git'));
  seen.rules.push(pointer?.isDirectory() ? `${pointer.dev}:${pointer.ino}` : stampOf(pointer));
  files.forEach(rule);
  // A transient info/exclude can disappear before the second observation.
  // Its containing directory still records the change, even if info was transient too.
  const [, exclude] = files;
  const info = dirname(exclude!); // `listingRules` names it second.
  const parent = look(info) ?? look(dirname(info));
  if (!parent?.isDirectory()) seen.plain = false;
  note(parent);
  seen.rules.push(stampOf(parent));
  const firstIgnore = seen.rules.length;
  for (const [at, folder] of folders.entries()) {
    if (at % 1024 === 1023) { await breathe(); signal.throwIfAborted(); }
    const path = join(root, folder), stat = look(path);
    note(stat);
    seen.stats.push(stat);
    seen.folders.push(stampOf(stat));
    if (stat?.isDirectory()) rule(path + '/.gitignore');
    else seen.rules.push('');
  }
  return { ...seen, firstIgnore };
});

/** The state of the files outside the checkout that decide what Git lists. */
const listingRules = Effect.fn('TraceDecay.listingRules')(function* (root: string) {
  const started = yield* Clock.currentTimeMillis;
  const [paths, keys] = yield* Effect.all([
    git(root, ['rev-parse', '--path-format=absolute', ...['index', 'info/exclude', 'config', 'config.worktree'].flatMap(name => ['--git-path', name])], { requireUtf8: true }),
    git(root, ['config', '--list', '--name-only', '-z']),
  ], { concurrency: 2 });
  if (names(keys).some(key => /^(?:core\.excludesfile$|include\.|includeif\.)/i.test(key))) return null;
  const files = gitLines(paths), { rules } = yield* observe(root, [], files);
  return { started, files, rules };
});

/** Whether a folder stands where the index has a file. `--directory` leaves such a folder out. */
const displaced = (root: string, { cached, modules }: Index) => Effect.tryPromise(async signal => {
  for (const [at, path] of cached.entries()) {
    if (at % 1024 === 1023) { await breathe(); signal.throwIfAborted(); }
    if (!modules.has(path) && lstatSync(join(root, path), { throwIfNoEntry: false })?.isDirectory()) return true;
  }
  return false;
}).pipe(Effect.orElseSucceed(() => true));

const ignoredOf = (root: string, paths: readonly string[]) => paths.length ? git(root, ['check-ignore', '--stdin', '-z'], { patterns: [[...paths, ''].join('\0')] }).pipe(
  Effect.map(output => new Set(names(output))),
  Effect.catchIf(error => error.code === 1, () => Effect.succeed(new Set<string>()))) : Effect.succeed(new Set<string>());

/** What stands in these folders that the listing does not name: ignored entries, or news. */
const strangers = Effect.fn('TraceDecay.unlistedEntries')(function* (root: string, folders: readonly string[], { listed, known, others, modules }: Known) {
  const files: string[] = [], unknown: string[] = [];
  let missing = false;
  const present = new Set<string>();
  yield* Effect.forEach(folders, folder => Effect.tryPromise(() => readdir(join(root, folder), { withFileTypes: true })).pipe(
    Effect.map(entries => {
      for (const entry of entries) {
        if (entry.name === '.git') {
          // Another repository. Git's answer then depends on what is in there.
          if (folder) missing = true;
          continue;
        }
        const path = inside(folder, entry.name);
        if (entry.isDirectory()) { if (!known.has(path) && !modules.has(path)) unknown.push(path); }
        else if (entry.isFile() || entry.isSymbolicLink()) {
          present.add(path);
          if (!listed.has(path)) files.push(path);
        }
      }
    })), { concurrency: 8, discard: true });
  const among = new Set(folders);
  missing ||= others.some(path => among.has(parentOf(path)) && !present.has(path));
  if (missing) return null;
  const ignored = yield* ignoredOf(root, [...files, ...unknown]);
  return files.every(path => ignored.has(path)) ? unknown.filter(path => !ignored.has(path)) : null;
});

/** The kept listing with what changed since, or undefined when Git's rules or index or too much else changed. */
const stillHolds = Effect.fn('TraceDecay.listingStillHolds')(function* (root: string, kept: Kept) {
  const now = yield* Clock.currentTimeMillis;
  const seen = yield* observe(root, kept.folders, kept.files);
  if (seen.rules.some((stamp, at) => stamp !== kept.rules[at])) return undefined;
  // Every number in `changed` is the place of a folder, in what was kept and in what was seen now.
  const changed = kept.folders.keys().filter(at => seen.folders[at] !== kept.stamps[at]).toArray();
  if (!changed.length) return kept;
  // A save that replaces a file changes its folder, and still lists the same names.
  if (changed.length > mostFolders || changed.some(at => !seen.stats[at]?.isDirectory() || seen.stats[at].dev !== kept.dev)) return undefined;
  const folders = changed.map(at => kept.folders[at]!), found = yield* strangers(root, folders, kept);
  const next = found && !found.length ? kept : yield* mend(root, kept, folders);
  if (!next) return undefined;
  for (const at of changed) if (seen.stats[at]!.ctimeNs < BigInt(now - settledMs) * 1_000_000n) next.stamps[at] = seen.folders[at]!;
  return next;
});

const keep = Effect.fn('TraceDecay.keepListing')(function* (root: string, listing: Listing, before: Rules | null, untracked: readonly string[]) {
  const { cached, others } = listing;
  // Whether a folder is a repository of its own depends on files in there.
  if (!before || others.some(path => path.endsWith('/'))) return;
  const { started, files, rules } = before;
  const listed = new Set([...cached, ...others]), known = foldersOf(listed);
  const kept = { ...listing, listed, known, files };
  // Git also looked into untracked folders where it found nothing to list.
  for (let level = untracked.map(path => path.slice(0, -1)); level.length;) {
    const within = new Set(level);
    for (const folder of level) known.add(folder);
    const found = yield* strangers(root, level, kept);
    if (!found) return;
    level = [...found, ...known.keys().filter(folder => folder && !within.has(folder) && within.has(parentOf(folder)))];
  }
  const folders = [...known], seen = yield* observe(root, folders, files), top = seen.stats[0];
  // Deleting an outside rule leaves no change time for the folder scan to see.
  if (rules.some((stamp, at) => stamp !== seen.rules[at])) return;
  // Nothing changed since before Git started, or this listing can already be old.
  if (!seen.plain || seen.newest >= BigInt(started - settledMs) * 1_000_000n) return;
  if (!top || seen.stats.some(stat => stat && stat.dev !== top.dev)) return;
  // Git reads the rules of a sparse checkout from the index when the file is not there.
  if (folders.some((folder, at) => !seen.rules[seen.firstIgnore + at] && listed.has(inside(folder, '.gitignore')))) return;
  listings.set(root, { ...kept, folders, stamps: seen.folders, rules: seen.rules, dev: top.dev });
  for (const oldest of listings.keys()) if (listings.size > retainedCheckouts) listings.delete(oldest);
});

/** Bytes of names in one command line. Windows allows 32,767 characters. */
const mostArguments = process.platform === 'win32' ? 24_000 : 100_000;
export function argumentBatches(paths: Iterable<string>) {
  const batches: string[][] = [];
  let room = 0;
  for (const path of paths) {
    const size = Buffer.byteLength(path) + 1;
    if (size > room) { batches.push([]); room = mostArguments; }
    batches.at(-1)!.push(path); // The first path always opens a batch.
    room -= size;
  }
  return batches;
}

const confirm = (root: string, paths: Iterable<string>) => Effect.forEach(argumentBatches(paths), batch => list(root, ['--others', '--exclude-standard'], batch), { concurrency: 2 }).pipe(
  Effect.map(found => [...new Set(found.flat())]));

/** What stands in `folders`, and in the tracked folders inside when `deep`, that the index does not name. */
const unindexed = Effect.fn('TraceDecay.unindexedEntries')(function* (
  root: string, folders: readonly string[],
  { cached, modules, tracked }: { readonly cached: ReadonlySet<string>; readonly modules: ReadonlySet<string>; readonly tracked: ReadonlySet<string> }, deep: boolean,
) {
  const files: string[] = [], unknown: string[] = [];
  for (let level = folders; level.length;) {
    const next: string[] = [];
    yield* Effect.forEach(level, folder => Effect.tryPromise(() => readdir(join(root, folder), { withFileTypes: true })).pipe(
      // Git also goes on without a folder that is gone or cannot be read.
      Effect.orElseSucceed(() => []),
      Effect.map(entries => {
        // Whether another repository stands here depends on what is in its `.git`. Git decides about the whole folder.
        if (folder && entries.some(entry => entry.name === '.git')) { unknown.push(folder); return; }
        for (const entry of entries) {
          const path = inside(folder, entry.name);
          if (path === '.git' || modules.has(path)) continue;
          if (entry.isDirectory()) (tracked.has(path) ? next : unknown).push(path);
          else if ((entry.isFile() || entry.isSymbolicLink()) && !cached.has(path)) files.push(path);
        }
      })), { concurrency: 16, discard: true });
    level = deep ? next : [];
  }
  const ignored = yield* ignoredOf(root, [...files, ...unknown]);
  return { files: files.filter(path => !ignored.has(path)), folders: unknown.filter(path => !ignored.has(path)) };
});

const foldersOf = (paths: Iterable<string>) => {
  const folders = new Set(['']);
  for (const path of paths) for (let folder = parentOf(path); !folders.has(folder); folder = parentOf(folder)) folders.add(folder);
  return folders;
};

/**
 * The same listing without having Git look for untracked files. The entries of every tracked folder show what
 * the index lacks, and Git judges only that, by path. So nothing that Git would list is missing.
 */
const listEntries = Effect.fn('TraceDecay.listEntries')(function* (root: string, index: Index, before: Rules | null) {
  const found = yield* unindexed(root, [''], { ...index, cached: new Set(index.cached), tracked: foldersOf(index.cached) }, true);
  const listing = { ...index, others: yield* confirm(root, [...found.files, ...found.folders]) };
  if (before && found.folders.length <= mostFolders)
    yield* keep(root, listing, before, found.folders.map(path => path + '/')).pipe(Effect.ignore);
  return listing;
});

/** Reading the folders of a large checkout takes about a second. T3 gives a whole code query 18. */
const entriesMs = 5_000;
const late = "The checkout's folders could not be read in time, so new untracked files can be missing. Ask again to include them.";

/** The index, and the names T3 knows that Git confirms. T3 learns of a change late or never, so this can lack a file. */
export const listHinted = Effect.fn('TraceDecay.listHinted')(function* (root: string, host: CheckoutHost, named: readonly (string | undefined)[], index: Index) {
  const at = relative(root, yield* Effect.tryPromise(() => physicalPath(host.root))).split(sep).join('/');
  const covered = at !== '..' && !at.startsWith('../') && !/^[a-z]:/i.test(at);
  const { names } = covered ? yield* hostNames(host) : { names: [] };
  // T3 also reports folders. Git would look through all of one that holds tracked files.
  const cached = new Set(index.cached), tracked = foldersOf(index.cached);
  const asked = new Set([...named.filter((path): path is string => !!path), ...[...names].map(name => inside(at, name))].filter(path => !cached.has(path) && !tracked.has(path)));
  return { ...index, others: yield* confirm(root, asked), note: late };
});

const listHosted = Effect.fn('TraceDecay.listHosted')(function* (root: string, host: CheckoutHost, named: readonly (string | undefined)[], before: Rules | null) {
  const index = yield* readIndex(root);
  const listing = yield* listEntries(root, index, before).pipe(Effect.timeoutOption(entriesMs));
  return Option.isSome(listing) ? listing.value : yield* listHinted(root, host, named, index);
});

/** Reads again only the folders that changed. Undefined when a folder is new, which only a whole listing covers. */
const mend = Effect.fn('TraceDecay.mendListing')(function* (root: string, kept: Kept, changed: readonly string[]) {
  const found = yield* unindexed(root, changed, { ...kept, cached: new Set(kept.cached), tracked: kept.known }, false);
  if (found.folders.length) return undefined;
  const again = new Set(changed), confirmed = yield* confirm(root, found.files);
  const others = [...kept.others.filter(path => !again.has(parentOf(path))), ...confirmed];
  return { ...kept, others, listed: new Set([...kept.cached, ...others]), stamps: [...kept.stamps] };
});

/**
 * The names Git lists in a checkout. `cached` is the index, `others` what is neither tracked nor ignored.
 * In T3 Git never looks through the checkout. If its folders cannot be read in time, `note` says that `others` can
 * lack a file. One of the `named` files is always found.
 */
export const listNames = Effect.fn('TraceDecay.listNames')(function* (root: string, named: readonly (string | undefined)[] = []): Effect.fn.Return<Listing, ProcessError> {
  const host = yield* HostFiles;
  clearTimeout(idle);
  idle = setTimeout(() => { listings.clear(); plainOnly.clear(); }, Duration.toMillis(readerIdleTime)).unref();
  const kept = listings.get(root);
  listings.delete(root);
  const held = kept && (yield* stillHolds(root, kept).pipe(Effect.orElseSucceed(() => undefined)));
  if (held) {
    listings.set(root, held);
    return held;
  }
  const reusable = (host || !plainOnly.has(root)) && (yield* stampsFolders(root));
  const before = reusable ? yield* listingRules(root).pipe(Effect.orElseSucceed(() => null)) : null;
  if (host) return yield* listHosted(root, host, named, before);
  const plain = ['--others', '--exclude-standard'];
  // With `--directory`, Git also names untracked folders where it finds nothing to list.
  const [{ index, moved }, found] = yield* Effect.all([
    readIndex(root).pipe(Effect.flatMap(index => Effect.map(reusable ? displaced(root, index) : Effect.succeed(false), moved => ({ index, moved })))),
    list(root, [...plain, ...reusable ? ['--directory'] : []]),
  ], { concurrency: 2 });
  const untracked = reusable ? found.filter(path => path.endsWith('/')) : [];
  const twice = moved || untracked.length > mostFolders;
  if (twice) plainOnly.add(root);
  const others = twice ? yield* list(root, plain) : !untracked.length ? found :
    [...found.filter(path => !path.endsWith('/')), ...yield* list(root, plain, untracked)];
  const listing = { ...index, others };
  if (before && !twice) yield* keep(root, listing, before, untracked).pipe(Effect.ignore);
  return listing;
});
