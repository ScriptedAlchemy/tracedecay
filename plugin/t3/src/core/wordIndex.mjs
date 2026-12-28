// The addon's word index tells which files of a checkout hold a name. It reads
// a file once, and again only after it changed, so a question about names never
// scans the checkout. It cannot tell a declaration from a use: its answers only
// choose the files that the engine then parses.
import { lstat, stat } from 'node:fs/promises';
import { join, posix } from 'node:path';
import * as Cause from 'effect/Cause';
import * as Clock from 'effect/Clock';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import { drain } from './codeEngines.mjs';
import { git, gitCommand, gitLines } from './git.mjs';
import { hostSourceBatches, sourceHost } from './sourceReader.mjs';
import { readerIdleTime } from './standaloneQuerySession.ts';

let shared, idle, tickets = 0;
/** How many files of each checkout the index has read. */
const known = new Map();
// Windows scans each file that a program opens. From this many new files on, asking Git costs less.
const manyFiles = process.platform === 'win32' ? 1024 : Infinity;

/** One index serves every reader and checkout of this process. It gives its memory back when nobody asks. */
export function wordIndex({ WordIndex }) {
  clearTimeout(idle);
  idle = setTimeout(() => {
    shared?.clear();
    held = undefined;
    known.clear();
  }, Duration.toMillis(readerIdleTime)).unref();
  return shared ??= new WordIndex();
}

/** The identifiers in a text, or its parts between other characters. */
export const wordParts = text => text.toLowerCase().split(/[^\w$\u0080-\uffff]+/).filter(Boolean);

/**
 * What the addon needs to read unchanged files from Git's objects, or undefined.
 * The index file's time comes first, so entries can only be newer than it says.
 */
export const gitIndex = Effect.fn('TraceDecay.gitIndex')(function* (root, paths) {
  const [path] = gitLines(yield* git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'index'], { requireUtf8: true }));
  const { mtimeMs } = yield* Effect.tryPromise(() => stat(path));
  // An edited .gitattributes says nothing about files that were written before.
  const attributes = from => git(root, ['check-attr', ...from, '--stdin', '-z', 'filter', 'ident', 'working-tree-encoding'],
    { patterns: [[...paths, ''].join('\0')], personal: true });
  const [entries, replaced, ...rules] = yield* Effect.all([
    git(root, ['ls-files', '--stage', '--debug', '-z']),
    git(root, ['for-each-ref', '--count=1', 'refs/replace/']),
    attributes([]), attributes(['--cached'])], { concurrency: 4 });
  if (replaced) return;
  const converted = new Set();
  for (const rule of rules) {
    const fields = rule.split('\0');
    for (let i = 0; i + 2 < fields.length; i += 3) if (!['unspecified', 'unset'].includes(fields[i + 2])) converted.add(fields[i]);
  }
  const { program, args, env } = gitCommand();
  // Git before 2.44 does not know GIT_NO_LAZY_FETCH. No transport has this name, so it cannot fetch either.
  return { program, args: [...args, 'cat-file', '--batch'], env: { ...env, GIT_ALLOW_PROTOCOL: 'none' }, entries,
    // A kernel can stamp two changes up to 10 ms apart with the same time.
    before: Math.floor(mtimeMs) - 100, converted: [...converted] };
}, Effect.orElseSucceed(() => undefined));

