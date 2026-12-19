import { isUtf8 } from 'node:buffer';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, lstatSync, realpathSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { delimiter, dirname, extname, isAbsolute, join, posix, resolve, basename } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { districtPlan } from '../../dashboard/scripts/bramblewick-index/districts.mjs';

const execute = promisify(execFile);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const unavailable = Object.freeze({ state: 'unavailable' });
const frameBytes = 65_536;
const resultBytes = frameBytes - 64; // Reserve the query-v1 envelope and numeric request ID.
const maxFile = 1024 * 1024;
// One reader serializes native work and keeps only the two most recently used
// physical checkouts. Their generations share the addon's process-wide resident
// memory admission budget; thread and path aliases never create another owner.
const retainedWorktrees = 2;
const importEvidence = new Set(['dependencies', 'references', 'impact', 'affected', 'dead-code']);
const staticAuthorities = new Set(['syntax_exact', 'name_resolved', 'compiler_or_lsp_resolved']);
// Nearby context shares the roster with query matches. Only matches can
// spend the larger budget.
const sample = Object.freeze({
  context: { files: 64, bytes: 512 * 1024 },
  relevant: { files: 256, bytes: 1024 * 1024 },
  opens: 512,
  discoveryFiles: 4096,
});
const extensions = new Set('rs ts tsx js jsx cjs mjs cts mts py go java kt c cc cpp cxx h hh hpp hxx rb cs swift scala php sh vue svelte'.split(' '));
const source = name => extensions.has(extname(name).slice(1).toLowerCase());
const sourcePatterns = (prefix, suffixes = extensions) => [...suffixes].map(ext => ':(icase)' + prefix + '*.' + ext);
const declarationPrefixes = 'class|def|enum|fn|func|function|function*|interface|mod|struct|trait|export const|export let|export type|export var'.split('|');
const testPath = path => /(?:^|[/._-])(?:__tests__|tests?|specs?)(?:[/._-]|$)/i.test(path);

function logicalPath(path) {
  return typeof path === 'string' && Buffer.byteLength(path) <= 360 && !/[\\:\x00-\x1f]/.test(path)
    && path.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');
}

export function windowsGit() {
  for (const entry of (process.env.PATH ?? '').split(delimiter)) {
    const directory = entry.replace(/^"(.*)"$/, '$1');
    if (!isAbsolute(directory)) continue;
    const executable = join(directory, 'git.exe');
    if (lstatSync(executable, { throwIfNoEntry: false })?.isFile()) return executable;
  }
  throw new Error('Git for Windows must be on the execution host PATH.');
}

let gitExecutable;
async function git(cwd, args, signal, patterns, timeout = 5000) {
  gitExecutable ??= process.platform === 'win32' ? windowsGit() : 'git';
  const result = execute(gitExecutable, ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd, signal, timeout, maxBuffer: 8 * maxFile,
    env: { ...(process.platform === 'win32' && { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }),
      GIT_NO_LAZY_FETCH: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' },
  });
  if (patterns) {
    result.child.stdin.on('error', () => {}); // A failed or interrupted Git may close stdin early.
    result.child.stdin.end(patterns.join('\n') + '\n');
  }
  return (await result).stdout;
}

function directoryIdentity(path) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory()) throw new Error('Expected a directory');
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

