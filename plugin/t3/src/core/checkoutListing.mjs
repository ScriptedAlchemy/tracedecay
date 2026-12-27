// Git looks into every folder of a checkout to find untracked files, which takes
// a second or more when there are thousands. The last listing still holds while
// everything it was made from is the same: the index, the ignore rules, and the
// change time of each folder Git looked into. A program cannot set a change time.
// Whatever this cannot prove, Git lists again.
import { lstatSync } from 'node:fs';
import { readdir, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as breathe } from 'node:timers/promises';
import * as Clock from 'effect/Clock';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import { retainedCheckouts } from './codeEngines.mjs';
import { git, gitLines } from './git.mjs';
import { readerIdleTime } from './standaloneQuerySession.ts';

/** Listing a large checkout on a busy machine can take over 5 seconds. T3 gives a whole code query 18. */
const fullListing = { timeoutMs: 10_000 };
// A kernel can stamp two changes up to 10 ms apart with the same time.
const settledMs = 100;
const mostFolders = 256;
/** Local Linux file systems that stamp a folder when its entries change: ext, XFS, Btrfs, tmpfs, overlay, ZFS and F2FS. */
const stamping = new Set([0xef53, 0x58465342, 0x9123683e, 0x01021994, 0x794c7630, 0x2fc12fc1, 0xf2f52010]);

const listings = new Map();
/** Checkouts that `--directory` cannot describe, so that Git does not look through them twice each time. */
const plainOnly = new Set();
let idle;

const parentOf = path => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const inside = (folder, name) => folder ? folder + '/' + name : name;
const names = text => text.split('\0').filter(Boolean);
const list = (root, which, folders) => git(root, [...folders ? ['--literal-pathspecs'] : [], 'ls-files', '-z', ...which,
  ...folders ? ['--', ...folders] : []], fullListing).pipe(Effect.map(names));

/** The index: its names, and which of them are submodules. */
const readIndex = root => list(root, ['--stage']).pipe(Effect.map(rows => {
  const cached = [], modules = new Set();
  for (const row of rows) {
    const path = row.slice(row.indexOf('\t') + 1);
    cached.push(path);
    if (row.startsWith('160000')) modules.add(path);
  }
  return { cached, modules };
}));

const stampsFolders = root => Effect.promise(async () => {
  try {
    if (process.platform === 'linux') return stamping.has((await statfs(root)).type);
    // The system volume of a Mac is always APFS. The number of a file system is not fixed.
    return process.platform === 'darwin' && (await statfs(root)).type === (await statfs('/')).type;
  } catch { return false; }
});

/** The files outside the checkout that decide what Git lists, or null when a rule can come from yet another file. */
const ruleFiles = Effect.fn('TraceDecay.listingRules')(function* (root) {
  const [paths, keys] = yield* Effect.all([
    git(root, ['rev-parse', '--path-format=absolute', ...['index', 'info/exclude', 'config', 'config.worktree'].flatMap(name => ['--git-path', name])], { requireUtf8: true }),
    git(root, ['config', '--list', '--name-only', '-z']),
  ], { concurrency: 2 });
  return names(keys).some(key => /^(?:core\.excludesfile$|include\.|includeif\.)/i.test(key)) ? null : gitLines(paths);
});