/** Brings the index up to date with these files and answers about them. */
export const openWords = Effect.fn('TraceDecay.openWords')(function* (api, root, names, documents, budget, many = manyFiles) {
  const index = wordIndex(api), requested = [...names], ticket = tickets = (tickets + 1) % 2 ** 32;
  const buffers = [...documents ?? []].filter(([, document]) => document).map(([path, { text }]) => ({ path, text }));
  const started = yield* Clock.currentTimeMillis;
  const hosted = yield* readWordSources(root, requested.filter(path => !documents?.get(path)), budget);
  const supplied = hosted && new Set(hosted.files.map(file => file.path));
  const paths = supplied ? requested.filter(path => supplied.has(path) || documents?.get(path)) : requested;
  let fromGit, left = budget;
  if (!hosted && budget !== 0 && paths.length - (known.get(root) ?? 0) >= many) {
    fromGit = yield* gitIndex(root, paths).pipe(Effect.timeoutOrElse({
      duration: Math.min(2000, budget ?? 2000), orElse: () => Effect.succeed(undefined),
    }));
    if (budget !== undefined) left = Math.max(0, Math.round(budget - ((yield* Clock.currentTimeMillis) - started)));
  }
  // The budget is for reading. What T3 already sent is always indexed, or the next question would ask for it again.
  const view = yield* drain(() => index.refresh(root, paths, ticket, buffers, hosted ? undefined : left, fromGit, hosted?.files),
    Effect.sync(() => index.cancel(ticket)));
  if (hosted) held = hosted.held;
  if (!hosted) known.set(root, Math.max(known.get(root) ?? 0, paths.length - view.pending));
  const leftOut = Array.from(view.leftOut(), at => paths[at]);
  // T3 refuses the folder of a submodule like a file that it withholds.
  const folders = new Set(hosted ? yield* Effect.filter(leftOut, path =>
    Effect.promise(() => lstat(join(root, path)).then(entry => entry.isDirectory(), () => false)), { concurrency: 16 }) : []);
  const holders = names => view.holders(names).map(({ files, evidence }) => new Map(Array.from(files, (at, i) => [paths[at], evidence[i]])));
  return {
    /** How many files there was no time for. */
    pending: view.pending + (hosted?.pending ?? 0),
    /** Whether T3 lets no single question check this many files. */
    tooMany: hosted?.tooMany ?? false,
    /** Files that are too large, cannot be read or found no room in the index. */
    leftOut: leftOut.filter(path => !folders.has(path)),
    /** Files with NUL bytes, whose words are not known. */
    data: Array.from(view.data(), at => paths[at]),
    /** Links, and the folders of submodules. */
    links: [...Array.from(view.links(), at => paths[at]), ...folders],
    /** The size of each file in bytes. */
    sizes: () => new Map(Array.from(view.sizes(), (size, at) => [paths[at], size])),
    /** For each file, the best score of an identifier and of a name that seems declared there, on the scale of `nameScorer`, and whether it holds every part. */
    rank(parts) {
      const { files, scores, declared, every } = view.rank(parts);
      return new Map(Array.from(files, (at, i) => [paths[at], { score: scores[i], declared: declared[i], every: every[i] === 1 }]));
    },
    /** The files that hold each part in some identifier. */
    every: parts => new Set(Array.from(view.holdingParts(parts), at => paths[at])),
    /** For each name, the files that hold it, with 4 where a keyword declares it, 2 for a member or a variable and 1 in the title of a test. */
    holders,
    /** The same for the files of a question about uses, where T3 can answer instead. */
    find: names => Effect.succeed(holders(names)),
    /** Files whose first lines say that they are generated. */
    generated: () => new Set(holders(['generated header'])[0].keys()),
    /** How many Rust files seem to declare a function or type of this name. */
    rustDeclarations: name => Effect.succeed(
      [...holders([name])[0]].filter(([path, evidence]) => evidence & 4 && path.endsWith('.rs')).length),
  };
});

/** Files with `export * from`, and files that can pass on a whole module of this name. The addon's index has both as words. */
export const starExport = 'export *', wholeModule = 'whole module ';
const special = name => name === starExport || name.startsWith(wholeModule);
/** What T3 looks for in one line in place of a word of the index. A module's name ends the path of its import. */
const termsOf = name => name.startsWith(wholeModule)
  ? ['"', "'", '.', '/index', '/"', "/'"].map(end => ['* as', 'from', name.slice(wholeModule.length) + end]) : [[name]];
const searchable = text => text.length <= 256 && /[^\t ]/.test(text) && !/[\0\r\n]/.test(text);
export const longestWord = text => text.split(/[^\w$]+/).reduce((a, b) => b.length > a.length ? b : a);
const mostTerms = 32;

/** Asks T3 for the names that this question has not asked for. False when T3 cannot answer for all of its files. */
const askHost = Effect.fnUntraced(function* ({ search, searched }, names, budget) {
  const found = new Map(names.filter(name => !searched.found.has(name)).map(name => [name, new Set()]));
  const terms = [...found].flatMap(([name, paths]) => termsOf(name).map(term => ({ term, paths })));
  if (!terms.every(({ term }) => term.every(searchable))) searched.failed = true;
  const ask = Effect.gen(function* () {
    for (let at = 0; !searched.failed && at < terms.length; at += mostTerms) {
      const batch = terms.slice(at, at + mostTerms), reply = yield* search(batch.map(({ term }) => term));
      if (!reply) searched.failed = true;
      reply?.unsearched.forEach(path => searched.unsearched.add(path));
      reply?.found.forEach((held, i) => held.forEach(path => batch[i].paths.add(path)));
    }
    if (!searched.failed) for (const [name, paths] of found) searched.found.set(name, paths);
  });
  if (budget === undefined) yield* ask;
  else if (Option.isNone(yield* Effect.timeoutOption(ask, budget))) searched.failed = true;
  return !searched.failed;
});

/** Before a walk has a starting file, only files that can contain the exact name need indexing. */
export const declarationFiles = Effect.fn('TraceDecay.declarationFiles')(function* (root, paths, name, tracked, documents, budget) {
  const host = yield* sourceHost(root);
  if (!host?.search || !(yield* askHost(host, [name], budget))) return paths;
  const { found, unsearched } = host.searched, matches = found.get(name);
  return [...paths].filter(path => matches.has(path) || unsearched.has(path) || !tracked.has(path) || documents?.has(path));
});

/** Asks for what every question about this declaration needs, while the checkout is still being listed. */
export const searchAhead = Effect.fn('TraceDecay.searchAhead')(function* (root, { name, path }, budget) {
  const host = yield* sourceHost(root);
  if (!host?.search) return;
  const module = posix.basename(path.replace(/\.[^./]+$/, '').replace(/\/(?:index|__init__|mod)$/, ''));
  yield* askHost(host, [starExport, name, wholeModule + module, longestWord(module)].filter(Boolean), budget);
});

