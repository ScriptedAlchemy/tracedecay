// The word index knows every file of the checkout that holds a name, and the
// engine knows what a file leads to. Together they choose the files that can use
// a declaration. The engine still resolves every use before it becomes an edge.
import { posix } from 'node:path';
import * as Effect from 'effect/Effect';

const scriptFamily = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/i;

/** Every folder from the file's own up to the root, nearest first. */
function* foldersAbove(path) {
  for (let dir = posix.dirname(path); ; dir = posix.dirname(dir)) {
    yield dir === '.' ? '' : dir + '/';
    if (dir === '.' || dir === '/') return;
  }
}
const nearest = (path, name, listed) => foldersAbove(path).map(dir => dir + name).find(file => listed.has(file));

/** The files a resolver reads to place `path`: its package, compiler settings, crate or module. */
export function manifestsFor(path, listed) {
  if (path.endsWith('.go')) return [nearest(path, 'go.mod', listed)].filter(Boolean);
  if (path.endsWith('.rs')) {
    const manifest = nearest(path, 'Cargo.toml', listed);
    if (!manifest) return [];
    const crate = manifest.slice(0, -'Cargo.toml'.length);
    return [manifest, crate + 'src/lib.rs', crate + 'src/main.rs'].filter(file => listed.has(file));
  }
  if (!scriptFamily.test(path)) return [];
  return [...foldersAbove(path)].flatMap(dir => ['package.json', 'tsconfig.json', 'tsconfig.base.json', 'jsconfig.json']
    .map(name => dir + name)).filter(file => listed.has(file));
}

const declared = ({ path, name, kind = '', visibility = '', qualifiedName = '' }) => ['wanted', path, name, kind, visibility, qualifiedName];

/**
 * Repeats a search of the engine with everything it asked for: which paths the checkout lists, which files hold a word
 * and what a file leads to. `read` returns a file's text, `keep` refuses files the caller will not read, and `leads`
 * holds what the engine said about each file.
 */
const inquire = Effect.fn('TraceDecay.inquire')(function* (facts, search, { listed, words, read, prepare, keep, native, leads = new Map(), name }) {
  for (;;) {
    const { asked, ...found } = yield* native(search(facts));
    if (!asked) return found;
    for (const path of asked.paths) facts.push(listed.has(path) ? ['path', path, 'listed'] : ['path', path]);
    if (asked.words.length) {
      // Later lookups of the words ahead ask T3 nothing. Each of its searches takes seconds on a large checkout.
      const wanted = words.known(asked.words) ? asked.words : [...new Set([...asked.words, ...asked.ahead])];
      for (const [i, files] of (yield* words.find(wanted)).entries()) facts.push(['word', wanted[i], ...files.keys().filter(keep)]);
    }
    if (!asked.files.length) continue;
    yield* prepare(asked.files);
    const fresh = [];
    for (const path of asked.files) if (!leads.has(path)) fresh.push([path, (yield* read(path)) ?? '']);
    for (const [i, text] of (yield* native(engine => engine.leads(fresh, name))).entries()) leads.set(fresh[i][0], text);
    for (const path of asked.files) facts.push(['leads', path, leads.get(path)]);
  }
});

/** The files that can use one of `wanted`, and the ones that lead to it. */
export const usesOf = Effect.fn('TraceDecay.usesOf')(function* (wanted, context) {
  return yield* inquire(wanted.map(declared), facts => engine => engine.users(facts), context);
});

/** Files that load the module of a declaration as a whole and never name it. */
export const loadersOf = Effect.fn('TraceDecay.loadersOf')(function* (row, words, { tier, native, ...context }) {
  const { files } = yield* inquire([declared(row)], facts => engine => engine.loaders(facts, words.searched === true),
    { ...context, native, words, keep: path => tier(path) < 2, leads: undefined, name: row.name });
  return files;
});
