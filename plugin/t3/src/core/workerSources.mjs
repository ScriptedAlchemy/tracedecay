import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, dirname, extname, join, posix } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { git } from './git.mjs';
import { codePath, maxSourceBytes } from './path.ts';

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export const placeSuffix = path => (posix.extname(path).slice(1) || posix.basename(path)).toLowerCase();
export const sample = Object.freeze({
  context: { files: 64, bytes: 512 * 1024 },
  relevant: { files: 256, bytes: maxSourceBytes },
  // Bound the checkout work separately from the graph and each native handoff.
  // One handoff must be large enough to keep every engine worker busy.
  declarations: { files: 32768, bytes: 128 * 1024 * 1024, batch: { files: 512, bytes: 4 * 1024 * 1024 } },
  opens: 512,
  concurrency: 4,
  discoveryFiles: 4096,
});
export const extensions = new Set('rs ts tsx js jsx cjs mjs cts mts py go java kt c cc cpp cxx h hh hpp hxx rb cs swift scala php sh vue svelte'.split(' '));
export const source = name => extensions.has(extname(name).slice(1).toLowerCase());
const sourcePatterns = (prefix, suffixes = extensions) => [...suffixes].map(ext => ':(icase)' + prefix + '*.' + ext);
const declarationPrefixes = 'class|def|enum|fn|func|function|function*|interface|mod|struct|trait|export const|export let|export type|export var'.split('|');
export const testPath = path => /(?:^|[/._-])(?:__tests__|tests?|specs?)(?:[/._-]|$)/i.test(path);

const maxSearchTerms = 8;

/** Words that select files and declarations for a symbol search. A lone
 * character occurs in nearly every name, so it only counts on its own. */
export function searchTerms(text) {
  const words = [...new Map(text.trim().split(/\s+/).map(word => [word.toLowerCase(), word])).values()];
  const usable = words.filter(word => word.length > 1);
  const terms = usable.length ? usable.slice(0, maxSearchTerms) : [text.trim() || text];
  return { terms, ignored: usable.length ? words.length - terms.length : 0 };
}

// Scores a lowercase declaration name. With several words, a name that is
// exactly one of them ranks high only when its qualified name has the rest.
export function nameScorer(terms) {
  const words = terms.map(term => term.toLowerCase());
  if (words.length === 1) {
    const [text] = words;
    return (name, qualified) => ({ covered: 1, score: name === text ? 4 : name.startsWith(text) ? 3 :
      name.includes(text) ? 2 : qualified.includes(text) ? 1 : 0 });
  }
  const joined = words.join('');
  return (name, qualified) => {
    const compact = name.replace(/[\s_-]+/g, '');
    const named = words.filter(word => name.includes(word)).length;
    const covered = words.filter(word => name.includes(word) || qualified.includes(word)).length;
    const every = covered === words.length;
    const score = compact === joined ? 7 : every && words.includes(name) ? 6 : compact.startsWith(joined) ? 5 :
      named === words.length ? 4 : words.includes(name) ? 3 : named ? 2 : covered ? 1 : 0;
    return { score, covered };
  };
}