/**
 * The words of these files for a question about uses. T3 can search the `tracked` files as Git stored them, and
 * then the index only reads the others: edited, untracked, linked and unsaved ones. Without that search it reads all.
 * A file that is found can hold the name, and only its text shows whether it does. `unread` are files whose text T3 refused.
 */
export const findWords = Effect.fn('TraceDecay.findWords')(function* (api, root, names, documents, budget, { tracked, unread }) {
  const host = yield* sourceHost(root), started = yield* Clock.currentTimeMillis;
  const left = Effect.map(Clock.currentTimeMillis, now => budget === undefined ? undefined : Math.max(0, budget - (now - started)));
  const open = paths => Effect.flatMap(left, left => openWords(api, root, paths, documents, left));
  if (!host?.search) return yield* open(names);
  const { found, unsearched } = host.searched, requested = new Set(names);
  let view, local, known;
  const look = Effect.fnUntraced(function* (names) {
    const searched = yield* askHost(host, names, yield* left), now = searched ? unsearched.size : Infinity;
    if (known === now) return view;
    local = new Set(searched ? [...requested].filter(path => !tracked.has(path) || unsearched.has(path) || documents?.has(path)) : requested);
    view = yield* open([...local]);
    known = now;
    return view;
  });
  // Another search can name more files to read, and there can be no time for them.
  const complete = names => Effect.flatMap(look(names), view => view.pending
    ? Effect.fail(new Cause.TimeoutError('The word index is not complete')) : Effect.succeed(view));
  yield* look(found.size ? [] : [starExport]);
  const byHost = name => known === Infinity ? [] : [...found.get(name)].filter(path => requested.has(path) && !local.has(path));
  return {
    get pending() { return view.pending; },
    get tooMany() { return view.tooMany; },
    /** Whether T3 searched. It says nothing about files that are not plain text. */
    get searched() { return known !== Infinity; },
    get leftOut() { return [...new Set([...view.leftOut, ...[...unread].filter(path => requested.has(path))])]; },
    get data() { return view.data; },
    get links() { return view.links; },
    find: names => Effect.map(complete(names), view => names.map((name, i) => {
      if (known === Infinity) return view.holders([name])[0];
      // The index takes letters beyond ASCII for part of a word and T3 does not, so take every word with the name in it.
      const parts = name.toLowerCase().split(/[^\w\u0080-\uffff]+/).filter(Boolean);
      const own = special(name) ? view.holders([name])[0].keys() : parts.length ? view.every(parts) : local;
      return new Set([...own, ...byHost(name)]);
    })),
    rustDeclarations: name => complete(['fn ' + name]).pipe(
      Effect.flatMap(view => view.rustDeclarations(name)),
      Effect.map(count => count + byHost('fn ' + name).filter(path => path.endsWith('.rs')).length),
      // Without a count, no call is taken for one of this method.
      Effect.orElseSucceed(() => Infinity)),
  };
});

/** The files of the last hosted checkout whose words the index has, and the question that last checked them. */
let held;
// T3 limits the reads and bytes of one question. The files of the answer still have to be read and checked.
const reserve = { reads: 64, bytes: 8 * 1024 * 1024 }, batchFiles = 32;
export const readWordSources = Effect.fnUntraced(function* (root, paths, budget, retain = true) {
  const host = yield* sourceHost(root);
  if (!host) return undefined;
  const previous = retain && held?.root === root ? held : undefined;
  const files = [], versions = new Map();
  const add = file => {
    files.push(file);
    if (file.version) versions.set(file.path, { path: file.path, size: file.size, version: file.version, missing: false });
  };
  const wanted = [];
  for (const path of paths) {
    const file = previous?.host === host && previous.versions.get(path);
    if (file) add(file);
    else wanted.push(path);
  }
  const left = () => host.left?.() ?? { reads: Infinity, bytes: Infinity };
  // Every question checks every file, so asking again would not complete these either.
  const tooMany = wanted.length / batchFiles > left().reads - reserve.reads;
  const load = Effect.gen(function* () {
    for (let at = 0; !tooMany && at < wanted.length && left().reads > reserve.reads && left().bytes > reserve.bytes; at += batchFiles) {
      const batch = wanted.slice(at, at + batchFiles).map(path => ({ path, stamp: previous?.versions.get(path)?.version }));
      yield* hostSourceBatches(host, batch, (path, row) => Effect.sync(() => {
        // T3 had no bytes left for this file. It stays pending.
        if (row.state === 'oversized' && row.reason === 'budget') return;
        const known = previous?.versions.get(path);
        add(row.state === 'unchanged' && known?.size === row.size ? known :
          row.state === 'read' ? { path, size: row.size, bytes: Buffer.from(row.bytes), version: row.version, missing: false } :
          { path, size: Math.min(row.size ?? 0, 0xffffffff), missing: row.state === 'missing' });
      }));
    }
  });
  if (budget === undefined) yield* load;
  else if (budget > 0) yield* Effect.timeoutOption(load, budget);
  return { files, pending: paths.length - files.length, tooMany, held: { root, host, versions } };
});