async function repository(path, signal) {
  signal.throwIfAborted();
  if (typeof path !== 'string' || !isAbsolute(path)) return null;
  const root = realpathSync.native(path);
  const rootIdentity = directoryIdentity(root);
  const [top, common] = (await git(root, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'], signal)).split(/\r?\n/);
  if (!top || !common || realpathSync.native(top) !== root) return null;
  const commonDirectory = realpathSync.native(common);
  const commonIdentity = directoryIdentity(commonDirectory);
  if (realpathSync.native(path) !== root || directoryIdentity(root) !== rootIdentity) return null;
  return { root, rootIdentity, commonDirectory, commonIdentity };
}

// A standalone history outlives the reader process. Use the same physical
// Git directory across linked worktrees, independent of branch and HEAD.
export async function repositoryIdentity(path, signal = new AbortController().signal) {
  const checkout = await repository(path, signal);
  if (!checkout) throw new Error('Unavailable checkout');
  return digest(JSON.stringify([checkout.commonDirectory, checkout.commonIdentity]));
}

function sameCommonDirectory(a, b) {
  return a.commonDirectory === b.commonDirectory && a.commonIdentity === b.commonIdentity;
}

function sameCheckout(a, b) {
  return b !== null && a.root === b.root && a.rootIdentity === b.rootIdentity && sameCommonDirectory(a, b);
}

function sourceStamp(stat) {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

async function stillSource(file, stamp) {
  return await realpath(file) === file && sourceStamp(await lstat(file, { bigint: true })) === stamp;
}

// A file larger than `budget` is declined after fstat, before its bytes are read.
async function readSource(root, path, budget = maxFile, cached, raw = false) {
  const file = join(root, path);
  if (await realpath(file) !== file) throw new Error('Noncanonical source');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || stat.size > maxFile) throw new Error('Unsupported source');
    if (stat.size > budget) return null;
    const size = Number(stat.size);
    const stamp = sourceStamp(stat);
    // The stamp only skips the first read. Publication still checks the bytes.
    if (cached?.stamp === stamp) return cached;
    const bytes = Buffer.alloc(size + 1);
    let read = 0;
    while (read < bytes.length) {
      const { bytesRead } = await handle.read(bytes, read, bytes.length - read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    if (read !== size || !await stillSource(file, stamp)) throw new Error('Source changed');
    const content = bytes.subarray(0, read);
    const source = raw ? content : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content);
    return { path, source, sha: digest(content), size, stamp };
  } finally {
    await handle.close();
  }
}

// Selection hint for a candidate whose stamp a verified read already retained.
// One lstat answers it: a symlink, replaced or touched file has a different
// stamp and takes the full readSource path. The hint opens nothing and decides
// no evidence. verified() still reads, canonicalizes and hashes every admitted file.
async function unchangedSource(root, path, budget, cached) {
  const stat = await lstat(join(root, path), { bigint: true }).catch(() => null);
  if (!stat?.isFile() || sourceStamp(stat) !== cached.stamp) return undefined;
  return cached.size > budget ? null : cached;
}

// Keep literal path lists below the Windows command line limit.
function literalPaths(names) {
  const paths = [];
  let size = 0;
  for (const name of names) {
    size += name.length + 12;
    if (size > 16000) return;
    paths.push(':(literal)' + name);
  }
  return paths;
}

// Git only steers extraction. The verified sample supplies all symbol evidence.
async function matchingPaths(root, signal, scope, terms, identifiers) {
  if (!terms?.length) return new Set();
  if (!scope.search && scope.untracked.length)
    signal = AbortSignal.any([signal, AbortSignal.timeout(scope.timeout)]);
  const patterns = identifiers
    ? ['-w', '(', ...identifiers.flatMap(name => ['-e', name]), ')', '--and', '(', '-f', '-', ')']
    : ['-f', '-'];
  async function grep(paths, walk) {
    try {
      const names = await git(root, ['grep', '--no-textconv', ...(walk ? ['--untracked', '--exclude-standard'] : []),
        '--threads=' + scope.threads, '-I', '-F', ...(!identifiers || scope.search ? ['-i'] : []),
        '-l', '-z', ...patterns, '--', ...paths], signal, terms, scope.timeout);
      return names.split('\0').filter(Boolean);
    } catch (error) {
      signal.throwIfAborted();
      if (error.code === 1) return [];
      throw error;
    }
  }
  // --untracked walks the tree again and skips tracked sources inside ignored
  // directories. Let Git locate tracked files via the index, reading working bytes.
  const matches = new Set(await grep(scope.paths, false));
  if (scope.untracked.length) {
    for (const path of await grep(scope.untracked, true)) matches.add(path);
  }
  return matches;
}

async function captureHints(root, signal, prefix, terms, untracked, count) {
  // The two Git searches share ten seconds so rare names can spend most
  // of the budget on discovery without extending the invocation deadline.
  const search = terms?.search;
  if (search) signal = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
  const paths = sourcePatterns(prefix, terms?.suffixes);
  const scope = {
    paths,
    untracked: literalPaths(untracked) ?? paths,
    search,
    threads: search && count > sample.discoveryFiles ? 8 : 4,
    timeout: terms?.suffixes ? 10000 : 5000,
  };
  const mentions = await matchingPaths(root, signal, scope, terms?.literals);
  const identifiers = terms?.identifiers;
  if (mentions.size < sample.context.files || !identifiers?.length) return { mentions };
  const patterns = identifiers.flatMap(name => declarationPrefixes.flatMap(keyword =>
    [keyword + ' ' + name, keyword + '\t' + name]));
  if (search) scope.paths = literalPaths(mentions) ?? scope.paths;
  const declarations = await matchingPaths(root, signal, scope, patterns, identifiers);
  return { mentions, declarations };
}

async function headOf(root, signal) {
  try {
    return (await git(root, ['rev-parse', '--quiet', '--verify', 'HEAD'], signal)).trim();
  } catch (error) {
    if (error.code !== 1) throw error; // An unborn checkout has no HEAD.
  }
}

async function stillSample(root, head, files, signal) {
  if (head !== await headOf(root, signal)) return false;
  // An earlier hashed file can change while later files or HEAD are read.
  // Check the same file identities again without opening source bodies.
  const present = await Promise.all(files.map(file =>
    stillSource(join(root, file.path), file.stamp).catch(() => false)));
  signal.throwIfAborted();
  return present.every(Boolean);
}

// Recheck exactly the files supplying the generation. New candidates are
// discovered on the next query. No second repository-wide grep is necessary.
async function verified(root, snapshot, signal, confirmSample) {
  const paths = snapshot.files.map(file => file.path);
  const names = await git(root, ['--literal-pathspecs', 'ls-files', '--cached', '--others',
    '--exclude-standard', '-z', '--', ...paths], signal);
  const listed = new Set(names.split('\0'));
  if (paths.some(path => !listed.has(path))) return null;
  const files = [];
  const batch = 4;
  for (let start = 0; start < snapshot.files.length; start += batch) {
    signal.throwIfAborted();
    const group = snapshot.files.slice(start, start + batch);
    const checked = await Promise.all(group.map(file =>
      readSource(root, file.path, maxFile, undefined, true).catch(() => null)));
    if (checked.some((file, i) => file?.sha !== group[i].sha)) return null;
    files.push(...checked);
  }
  signal.throwIfAborted();
  return await confirmSample(snapshot.head, files) ? { ...snapshot, files } : null;
}

async function capture(root, path, signal, { other, compare = false, terms, retained, visiblePaths, placeExtensions }) {
  const include = placeExtensions ? name => name === path || placeExtensions.has(placeSuffix(name)) : source;
  const tagged = !path && terms?.literals?.length;
  const names = await git(root, ['ls-files', '--cached', '-z', ...(tagged ? ['-t'] : []),
    ...(path ? [] : ['--others', '--exclude-standard'])], signal);
  const listed = new Set();
  const untrackedSources = [];
  for (const entry of names.split('\0')) {
    if (!entry) continue;
    const name = tagged ? entry.slice(2) : entry;
    listed.add(name);
    if (tagged && entry[0] === '?' && logicalPath(name) && include(name)) untrackedSources.push(name);
  }
  let prefix = '';
  if (path) {
    // On large checkouts the untracked walk alone can exhaust the Git deadline.
    // Narrow it and grep together, keeping both explicitly requested endpoints.
    let nearby = [...listed].filter(include);
    for (const segment of path.split('/').slice(0, -1)) {
      if (nearby.length <= sample.discoveryFiles || /[?*\[]/.test(segment)) break;
      prefix += segment + '/';
      nearby = nearby.filter(name => name.startsWith(prefix));
    }
    const additional = prefix ? [prefix] : [];
    if (other && !other.startsWith(prefix)) additional.push(other);
    const untracked = await git(root, ['--literal-pathspecs', 'ls-files', '--others',
      '--exclude-standard', '-z', '--', ...additional], signal);
    for (const name of untracked.split('\0')) {
      if (!name) continue;
      listed.add(name);
      if (logicalPath(name) && include(name)) untrackedSources.push(name);
    }
  }
  const paths = new Set([...listed].filter(name => logicalPath(name) && include(name)));
  if (!compare && ((path && !paths.has(path)) || (other && !paths.has(other)))) return null;
  if (terms?.suffixes || terms?.search) terms = { ...terms, suffixes: new Set(Array.from(paths, placeSuffix)) };
  // Name-only Go queries also need module prefixes to bind package calls.
  const goQuery = path ? path.endsWith('.go') || other?.endsWith('.go') : paths.values().some(name => name.endsWith('.go'));
  if (!placeExtensions && goQuery) {
    for (const name of listed) if ((name === 'go.mod' || name.endsWith('/go.mod')) && logicalPath(name)) paths.add(name);
  }
  // Prioritize the closest manifest for explicit endpoints. Its bytes obey
  // the same sampling and freshness checks as any other resolution input.
  const manifests = new Set();
  for (const endpoint of placeExtensions ? [] : [path, other]) {
    const filename = endpoint?.endsWith('.rs') ? 'Cargo.toml' : endpoint?.endsWith('.go') ? 'go.mod' : null;
    if (!filename) continue;
    for (let dir = posix.dirname(endpoint); ; dir = posix.dirname(dir)) {
      const manifest = posix.join(dir, filename);
      if (listed.has(manifest) && logicalPath(manifest)) {
        paths.add(manifest);
        manifests.add(manifest);
        break;
      }
      if (dir === '.' || dir === '/') break;
    }
  }
  const head = await headOf(root, signal);
  const hints = visiblePaths ? {} : (compare ? retained?.hints : undefined) ??
    (paths.size > sample.context.files ? await captureHints(root, signal, prefix, terms, untrackedSources, paths.size) : {});
  const directory = path ? dirname(path).split('/') : [];
  const searchName = terms?.search && terms.identifiers[0]?.toLowerCase();
  const language = path && extname(path);
  const rank = name => {
    if (name === path) return -3;
    if (name === other) return -2;
    if (manifests.has(name)) return -1;
    if (!path) {
      if (!searchName || (hints.mentions && !hints.mentions.has(name))) return 0;
      // Large mentions can spend the byte budget before the declaration is read.
      const stem = basename(name).split('.', 1)[0].toLowerCase();
      return (stem === searchName ? 0 : 2) + Number(testPath(name));
    }
    const parts = dirname(name).split('/');
    let common = 0;
    while (common < directory.length && directory[common] === parts[common]) common++;
    const distance = directory.length + parts.length - 2 * common;
    return distance * 4 + (extname(name) === language ? 0 : 2) + (/(?:test|spec)/i.test(name) ? 0 : 1);
  };
  // Nearby matches for a common basename (e.g. ./history) would otherwise
  // lose every slot to alphabetically earlier but unrelated packages.
  let candidates = [...paths].map(name => ({
    name, priority: name === path || name === other || manifests.has(name) ? 0 : hints.declarations?.has(name) ? 1 : hints.mentions?.has(name) ? 2 : 3,
    rank: rank(name),
  })).sort((a, b) => a.priority - b.priority || a.rank - b.rank || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (visiblePaths) {
    // Each visible plot gets a turn in the same bounded native snapshot.
    // A large first folder must not consume every slot before its neighbors.
    const groups = [...new Set(visiblePaths)].sort().map(path => candidates.filter(({ name }) =>
      name === path || name.startsWith(path + '/')));
    const ordered = [], seen = new Set();
    for (let offset = 0; groups.some(group => offset < group.length); offset++) {
      for (const group of groups) {
        const row = group[offset];
        if (row && !seen.has(row.name)) { seen.add(row.name); ordered.push(row); }
      }
    }
    candidates = ordered;
  }
  const files = [];
  let size = 0, failed = 0, opens = 0, matched = 0, relevantOmitted = 0;
  for (const { name, priority } of candidates) {
    const relevant = priority < 3;
    if (placeExtensions && terms && hints.mentions && !relevant) break;
    const limit = relevant ? sample.relevant : sample.context;
    if (relevant && priority) matched++;
    if (files.length >= limit.files || size >= limit.bytes || opens >= sample.opens) {
      if (!relevant) break;
      if (priority) relevantOmitted++;
      continue;
    }
    signal.throwIfAborted();
    opens++;
    let file;
    try {
      const budget = visiblePaths || files.length ? limit.bytes - size : maxFile;
      const cached = compare ? undefined : retained?.sourceStamps?.get(name);
      file = cached && await unchangedSource(root, name, budget, cached);
      if (file === undefined) file = await readSource(root, name, budget, cached, !!placeExtensions);
    } catch {
      failed++;
    }
    if (!file) {
      if (!compare && (name === path || name === other)) return null;
      if (relevant && priority) relevantOmitted++;
      continue;
    }
    size += file.size;
    files.push(file);
  }
  const fingerprint = digest(JSON.stringify([root, head, files.map(file => [file.path, file.sha]).sort()]));
  return { files, head, fingerprint, hints, omitted: paths.size - files.length, listed: listed.size, failed,
    relevant: { matched, omitted: relevantOmitted, prefix } };
}

function qualifyDefinitions(path, entries, facts) {
  const declarations = Map.groupBy(facts.symbols.filter(row => row.path === path), row => row.name);
  for (const entry of entries) {
    const matches = declarations.get(entry.name);
    if (!matches || matches.length < 2) continue;
    const onLine = matches.filter(row => row.startLine === entry.line);
    if (onLine.length === 1) entry.qualifiedName = onLine[0].qualifiedName;
  }
}

function bounded(value) {
  for (const list of [value.symbols, value.callers, value.tests, value.importers ?? []]) {
    let bytes = 0;
    const cutoff = list.findIndex(entry => (bytes += Buffer.byteLength(JSON.stringify(entry)) + 1) > 10000);
    if (cutoff >= 0) {
      list.length = cutoff;
      value.coverage.resultLimitReached = true;
    }
  }
  return value;
}

const require = createRequire(import.meta.url);
function loadStagedEngine() {
  const staged = join(import.meta.dirname, 'engine.node');
  const info = lstatSync(staged, { throwIfNoEntry: false });
  if (!info?.isFile() || (info.mode & 0o6222) !== 0) throw new Error('Invalid staged code engine addon.');
  return require(staged);
}

// Walk the working diff and then first-parent commits from newest to oldest.
// A relocation sees the final address of its destination at *that* point in
// history. Reusing an intermediate name later must not redirect an older move.
function recentMoves(paths, working, history, search) {
  const changed = new Set();
  const addresses = new Map();
  const changes = [];
  let at = null;
  let partial = false;
  let commit = 0;
  for (const raw of [working, history]) {
    const parts = raw.split('\0');
    for (let i = 0; i < parts.length - 1; ) {
      const status = parts[i++].trim();
      if (!status) {
        // Git records whole seconds. An edit in that second cannot identify
        // which file occupied a name that has since been reused.
        at = Number(parts[i++]) * 1000;
        commit++;
        continue;
      }
      const from = parts[i++];
      const to = status.startsWith('R') ? parts[i++] : status === 'D' ? null : from;
      if (commit <= 1 && to) changed.add(to);
      if (to === from) continue;
      const destination = addresses.get(to);
      const final = destination ? destination.at(-1).to : to;
      const moves = addresses.get(from) ?? [];
      const reused = paths.has(from) || moves.length > 0;
      moves.push({ from, to: final, ...(reused && { before: at }) });
      addresses.set(from, moves);
    }
  }
  // Every incarnation of a name is needed to disambiguate an earlier observation.
  for (const [from, moves] of addresses) {
    if (search && !from.toLowerCase().includes(search) &&
        !moves.some(({ to }) => to?.toLowerCase().includes(search))) continue;
    if (changes.length + moves.length > 48 || !logicalPath(from) || from.includes('\uFFFD') ||
        moves.some(({ to }) => to !== null && (!logicalPath(to) || to.includes('\uFFFD') || !paths.has(to)))) {
      partial = true;
      continue;
    }
    changes.push(...moves);
  }
  return { changed, partial, changes };
}

function directoryRevision(ordered, parcels) {
  return digest(JSON.stringify(ordered.map(({ path, folder }) => [path, folder, parcels?.get(path)])));
}

function directoryEntries(paths, directory, changed, search, offset, filesOnly, locate, parcels) {
  const children = new Map();
  const files = [];
  let partial = false, count = 0;
  const prefix = directory ? directory + '/' : '';
  for (const path of paths) {
    if (search ? !path.toLowerCase().includes(search) : !path.startsWith(prefix)) continue;
    if (!logicalPath(path) || path.includes('\uFFFD')) {
      partial = true;
      continue;
    }
    if (search || filesOnly) {
      files.push(path);
      continue;
    }
    const key = prefix + path.slice(prefix.length).split('/', 1)[0];
    const child = children.get(key) ?? {
      path: key,
      folder: key !== path,
      files: 0,
      changed: 0,
      types: new Map(),
    };
    child.files++;
    count++;
    if (changed.has(path)) child.changed++;
    const ext = extname(path).toLowerCase().slice(0, 16);
    child.types.set(ext, (child.types.get(ext) ?? 0) + 1);
    children.set(key, child);
  }
  if (search || filesOnly) {
    // Sort paths, building objects for just the requested window. In a mixed
    // directory the first addresses on the street belong to this folder.
    const rank = path => (search ? path.toLowerCase() === search ? -2 : 0 :
      path.includes('/', prefix.length) ? 2 : 0) + Number(basename(path).startsWith('.'));
    files.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    const entries = files.slice(offset, offset + 12).map(path => ({
      path, folder: false, files: 1, changed: Number(changed.has(path)), extension: extname(path).toLowerCase().slice(0, 16),
    }));
    return { partial, count: files.length, total: files.length, largest: [], entries };
  }
  const ordered = [...children.values()].sort(
    (a, b) =>
      Number(b.folder) - Number(a.folder) ||
      Number(basename(a.path).startsWith('.')) - Number(basename(b.path).startsWith('.')) ||
      a.path.localeCompare(b.path),
  );
  const entry = ({ types, ...item }) => ({
    ...item, parcel: parcels.get(item.path), extension: [...types].sort((a, b) => b[1] - a[1])[0][0],
  });
  // A search has its own ordering. Following a resident needs the exact
  // window and ordinal the player would reach by paging this directory.
  if (locate !== undefined) {
    const ordinal = ordered.findIndex(item => item.path === locate);
    if (ordinal < 0) return;
    ordered[ordinal].ordinal = ordinal;
    offset = ordinal - ordinal % 12;
  }
  const largest = !offset ? ordered.filter(child => child.folder)
    .sort((a, b) => b.files - a.files).slice(0, 6)
    .map(child => ({ ...entry(child), ordinal: ordered.indexOf(child) })) : [];
  return {
    partial, count, total: ordered.length, largest, directoryRevision: directoryRevision(ordered, parcels),
    entries: ordered.slice(offset, offset + 12).map(entry),
  };
}

// A directory census uses Git's index and visible paths, independent of the
// bounded symbol sample. No file bodies or checkout paths go into a map frame.
async function survey(
  { root, checkoutPath, registeredRoot, workspaceRoot, land },
  { directory, offset, branches, environmentId, search = '', filesOnly = false, locate },
  signal,
) {
  if (
    (directory !== '' && !logicalPath(directory)) ||
    (locate !== undefined && (typeof locate !== 'string' || !logicalPath(locate) || search || filesOnly || branches || offset)) ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    typeof branches !== 'boolean' || typeof filesOnly !== 'boolean' ||
    typeof search !== 'string' || search.length > 360 ||
    typeof environmentId !== 'string'
  )
    return unavailable;
  search = search.trim().toLowerCase();
  const run = (...args) => git(root, args, signal);
  const id = (path) => digest(JSON.stringify([environmentId, resolve(path)]));
  const checkoutId = id(checkoutPath);
  const branchOf = () =>
    run('symbolic-ref', '--quiet', '--short', 'HEAD')
      .then((s) => s.trim())
      .catch((error) => {
        if (error.code !== 1) throw error;
        return null;
      });
  const [head, branch, refs, trees, shallow] = await Promise.all([
    headOf(root, signal),
    branchOf(),
    run(
      'for-each-ref',
      '--format=%(refname)%00%(committerdate:unix)%00%(symref)',
      'refs/heads',
      'refs/remotes/origin/HEAD',
    ),
    run('worktree', 'list', '--porcelain', '-z'),
    run('rev-parse', '--is-shallow-repository'),
  ]);
  let partial = false;
  let base = null;
  const local = new Map();
  for (const line of refs.trimEnd().split('\n')) {
    const [ref, date, target] = line.split('\0');
    if (ref === 'refs/remotes/origin/HEAD' && target?.startsWith('refs/remotes/origin/')) base = target;
    if (ref.startsWith('refs/heads/')) local.set(ref.slice(11), Number(date) * 1000 || null);
  }
  if (!base) base = ['refs/heads/main', 'refs/heads/master'].find((ref) => local.has(ref.slice(11))) ?? null;
  const baseline = base?.replace(/^refs\/(heads|remotes)\//, '') ?? null;
  const baseBranch = base?.replace(/^refs\/(heads\/|remotes\/origin\/)/, '') ?? null;
  const rows = [];
  const checked = new Set();
  for (const block of trees.split('\0\0')) {
    const [entry, ...info] = block.split('\0');
    if (!entry.startsWith('worktree ') || info.includes('bare')) continue;
    const path = entry.slice(9);
    const name = info.find((line) => line.startsWith('branch refs/heads/'))?.slice(18) ?? null;
    if (name) checked.add(name);
    const rowRoot = resolve(path);
    const current = rowRoot === root;
    const suppliedPath = rowRoot === registeredRoot ? workspaceRoot : path;
    rows.push({
      name,
      checkoutId: current ? checkoutId : id(suppliedPath),
      worktree: basename(path).slice(0, 120),
      current,
      prunable: info.some((line) => line === 'prunable' || line.startsWith('prunable ')),
    });
  }
  for (const name of local.keys()) {
    if (!checked.has(name))
      rows.push({ name, checkoutId: null, worktree: null, current: false, prunable: false });
  }
  const visible = rows
    .filter((row) => {
      if (!row.name || logicalPath(row.name))
        return !branches || !search || [row.name, row.worktree].some(name => name?.toLowerCase().includes(search));
      partial = true;
      return false;
    })
    .sort(
      (a, b) =>
        Number(b.current) - Number(a.current) ||
        Number(b.prunable) - Number(a.prunable) ||
        Number(!a.worktree) - Number(!b.worktree) ||
        (local.get(a.name) ?? Infinity) - (local.get(b.name) ?? Infinity) ||
        (a.name ?? '').localeCompare(b.name ?? ''),
    );
  const worktrees = visible.filter((r) => r.worktree);
  const window = branches ? visible.slice(offset, offset + 12) : worktrees.slice(0, 12);
  if (!branches && worktrees.length > window.length) partial = true;
  const delta = new Map();
  const compare = window.flatMap((row) => (row.name && local.has(row.name) ? ['refs/heads/' + row.name] : []));
  if (base && compare.length) {
    try {
      const oid = (await run('rev-parse', '--verify', base)).trim();
      const output = await run('for-each-ref', '--format=%(refname)%00%(ahead-behind:' + oid + ')', ...compare);
      for (const line of output.trimEnd().split('\n')) {
        const [ref, distance] = line.split('\0');
        if (!/^\d+ \d+$/.test(distance)) continue;
        if (!compare.includes(ref)) continue;
        const [ahead, behind] = distance.split(' ').map(Number);
        if (ahead && behind) {
          const common = await run('merge-base', oid, ref).catch((error) => {
            if (error.code !== 1) throw error;
            return null;
          });
          if (!common) continue;
        }
        delta.set(ref.slice(11), { ahead, behind });
      }
    } catch {
      // Older Git versions lack ahead-behind. A missing comparison is not zero.
      signal.throwIfAborted();
      partial = true;
    }
  }
  const tips = window.map((row) => ({
    ...row,
    at: local.get(row.name) ?? null,
    primary: !!row.name && row.name === baseBranch,
    ahead: null,
    behind: null,
    ...delta.get(row.name),
  }));
  let entries = [], largest = [], revision;
  const changes = [];
  let total = visible.length;
  let count = 0;
  if (!branches) {
    const diff = [
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--name-status',
      '--find-renames=60%',
      '-l200',
      '-z',
    ];
    const [listed, deleted, working, committed] = await Promise.all([
      run('ls-files', '--cached', '--others', '--exclude-standard', '-z'),
      run('ls-files', '--deleted', '-z'),
      head ? run(...diff, head, '--') : '',
      head
        ? run(
            '-c',
            'log.showRoot=false',
            'log',
            '--first-parent',
            '--max-count=16',
            '--diff-merges=first-parent',
            '--format=%x00%ct',
            '--no-notes',
            '--no-show-signature',
            '--no-ext-diff',
            '--no-textconv',
            '--name-status',
            '-z',
            '--find-renames=60%',
            '-l200',
            head,
            '--',
          ).catch(() => {
            signal.throwIfAborted();
            // A very large commit can exceed the bounded Git output buffer.
            // Keep the live census and working changes usable without that history.
            partial = true;
            return '';
          })
        : '',
    ]);
    const paths = new Set(listed.split('\0').filter(Boolean));
    for (const path of deleted.split('\0')) paths.delete(path);
    const recent = recentMoves(paths, working, committed, search);
    const { changed } = recent;
    partial ||= recent.partial;
    changes.push(...recent.changes);
    // Cache one authorized census per reader, never per HEAD. Untracked
    // additions and working-tree deletions also change physical addresses.
    if (!search && !filesOnly) {
      const key = createHash('sha256').update(checkoutId).update(listed).update('\0').update(deleted).digest('hex');
      if (key !== land.key) {
        land.parcels = districtPlan([...paths].filter(path => logicalPath(path) && !path.includes('\uFFFD')));
        land.key = key;
      }
    }
    const page = directoryEntries(paths, directory, changed, search, offset, filesOnly, locate, land.parcels);
    if (!page) return unavailable;
    partial ||= page.partial;
    ({ count, total, largest, entries, directoryRevision: revision } = page);
    // Keep a physical scale for non-code doors (stylesheets, assets, docs).
    // Inspect only the visible page of this Git checkout, without opening
    // files or following links to another location.
    await Promise.all(entries.map(async entry => {
      if (entry.folder || source(entry.path)) return;
      const path = join(root, entry.path);
      try {
        if (await realpath(path) !== path) return;
        const stat = await lstat(path);
        if (stat.isFile() && Number.isSafeInteger(stat.size)) entry.bytes = stat.size;
      } catch {
        // A withdrawn or unreadable entry retains only its surveyed address.
      }
    }));
  }
  if (head !== (await headOf(root, signal)) || branch !== (await branchOf())) return unavailable;
  const result = {
    checkoutId,
    branch,
    baseline,
    tips,
    largest,
    entries,
    count,
    total,
    ...(revision !== undefined && { directoryRevision: revision }),
    changes,
    partial,
    observedAt: Date.now(),
    head: head ?? null,
    shallow: shallow.trim() === 'true',
  };
  while (Buffer.byteLength(JSON.stringify(result)) > resultBytes && changes.length) {
    result.partial = true;
    const { from } = changes.pop();
    while (changes.at(-1)?.from === from) changes.pop();
  }
  return Buffer.byteLength(JSON.stringify(result)) <= resultBytes ? result : unavailable;
}

export function verifyEngineAddon({ CodeEngine }) {
  if (typeof CodeEngine?.prototype.selectProjectCodeV1 !== 'function' ||
      typeof CodeEngine.prototype.indexRetained !== 'function') {
    throw new Error('The code engine addon does not implement the worker indexing and selector contract');
  }
}

const lineageSymbolLimit = 64;
const lineageSpanLimit = 32;

function validLineage(value) {
  return logicalPath(value?.filePath) &&
    (value.symbol === undefined || (typeof value.symbol === 'string' && value.symbol.trim() && value.symbol.length <= 512)) &&
    Array.isArray(value.postimages) && value.postimages.length <= 64 &&
    value.postimages.every(row => Number.isSafeInteger(row?.startLine) && row.startLine > 0 &&
      Number.isSafeInteger(row.lineCount) && row.lineCount > 0 && row.lineCount <= 2048 &&
      (row.changedLines === undefined || (Array.isArray(row.changedLines) && row.changedLines.length <= lineageSpanLimit &&
        row.changedLines.every(line => Number.isSafeInteger(line) && line >= row.startLine && line < row.startLine + row.lineCount))) &&
      typeof row.digest === 'string' && /^[a-f0-9]{64}$/.test(row.digest));
}

// Match exact saved lines, including terminators. Duplicate context is not
// sufficient to attribute a change to any one occurrence.
function verifyPostimages(bytes, requests) {
  const lines = [0];
  for (let i = 0; i < bytes.length; i++) if (bytes[i] === 10) lines.push(i + 1);
  if (lines.at(-1) !== bytes.length) lines.push(bytes.length);
  return requests.map(({ startLine, lineCount, digest: expected }) => {
    const start = lines[startLine - 1], end = lines[startLine - 1 + lineCount];
    if (end === undefined) return 'historical';
    const window = bytes.subarray(start, end);
    if (digest(window) !== expected) return 'historical';
    if (window.at(-1) === 10) {
      // A leading LF also proves the start boundary. Check BOF separately.
      if (start && bytes.subarray(0, window.length).equals(window)) return 'ambiguous';
      const bordered = Buffer.concat([Buffer.from('\n'), window]);
      const first = bytes.indexOf(bordered);
      if (first >= 0 && (first !== start - 1 || bytes.indexOf(bordered, first + 1) >= 0)) return 'ambiguous';
    }
    return 'matched';
  });
}

async function prioritizeLineage(engine, request, states, selected, signal) {
  // Take one line per verified hunk before spending more work on larger edits.
  const matched = request.postimages.filter((_, i) => states[i] === 'matched');
  if (!matched.length) return selected.symbols;
  const lines = new Set();
  for (let i = 0; i < lineageSpanLimit && lines.size < lineageSymbolLimit; i++) {
    for (const { startLine, lineCount, changedLines } of matched) {
      if (i >= (changedLines?.length ?? lineCount)) continue;
      lines.add(changedLines?.[i] ?? startLine + i);
      if (lines.size === lineageSymbolLimit) break;
    }
  }
  // Reuse the sealed single-file index. Bound both native calls and total
  // additional rows, including duplicate occurrences across changed lines.
  const rows = new Map();
  const lastStart = selected.symbols.at(-1).startLine;
  let remaining = lineageSymbolLimit;
  for (const line of lines) {
    let candidates = selected.symbols;
    // Native rows are ordered by declaration start. A page can split a line.
    if (line >= lastStart && remaining) {
      signal.throwIfAborted();
      const focus = await engine.selectProjectCodeV1('symbols', remaining, 1, request.filePath, undefined, line);
      remaining -= focus.symbols.length;
      if (focus.state !== 'not-required' || focus.truncated || focus.files.length !== 1 ||
          focus.files[0].path !== request.filePath || focus.files[0].digest !== selected.files[0].digest) continue;
      candidates = focus.symbols;
    }
    for (const row of candidates) {
      if (row.startLine <= line && line <= row.endLine) rows.set(row.id, row);
    }
  }
  for (const row of selected.symbols) rows.set(row.id, row);
  return [...rows.values()].slice(0, lineageSymbolLimit);
}

// A file proof needs neither a repository grep nor a project-wide rebuild.
// Keep its short-lived index independent of the retained navigation generation.
async function proveLineage(root, checkoutPath, request, engine, signal, confirmSample) {
  const { filePath, symbol, postimages } = request;
  const empty = { checkoutPath, filePath, state: 'unavailable', digest: null,
    symbolsComplete: false, symbols: [], postimages: [] };
  const names = await git(root, ['--literal-pathspecs', 'ls-files', '--cached', '--others',
    '--exclude-standard', '-z', '--', filePath], signal).catch(() => null);
  signal.throwIfAborted();
  if (names === null) return empty;
  if (!names.split('\0').includes(filePath)) {
    return lstat(join(root, filePath)).then(() => empty, error =>
      error.code === 'ENOENT' ? { ...empty, state: 'missing' } : empty);
  }
  const head = await headOf(root, signal);
  let file;
  try {
    file = await readSource(root, filePath, maxFile, undefined, true);
  } catch (error) {
    signal.throwIfAborted();
    return error.code === 'ENOENT' ? { ...empty, state: 'missing' } : empty;
  }
  if (!file) return empty;
  const snapshot = { head, files: [file] };
  const proof = { ...empty, symbols: [], state: 'verified', digest: file.sha, postimages: verifyPostimages(file.source, postimages) };
  // Hunk digests describe bytes. Malformed text cannot supply symbol coordinates.
  if (source(filePath) && isUtf8(file.source)) {
    signal.throwIfAborted();
    const text = file.source.toString('utf8');
    const { sourceWindows, coverage } = await engine.index([
      { path: filePath, source: text, pathRank: 0 },
    ], head);
    signal.throwIfAborted();
    const selected = await engine.selectProjectCodeV1('symbols', lineageSymbolLimit, 1, filePath, symbol);
    const { indexed, windows } = sourceEvidence(selected.files, snapshot, sourceWindows);
    const view = indexed.get(filePath);
    if (view && selected.state === 'not-required') {
      const extracted = !windows.has(filePath) &&
        coverage.filesIndexed === 1 && !coverage.filesPartial && !coverage.filesWithheld && !coverage.filesUnsupported;
      proof.symbolsComplete = extracted && !selected.truncated;
      const rows = extracted && selected.truncated && selected.symbols.length === lineageSymbolLimit && symbol === undefined
        ? await prioritizeLineage(engine, request, proof.postimages, selected, signal)
        : selected.symbols;
      for (const row of rows) {
        const node = row.path === filePath && view.contains(row) && displaySymbol(row, view);
        if (!node || (symbol && symbol !== node.name && symbol !== node.qualifiedName)) {
          proof.symbolsComplete = false;
          continue;
        }
        const { id, name, qualifiedName, startLine, endLine, startColumn, endColumn } = node;
        proof.symbols.push({ id, name, qualifiedName, startLine, endLine, startColumn, endColumn });
      }
      while (proof.symbols.length && Buffer.byteLength(JSON.stringify(proof)) > resultBytes) {
        proof.symbols.pop();
        proof.symbolsComplete = false;
      }
    }
  }
  return await verified(root, snapshot, signal, confirmSample) ? proof : empty;
}

function folderBinding(root) {
  try {
    if (isAbsolute(root) && realpathSync.native(root) === root &&
        !lstatSync(join(root, '.git'), { throwIfNoEntry: false })) return directoryIdentity(root);
  } catch {}
  return null;
}

async function workspacePage(root, identity, query, signal) {
  const { directory, offset, branches, environmentId, search = '', filesOnly = false } = query;
  const visible = part => !part.startsWith('.') && part !== 'node_modules';
  if (query.locate !== undefined || !identity || branches !== false || !Number.isSafeInteger(offset) || offset < 0 ||
      typeof environmentId !== 'string' || typeof search !== 'string' || search.length > 360 ||
      typeof filesOnly !== 'boolean' || (directory !== '' && (!logicalPath(directory) || !directory.split('/').every(visible))))
    return unavailable;
  const folder = join(root, directory);
  if (folderBinding(root) !== identity || realpathSync.native(folder) !== folder) return unavailable;
  const before = directoryIdentity(folder);
  const needle = search.toLowerCase().trim();
  const children = [];
  let seen = 0;
  for await (const child of await opendir(folder)) {
    signal.throwIfAborted();
    if (++seen > sample.discoveryFiles) break;
    const name = child.name;
    const path = directory ? directory + '/' + name : name;
    if (!visible(name) || !logicalPath(path) || name.includes('\uFFFD') ||
        (!child.isFile() && !child.isDirectory()) || (filesOnly && !child.isFile()) ||
        !name.toLowerCase().includes(needle)) continue;
    children.push({ path, folder: child.isDirectory(), files: Number(child.isFile()), changed: 0,
      extension: child.isFile() ? extname(name).toLowerCase().slice(0, 16) : '' });
  }
  if (folderBinding(root) !== identity || realpathSync.native(folder) !== folder || directoryIdentity(folder) !== before)
    return unavailable;
  children.sort((a, b) => Number(b.folder) - Number(a.folder) || a.path.localeCompare(b.path));
  return {
    source: 'workspace', checkoutId: digest(JSON.stringify([environmentId, root])), branch: null, head: null,
    baseline: null, shallow: false, partial: true, observedAt: Date.now(), tips: [], largest: [], changes: [],
    ...(!needle && !filesOnly && { directoryRevision: directoryRevision(children) }),
    count: children.length, total: children.length, entries: children.slice(offset, offset + 12),
  };
}

export function createReader(project, addon) {
  return boundReader(project, addon ? require(addon) : loadStagedEngine());
}

function boundReader({ workspaceRoot, projectId }, api, selection) {
  verifyEngineAddon(api);
  const { CodeEngine, catalog, rankBatch } = api;
  let languages, placePage;
  const land = {};
  let generation = 0;
  const stop = new AbortController();
  const { signal } = stop;
  const lookup = path => repository(path, signal).catch(() => null);
  const folder = folderBinding(workspaceRoot);
  const binding = selection ? Promise.resolve(selection) : lookup(workspaceRoot);
  const generations = new Map();
  function clearGeneration(root) {
    const retained = generations.get(root);
    if (!retained) return;
    generations.delete(root);
    retained.engine.cancel();
    retained.engine.close();
  }
  function clearGenerations() {
    for (const root of generations.keys()) clearGeneration(root);
  }
  function pruneGenerations() {
    for (const { checkout } of generations.values()) {
      try {
        if (realpathSync.native(checkout.root) === checkout.root &&
            directoryIdentity(checkout.root) === checkout.rootIdentity &&
            directoryIdentity(checkout.commonDirectory) === checkout.commonIdentity) continue;
      } catch { /* A removed checkout no longer owns a retained generation. */ }
      clearGeneration(checkout.root);
    }
  }
  function retainedGeneration(checkout) {
    const retained = generations.get(checkout.root);
    if (retained && !sameCheckout(retained.checkout, checkout)) {
      clearGeneration(checkout.root);
      return undefined;
    }
    if (retained) {
      generations.delete(checkout.root);
      generations.set(checkout.root, retained);
    }
    return retained;
  }
  function close() {
    stop.abort();
    land.parcels = undefined;
    placePage = undefined;
    clearGenerations();
  }
  let busy = false;
  async function query(worktreePath, input) {
    const graph = validWorldGraph(input?.worldGraph) ? input.worldGraph : undefined;
    const absent = () => graph ? unavailableGraph(graph) : unavailable;
    if (busy) return absent();
    busy = true;
    try {
      const result = await read(worktreePath, input);
      return graph && !result.coverage ? absent() : result;
    } catch (error) {
      if ((!input?.projectCode && !input?.codeLineage && !graph && !input?.worldPlaces) || stop.signal.aborted) throw error;
      return absent();
    } finally {
      busy = false;
    }
  }
  async function read(worktreePath, input) {
    const places = input?.worldPlaces;
    if (places !== undefined && (!validWorldPlaces(places) || Object.keys(input).length !== 1)) return unavailable;
    if (input?.codeLineage !== undefined && Object.keys(input).length !== 1) return unavailable;
    if (input?.memoryRank !== undefined) {
      const { query, tokens, candidates, now } = input.memoryRank;
      if (stop.signal.aborted || !projectId || !Array.isArray(candidates) ||
          candidates.length === 0 || candidates.length > 32 || typeof rankBatch !== 'function') return unavailable;
      const scores = await rankBatch(query, tokens, candidates, now, stop.signal);
      stop.signal.throwIfAborted();
      return scores;
    }
    const code = input?.projectCode;
    if (input?.codeLineage !== undefined) {
      if (!validLineage(input.codeLineage) || code || input.survey || input.worldGraph !== undefined) return unavailable;
    } else if (input?.worldGraph !== undefined) {
      if (!validWorldGraph(input.worldGraph) || Object.keys(input).length !== 1) return unavailable;
    } else if (code !== undefined) {
      if (!validQuery(code)) return unavailable;
    } else if (!places && !input?.survey && (!logicalPath(input?.path) ||
        (input.symbol !== undefined && (typeof input.symbol !== 'string' || !input.symbol.trim() || input.symbol.length > 256)))) {
      return { state: 'invalid-path' };
    }
    // T3 keys responses by the registered path. Keep file access, generations
    // and citations bound to the physical checkout, even through a symlink.
    const registered = await binding;
    signal.throwIfAborted();
    if (!registered) {
      if (!folder || !input?.survey || Object.keys(input).length !== 1 ||
          (worktreePath != null && worktreePath !== workspaceRoot)) return unavailable;
      return workspacePage(workspaceRoot, folder, input.survey, signal).catch(() => unavailable);
    }
    pruneGenerations();
    const checkoutPath = resolve(worktreePath ?? workspaceRoot);
    if (checkoutPath.length > 4096) return unavailable;
    async function boundCheckout() {
      const main = await lookup(workspaceRoot);
      signal.throwIfAborted();
      if (!sameCheckout(registered, main)) {
        clearGenerations();
        return null;
      }
      if (worktreePath == null) return main;
      const linked = await lookup(worktreePath);
      signal.throwIfAborted();
      if (linked && sameCommonDirectory(registered, linked)) return linked;
      // Release an invalidated physical checkout without disturbing its peers.
      // realpath also handles a registered alias whose target was replaced.
      let root = checkoutPath;
      try { root = realpathSync.native(worktreePath); } catch { /* The path was removed. */ }
      clearGeneration(root);
      return null;
    }
    const checkout = selection ?? await boundCheckout();
    if (!checkout || checkout.root.length > 4096) return unavailable;
    let result;
    let stillBound;
    // Rebinding invokes Git. Saves can land while it runs, so the HEAD and
    // sampled file identities must be checked after that last checkout lookup.
    async function confirmSample(head, files) {
      stillBound = sameCheckout(checkout, await boundCheckout());
      return stillBound && stillSample(checkout.root, head, files, signal);
    }
    try {
      result = await readCheckout(checkout, checkoutPath, input, confirmSample, registered.root);
    } finally {
      stillBound ??= sameCheckout(checkout, await boundCheckout());
      if (!stillBound) clearGeneration(checkout.root);
    }
    return stillBound ? result : unavailable;
  }

  async function readCheckout(checkout, checkoutPath, input, confirmSample, registeredRoot) {
    if (input.survey) {
      return survey({ root: checkout.root, checkoutPath, registeredRoot, workspaceRoot, land }, input.survey, signal);
    }
    const code = input.projectCode;
    const graph = input.worldGraph;
    if (graph) {
      if (graph.checkoutId !== digest(JSON.stringify([graph.environmentId, checkoutPath]))) return unavailableGraph(graph);
      if (graph.head !== ((await headOf(checkout.root, signal)) ?? null)) return unavailableGraph(graph, 'stale');
    }
    const worktree = digest(checkout.root);
    if (input.worldPlaces) return readPlaces(checkout, checkoutPath, input.worldPlaces, confirmSample);
    if (input.codeLineage) return withTemporaryEngine(worktree, engine =>
      proveLineage(checkout.root, checkoutPath, input.codeLineage, engine, signal, confirmSample));
    const retained = retainedGeneration(checkout);
    let current = retained;
    if (code && !languages) {
      const { revision, languages: descriptors } = catalog();
      languages = { catalogRevision: revision, languages: descriptors
        .filter(row => row.extensions.some(ext => extensions.has(ext.toLowerCase()))).map(row => row.name) };
    }
    const compare = code?.operation === 'freshness';
    const focus = code ? code.filePath ?? code.symbol?.filePath ?? code.from?.filePath ?? code.to?.filePath : input.path;
    const inspect = compare || code?.operation === 'status';
    const path = inspect ? retained?.path : focus;
    const other = inspect ? retained?.other : code?.to?.filePath;
    // For path-only impact, prioritize files mentioning the module in an import.
    const module = path && posix.basename(path, posix.extname(path));
    const imported = module && module !== 'index' ? '/' + module : undefined;
    const terms = graph ? undefined : inspect ? retained?.terms : {
      literals: [
        code?.text, !code?.filePath && code?.name, code?.symbol?.name, code?.from?.name, code?.to?.name,
        code ? (code.operation === 'affected' || code.direction === 'imported-by') && imported :
          input.symbol ?? imported,
      ].filter(value => typeof value === 'string' && value.trim() && !/[\0\n\r]/.test(value)),
      identifiers: [code?.text, !code?.filePath && code?.name,
        ...[code?.symbol, code?.from, code?.to].map(selector => !selector?.filePath && selector?.name)]
        .filter(name => name && /^[A-Za-z_$][\w$]*$/.test(name)),
      search: code?.operation === 'search',
    };
    const snapshot = await capture(checkout.root, path, signal, { other, compare, terms,
      retained: graph && retained?.agent ? undefined : retained, visiblePaths: graph?.paths });
    signal.throwIfAborted();
    if (graph && snapshot && graph.head !== (snapshot.head ?? null)) return unavailableGraph(graph, 'stale');
    // A map may warm the engine before the first code query. Its visible
    // paths are not a project code roster to compare against a wider sample.
    if (compare) return snapshot && await confirmSample(snapshot.head, snapshot.files)
      ? projectReport(checkoutPath, code.operation, languages, snapshot, retained?.agent ? retained : undefined) : unavailable;
    if (!snapshot || !snapshot.files.length || (other && !snapshot.files.some(file => file.path === other))) {
      return graph ? unavailableGraph(graph, 'unavailable', snapshot?.listed) : code ? unavailable : { state: 'missing' };
    }
    if (graph && retained?.agent && retained.fingerprint !== snapshot.fingerprint) {
      return readMapSample(checkout, worktree, graph, snapshot, retained, confirmSample);
    }
    if (!retained) {
      while (generations.size >= retainedWorktrees) clearGeneration(generations.keys().next().value);
      current = { checkout, engine: new CodeEngine(projectId, worktree) };
      // Make the first index cancellable by close() before awaiting it.
      generations.set(checkout.root, current);
    }
    const reused = current.fingerprint === snapshot.fingerprint;
    if (!reused) {
      const changed = [], unchanged = [];
      for (const { path, source, sha, pathRank } of rankedSources(snapshot.files)) {
        if (retained?.roster?.get(path) === sha) unchanged.push({ path, digest: 'sha256:' + sha, pathRank });
        else changed.push({ path, source, pathRank });
      }
      try {
        const indexed = unchanged.length
          ? await current.engine.indexRetained(changed, unchanged, snapshot.head)
          : await current.engine.index(changed, snapshot.head);
        signal.throwIfAborted();
        current = { checkout, engine: current.engine, indexed, indexedAt: Date.now(),
          generation: ++generation, fingerprint: snapshot.fingerprint, roster: roster(snapshot) };
        generations.set(checkout.root, current);
      } catch (error) {
        if (!retained) clearGeneration(checkout.root);
        throw error;
      }
    }
    // Identical samples can have distinct selectors. Refresh follows the most recent one.
    if (!graph) Object.assign(current, { agent: true, path, other, terms, hints: snapshot.hints,
      listed: snapshot.listed, failed: snapshot.failed, relevant: snapshot.relevant });
    async function verifySnapshot() {
      const checked = await verified(checkout.root, snapshot, signal, confirmSample);
      signal.throwIfAborted();
      // The retained hint contains no raw source. Render only from checked bytes.
      current.sourceStamps = checked && new Map(checked.files.map(({ path, sha, size, stamp }) =>
        [path, { path, sha, size, stamp }]));
      return checked;
    }
    if (graph) {
      const facts = await current.engine.facts(true);
      signal.throwIfAborted();
      // Review the full native sample once, before the renderer drops nodes or edges.
      let unused;
      if (graph.reviewUnused) {
        try {
          unused = await unusedFunctions(checkout.root, snapshot.files.map(file => file.path), facts, current.indexed, signal);
        } catch {
          signal.throwIfAborted();
          // A failed text scan must withhold hints without taking down the roads.
          unused = { withheld: true };
        }
      }
      const checked = await verifySnapshot();
      return checked ? repositoryGraph(graph, facts, checked, current.indexed.sourceWindows, unused) : unavailableGraph(graph, 'stale');
    }
    if (code) {
      if (code.operation === 'status') {
        // The native selector already owns the census. A first status read
        // needs neither graph rows nor a traversal across the addon boundary.
        const census = current.stats ? undefined : generationCensus(
          (await current.engine.selectProjectCodeV1('status', 1, 1)).summary, current.indexedAt);
        signal.throwIfAborted();
        if (!await verifySnapshot()) return unavailable;
        if (census) Object.assign(current, census);
        return projectReport(checkoutPath, code.operation, languages, snapshot, current);
      }
      if (code.operation === 'symbols' || code.operation === 'callers') {
        const selector = code.operation === 'symbols' ? code : code.symbol;
        const select = async limit => {
          signal.throwIfAborted();
          const value = await current.engine.selectProjectCodeV1(code.operation, limit, code.depth ?? 1,
            selector.filePath, selector.name, selector.line && Math.min(selector.line, 0xffffffff));
          signal.throwIfAborted();
          return value;
        };
        let limit = code.limit ?? 50;
        let selection = await select(limit);
        const census = generationCensus(selection.summary, current.indexedAt);
        const report = projectReport(checkoutPath, code.operation, languages, snapshot, { ...current, ...census });
        while (limit > 0) {
          const checked = await verifySnapshot();
          if (!checked) return unavailable;
          const rendered = renderSelection(selection, report, checked, current.indexed.sourceWindows);
          const size = Buffer.byteLength(JSON.stringify(rendered));
          if (size <= resultBytes) {
            Object.assign(current, census);
            return rendered;
          }
          limit = Math.floor(limit * resultBytes / size);
          if (limit) selection = await select(limit);
        }
        return unavailable;
      }
      if (code.operation === 'tests' && current.indexed.coverage.testAttributionLimited) return unavailable;
      const facts = await current.engine.facts(importEvidence.has(code.operation));
      signal.throwIfAborted();
      const unused = code.operation === 'dead-code'
        ? await unusedFunctions(checkout.root, [code.filePath], facts, current.indexed, signal)
        : undefined;
      const checked = await verifySnapshot();
      if (!checked) return unavailable;
      current.stats = { nodes: facts.symbols.length, edges: facts.relations.length,
        files: facts.files.length, lastUpdated: current.indexedAt };
      current.indexedLanguages = [...new Set(facts.files.map(file => file.language))].sort();
      current.pending = facts.unresolved.length;
      current.unverified = facts.files.some(file => !current.roster.has(file.path) ||
        file.digest !== 'sha256:' + current.roster.get(file.path));
      const report = projectReport(checkoutPath, code.operation, languages, snapshot, current);
      return projectQuery(code, report, facts, checked, current.indexed.sourceWindows, unused);
    }
    const impact = await current.engine.impact(input.path, input.symbol);
    signal.throwIfAborted();
    if (!impact.sourceDigest) return { state: 'unindexed' };
    const moduleFacts = input.symbol === undefined ? await current.engine.facts?.(true) : undefined;
    const checked = await verifySnapshot();
    if (!checked) return { state: 'changed' };
    signal.throwIfAborted();
    // A caller or test may live in a different file from the inspected symbol.
    // Bind each jump to the original bytes verified above, before applying the frame budget.
    for (const rows of [impact.symbols, impact.callers, impact.tests]) {
      for (const row of rows) row.sha256 = current.roster.get(row.path);
    }
    if (moduleFacts) qualifyDefinitions(input.path, impact.symbols, moduleFacts);
    const importers = moduleFacts && importingModules(input.path, moduleFacts, checked, current.indexed.sourceWindows);
    return bounded({ state: 'ready', ...impact, ...(importers && { importers }), worktree, digest: snapshot.files[0].sha,
      head: snapshot.head ?? null, omitted: snapshot.omitted, reused });
  }

  // Panning to a different sample must not replace the agent's retained index
  // or change the focus used by its next status or freshness query.
  async function readMapSample(checkout, worktree, graph, snapshot, retained, confirmSample) {
    const key = digest(JSON.stringify([graph.checkoutId, [...graph.paths].sort(), snapshot.fingerprint, snapshot.listed,
      snapshot.failed, snapshot.omitted, snapshot.files.map(file => file.path)]));
    const verify = () => verified(checkout.root, snapshot, signal, confirmSample);
    const stale = () => unavailableGraph(graph, 'stale');
    if (retained.mapSample?.key === key) {
      if (!await verify()) return stale();
      return { ...structuredClone(retained.mapSample.result), observedAt: Date.now() };
    }
    return withTemporaryEngine(worktree, async engine => {
      const { sourceWindows } = await engine.index(rankedSources(snapshot.files).map(
        ({ path, source, pathRank }) => ({ path, source, pathRank })), snapshot.head);
      signal.throwIfAborted();
      const facts = await engine.facts(true);
      signal.throwIfAborted();
      const checked = await verify();
      if (!checked) return stale();
      const result = await repositoryGraph(graph, facts, checked, sourceWindows);
      if (result.state === 'partial') retained.mapSample = { key, result: structuredClone(result) };
      return result;
    });
  }

  async function withTemporaryEngine(worktree, read) {
    signal.throwIfAborted();
    const engine = new CodeEngine(projectId, worktree);
    const cancel = () => engine.cancel();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      return await read(engine);
    } finally {
      signal.removeEventListener('abort', cancel);
      engine.close();
    }
  }

  async function readPlaces(checkout, checkoutPath, request, confirmSample) {
    const { root } = checkout;
    const { environmentId, checkoutId, head, path, search, generation, offset = 0 } = request;
    if (checkoutId !== digest(JSON.stringify([environmentId, checkoutPath]))) return unavailable;
    if (head !== (await headOf(root, signal) ?? null)) return stalePlaces;

    // Retain one encoded program, never compiler state or original source.
    // Revalidate every dependency even when only a later byte slice is requested.
    let page = placePage?.checkoutId === checkoutId && placePage.path === path &&
      sameCheckout(placePage.checkout, checkout) ? placePage : undefined;
    if (!generation || page?.generation !== generation) {
      const { revision, languages } = catalog();
      const suffixes = new Set(languages.flatMap(row => row.extensions));
      const scripts = new Set(languages.find(row => row.name === 'typescript').extensions);
      const related = search ? suffixes : scripts.has(placeSuffix(path)) ? scripts : new Set();
      const terms = search ? { literals: [search], suffixes } : undefined;
      const snapshot = await capture(root, path, signal, { terms, placeExtensions: related });
      if (!snapshot) return generation || request.digest ? stalePlaces : unavailable;
      if (head !== (snapshot.head ?? null) || (request.digest && request.digest !== snapshot.files[0]?.sha)) return stalePlaces;
      if (search || page?.fingerprint !== snapshot.fingerprint || page.failed !== snapshot.failed || page.omitted !== snapshot.omitted) {
        const result = await withTemporaryEngine(digest(root), engine =>
          collectPlaces(root, snapshot, engine, signal, { revision, scripts, suffixes }, request));
        signal.throwIfAborted();
        if (!result) return unavailable;
        if (search) {
          const valid = snapshot.files.length ? await verified(root, snapshot, signal, confirmSample) :
            await confirmSample(snapshot.head, []);
          return valid ? result : stalePlaces;
        }
        if (result.length > maxProgramBytes) return unavailable;
        const packed = result.length > placeSliceBytes ? gzipSync(result, { level: 1 }) : result;
        const gzip = packed.length < result.length;
        page = { checkout, checkoutId, path, generation: digest(result), bytes: gzip ? packed : result, gzip,
          fingerprint: snapshot.fingerprint, failed: snapshot.failed, omitted: snapshot.omitted,
          head: snapshot.head, files: snapshot.files.map(({ path, sha }) => ({ path, sha })) };
      }
    }
    if ((generation && generation !== page.generation) || head !== (page.head ?? null) ||
        (request.digest && request.digest !== page.files[0].sha)) return stalePlaces;
    if (offset >= page.bytes.length) return unavailable;
    if (!await verified(root, page, signal, confirmSample)) return stalePlaces;
    const end = Math.min(offset + placeSliceBytes, page.bytes.length);
    placePage = page;
    return { state: 'page', checkoutId, head, generation: page.generation, offset, gzip: page.gzip,
      next: end < page.bytes.length ? end : null, data: page.bytes.toString('base64', offset, end) };
  }

  return { query, close, ready: binding.then(() => undefined) };
}

async function serve() {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let reader, api, project;
  const repositories = new Map();
  const stop = new AbortController();
  function shutdown() {
    stop.abort();
    lines.close();
    process.stdin.destroy();
    reader?.close();
    for (const entry of repositories.values()) entry.reader.close();
    repositories.clear();
  }
  async function query({ repositoryRoot: root, worktreePath, input }) {
    if (root === undefined) return reader.query(worktreePath, input);

    // Only the host envelope authorizes a fresh selection. This replaces the
    // reader's initial checkout lookup. Its final check stays pinned.
    const checkout = await repository(root, stop.signal).catch(() => null);
    let entry = repositories.get(root);
    repositories.delete(root);
    if (entry && !sameCheckout(entry.checkout, checkout)) {
      entry.reader.close();
      entry = undefined;
    }
    if (!checkout) return unavailable;
    if (!entry) {
      if (repositories.size >= 2) {
        const oldest = repositories.keys().next().value;
        repositories.get(oldest).reader.close();
        repositories.delete(oldest);
      }
      entry = { checkout, reader: boundReader({ ...project, workspaceRoot: root }, api, checkout) };
    }
    repositories.set(root, entry);
    return entry.reader.query(null, input);
  }
  process.once('SIGTERM', shutdown);
  try {
    for await (const line of lines) {
      const frame = JSON.parse(line);
      if (!reader) {
        if (frame.format !== 1 || !frame.project?.projectId) throw new Error('Expected a worker envelope');
        project = frame.project;
        api = loadStagedEngine();
        reader = boundReader(project, api);
        continue;
      }
      const value = await query(frame).catch(() => unavailable);
      const reply = JSON.stringify({ id: frame.id, value });
      process.stdout.write((Buffer.byteLength(reply) <= frameBytes ? reply :
        JSON.stringify({ id: frame.id, value: unavailable })) + '\n');
    }
  } finally {
    shutdown();
  }
}

function validWorldCheckout(query) {
  return query !== null && typeof query === 'object' &&
    typeof query.environmentId === 'string' && query.environmentId.length > 0 && query.environmentId.length <= 2048 &&
    typeof query.checkoutId === 'string' && /^[a-f0-9]{64}$/.test(query.checkoutId) &&
    (query.head === null || (typeof query.head === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(query.head)));
}

const stalePlaces = Object.freeze({ state: 'stale' });
const placeSliceBytes = 42_000;
const maxProgramBytes = 8 * maxFile;
const placeSuffix = path => (posix.extname(path).slice(1) || posix.basename(path)).toLowerCase();

function validWorldPlaces(query) {
  if (!validWorldCheckout(query)) return false;
  const { offset = 0, search, path, generation, digest } = query;
  const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  if (!Number.isSafeInteger(offset) || offset < 0) return false;
  if (search !== undefined) return typeof search === 'string' && search.length > 0 && search.length <= 128 &&
    search.trim() === search && !/[\0\r\n]/.test(search) && path === undefined && digest === undefined && generation === undefined;
  return logicalPath(path) && (digest === undefined || hash(digest)) && offset < maxProgramBytes &&
    (offset ? hash(generation) && offset % placeSliceBytes === 0 : generation === undefined);
}

// Compare only the captured bytes to HEAD. Git status/diff against the working
// tree could execute a checkout's configured clean filters.
async function placeDirty(root, head, files, signal) {
  if (!head) return null;
  const tree = await git(root, ['--literal-pathspecs', 'ls-tree', '-z', head, '--', ...files.map(file => file.path)], signal);
  const blobs = new Map();
  for (const row of tree.split('\0')) {
    const match = /^100(?:644|755) blob ([a-f0-9]+)\t(.+)$/.exec(row);
    if (match) blobs.set(match[2], match[1]);
  }
  return files.some(file => blobs.get(file.path) !== createHash(head.length === 64 ? 'sha256' : 'sha1')
    .update(`blob ${file.size}\0`).update(file.source).digest('hex'));
}

function nativePlaces(file, view, symbols, relations) {
  const limitation = `TraceDecay ${view.language} symbols only. Statements, control flow and export status are unavailable.`;
  const definitions = [], limitations = [limitation];
  const admitted = new Map();
  const ids = new Set(), duplicates = new Set();
  for (const row of symbols) {
    if (ids.has(row.id)) duplicates.add(row.id);
    ids.add(row.id);
  }
  if (duplicates.size) limitations.push('Ambiguous declaration identities and their calls are omitted.');
  for (const row of symbols) {
    if (duplicates.has(row.id) || row.path !== file.path || !Number.isSafeInteger(row.startByte) ||
        !Number.isSafeInteger(row.endByte) || row.startByte < 0 || row.endByte > file.size ||
        !view.contains(row)) continue;
    const node = displaySymbol(row, view);
    if (!node) continue;
    const { id, name, kind, qualifiedName, startLine, endLine } = row;
    const prefix = file.path + '::', suffix = '::' + name;
    const owner = qualifiedName.startsWith(prefix) && qualifiedName.endsWith(suffix)
      ? qualifiedName.slice(prefix.length, -suffix.length) : '';
    definitions.push({ id, name, kind, owner, line: startLine, endLine, exported: false,
      blocks: [], limitations: [limitation] });
    admitted.set(id, { row, node });
  }
  definitions.sort((a, b) => a.line - b.line || a.endLine - b.endLine);
  // These are native relationships within this one verified file. Preserve
  // them without fabricating statement order or using a separate map sample.
  const links = new Map();
  for (const edge of relations ?? []) {
    const { source, target, authority, startByte, endByte } = edge;
    const from = admitted.get(source);
    if (edge.kind !== 'calls' || !staticAuthorities.has(authority) || !from || !admitted.has(target) ||
        !Number.isSafeInteger(startByte) || !Number.isSafeInteger(endByte) || startByte >= endByte ||
        startByte < from.row.startByte || endByte > from.row.endByte || !view.contains(edge)) continue;
    const site = referenceSite(edge, from.row, view, from.node);
    const line = site && view.callName(edge) ? site.line : undefined;
    const key = JSON.stringify([source, target, authority, line]);
    if (links.has(key)) continue;
    if (links.size >= 200) {
      limitations.push('Only the first 200 distinct same-file call links are shown.');
      break;
    }
    links.set(key, { source, target, authority, ...(line && { line }) });
  }
  return { path: file.path, digest: file.sha, status: 'partial', definitions, diagnostics: [], limitations,
    ...(links.size && { nativeCalls: [...links.values()] }) };
}

// A filtered license header can precede a fully attested module. Require
// the first comment to close inside the verified suffix. Preserve line
// numbers without sending any bytes from the omitted header to TypeScript.
function afterFilteredHeader(source, window) {
  const start = source.length - window.suffixBytes;
  if (window.prefixBytes < 2 || start <= window.prefixBytes ||
      source[0] !== 47 || source[1] !== 42) return;
  const end = source.indexOf('*/', 2);
  if (end < start) return;
  const newline = source.indexOf(10, end + 2);
  if (newline < 0 || source.subarray(end + 2, newline).toString().trim()) return;
  const lines = source.subarray(0, newline + 1).toString().match(/\r\n|[\r\n\u2028\u2029]/g);
  return '\n'.repeat(lines.length) + source.subarray(newline + 1).toString('utf8');
}

async function collectPlaces(root, snapshot, engine, signal, { revision, scripts, suffixes }, request) {
  const { files, head } = snapshot;
  const inputs = rankedSources(files).filter(file => suffixes.has(placeSuffix(file.path)) &&
    isUtf8(file.source) && !file.source.includes(0));
  const limitations = ['Only a bounded sample of Git-listed working files is inspected. Other definitions and calls may be missing.'];
  const native = [], entries = [];
  let filteredHeader;
  if (request.path && !inputs.some(file => file.path === request.path)) {
    native.push({ path: request.path, digest: files[0].sha, status: 'unsupported', definitions: [], diagnostics: [],
      limitations: ['No supported source analyzer is available for this file type or encoding.'] });
  } else if (inputs.length) {
    const { sourceWindows } = await engine.index(inputs.map(({ path, source, pathRank }) =>
      ({ path, source: source.toString('utf8'), pathRank })), head);
    signal.throwIfAborted();
    const facts = await engine.facts(false);
    signal.throwIfAborted();
    const { indexed, windows } = sourceEvidence(facts.files, snapshot, sourceWindows);
    const symbols = Map.groupBy(facts.symbols, row => row.path);
    for (const file of inputs) {
      const view = indexed.get(file.path);
      // Never feed original bytes to the compiler for a sanitized window.
      if (!view) continue;
      const window = windows.get(file.path);
      if (window) {
        if (!request.search && file.path === request.path && scripts.has(placeSuffix(file.path))) {
          const text = afterFilteredHeader(file.source, window);
          if (text) {
            filteredHeader = file;
            entries.push({ path: file.path, text });
          }
        }
        continue;
      }
      if (scripts.has(placeSuffix(file.path))) entries.push({ path: file.path, text: file.source.toString('utf8') });
      else native.push(nativePlaces(file, view, symbols.get(file.path) ?? [], request.search ? undefined : facts.relations));
    }
  }
  if (entries.length + native.length < files.length || snapshot.failed) {
    limitations.push('Unreadable, unsupported, sanitized or unverified sources are excluded from analysis.');
  }
  if (request.path && ![...entries, ...native].some(file => file.path === request.path)) return null;
  const dirty = request.search ? null : await placeDirty(root, head, files, signal);
  if (!request.search) limitations.push('Dirty compares sampled working file bytes with HEAD. Other files and staged-only changes are unchecked.');
  const metadata = { revision: head ?? null, dirty, limitations };
  if (!entries.length) {
    if (request.search) return searchPlaces(native, request);
    return Buffer.from(JSON.stringify({ format: 'bramblewick.program/1', ...metadata, files: native,
      analyzer: 'TraceDecay ' + revision, configuration: 'Native symbol extraction from verified working files.' }));
  }
  const { analyze } = await import('../../dashboard/scripts/bramblewick-index/analyze.mjs');
  signal.throwIfAborted();
  const entryPath = request.path && snapshot.omitted ? request.path : undefined;
  if (entryPath) limitations.push('Only this file and its relative imports available in the sample are included.');
  function compile(inputs) {
    const program = analyze(inputs, { ...metadata, entryPath });
    if (filteredHeader) {
      const file = program.files.find(row => row.path === filteredHeader.path);
      file.digest = filteredHeader.sha;
      if (file.status === 'analyzed') file.status = 'partial';
      file.limitations.push('A filtered opening comment was omitted. The digest identifies the complete checkout file.');
    }
    return program;
  }
  const program = compile(entries);
  if (request.search) return searchPlaces([...program.files, ...native], request);
  const bytes = Buffer.from(JSON.stringify(program));
  if (bytes.length <= maxProgramBytes || entries.length === 1) return bytes;
  // Dropping files after analysis would leave apparently resolved calls to absent definitions.
  limitations.push('Nearby files exceeded the program size limit. Only the selected file was analyzed.');
  return Buffer.from(JSON.stringify(compile(entries.filter(file => file.path === request.path))));
}

function searchPlaces(files, { checkoutId, head, search, offset = 0 }) {
  const term = search.toLowerCase();
  const matches = [];
  for (const { path, digest, definitions } of files) {
    for (const { id, owner, name, kind, line } of definitions) {
      if (name.length <= 512 && kind.length <= 128 && owner.length <= 2048 && name.toLowerCase().includes(term)) {
        matches.push({ path, digest, id, owner, name, kind, line });
      }
    }
  }
  matches.sort((a, b) => Number(b.name.toLowerCase() === term) - Number(a.name.toLowerCase() === term) ||
    a.path.localeCompare(b.path) || a.line - b.line);
  const result = { state: 'search', checkoutId, head, next: null, hits: matches.slice(offset, offset + 40),
    limitations: [
      'Partial name search across sampled JavaScript and TypeScript implementations and TraceDecay symbols.',
      'Unverified and sanitized files are skipped. Working edits may reorder later pages.',
    ] };
  while (Buffer.byteLength(JSON.stringify(result)) > resultBytes - 16) result.hits.pop();
  if (offset + result.hits.length < matches.length) result.next = offset + result.hits.length;
  return result;
}

function validWorldGraph(query) {
  return validWorldCheckout(query) && (query.reviewUnused === undefined || typeof query.reviewUnused === 'boolean') &&
    Array.isArray(query.paths) && query.paths.length > 0 && query.paths.length <= 12 && query.paths.every(logicalPath);
}

function unavailableGraph(query, state = 'unavailable', filesListed = 0) {
  return { checkoutId: query.checkoutId, head: query.head, generation: null, observedAt: Date.now(),
    state, nodes: [], edges: [], coverage: { filesListed, filesIndexed: 0, unresolved: 0, truncated: false,
      limitations: [state === 'stale' ? 'The checkout changed before graph evidence could be verified.' :
        'TraceDecay graph evidence is unavailable for this checkout.'] } };
}

function validQuery(query) {
  const positive = value => Number.isSafeInteger(value) && value > 0;
  const text = (value, length) => typeof value === 'string' && value.length > 0 && value.length <= length;
  const selector = value => text(value?.name, 512) &&
    (value.filePath === undefined || logicalPath(value.filePath)) &&
    (value.line === undefined || positive(value.line));
  if (!query || (query.limit !== undefined && (!positive(query.limit) || query.limit > 200)) ||
    (query.depth !== undefined && (!positive(query.depth) || query.depth > (query.operation === 'path' ? 8 : 4)))) return false;
  switch (query.operation) {
    case 'status': case 'freshness': return true;
    case 'symbols': return (query.filePath === undefined || logicalPath(query.filePath)) &&
      (query.name === undefined ? !!query.filePath : text(query.name, 512));
    case 'dead-code': return logicalPath(query.filePath);
    case 'search': return text(query.text, 2048);
    case 'dependencies': return logicalPath(query.filePath) && ['imports', 'imported-by'].includes(query.direction);
    case 'affected': return logicalPath(query.filePath) && (query.lineRanges === undefined ||
      (Array.isArray(query.lineRanges) && query.lineRanges.length <= 200 &&
        query.lineRanges.every(range => positive(range?.start) && positive(range.end) && range.start <= range.end)));
    case 'callers': case 'callees': case 'references': case 'impact': case 'tests': return selector(query.symbol);
    case 'path': return selector(query.from) && selector(query.to);
    default: return false;
  }
}

function roster(snapshot) {
  return new Map(snapshot.files.map(file => [file.path, file.sha]));
}

function generationCensus({ nodes, edges, files, indexedLanguages, pending, unverified }, lastUpdated) {
  return { stats: { nodes, edges, files, lastUpdated }, indexedLanguages, pending, unverified };
}

function rankedSources(files) {
  // Use the same path collation for bounded native selection as for the
  // other query modes. Paths that collate equally sort by declaration span.
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
  let rank = 0;
  return sorted.map((file, index) => {
    if (index && sorted[index - 1].path.localeCompare(file.path)) rank++;
    return { ...file, pathRank: rank };
  });
}

function projectReport(checkoutPath, operation, languages, snapshot, current) {
  const indexed = current?.indexed;
  const coverage = indexed?.coverage;
  const changed = [];
  if (indexed && snapshot.fingerprint !== current.fingerprint) {
    const fresh = roster(snapshot);
    for (const path of new Set([...fresh.keys(), ...current.roster.keys()])) {
      if (fresh.get(path) !== current.roster.get(path)) changed.push(path);
    }
  }
  const stale = indexed && snapshot.fingerprint !== current.fingerprint;
  const limitations = [
    'Only a bounded sample of Git-listed source files is analyzed. Freshness compares the sampled roster and HEAD.',
    'Static relations may miss or misresolve shadowed names. Test reachability does not establish execution.',
    'Unresolved sites belong to the returned declarations. They do not establish edges to the selection.',
    'Declaration spans use TraceDecay symbol anchors. Export flags reflect extractor public visibility.',
  ];
  if (!indexed) limitations.push('This worker has no retained generation for this checkout.');
  if (stale) limitations.push('The checkout differs from the retained generation.');
  if (current?.unverified) limitations.push('Sanitized files omit declarations outside verified unchanged lines and imports without source spans.');
  if (coverage?.filesWithheld) limitations.push(coverage.filesWithheld + ' files were withheld by source sanitization.');
  if (coverage?.filesPartial) limitations.push(coverage.filesPartial + ' files have partial extraction.');
  if (coverage?.edgeAbstentions) limitations.push(coverage.edgeAbstentions + ' parser relations could not be bound.');
  if (coverage?.testAttributionLimited) limitations.push('Native test attribution exceeded its work budget.');
  const filesListed = stale ? current.listed : snapshot.listed;
  const filesFailed = stale ? current.failed : snapshot.failed;
  const relevant = stale ? current.relevant : snapshot.relevant;
  if (relevant?.prefix) limitations.push('Untracked file discovery and query matching were scoped to ' + relevant.prefix +
    '. Other tracked files may contribute nearby context.');
  if (relevant?.omitted) limitations.push(`${relevant.omitted} of ${relevant.matched} source files matching the query were not analyzed. ` +
    `Query matches are limited to ${sample.relevant.files} files, ${sample.relevant.bytes / 1024} KiB and ${sample.opens} opened candidates.`);
  const filesIndexed = coverage?.filesIndexed ?? 0;
  const filesUnsupported = coverage?.filesUnsupported ?? 0;
  return {
    operation, checkoutPath, matches: [], nodes: [], edges: [], files: [], unresolvedReferences: [],
    selection: { state: 'not-required', candidates: [] }, sourceDigests: [], stats: current?.stats ?? null,
    coverage: {
      ...languages, ...(current?.indexedLanguages && { indexedLanguages: current.indexedLanguages }),
      state: !indexed ? 'unavailable' : stale ? 'stale' : 'partial',
      columnEncoding: 'utf16-code-units', relationSemantics: 'static-candidates',
      filesListed, filesIndexed, filesUnsupported, filesFailed,
      filesSkipped: Math.max(0, filesListed - filesIndexed - filesUnsupported - filesFailed),
      pendingReferences: current?.pending ?? 0, resultLimitReached: false, limitations,
    },
    index: {
      state: !indexed ? 'unindexed' : stale ? 'stale' : 'partial',
      indexedCommit: indexed?.headCommit ?? null, headCommit: snapshot.head ?? null,
      generation: current?.generation ?? 0, indexedAt: current?.indexedAt ?? null,
      changedFiles: changed.length, changedPaths: changed.sort().slice(0, 20),
    },
  };
}

function visibleSpan(row, window) {
  return !window || row.endByte <= window.prefixBytes ||
    (row.startByte >= window.sanitizedBytes - window.suffixBytes && row.endByte <= window.sanitizedBytes);
}

function coordinates(file, window, language) {
  const bytes = file.source;
  const suffix = window ? window.sanitizedBytes - window.suffixBytes : Infinity;
  const checkoutByte = offset => offset < suffix ? offset : offset + bytes.length - window.sanitizedBytes;
  const contains = row => visibleSpan(row, window);
  let lines;
  function lineOffsets() {
    if (!lines) {
      lines = [0];
      for (let i = 0; i < bytes.length; i++) if (bytes[i] === 10) lines.push(i + 1);
    }
    return lines;
  }
  function position(offset) {
    const lines = lineOffsets();
    let low = 0, high = lines.length;
    while (low + 1 < high) {
      const mid = (low + high) >>> 1;
      if (lines[mid] <= offset) low = mid;
      else high = mid;
    }
    return { line: low + 1, column: bytes.toString('utf8', lines[low], offset).length };
  }
  function declaration(row) {
    const lines = lineOffsets();
    // Published chunks can absorb neighboring whitespace windows.
    let startByte = Math.max(checkoutByte(row.startByte), lines[row.startLine - 1]);
    let endByte = Math.min(checkoutByte(row.endByte), lines[row.endLine] ?? bytes.length);
    const space = byte => byte === 32 || (byte >= 9 && byte <= 13);
    while (startByte < endByte && space(bytes[startByte])) startByte++;
    while (endByte > startByte && space(bytes[endByte - 1])) endByte--;
    const start = position(startByte), end = position(endByte);
    if (!(startByte < endByte) || start.line !== row.startLine || end.line !== row.endLine) return null;
    return { startColumn: start.column, endColumn: end.column };
  }
  // The spelling at a call site can differ from the resolved declaration.
  // Only expose a single identifier wholly inside a verified source window.
  function callName(edge) {
    const length = edge.endByte - edge.startByte;
    if (length <= 0 || length > 512 * 3 || !contains(edge)) return null;
    const start = checkoutByte(edge.startByte);
    const token = bytes.toString('utf8', start, start + length);
    return token.length <= 512 && /^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u.test(token) ? token : null;
  }
  return { contains, declaration, callName, language, digest: file.sha,
    get end() { return position(bytes.length); }, position: offset => position(checkoutByte(offset)) };
}

// Breadth-first traversal over the sealed edges. A predecessor is retained
// only for the first visit, so routes are shortest within the visit budget.
function walk(start, adjacency, next, depth, accepts, stop) {
  const via = new Map([[start, null]]);
  const edges = [];
  let frontier = [start];
  for (let hop = 0; hop < depth && frontier.length && !via.has(stop); hop++) {
    const following = [];
    for (const id of frontier) {
      for (const edge of adjacency.get(id) ?? []) {
        if (!accepts(edge)) continue;
        const neighbor = edge[next];
        edges.push(edge);
        if (via.has(neighbor)) continue;
        if (via.size >= 2000) return { via, edges, truncated: true };
        via.set(neighbor, edge);
        if (neighbor === stop) return { via, edges, truncated: false };
        following.push(neighbor);
      }
    }
    frontier = following;
  }
  return { via, edges, truncated: false };
}

function sourceEvidence(files, snapshot, sourceWindows) {
  const sources = new Map(snapshot.files.map(file => [file.path, file]));
  const windows = new Map(sourceWindows?.map(row => [row.path, row]));
  const indexed = new Map();
  for (const file of files) {
    const captured = sources.get(file.path);
    if (!captured) continue;
    const checkoutDigest = 'sha256:' + captured.sha;
    const window = windows.get(file.path);
    if (window) {
      if (window.checkoutDigest !== checkoutDigest || window.sanitizedDigest !== file.digest) continue;
    } else if (file.digest !== checkoutDigest) continue;
    indexed.set(file.path, coordinates(captured, window, file.language));
  }
  return { indexed, windows };
}

function unresolvedBySymbol(references, symbols, within) {
  const counts = new Map();
  for (const row of references) {
    const source = symbols.get(row.source);
    if (source && row.startByte !== row.endByte && within(row, source.path)) {
      counts.set(source.id, (counts.get(source.id) ?? 0) + 1);
    }
  }
  return counts;
}

function* checkedImports(facts, indexed, windows, sizes) {
  for (const row of facts.imports) {
    const file = indexed.get(row.path);
    if (row.moduleChecked !== true || !file || windows.has(row.path)) continue;
    const { statementStart: startByte, statementEnd: endByte } = row;
    if (Number.isSafeInteger(startByte) && Number.isSafeInteger(endByte) &&
        startByte >= 0 && startByte < endByte && endByte <= sizes.get(row.path) &&
        file.contains({ startByte, endByte })) yield row;
  }
}

function importingModules(path, facts, snapshot, sourceWindows) {
  const { indexed, windows } = sourceEvidence(facts.files, snapshot, sourceWindows);
  if (!indexed.has(path) || windows.has(path)) return;
  const sizes = new Map(snapshot.files.map(file => [file.path, file.size]));
  const imports = new Map();
  for (const row of checkedImports(facts, indexed, windows, sizes)) {
    if (row.targetPath !== path || row.path === path) continue;
    const file = indexed.get(row.path);
    const { line } = file.position(row.statementStart);
    if (!imports.has(row.path) || imports.get(row.path).line > line)
      imports.set(row.path, { path: row.path, sha256: file.digest, line });
  }
  return [...imports.values()].sort((a, b) => a.path.localeCompare(b.path));
}

// Native symbols and links have already passed identity, authority and span
// checks. Count the complete sample before the map's 200-node display limit.
// Multiple authorities for the same call and multiple bindings of a module
// must not produce extra machinery.
function nativeStructure(path, file, nodes, edges) {
  const members = [];
  for (const node of nodes.values()) {
    if (node.path === path && node.kind !== 'file') members.push(node.kind.toLowerCase());
  }
  const calls = new Set(), imports = new Set();
  for (const edge of edges) {
    if (nodes.get(edge.source).path !== path) continue;
    if (edge.kind === 'calls') calls.add(JSON.stringify([edge.source, edge.target]));
    if (edge.kind === 'imports') imports.add(nodes.get(edge.target).path);
  }
  const count = (...kinds) => members.filter(kind => kinds.includes(kind)).length;
  return {
    path, basis: 'graph', declarations: members.length, functions: count('function', 'fn'),
    classes: count('class', 'struct'), methods: count('method', 'constructor'),
    types: count('type', 'type_alias', 'interface', 'trait', 'enum'), fields: count('field', 'property'),
    imports: imports.size, calls: calls.size, branches: 0, loops: 0, awaits: 0, writes: 0, exports: 0,
    // The verified file digest varies decorative details, even for a module
    // with no extracted declarations. It is never used to infer operations.
    shape: Number.parseInt(file.sha.slice(0, 8), 16),
  };
}

// Only exact file doors need individual profiles. A folder's verified native
// declarations are projected by the world using its visible ownership tree.
async function streetBuildings(paths, sources, indexed, windows, nodes, edges) {
  const buildings = [];
  for (const path of new Set(paths)) {
    if (!indexed.has(path)) continue;
    const file = sources.get(path);
    const window = windows.get(path);
    if (!/\.[cm]?[jt]sx?$/i.test(path)) {
      if (!window) buildings.push(nativeStructure(path, file, nodes, edges));
      continue;
    }
    const { source } = file;
    const text = window ? afterFilteredHeader(source, window) : source.toString('utf8');
    if (text === undefined || text.includes('\0')) continue;
    const { sourceStructure } = await import('../../dashboard/scripts/bramblewick-index/structure.mjs');
    const profile = sourceStructure(path, text);
    if (profile) buildings.push({ path, ...profile });
  }
  return buildings;
}

async function repositoryGraph(query, facts, snapshot, sourceWindows, unused) {
  const { indexed, windows } = sourceEvidence(facts.files, snapshot, sourceWindows);
  if (!indexed.size) return unavailableGraph(query, 'unavailable', snapshot.listed);
  const sources = new Map(snapshot.files.map(file => [file.path, file]));
  const nodes = new Map(), candidates = new Map();
  const identities = new Map(), conflicts = new Set(), ambiguous = new Set();
  const identifier = value => typeof value === 'string' && value.length > 0 && value.length <= 2048;
  const kind = value => typeof value === 'string' && value.length > 0 && value.length <= 128;
  const within = (row, path) => Number.isSafeInteger(row.startByte) && Number.isSafeInteger(row.endByte) &&
    row.startByte >= 0 && row.endByte >= row.startByte && row.endByte <=
      (windows.get(path)?.sanitizedBytes ?? sources.get(path)?.size ?? 0) && indexed.get(path)?.contains(row);
  // Inspect identities before verification: an invalid duplicate must not make
  // its valid peer appear unambiguous, or overwrite a canonical file node.
  for (const row of facts.symbols) {
    const identity = JSON.stringify([row.path, row.kind]);
    if (identities.has(row.id)) {
      if (identities.get(row.id) !== identity) conflicts.add(row.id);
      if (unused?.ids?.has(row.id)) ambiguous.add(row.id);
    }
    identities.set(row.id, identity);
  }
  for (const path of indexed.keys()) {
    const id = 'file:' + path;
    if (identities.has(id) && identities.get(id) !== JSON.stringify([path, 'file'])) conflicts.add(id);
  }
  const review = [];
  for (const row of facts.symbols) {
    const file = indexed.get(row.path);
    if (!conflicts.has(row.id) && file && identifier(row.id) && kind(row.kind) && within(row, row.path) && displaySymbol(row, file)) {
      nodes.set(row.id, { id: row.id, path: row.path, kind: row.kind });
      if (unused?.ids?.has(row.id) && !ambiguous.has(row.id)) {
        const { id, path, name, startLine } = row;
        review.push({ id, path, name, startLine });
      }
    }
  }
  const pending = unresolvedBySymbol(facts.unresolved, nodes, within);
  function relation(source, target, kind, authority) {
    if (!nodes.has(source) || !nodes.has(target)) return;
    const id = digest(JSON.stringify([snapshot.fingerprint, source, target, kind, authority]));
    candidates.set(id, { id, source, target, kind, authority });
  }
  for (const edge of facts.relations) {
    const from = nodes.get(edge.source);
    if (from && staticAuthorities.has(edge.authority) && kind(edge.kind) && within(edge, from.path)) {
      relation(edge.source, edge.target, edge.kind, edge.authority);
    }
  }
  function fileNode(path) {
    const id = 'file:' + path;
    if (conflicts.has(id)) return undefined;
    nodes.set(id, { id, path, kind: 'file' });
    return id;
  }
  const sizes = new Map(snapshot.files.map(file => [file.path, file.size]));
  for (const row of checkedImports(facts, indexed, windows, sizes)) {
    if (nodes.has(row.targetSymbol)) {
      relation(fileNode(row.path), row.targetSymbol, 'imports', 'name_resolved');
    }
    if (row.targetPath !== row.path && indexed.has(row.targetPath) && !windows.has(row.targetPath)) {
      relation(fileNode(row.path), fileNode(row.targetPath), 'imports', 'module_resolved');
    }
  }
  const visible = new Map(), edges = [];
  const ordered = [...candidates.values()].sort((a, b) => {
    const cross = edge => nodes.get(edge.source).path !== nodes.get(edge.target).path;
    return Number(cross(b)) - Number(cross(a)) || a.id.localeCompare(b.id);
  });
  for (const edge of ordered) {
    const required = [...new Set([edge.source, edge.target])].filter(id => !visible.has(id));
    if (edges.length >= 200 || visible.size + required.length > 200) continue;
    for (const id of required) visible.set(id, nodes.get(id));
    edges.push(edge);
  }
  // Retain isolated native nodes too; absence of a verified edge is not a road.
  const groups = snapshot.files.map(file => [...nodes.values()].filter(node => node.path === file.path));
  for (let offset = 0; visible.size < 200 && groups.some(group => offset < group.length); offset++) {
    for (const group of groups) {
      const node = group[offset];
      if (node && visible.size < 200) visible.set(node.id, node);
    }
  }
  const limitations = [
    'Partial native graph sampled across visible paths: at most 64 files and 512 KiB of source.',
    'Edges project verified canonical static relations and resolved imports; they do not record agent travel.',
  ];
  if (indexed.size < snapshot.files.length) limitations.push('Some captured files had no matching native source digest.');
  if (snapshot.failed) limitations.push('Some source files could not be read safely.');
  if (windows.size) limitations.push('Sanitized source windows limit which symbols and imports can be verified.');
  if (conflicts.size) limitations.push('Conflicting native node identities and their relations are excluded.');
  if (facts.relations.some(edge => !staticAuthorities.has(edge.authority))) {
    limitations.push('Dynamic, heuristic, and unsupported relation authorities are excluded.');
  }
  if (facts.imports.some(row => row.moduleChecked !== true)) limitations.push('Unresolved imports are excluded.');
  const buildings = await streetBuildings(query.paths, sources, indexed, windows, nodes, ordered);
  const result = { checkoutId: query.checkoutId, head: snapshot.head ?? null, generation: snapshot.fingerprint,
    ...(buildings.length && { buildings }),
    observedAt: Date.now(), state: 'partial', nodes: [...visible.values()].map(node =>
      pending.has(node.id) ? { ...node, unresolved: pending.get(node.id) } : node), edges,
    coverage: { filesListed: snapshot.listed, filesIndexed: indexed.size, unresolved: facts.unresolved.length,
      truncated: snapshot.omitted > 0 || visible.size < nodes.size || edges.length < candidates.size, limitations } };
  while (Buffer.byteLength(JSON.stringify(result)) > resultBytes) {
    result.coverage.truncated = true;
    if (edges.length) edges.pop();
    else if (result.nodes.length) result.nodes.pop();
    else return unavailableGraph(query, 'unavailable', snapshot.listed);
  }
  if (unused && !unused.withheld) {
    result.unused = { candidates: review, limited: unused.limited || review.length !== unused.ids.size };
    // Cross-file relations come first. Keep every road in the ordinary view,
    // dropping same-file detail and isolated nodes before dropping warnings.
    let excess = Buffer.byteLength(JSON.stringify(result)) - resultBytes;
    const trim = rows => {
      excess -= Buffer.byteLength(JSON.stringify(rows.pop())) + Number(rows.length > 0);
    };
    while (excess > 0 && edges.length) {
      const last = edges.at(-1);
      if (nodes.get(last.source).path !== nodes.get(last.target).path) break;
      trim(edges);
      result.coverage.truncated = true;
    }
    if (excess > 0) {
      const endpoints = new Set(edges.flatMap(edge => [edge.source, edge.target]));
      while (excess > 0 && result.nodes.length && !endpoints.has(result.nodes.at(-1).id)) {
        trim(result.nodes);
        result.coverage.truncated = true;
      }
      while (excess > 0 && review.length) {
        trim(review);
        result.unused.limited = true;
      }
      if (excess > 0) delete result.unused;
    }
  }
  return result;
}

function displaySymbol(row, file) {
  const span = file.declaration(row);
  if (!span || row.name.length > 512 || row.qualifiedName.length > 2048) return null;
  const { id, name, qualifiedName, kind, path, startLine, endLine } = row;
  return { id, name, qualifiedName, kind, language: file.language, path, startLine, endLine, ...span,
    signature: row.signature?.length <= 2048 ? row.signature : null, isExported: row.visibility === 'public' };
}

function referenceSite(edge, row, file, node) {
  // An edge spanning the entire declaration cannot locate a reference token.
  if (edge.startByte <= row.startByte || edge.endByte >= row.endByte) return null;
  const location = file.position(edge.startByte);
  if (!node || location.line < node.startLine || location.line > node.endLine ||
      (location.line === node.startLine && location.column <= node.startColumn)) return null;
  return edge.kind === 'calls' && !edge.name ? { ...location, name: file.callName(edge) } : location;
}

function displayRelation(edge, location) {
  const heuristic = edge.authority === 'heuristic_candidate';
  return {
    source: edge.source, target: edge.target, kind: edge.kind, confidence: null,
    resolvedBy: edge.authority, provenance: heuristic ? 'heuristic' : null,
    evidenceGrade: heuristic ? 'heuristic-candidate' : 'static-candidate',
    line: location?.line ?? null, column: location?.column ?? null,
    referenceName: edge.name ?? location?.name ?? null, candidateTargets: [],
  };
}

function displayReference(row, node, position, candidates) {
  return { from: node.id, name: row.name, kind: row.kind, filePath: node.path, language: node.language, ...position, candidates };
}

const rustReceiverLimitation = 'Rust receiver names suggest possible direct calls. The receiver types are unresolved.';

function renderSelection(selection, report, snapshot, sourceWindows) {
  if (selection.state === 'unavailable') return unavailable;
  const { indexed } = sourceEvidence(selection.files, snapshot, sourceWindows);
  if (indexed.size !== selection.files.length) return unavailable;
  const symbols = new Map();
  for (const row of selection.symbols) {
    const file = indexed.get(row.path);
    if (!file?.contains(row)) return unavailable;
    const node = displaySymbol(row, file);
    if (!node) return unavailable;
    symbols.set(row.id, { node, row, file });
  }
  const result = { ...report, coverage: { ...report.coverage, resultLimitReached: selection.truncated },
    files: [], sourceDigests: [], unresolvedReferences: [] };
  const nodes = [...symbols.values()].map(({ node }) => node);
  if (selection.state !== 'ambiguous') result.nodes = nodes;
  result.selection = { state: selection.state, candidates:
    selection.state === 'ambiguous' ? nodes : selection.state === 'matched' ? nodes.slice(0, 1) : [] };
  const site = edge => {
    const { row, file, node } = symbols.get(edge.source);
    return referenceSite(edge, row, file, node);
  };
  result.edges = selection.relations.map(edge => displayRelation(edge, site(edge)));
  for (const [index, row] of selection.unresolved.entries()) {
    const position = site(row);
    if (!position) return unavailable;
    result.unresolvedReferences.push(displayReference(row, symbols.get(row.source).node, position,
      index < selection.guessedReferences ? [nodes[0].id] : []));
  }
  if (selection.hasGuesses) result.coverage.limitations = [...result.coverage.limitations, rustReceiverLimitation];
  for (const [path, file] of indexed) {
    result.files.push({ path });
    if (result.sourceDigests.length < 50) result.sourceDigests.push({ path, digest: file.digest, verified: true });
    else result.coverage.resultLimitReached = true;
  }
  return result;
}

// Java serialization discovers these methods by convention. Native methods
// have no Java body, and annotations can register entry points externally.
const javaSerializationHooks = new Set(['readObject', 'readObjectNoData', 'readResolve', 'writeObject', 'writeReplace']);

function reviewableJavaMethod(row) {
  return row.kind === 'method' && !javaSerializationHooks.has(row.name) &&
    typeof row.signature === 'string' && /\bprivate\b/.test(row.signature) && !/@|\bnative\b/.test(row.signature);
}

// Absence from a sampled graph alone is weak evidence. For this explicit
// query only, veto candidates mentioned anywhere else in Git-visible text.
// This includes untracked sources outside the sample and deliberately lets
// comments suppress suggestions. A failed or over-budget scan fails closed.
async function unusedFunctions(root, paths, facts, { coverage, sourceWindows, partialPaths }, signal) {
  if (coverage.resultLimitReached) throw new Error('Incomplete extraction');
  const eligible = new Set(paths);
  const windows = new Map(sourceWindows?.map(row => [row.path, row]));
  // A test reachability budget limits the transitive join. Native roots
  // still identify every potential test without traversing any calls.
  if (coverage.testAttributionLimited) for (const row of facts.symbols) {
    if (typeof row.potentialTest !== 'boolean') eligible.delete(row.path);
  }
  // Earlier engines only report a total. Never guess which path was damaged.
  if (coverage.filesPartial) {
    if (partialPaths?.length !== coverage.filesPartial) eligible.clear();
    else for (const path of partialPaths) eligible.delete(path);
  }
  if (!eligible.size) return { ids: new Set(), withheld: true };
  const used = new Set(facts.relations.filter(edge => edge.kind !== 'contains').map(edge => edge.target));
  for (const row of facts.imports) if (row.targetSymbol) used.add(row.targetSymbol);
  const pending = new Set(facts.unresolved.map(row => row.name.split(/::|\./).at(-1)));
  const java = new Set(facts.files.filter(file => file.language === 'java').map(file => file.path));
  const candidates = facts.symbols.filter(row => eligible.has(row.path) && visibleSpan(row, windows.get(row.path)) &&
    (row.kind === 'function' || (java.has(row.path) && reviewableJavaMethod(row))) &&
    row.visibility === 'private' && !row.test && !row.potentialTest && !used.has(row.id) && !pending.has(row.name) &&
    /^[a-zA-Z_]\w{0,127}$/.test(row.name) && !/^(main|init|__.*__|test_.*)$/.test(row.name))
    .sort((a, b) => a.startByte - b.startByte);
  const batch = candidates.slice(0, 200);
  const counts = new Map(batch.map(row => [row.name, 0]));
  if (counts.size) {
    const output = await git(root, ['grep', '--no-textconv', '--untracked', '--exclude-standard',
      '--threads=4', '--no-color', '-I', '-h', '-o', '-w', '-F', '-f', '-', '--'], signal, [...counts.keys()]);
    for (const name of output.split('\n')) if (counts.has(name)) counts.set(name, counts.get(name) + 1);
  }
  return { ids: new Set(batch.filter(row => counts.get(row.name) === 1).map(row => row.id)),
    limited: eligible.size < paths.length || candidates.length > batch.length };
}

function projectQuery(query, report, facts, snapshot, sourceWindows, unused) {
  const { operation } = query;
  const { limitations } = report.coverage;
  const { indexed, windows } = sourceEvidence(facts.files, snapshot, sourceWindows);
  if ([query.filePath, query.symbol?.filePath, query.from?.filePath, query.to?.filePath]
    .some(path => path && !indexed.has(path))) return unavailable;
  if (!indexed.size) return unavailable;
  if (unused?.withheld)
    limitations.push('No hints were evaluated because complete extraction of the requested file could not be verified.');
  else if (operation === 'dead-code' && windows.has(query.filePath))
    limitations.push('Only declarations entirely outside the redacted region were eligible for review.');
  const symbols = new Map(facts.symbols.filter(row => indexed.get(row.path)?.contains(row)).map(row => [row.id, row]));
  const incoming = new Map(), outgoing = new Map();
  function incomingEdge(edge) {
    if (!incoming.has(edge.target)) incoming.set(edge.target, []);
    incoming.get(edge.target).push(edge);
  }
  for (const edge of facts.relations) {
    if (!symbols.has(edge.source) || !symbols.has(edge.target)) continue;
    incomingEdge(edge);
    if (!outgoing.has(edge.source)) outgoing.set(edge.source, []);
    outgoing.get(edge.source).push(edge);
  }
  const declarations = [...symbols.values()].filter(row =>
    !['file', 'use', 'annotation_usage', 'include', 'decorator', 'export'].includes(row.kind))
    .sort((a, b) => a.path.localeCompare(b.path) || a.startLine - b.startLine || a.startByte - b.startByte);
  const candidates = selector => declarations.filter(row =>
    (!selector.name || row.name === selector.name || row.qualifiedName === selector.name) &&
    (!selector.filePath || row.path === selector.filePath) &&
    (!selector.line || (row.startLine <= selector.line && selector.line <= row.endLine)));
  const calls = edge => edge.kind === 'calls';
  const depends = edge => edge.kind !== 'contains' && edge.kind !== 'annotates';
  const display = new Map();
  function symbol(id) {
    if (display.has(id)) return display.get(id);
    const row = symbols.get(id);
    const file = indexed.get(row.path);
    const value = displaySymbol(row, file);
    if (value) display.set(id, value);
    return value;
  }
  // Structural nodes are evidence, never symbol selector candidates. Import
  // bindings and their enclosing statements have different source locations.
  function fileNode(path) {
    const id = 'file:' + path;
    const file = indexed.get(path);
    if (!display.has(id)) display.set(id, { id, name: basename(path), qualifiedName: path,
      kind: 'file', language: file.language, path, startLine: 1, startColumn: 0,
      endLine: file.end.line, endColumn: file.end.column, signature: null, isExported: false });
    return id;
  }
  const statements = new Map();
  if (importEvidence.has(operation)) {
    if (facts.imports.some(row => !row.targetPath)) {
      limitations.push('The sample contains unresolved imports. Dependencies inferred from calls can disappear when those calls are removed.');
    }
    for (const row of facts.imports) {
      const { path, targetPath, targetSymbol, importedName, statementStart, statementEnd } = row;
      const file = indexed.get(path);
      if (!file || windows.has(path)) continue;
      if (operation !== 'dependencies' && symbols.has(targetSymbol) && importedName && importedName.length <= 512) {
        incomingEdge({ source: fileNode(path), target: targetSymbol, kind: 'imports',
          authority: 'name_resolved', name: importedName, location: file.position(row.startByte) });
      }
      if ((operation !== 'impact' && operation !== 'dependencies') ||
          statementStart === undefined || statementEnd === undefined) continue;
      const id = 'import:' + path + ':' + statementStart;
      if (statements.has(id)) continue;
      statements.set(id, row);
      if (operation === 'impact' && targetPath !== path && indexed.has(targetPath) && !windows.has(targetPath)) {
        incomingEdge({ source: fileNode(path), target: fileNode(targetPath), kind: 'imports',
          authority: 'module_resolved', name: row.specifier && row.specifier.length <= 512 ? row.specifier : null,
          location: file.position(statementStart) });
      }
    }
  }
  function site(edge) {
    if (edge.location !== undefined) return edge.location;
    const row = symbols.get(edge.source);
    return referenceSite(edge, row, indexed.get(row.path), symbol(row.id));
  }
  // An unbound Rust method call can be a useful lead without proving the
  // receiver type. Never add these guesses to the graph used for traversal.
  function receiverCandidates(id) {
    const method = symbols.get(id);
    if (method.kind !== 'method' || indexed.get(method.path).language !== 'rust' ||
        declarations.some(row => row.id !== id && row.kind === 'method' && row.name === method.name)) return [];
    const owner = method.qualifiedName.split('::').at(-2)?.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
    if (!owner || !/^[a-z][a-z0-9_]*$/.test(owner)) return [];
    return facts.unresolved.filter(row => {
      const source = symbols.get(row.source);
      if (row.kind !== 'calls' || !source || indexed.get(source.path).language !== 'rust' ||
          row.name.length > 512 || !row.name.endsWith('.' + method.name)) return false;
      const receiver = row.name.slice(0, -method.name.length - 1);
      return (receiver === owner || receiver.endsWith('_' + owner)) && site(row);
    });
  }
  // Admit whole rows and their identifiers together. Never sever an edge
  // from its endpoints or split a route to meet the worker's frame budget.
  function render(limit, fileLimit) {
    const result = { ...report, coverage: { ...report.coverage }, nodes: [], matches: [], edges: [],
      files: [], sourceDigests: [], unresolvedReferences: [] };
    const ids = new Set(), paths = new Set(), edges = new Set();
    const limited = () => { result.coverage.resultLimitReached = true; };
    function add(id) {
      if (ids.has(id)) return true;
      if (ids.size >= limit) return limited();
      const node = symbol(id);
      if (!node) return limited();
      ids.add(id);
      paths.add(node.path);
      result.nodes.push(node);
      return true;
    }
    function connect(edge) {
      if (edges.has(edge)) return true;
      if (edges.size >= limit) return limited();
      if (!add(edge.source) || !add(edge.target)) return false;
      result.edges.push(displayRelation(edge, site(edge)));
      edges.add(edge);
      return true;
    }
    function select(selector) {
      const rows = candidates(selector);
      if (rows.length > limit) limited();
      const selected = rows.slice(0, limit).map(row => symbol(row.id));
      if (selected.includes(null)) return null;
      for (const row of selected) paths.add(row.path);
      result.selection = { state: rows.length === 1 ? 'matched' : rows.length ? 'ambiguous' : 'not-found',
        candidates: selected };
      return rows.length === 1 ? rows[0].id : undefined;
    }
    function group(id) {
      const callers = new Set(), tests = [];
      const { via, truncated } = walk(id, incoming, 'source', query.depth ?? 3, calls);
      if (truncated) limited();
      if (operation === 'affected') {
        for (const edge of incoming.get(id) ?? []) if (calls(edge) && connect(edge)) callers.add(edge.source);
      }
      for (const candidate of via.keys()) {
        if (candidate === id || !symbols.get(candidate).test) continue;
        const chain = [];
        for (let cursor = candidate; cursor !== id;) {
          const edge = via.get(cursor);
          chain.push(edge);
          cursor = edge.target;
        }
        if (chain.reverse().every(connect)) tests.push(candidate);
      }
      (result.symbolGroups ??= []).push({ symbol: id, callers: [...callers], tests });
    }

    if (operation === 'dead-code') {
      paths.add(query.filePath);
      if (unused.limited) limited();
      for (const row of declarations) if (unused.ids.has(row.id)) add(row.id);
    } else if (operation === 'affected') {
      if (query.filePath) paths.add(query.filePath);
      const rows = candidates(query).filter(row => !query.lineRanges ||
        query.lineRanges.some(range => row.startLine <= range.end && row.endLine >= range.start));
      const count = Math.min(limit, 20);
      if (rows.length > count) limited();
      const selected = rows.slice(0, count).filter(row => add(row.id));
      for (const row of selected) group(row.id);
      // Keep import context separate from the direct caller and test lists.
      for (const row of selected) {
        for (const edge of incoming.get(row.id) ?? []) if (edge.kind === 'imports') connect(edge);
      }
    } else if (operation === 'search') {
      const text = query.text.toLowerCase();
      const ranked = [];
      for (const row of declarations) {
        const name = row.name.toLowerCase();
        const score = name === text ? 4 : name.startsWith(text) ? 3 : name.includes(text) ? 2 :
          row.qualifiedName.toLowerCase().includes(text) ? 1 : 0;
        if (score) ranked.push({ id: row.id, score, test: Number(row.test || testPath(row.path)) });
      }
      ranked.sort((a, b) => b.score - a.score || a.test - b.test);
      if (ranked.length > limit) limited();
      for (const { id, score } of ranked.slice(0, limit)) {
        if (add(id)) result.matches.push({ symbol: symbol(id), score, highlights: [] });
      }
    } else if (operation === 'dependencies') {
      paths.add(query.filePath);
      const related = new Set();
      function dependency(from, to) {
        if (from === to) return;
        if (query.direction === 'imports' && from === query.filePath) related.add(to);
        if (query.direction === 'imported-by' && to === query.filePath) related.add(from);
      }
      for (const { path, specifier, targetPath, moduleChecked } of facts.imports) {
        const file = indexed.get(path);
        if (!file || windows.has(path)) continue;
        if (targetPath) {
          if (indexed.has(targetPath)) dependency(path, targetPath);
          continue;
        }
        if (moduleChecked || !/^\.\.?\//.test(specifier)) continue;
        const target = posix.join(posix.dirname(path), specifier);
        const matches = [...indexed.keys()].filter(file => file === target ||
          file.slice(0, -extname(file).length) === target || file.slice(0, -extname(file).length) === target + '/index');
        if (matches.length === 1) dependency(path, matches[0]);
      }
      for (const edge of facts.relations) {
        if (!['calls', 'uses'].includes(edge.kind)) continue;
        const from = symbols.get(edge.source), to = symbols.get(edge.target);
        if (from && to) dependency(from.path, to.path);
      }
      if (related.size > fileLimit) limited();
      for (const path of [...related].slice(0, fileLimit)) paths.add(path);
      const included = path => related.has(path) && paths.has(path);
      for (const row of declarations) if (included(row.path)) add(row.id);
      for (const path of paths) if (included(path) && !windows.has(path)) add(fileNode(path));
      for (const [id, row] of statements) {
        const { path, specifier: name } = row;
        if (!included(path)) continue;
        if (!name || name.length > 512) { limited(); continue; }
        const file = indexed.get(path);
        const start = file.position(row.statementStart), end = file.position(row.statementEnd);
        display.set(id, { id, kind: 'import', name, qualifiedName: name, path, language: file.language,
          startLine: start.line, startColumn: start.column, endLine: end.line, endColumn: end.column,
          signature: null, isExported: false });
        add(id);
      }
    } else if (operation === 'path') {
      const from = select(query.from);
      if (from === null) return unavailable;
      const to = from && select(query.to);
      if (to === null) return unavailable;
      const maxDepth = query.depth ?? 6;
      const search = result.pathSearch = { found: false, maxDepth, visitedSymbols: 0, walkTruncated: false,
        unresolvedEndpoint: !from ? 'from' : !to ? 'to' : null };
      if (from && to) {
        result.selection.candidates = [symbol(from), symbol(to)];
        const { via, truncated } = walk(from, outgoing, 'target', maxDepth, calls, to);
        search.visitedSymbols = via.size;
        search.walkTruncated = truncated;
        if (truncated) limited();
        if (via.has(to)) {
          const route = [];
          for (let cursor = to; cursor !== from;) {
            const edge = via.get(cursor);
            route.push(edge);
            cursor = edge.source;
          }
          if (!add(from) || !route.reverse().every(connect)) return unavailable;
          search.found = true;
        }
      }
    } else {
      const id = select(query.symbol);
      if (id === null) return unavailable;
      if (id) {
        add(id);
        if (operation === 'tests') group(id);
        else {
          const forward = operation === 'callees';
          const accepts = operation === 'references' ? () => true : operation === 'impact' ? depends : calls;
          const depth = query.depth ?? (operation === 'impact' ? 3 : 1);
          const found = walk(id, forward ? outgoing : incoming, forward ? 'target' : 'source', depth, accepts);
          if (found.truncated) limited();
          for (const edge of found.edges) connect(edge);
        }
        const guesses = operation === 'references' ? receiverCandidates(id) : [];
        const possible = new Set(guesses);
        if (guesses.length) {
          result.coverage.limitations = [...limitations, rustReceiverLimitation];
          for (const row of guesses) {
            if (!connect({ ...row, target: id, authority: 'heuristic_candidate' })) break;
          }
        }
        for (const row of guesses.length ? [...guesses, ...facts.unresolved.filter(r => !possible.has(r))] : facts.unresolved) {
          if (!ids.has(row.source)) continue;
          if (result.unresolvedReferences.length >= limit) { limited(); break; }
          const position = site(row);
          if (!position || row.name.length > 512) continue;
          const node = symbol(row.source);
          result.unresolvedReferences.push(displayReference(row, node, position, possible.has(row) ? [id] : []));
        }
        if (operation === 'references' && ids.has(id)) {
          const { path } = symbols.get(id);
          if (!windows.has(path) && !incoming.get(id)?.some(edge => edge.kind === 'contains')) {
            connect({ source: fileNode(path), target: id, kind: 'contains', authority: 'file_membership', location: null });
          }
        }
      }
    }
    for (const path of paths) {
      result.files.push({ path });
      if (result.sourceDigests.length < 50)
        result.sourceDigests.push({ path, digest: indexed.get(path).digest, verified: true });
      else limited();
    }
    return result;
  }

  if (operation === 'dead-code') limitations.push(
    'Review hints only. Up to 200 private ASCII-named functions or Java methods with no observed use are checked for a single whole-word occurrence in Git-visible text. Comments can suppress hints. Dynamic entrypoints and concurrent edits outside the sample can be missed.');
  if (operation === 'affected' || operation === 'impact') limitations.push(
    'Import edges indicate static dependencies. Only calls establish direct callers and test paths.');
  if (operation === 'dependencies') limitations.push('Dependencies include resolved imports and cross-file call or use candidates.');
  if (operation === 'search') limitations.push('Search ranks exact names, prefixes, substrings and qualified names in that order.');
  let limit = query.limit ?? 50;
  // A dependency response includes the queried path. Preserve its file list
  // when only the extra declaration rows need to shrink to fit the frame.
  let fileLimit = Math.min(limit, 199);
  while (limit > 0) {
    const result = render(limit, fileLimit);
    const size = Buffer.byteLength(JSON.stringify(result));
    if (size <= resultBytes) return result;
    if (result.pathSearch?.found) return unavailable;
    if (operation === 'dependencies') {
      const withoutNodes = size - Buffer.byteLength(JSON.stringify(result.nodes)) + 2;
      if (withoutNodes >= resultBytes) fileLimit = Math.floor(fileLimit * resultBytes / size);
    }
    limit = Math.floor(limit * resultBytes / size);
  }
  return unavailable;
}

if (import.meta.main) await serve();
