import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, dirname, extname, join, posix } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { git, runGit } from './git.mjs';
import { codePath } from './path.ts';

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const maxFile = 1024 * 1024;
export const placeSuffix = path => (posix.extname(path).slice(1) || posix.basename(path)).toLowerCase();
// Nearby context shares the roster with query matches. Only matches can
// spend the larger budget.
export const sample = Object.freeze({
  context: { files: 64, bytes: 512 * 1024 },
  relevant: { files: 256, bytes: 1024 * 1024 },
  opens: 512,
  concurrency: 4,
  discoveryFiles: 4096,
});
export const extensions = new Set('rs ts tsx js jsx cjs mjs cts mts py go java kt c cc cpp cxx h hh hpp hxx rb cs swift scala php sh vue svelte'.split(' '));
export const source = name => extensions.has(extname(name).slice(1).toLowerCase());
const sourcePatterns = (prefix, suffixes = extensions) => [...suffixes].map(ext => ':(icase)' + prefix + '*.' + ext);
const declarationPrefixes = 'class|def|enum|fn|func|function|function*|interface|mod|struct|trait|export const|export let|export type|export var'.split('|');
export const testPath = path => /(?:^|[/._-])(?:__tests__|tests?|specs?)(?:[/._-]|$)/i.test(path);