export const logicalPath = Schema.is(codePath);
function sourceStamp(stat) {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

async function stillSource(file, stamp) {
  return await realpath(file) === file && sourceStamp(await lstat(file, { bigint: true })) === stamp;
}

export function readSource(root, path, { budget = maxSourceBytes, cached, raw = false } = {}) {
  const file = join(root, path);
  const acquire = Effect.tryPromise({ try: async () => {
    if (await realpath(file) !== file) throw new Error('Noncanonical source');
    return open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  }, catch: error => error });
  return Effect.acquireUseRelease(acquire, handle => Effect.tryPromise({ try: async signal => {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) throw new Error('Unsupported source');
    if (stat.size > maxSourceBytes) throw Object.assign(new Error('Oversized source'), { code: 'EFBIG' });
    if (stat.size > budget) return null;
    const size = Number(stat.size);
    const stamp = sourceStamp(stat);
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

async function retainedSourceHint(root, path, budget, cached) {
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

function matchingPaths(root, scope, terms, { identifiers, every } = {}) {
  if (!terms?.length) return Effect.succeed(new Set());
  const patterns = identifiers
    ? ['-w', '(', ...identifiers.flatMap(name => ['-e', name]), ')', '--and', '(', '-f', '-', ')']
    : ['-f', '-'];
  const grep = (paths, walk) => git(root, ['grep', '--no-textconv', ...(walk ? ['--untracked', '--exclude-standard'] : []),
    '--threads=' + scope.threads, '-I', '-F', ...(!identifiers || scope.search ? ['-i'] : []),
    ...(every ? ['--all-match'] : []), '-l', '-z', ...patterns, '--', ...paths], { patterns: terms, timeoutMs: scope.timeout }).pipe(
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

function captureHints(root, prefix, terms, untracked, count, partial) {
  const search = terms?.search;
  const paths = sourcePatterns(prefix, terms?.suffixes);
  const scope = {
    paths,
    untracked: literalPaths(untracked) ?? paths,
    search,
    threads: search && count > sample.discoveryFiles ? 8 : 4,
    timeout: terms?.suffixes ? 10000 : 5000,
  };
  const found = {};
  const pass = (name, matches) => Effect.map(matches, paths => { found[name] = paths; });
  const hints = Effect.gen(function* () {
    yield* pass('mentions', matchingPaths(root, scope, terms?.literals));
    const { mentions } = found;
    const identifiers = terms?.identifiers;
    if (mentions.size < sample.context.files) return found;
    if (search) scope.paths = literalPaths(mentions) ?? scope.paths;
    const patterns = identifiers?.flatMap(name => declarationPrefixes.flatMap(keyword =>
      [keyword + ' ' + name, keyword + '\t' + name]));
    // These share one deadline, so a second pass must not wait for the first.
    yield* Effect.all([
      ...(search && terms.literals.length > 1
        ? [pass('every', matchingPaths(root, scope, terms.literals, { every: true }))] : []),
      pass('declarations', matchingPaths(root, scope, patterns, { identifiers })),
    ], { concurrency: 2 });
    return found;
  });
  if (!search) return hints;
  // Later passes only order the mentions. Without the mentions nothing is known, so that timeout still fails.
  return Effect.timeout(hints, 10000).pipe(Effect.catchIf(
    error => partial && found.mentions && error._tag === 'TimeoutError',
    () => Effect.succeed({ ...found, timedOut: true }),
  ));
}

export const readHead = root => git(root, ['rev-parse', '--quiet', '--verify', 'HEAD']).pipe(
  Effect.map(value => value.trim()),
  Effect.catchIf(error => error.code === 1, () => Effect.succeed(undefined)),
);

export const stillSample = Effect.fn('TraceDecay.stillSample')(function* (root, head, files) {
  if (head !== (yield* readHead(root))) return false;
  const present = yield* Effect.forEach(files.filter(file => !file.editor), file =>
    Effect.tryPromise(() => stillSource(join(root, file.path), file.stamp)).pipe(Effect.orElseSucceed(() => false)),
  { concurrency: sample.concurrency });
  return present.every(Boolean);
});

export const verified = Effect.fn('TraceDecay.verifySample')(function* (root, snapshot, confirmSample) {
  const paths = snapshot.files.filter(file => !file.editor).map(file => file.path);
  if (paths.length) {
    const names = yield* git(root, ['--literal-pathspecs', 'ls-files', '--cached', '--others',
      '--exclude-standard', '-z', '--', ...paths]);
    const listed = new Set(names.split('\0'));
    if (paths.some(path => !listed.has(path))) return null;
  }
  const verify = file => file.editor ? Effect.succeed({ ...file, source: Buffer.from(file.source) }) :
    readSource(root, file.path, { raw: true }).pipe(
      Effect.filterOrFail(value => value?.sha === file.sha, () => new Error('Source changed')),
    );
  const files = yield* Effect.forEach(snapshot.files, verify, { concurrency: sample.concurrency })
    .pipe(Effect.orElseSucceed(() => null));
  return files && (yield* confirmSample(snapshot.head, files)) ? { ...snapshot, files } : null;
});

// A name is a discovery hint only. The graph still has to extract the selected
// file and verify its current bytes before returning a declaration or an edge.
const discover = Effect.fn('TraceDecay.discoverDeclarations')(function* (
  root, paths, previous, editorDocuments, parse, unfinished, enough,
) {
  const files = new Map();
  let batch = [], window = [], size = 0, failed = 0, oversized = 0, bytes = 0, limited = false, stopped = false;
  const flush = Effect.fn(function* () {
    for (const row of batch.length ? yield* parse(batch) : []) {
      const file = Object.assign(files.get(row.path), row);
      // A deadline discards this scan. The next one starts from what it parsed.
      if (!file.editor) unfinished?.set(row.path, file);
    }
    stopped = Boolean(enough?.(window));
    batch = [];
    window = [];
    size = 0;
  });
  const load = path => {
    const document = editorDocuments?.get(path);
    if (document) return Effect.succeed({ path, source: document.text, sha: document.digest, size: document.size, editor: true });
    const cached = previous?.get(path) ?? unfinished?.get(path);
    const read = readSource(root, path, { cached }).pipe(Effect.catch(error => {
      if (error.code === 'EFBIG') oversized++;
      return Effect.succeed(null);
    }));
    return cached?.stamp ? Effect.promise(() => retainedSourceHint(root, path, maxSourceBytes, cached))
      .pipe(Effect.flatMap(hint => hint ? Effect.succeed(hint) : read)) : read;
  };
  for (let offset = 0; !limited && !stopped && offset < paths.length; offset += sample.concurrency) {
    const group = paths.slice(offset, offset + sample.concurrency);
    for (const file of yield* Effect.forEach(group, load, { concurrency: sample.concurrency })) {
      if (!file) { failed++; continue; }
      if (files.size === sample.declarations.files || bytes + file.size > sample.declarations.bytes) {
        limited = true;
        break;
      }
      // Cached files count too, so a repeated scan stops at the same place.
      const { batch: limit } = sample.declarations;
      if (parse && (window.length >= limit.files || (size && size + file.size > limit.bytes))) yield* flush();
      if (stopped) break;
      bytes += file.size;
      size += file.size;
      const { source, ...hint } = file;
      const prior = previous?.get(file.path) ?? unfinished?.get(file.path);
      if (prior?.sha === file.sha) {
        const { names, language, partial } = prior;
        files.set(file.path, { ...hint, names, language, partial });
        window.push(files.get(file.path));
        continue;
      }
      files.set(file.path, hint);
      if (!parse) continue;
      window.push(hint);
      batch.push({ path: file.path, source });
    }
  }
  if (parse && !stopped) yield* flush();
  unfinished?.clear();
  return { files, failed, oversized, limited, bytes };
});

function fingerprint(root, head, files) {
  return digest(JSON.stringify([root, head, files.map(file => [file.path, file.sha]).sort()]));
}

// If every candidate fits, parsing them for discovery would repeat the graph's work.
const exceeds = Effect.fn(function* (root, paths, limit, editorDocuments) {
  if (paths.length > limit.files) return true;
  const sizes = yield* Effect.forEach(paths, path => {
    const document = editorDocuments?.get(path);
    if (document) return Effect.succeed(document.size);
    return Effect.promise(() => lstat(join(root, path)).then(stat => stat.isFile() ? stat.size : 0, () => 0));
  }, { concurrency: sample.concurrency });
  return sizes.reduce((total, size) => total + (size <= maxSourceBytes ? size : 0), 0) > limit.bytes;
});

export const capture = Effect.fn('TraceDecay.sampleSources')(function* (
  root, path, { other, compare = false, partial = false, terms, retained, visiblePaths, placeExtensions, editorDocuments,
    inventory, withParser, own, unfinished },
) {
  const include = placeExtensions ? name => name === path || placeExtensions.has(placeSuffix(name)) : source;
  const tagged = !path && terms?.literals?.length;
  const listing = git(root, ['ls-files', '--cached', '-z', ...(tagged ? ['-t'] : []),
    ...(path ? [] : ['--others', '--exclude-standard'])]);
  const names = yield* listing;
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
  const goQuery = path ? path.endsWith('.go') || other?.endsWith('.go') : paths.values().some(name => name.endsWith('.go'));
  if (!placeExtensions && goQuery) {
    for (const name of listed) if ((name === 'go.mod' || name.endsWith('/go.mod')) && logicalPath(name)) paths.add(name);
  }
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
  // Discovery can reach files outside the graph sample. Check ownership
  // before handing those paths to the native parser, including on refresh.
  const scan = (candidates, enough) => Effect.fn(function* (parse) {
    if (own) candidates = (yield* own(candidates.map(path => ({ path })))).map(file => file.path);
    return yield* discover(root, candidates, retained?.declarations, editorDocuments, parse, parse && unfinished, enough);
  });
  const captureDirectory = Effect.fn(function* () {
    const read = scan([...paths]);
    const { files: declarations, failed, oversized, limited } = yield* (compare ? read() : withParser(read));
    if (names !== (yield* listing)) return null;
    const files = [...declarations.values()];
    return { files, head, fingerprint: fingerprint(root, head, files), listed: listed.size, failed, oversized, limited,
      declarations, directoryOnly: true };
  });
  if (inventory && (retained?.directoryOnly || paths.size > sample.context.files)) return yield* captureDirectory();
  const hints = !visiblePaths && paths.size > sample.context.files
    ? yield* captureHints(root, prefix, terms, untrackedSources, paths.size, partial) : {};
  const directory = path ? dirname(path).split('/') : [];
  const searchName = terms?.search && terms.identifiers[0]?.toLowerCase();
  const searchWords = terms?.search && terms.literals.length > 1 && terms.literals.map(word => word.toLowerCase());
  const language = path && extname(path);
  const rank = name => {
    if (name === path) return -3;
    if (name === other) return -2;
    if (manifests.has(name)) return -1;
    if (!path) {
      if (!(searchName || searchWords) || (hints.mentions && !hints.mentions.has(name))) return 0;
      if (searchWords) {
        const path = name.toLowerCase();
        return (hints.declarations?.has(name) ? 0 : 4) + (searchWords.every(word => path.includes(word)) ? 0 : 2) +
          Number(testPath(name));
      }
      const stem = basename(name).split('.', 1)[0].toLowerCase();
      return (stem === searchName ? 0 : 2) + Number(testPath(name));
    }
    const parts = dirname(name).split('/');
    let common = 0;
    while (common < directory.length && directory[common] === parts[common]) common++;
    const distance = directory.length + parts.length - 2 * common;
    return distance * 4 + (extname(name) === language ? 0 : 2) + (/(?:test|spec)/i.test(name) ? 0 : 1);
  };
  const byRank = (a, b) => a.rank - b.rank || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  let declarations = retained?.declarations;
  const scores = new Map();
  // A name that holds every word can only come from a file that does.
  const mentions = searchWords && hints.every || hints.mentions || paths;
  const mentioned = withParser && !hints.timedOut && terms?.identifiers?.length
    ? [...mentions].filter(name => paths.has(name)).map(name => ({ name, rank: rank(name) })).sort(byRank).map(({ name }) => name) : [];
  let limited = false;
  if (mentioned.length > 1 && (yield* exceeds(root, mentioned, hints.mentions ? sample.relevant : sample.context, editorDocuments))) {
    const score = terms.search && nameScorer(terms.literals);
    const best = score && score(terms.literals.join('').toLowerCase(), '').score;
    const scored = file => {
      let highest = 0;
      for (const name of file.names ?? []) {
        if (!score) { if (terms.identifiers.includes(name)) highest = 1; continue; }
        const lower = name.toLowerCase(), match = score(lower, lower);
        if (match.covered === terms.literals.length) highest = Math.max(highest, match.score);
      }
      return highest;
    };
    // Files are scanned in the order they enter the graph sample. Once the
    // best possible matches fill it twice over, no later file can enter.
    let full = 0, bestFiles = 0;
    const found = yield* withParser(scan(mentioned, score ? window => {
      for (const file of window) if (scored(file) === best) { full += file.size; bestFiles++; }
      return full >= 2 * sample.relevant.bytes || bestFiles >= sample.relevant.files;
    } : undefined));
    limited = found.limited;
    let remaining = sample.declarations.bytes - found.bytes;
    for (const [path, file] of declarations ?? []) {
      if (found.files.size === sample.declarations.files) break;
      if (!paths.has(path) || found.files.has(path) || file.size > remaining) continue;
      found.files.set(path, file);
      remaining -= file.size;
    }
    declarations = found.files;
    for (const path of mentioned) {
      const highest = declarations.has(path) && scored(declarations.get(path));
      if (highest) scores.set(path, highest);
    }
  }
  let candidates = [...paths].map(name => ({
    name, priority: name === path || name === other || manifests.has(name) ? 0 : scores.has(name) ? 1 :
      (searchWords ? hints.every : hints.declarations)?.has(name) ? 2 : hints.mentions?.has(name) ? 3 : 4,
    score: scores.get(name) ?? 0, rank: rank(name),
  })).sort((a, b) => a.priority - b.priority || b.score - a.score || byRank(a, b));
  if (visiblePaths) {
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
  let files = [];
  let size = 0, failed = 0, opens = 0, matched = 0, relevantOmitted = 0;
  for (const { name, priority } of candidates) {
    if (editorDocuments?.has(name)) continue;
    const relevant = priority < 4;
    if (placeExtensions && terms && hints.mentions && !relevant) break;
    const limit = relevant ? sample.relevant : sample.context;
    if (relevant && priority) matched++;
    if (files.length >= limit.files || size >= limit.bytes || opens >= sample.opens) {
      if (!relevant) break;
      if (priority) relevantOmitted++;
      continue;
    }
    opens++;
    const budget = visiblePaths || files.length ? limit.bytes - size : maxSourceBytes;
    const cached = compare ? undefined : retained?.sourceStamps?.get(name);
    let file = cached && (yield* Effect.promise(() => retainedSourceHint(root, name, budget, cached)));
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
  // The index can still name files of a folder that became another checkout.
  if (own) files = yield* own(files);
  if (own && !compare && [path, other].some(name => name && !files.some(file => file.path === name))) return null;
  if (inventory && files.length + failed < paths.size) return yield* captureDirectory();
  return { files, head, fingerprint: fingerprint(root, head, files), declarations, limited,
    omitted: paths.size - files.length, listed: listed.size, candidates: candidates.length, failed,
    relevant: { matched, omitted: relevantOmitted, prefix, timedOut: hints.timedOut } };
});
