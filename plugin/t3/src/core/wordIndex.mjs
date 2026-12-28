// The addon's word index tells which files of a checkout hold a name. It reads
// a file once, and again only after it changed, so a question about names never
// scans the checkout. It cannot tell a declaration from a use: its answers only
// choose the files that the engine then parses.
import * as Clock from 'effect/Clock';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import { drain } from './codeEngines.mjs';
import { hostSourceBatches, sourceHost } from './sourceReader.mjs';
import { readerIdleTime } from './standaloneQuerySession.ts';

let shared, idle, tickets = 0;

/** One index serves every reader and checkout of this process. It gives its memory back when nobody asks. */
export function wordIndex({ WordIndex }) {
  clearTimeout(idle);
  idle = setTimeout(() => {
    shared?.clear();
    cached.clear();
  }, Duration.toMillis(readerIdleTime)).unref();
  return shared ??= new WordIndex();
}

/** The identifiers in a text, or its parts between other characters. */
export const wordParts = text => text.toLowerCase().split(/[^\w$\u0080-\uffff]+/).filter(Boolean);

/** Brings the index up to date with these files and answers about them. */
export const openWords = Effect.fn('TraceDecay.openWords')(function* (api, root, names, documents, budget) {
  const index = wordIndex(api), requested = [...names], ticket = tickets = (tickets + 1) % 2 ** 32;
  const buffers = [...documents ?? []].filter(([, document]) => document).map(([path, { text }]) => ({ path, text }));
  const start = yield* Clock.currentTimeMillis;
  const hosted = yield* readWordSources(root, requested.filter(path => !documents?.get(path)), budget);
  const supplied = hosted && new Set(hosted.files.map(file => file.path));
  const paths = supplied ? requested.filter(path => supplied.has(path) || documents?.get(path)) : requested;
  const remaining = budget === undefined ? undefined : Math.max(0, budget - ((yield* Clock.currentTimeMillis) - start));
  const view = yield* drain(() => index.refresh(root, paths, ticket, buffers, remaining, hosted?.files),
    Effect.sync(() => index.cancel(ticket)));
  const holders = names => view.holders(names).map(({ files, evidence }) => new Map(Array.from(files, (at, i) => [paths[at], evidence[i]])));
  return {
    /** How many files there was no time for. */
    pending: view.pending + (hosted?.pending ?? 0),
    /** Files that are too large, cannot be read or found no room in the index. */
    leftOut: Array.from(view.leftOut(), at => paths[at]),
    /** Files with NUL bytes, whose words are not known. */
    data: Array.from(view.data(), at => paths[at]),
    /** Links, and the folders of submodules. */
    links: Array.from(view.links(), at => paths[at]),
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

// Keep exact bytes only for files that can be reused without another transfer.
let cachedRoot;
let cached = new Map();
const cacheLimit = 16 * 1024 * 1024;
export const readWordSources = Effect.fnUntraced(function* (root, paths, budget, retain = true) {
  const host = yield* sourceHost(root);
  if (!host) return undefined;
  const previous = retain && root === cachedRoot ? cached : new Map();
  const files = [], next = new Map();
  let held = 0;
  const load = hostSourceBatches(host, paths.map(path => ({ path, stamp: previous.get(path)?.version })), (path, row) =>
    Effect.sync(() => {
      const file = row.state === 'unchanged' && previous.get(path)?.size === row.size ? previous.get(path) :
        row.state === 'read' ? { path, size: row.size, bytes: Buffer.from(row.bytes), version: row.version, missing: false } :
        { path, size: Math.min(row.size ?? 0, 0xffffffff), missing: row.state === 'missing' };
      files.push(file);
      if (retain && file.bytes && held + file.size <= cacheLimit) {
        next.set(path, file);
        held += file.size;
      }
    }));
  if (budget === undefined) yield* load;
  else if (budget > 0) yield* Effect.timeoutOption(load, budget);
  if (retain) {
    cachedRoot = root;
    cached = next;
  }
  return { files, pending: paths.length - files.length };
});