const look = path => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const stampOf = stat => stat ? `${stat.mode}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : '';

/** Reads the state of every folder and rule file. Synchronous calls take a third of the time here. */
const observe = (root, folders, files) => Effect.tryPromise(async signal => {
  const seen = { folders: [], rules: [], stats: [], newest: 0n, plain: true };
  const note = stat => { if (stat && stat.ctimeNs > seen.newest) seen.newest = stat.ctimeNs; };
  const rule = path => {
    const stat = look(path);
    note(stat);
    if (stat && !stat.isFile()) seen.plain = false;
    seen.rules.push(stampOf(stat));
  };
  // The checkout's own `.git` names the repository. Ordinary Git work changes the times of a folder.
  const pointer = look(join(root, '.git'));
  seen.rules.push(pointer?.isDirectory() ? `${pointer.dev}:${pointer.ino}` : stampOf(pointer));
  files.forEach(rule);
  for (const [at, folder] of folders.entries()) {
    if (at % 1024 === 1023) { await breathe(); signal.throwIfAborted(); }
    const path = join(root, folder), stat = look(path);
    note(stat);
    seen.stats.push(stat);
    seen.folders.push(stampOf(stat));
    if (stat?.isDirectory()) rule(path + '/.gitignore');
    else seen.rules.push('');
  }
  return seen;
});

/** Whether a folder stands where the index has a file. `--directory` leaves such a folder out. */
const displaced = (root, { cached, modules }) => Effect.tryPromise(async signal => {
  for (const [at, path] of cached.entries()) {
    if (at % 1024 === 1023) { await breathe(); signal.throwIfAborted(); }
    if (!modules.has(path) && lstatSync(join(root, path), { throwIfNoEntry: false })?.isDirectory()) return true;
  }
  return false;
}).pipe(Effect.orElseSucceed(() => true));

const ignoredOf = (root, paths) => paths.length ? git(root, ['check-ignore', '--stdin', '-z'], { patterns: [[...paths, ''].join('\0')] }).pipe(
  Effect.map(output => new Set(names(output))),
  Effect.catchIf(error => error.code === 1, () => Effect.succeed(new Set()))) : Effect.succeed(new Set());

/** What stands in these folders that the listing does not name: ignored entries, or news. */
const strangers = Effect.fn('TraceDecay.unlistedEntries')(function* (root, folders, { listed, known, others, modules }) {
  const files = [], unknown = [];
  let missing = false;
  const present = new Set();
  yield* Effect.forEach(folders, folder => Effect.tryPromise(() => readdir(join(root, folder), { withFileTypes: true })).pipe(
    Effect.map(entries => {
      for (const entry of entries) {
        if (entry.name === '.git') {
          // Another repository. Git's answer then depends on what is in there.
          if (folder) missing = true;
          continue;
        }
        const path = inside(folder, entry.name);
        present.add(path);
        if (entry.isDirectory()) { if (!known.has(path) && !modules.has(path)) unknown.push(path); }
        else if ((entry.isFile() || entry.isSymbolicLink()) && !listed.has(path)) files.push(path);
      }
    })), { concurrency: 8, discard: true });
  const among = new Set(folders);
  missing ||= others.some(path => among.has(parentOf(path)) && !present.has(path));
  if (missing) return null;
  const ignored = yield* ignoredOf(root, [...files, ...unknown]);
  return files.every(path => ignored.has(path)) ? unknown.filter(path => !ignored.has(path)) : null;
});

const stillHolds = Effect.fn('TraceDecay.listingStillHolds')(function* (root, kept) {
  const now = yield* Clock.currentTimeMillis;
  const seen = yield* observe(root, kept.folders, kept.files);
  if (seen.rules.some((stamp, at) => stamp !== kept.rules[at])) return false;
  const changed = kept.folders.keys().filter(at => seen.folders[at] !== kept.stamps[at]).toArray();
  if (!changed.length) return true;
  // A save that replaces a file changes its folder, and still lists the same names.
  if (changed.length > mostFolders || changed.some(at => !seen.stats[at]?.isDirectory() || seen.stats[at].dev !== kept.dev)) return false;
  const found = yield* strangers(root, changed.map(at => kept.folders[at]), kept);
  if (!found || found.length) return false;
  for (const at of changed) if (seen.stats[at].ctimeNs < BigInt(now - settledMs) * 1_000_000n) kept.stamps[at] = seen.folders[at];
  return true;
});

const keep = Effect.fn('TraceDecay.keepListing')(function* (root, started, listing, files, untracked) {
  const { cached, others } = listing;
  // Whether a folder is a repository of its own depends on files in there.
  if (!files || others.some(path => path.endsWith('/'))) return;
  const known = new Set(['']), listed = new Set([...cached, ...others]);
  for (const path of listed) for (let folder = parentOf(path); !known.has(folder); folder = parentOf(folder)) known.add(folder);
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
  // Nothing changed since before Git started, or this listing can already be old.
  if (!seen.plain || seen.newest >= BigInt(started - settledMs) * 1_000_000n) return;
  if (seen.stats.some(stat => stat && stat.dev !== top.dev)) return;
  // Git reads the rules of a sparse checkout from the index when the file is not there.
  if (folders.some((folder, at) => !seen.rules[at + files.length + 1] && listed.has(inside(folder, '.gitignore')))) return;
  listings.set(root, { ...kept, folders, stamps: seen.folders, rules: seen.rules, dev: top.dev });
  for (const oldest of listings.keys()) if (listings.size > retainedCheckouts) listings.delete(oldest);
});

/** The names Git lists in a checkout. `cached` is the index, `others` what is neither tracked nor ignored. */
export const listNames = Effect.fn('TraceDecay.listNames')(function* (root) {
  clearTimeout(idle);
  idle = setTimeout(() => { listings.clear(); plainOnly.clear(); }, Duration.toMillis(readerIdleTime)).unref();
  const kept = listings.get(root);
  const holds = kept && (yield* stillHolds(root, kept).pipe(Effect.orElseSucceed(() => false)));
  // A check that was interrupted disproved nothing, so only its result moves or drops the listing.
  listings.delete(root);
  if (holds) {
    listings.set(root, kept);
    return kept;
  }
  const reusable = !plainOnly.has(root) && (yield* stampsFolders(root)), started = yield* Clock.currentTimeMillis;
  const plain = ['--others', '--exclude-standard'];
  // With `--directory`, Git also names untracked folders where it finds nothing to list.
  const [{ index, moved }, found, files] = yield* Effect.all([
    readIndex(root).pipe(Effect.flatMap(index => Effect.map(reusable ? displaced(root, index) : Effect.succeed(false), moved => ({ index, moved })))),
    list(root, [...plain, ...reusable ? ['--directory'] : []]),
    reusable ? ruleFiles(root).pipe(Effect.orElseSucceed(() => null)) : Effect.succeed(null)], { concurrency: 3 });
  const untracked = reusable ? found.filter(path => path.endsWith('/')) : [];
  const twice = moved || untracked.length > mostFolders;
  if (twice) plainOnly.add(root);
  const others = twice ? yield* list(root, plain) : !untracked.length ? found :
    [...found.filter(path => !path.endsWith('/')), ...yield* list(root, plain, untracked)];
  const listing = { ...index, others };
  if (reusable && !twice) yield* keep(root, started, listing, files, untracked).pipe(Effect.ignore);
  return listing;
});