export const logicalPath = Schema.is(codePath);
function sourceStamp(stat) {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

async function stillSource(file, stamp) {
  return await realpath(file) === file && sourceStamp(await lstat(file, { bigint: true })) === stamp;
}

// A file larger than `budget` is declined after fstat, before its bytes are read.
export function readSource(root, path, { budget = maxFile, cached, raw = false } = {}) {
  const file = join(root, path);
  const acquire = Effect.tryPromise({ try: async () => {
    if (await realpath(file) !== file) throw new Error('Noncanonical source');
    return open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  }, catch: error => error });
  return Effect.acquireUseRelease(acquire, handle => Effect.tryPromise({ try: async signal => {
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
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, read, bytes.length - read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    if (read !== size || !await stillSource(file, stamp)) throw new Error('Source changed');
    const content = bytes.subarray(0, read);
    const source = raw ? content : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content);
    return { path, source, sha: digest(content), size, stamp };
  }, catch: error => error }), handle => Effect.promise(() => handle.close()));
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
function matchingPaths(root, scope, terms, identifiers) {
  if (!terms?.length) return Effect.succeed(new Set());
  const patterns = identifiers
    ? ['-w', '(', ...identifiers.flatMap(name => ['-e', name]), ')', '--and', '(', '-f', '-', ')']
    : ['-f', '-'];
  const grep = (paths, walk) => git(root, ['grep', '--no-textconv', ...(walk ? ['--untracked', '--exclude-standard'] : []),
    '--threads=' + scope.threads, '-I', '-F', ...(!identifiers || scope.search ? ['-i'] : []),
    '-l', '-z', ...patterns, '--', ...paths], { patterns: terms, timeoutMs: scope.timeout }).pipe(
    Effect.catchIf(error => error.code === 1, () => Effect.succeed('')),
    Effect.map(names => names.split('\0').filter(Boolean)),
  );
  // --untracked skips tracked sources under ignored directories.
  const matches = Effect.gen(function* () {
    const rows = new Set(yield* grep(scope.paths, false));
    if (scope.untracked.length) {
      for (const path of yield* grep(scope.untracked, true)) rows.add(path);
    }
    return rows;
  });
  return !scope.search && scope.untracked.length ? Effect.timeout(matches, scope.timeout) : matches;
}

function captureHints(root, prefix, terms, untracked, count) {
  const search = terms?.search;
  const paths = sourcePatterns(prefix, terms?.suffixes);
  const scope = {
    paths,
    untracked: literalPaths(untracked) ?? paths,
    search,
    threads: search && count > sample.discoveryFiles ? 8 : 4,
    timeout: terms?.suffixes ? 10000 : 5000,
  };
  const hints = Effect.gen(function* () {
    const mentions = yield* matchingPaths(root, scope, terms?.literals);
    const identifiers = terms?.identifiers;
    if (mentions.size < sample.context.files || !identifiers?.length) return { mentions };
    const patterns = identifiers.flatMap(name => declarationPrefixes.flatMap(keyword =>
      [keyword + ' ' + name, keyword + '\t' + name]));
    if (search) scope.paths = literalPaths(mentions) ?? scope.paths;
    const declarations = yield* matchingPaths(root, scope, patterns, identifiers);
    return { mentions, declarations };
  });
  return search ? Effect.timeout(hints, 10000) : hints;
}

export const readHead = root => git(root, ['rev-parse', '--quiet', '--verify', 'HEAD']).pipe(
  Effect.map(value => value.trim()),
  Effect.catchIf(error => error.code === 1, () => Effect.succeed(undefined)),
);

export const headOf = (root, signal) => Effect.runPromise(readHead(root), { signal });

export async function stillSample(root, head, files, signal) {
  if (head !== await headOf(root, signal)) return false;
  const present = await Effect.runPromise(Effect.forEach(files.filter(file => !file.editor), file =>
    Effect.tryPromise(() => stillSource(join(root, file.path), file.stamp)).pipe(Effect.orElseSucceed(() => false)),
  { concurrency: sample.concurrency }), { signal });
  return present.every(Boolean);
}

export async function verified(root, snapshot, signal, confirmSample) {
  const paths = snapshot.files.filter(file => !file.editor).map(file => file.path);
  if (paths.length) {
    const names = await runGit(root, ['--literal-pathspecs', 'ls-files', '--cached', '--others',
      '--exclude-standard', '-z', '--', ...paths], { signal });
    const listed = new Set(names.split('\0'));
    if (paths.some(path => !listed.has(path))) return null;
  }
  const verify = file => file.editor ? Effect.succeed({ ...file, source: Buffer.from(file.source) }) :
    readSource(root, file.path, { raw: true }).pipe(
    Effect.filterOrFail(value => value?.sha === file.sha, () => new Error('Source changed')),
  );
  const files = await Effect.runPromise(Effect.forEach(snapshot.files, verify, { concurrency: sample.concurrency })
    .pipe(Effect.orElseSucceed(() => null)), { signal });
  return files && await confirmSample(snapshot.head, files) ? { ...snapshot, files } : null;
}

export const capture = (root, path, signal, options) => Effect.runPromise(sampleSources(root, path, options), { signal });

const sampleSources = Effect.fn('TraceDecay.sampleSources')(function* (
  root, path, { other, compare = false, terms, retained, visiblePaths, placeExtensions, editorDocuments },
) {
  const include = placeExtensions ? name => name === path || placeExtensions.has(placeSuffix(name)) : source;
  const tagged = !path && terms?.literals?.length;
  const names = yield* git(root, ['ls-files', '--cached', '-z', ...(tagged ? ['-t'] : []),
    ...(path ? [] : ['--others', '--exclude-standard'])]);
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
    const untracked = yield* git(root, ['--literal-pathspecs', 'ls-files', '--others',
      '--exclude-standard', '-z', '--', ...additional]);
    for (const name of untracked.split('\0')) {
      if (!name) continue;
      listed.add(name);
      if (logicalPath(name) && include(name)) untrackedSources.push(name);
    }
  }
  for (const [name, document] of editorDocuments ?? []) {
    if (document) listed.add(name);
    else listed.delete(name);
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
  const head = yield* readHead(root);
  const hints = visiblePaths ? {} : (compare ? retained?.hints : undefined) ??
    (paths.size > sample.context.files ? yield* captureHints(root, prefix, terms, untrackedSources, paths.size) : {});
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
    if (editorDocuments?.has(name)) continue;
    const relevant = priority < 3;
    if (placeExtensions && terms && hints.mentions && !relevant) break;
    const limit = relevant ? sample.relevant : sample.context;
    if (relevant && priority) matched++;
    if (files.length >= limit.files || size >= limit.bytes || opens >= sample.opens) {
      if (!relevant) break;
      if (priority) relevantOmitted++;
      continue;
    }
    opens++;
    const budget = visiblePaths || files.length ? limit.bytes - size : maxFile;
    const cached = compare ? undefined : retained?.sourceStamps?.get(name);
    let file = cached && (yield* Effect.promise(() => unchangedSource(root, name, budget, cached)));
    if (file === undefined) {
      file = yield* readSource(root, name, { budget, cached, raw: !!placeExtensions }).pipe(
        Effect.orElseSucceed(() => { failed++; return null; }),
      );
    }
    if (!file) {
      if (!compare && (name === path || name === other)) return null;
      if (relevant && priority) relevantOmitted++;
      continue;
    }
    size += file.size;
    files.push(file);
  }
  for (const [path, document] of editorDocuments ?? []) {
    if (document && paths.has(path)) {
      files.push({ path, source: document.text, size: document.size, sha: document.digest, editor: true });
    }
  }
  const fingerprint = digest(JSON.stringify([root, head, files.map(file => [file.path, file.sha]).sort()]));
  return { files, head, fingerprint, hints, omitted: paths.size - files.length, listed: listed.size, failed,
    relevant: { matched, omitted: relevantOmitted, prefix } };
});
