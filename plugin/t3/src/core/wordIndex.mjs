// The addon's word index tells which files of a checkout hold a name. It reads
// a file once, and again only after it changed, so a question about names never
// scans the checkout. It cannot tell a declaration from a use: its answers only
// choose the files that the engine then parses.
import { lstat, stat } from 'node:fs/promises';
import { join } from 'node:path';
import * as Clock from 'effect/Clock';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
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
    starExports: () => new Set(holders(['export *'])[0].keys()),
    /** Files whose first lines say that they are generated. */
    generated: () => new Set(holders(['generated header'])[0].keys()),
    /** How many Rust files seem to declare a function or type of this name. */
    rustDeclarations: name => [...holders([name])[0]].filter(([path, evidence]) => evidence & 4 && path.endsWith('.rs')).length,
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
