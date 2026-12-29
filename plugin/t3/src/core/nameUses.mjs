// The word index knows every file of the checkout that holds a name. A file that
// holds it can only use the declaration when an import, a crate or a module leads
// to it. These checks choose files. The engine still resolves every use before it
// becomes an edge.
import { posix } from 'node:path';
import * as Effect from 'effect/Effect';
import { longestWord, packageText, starExport, wholeModule } from './wordIndex.mjs';

const script = /\.(?:d\.)?[cm]?[jt]sx?$/i;
const scriptFamily = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/i;
const families = [
  { name: 'script', test: path => scriptFamily.test(path) },
  { name: 'rust', test: path => path.endsWith('.rs') },
];
export const familyOf = path => families.find(family => family.test(path)) ??
  { name: posix.extname(path), test: other => posix.extname(other) === posix.extname(path) };

/** Every folder from the file's own up to the root, nearest first. */
export function* foldersAbove(path) {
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

// `import x from`, `export * from`, `import('…')`, `require('…')` and bare imports.
const specifier = /(\bexport\b[^;'"]*?\bfrom|\bfrom|\bimport|\bimport\s*\(|\brequire\s*\()\s*(['"])([^'"\n]+)\2/g;
const target = (path, text) => ({ text, file: /^\.\.?(?:\/|$)/.test(text) ?
  posix.join(posix.dirname(path), text.replace(/[?#].*$/, '')).replace(script, '').replace(/\/$/, '') : undefined });
const specifiers = (path, source) => Array.from(source.matchAll(specifier), ([, keyword, , text]) =>
  ({ forwards: keyword.startsWith('export'), ...target(path, text) }));
const namespace = /\bimport\s*\*\s*as\s+([\w$]+)\s+from\s*(['"])([^'"\n]+)\2/g;
// No list holds a brace, so one that a comment or text leaves open cannot take in the next.
const exportList = /\bexport\s*(?:type\s*)?\{([^{}]*)\}(?:\s*from\s*(['"])([^'"\n]+)\2)?/g;
const importList = /\bimport\s*(?:type\s+)?(?:([\w$]+)\s*,?\s*)?(?:\{([^{}]*)\})?\s*\bfrom\s*(['"])([^'"\n]+)\3/g;
const bindings = list => list.split(',').flatMap(item => {
  const match = /^\s*(?:type\s+)?([\w$]+)(?:\s+as\s+([\w$]+))?\s*$/.exec(item);
  return match ? [[match[1], match[2] ?? match[1]]] : [];
});

function exportedBindings(path, source) {
  const local = [], forwards = [];
  for (const [, list, , text] of source.matchAll(exportList)) {
    const names = bindings(list);
    if (text) forwards.push({ ...target(path, text), names });
    else local.push(...names);
  }
  const [, main] = /\bexport\s+default\s+(?:async\s+)?(?:function\*?\s+|class\s+)?([\w$]+)/.exec(source) ?? [];
  if (main) local.push([main, 'default']);
  if (local.length) {
    for (const [, main, list, , text] of source.matchAll(importList)) {
      const imported = bindings(list ?? '');
      if (main) imported.push(['default', main]);
      const names = imported.flatMap(([name, binding]) => local.filter(([own]) => own === binding).map(([, other]) => [name, other]));
      if (names.length) forwards.push({ ...target(path, text), names });
    }
  }
  return { local, forwards };
}

/** The paths that import a file: its own without the ending, and the folder of an index file. */
const modulesOf = path => {
  const file = path.replace(scriptFamily, '').replace(/\.d$/, '');
  return posix.basename(file) === 'index' ? [file, posix.dirname(file)] : [file];
};

/** Whether an import can lead to one of a growing set of files. */
function destinations(packageOf) {
  const files = new Set(), names = new Set(), packages = new Set(), folders = new Set();
  return {
    add(path) {
      const modules = modulesOf(path);
      for (const target of modules) {
        files.add(target);
        names.add(posix.basename(target));
      }
      const name = packageOf(path);
      if (name) packages.add(name);
      if (modules.length > 1) folders.add(modules[1]);
    },
    /** Whether `.` or `..` can lead here, which names nothing. */
    beside: path => folders.size > 0 && foldersAbove(path).take(4).some(dir => folders.has(dir.slice(0, -1) || '.')),
    /** The last part of every path that leads here, and a word of each file with such a path. */
    tails: () => [...Array.from(names, name => [name, longestWord(name)]), ...Array.from(packages, name => [posix.basename(name), packageText + name])],
    // An alias such as `~/thread` keeps the file's own name at its end.
    // 2 when the import names the file, 1 when it only names its package.
    leads: ({ file, text }) => file !== undefined ? 2 * files.has(file) : names.has(posix.basename(text).replace(script, '')) ? 2 :
      Number(packages.has(text.split('/', text.startsWith('@') ? 2 : 1).join('/'))),
  };
}

/** Whether another file can name this declaration at all. */
function leavesFile({ name, visibility, kind }, source) {
  if (visibility === 'public' || kind === 'method' || kind === 'field') return true;
  const word = RegExp.escape(name);
  return new RegExp(`\\bexport\\s*(?:default\\s+${word}\\b|\\{[^}]*\\b${word}\\b)|\\bexports\\b[^\\n]*\\b${word}\\b`).test(source);
}

const outerGlob = /\buse\s+((?:super::)+)\*/g;
/** The modules whose names a file takes over with `use super::*;`. */
function* enclosingModules(path, source, listed) {
  for (const [, steps] of source.matchAll(outerGlob)) {
    let folder = moduleFolder(path).slice(0, -1);
    for (let left = steps.length / 'super::'.length; left > 0; left--) folder = posix.dirname(folder);
    yield* [folder + '.rs', ...['mod', 'lib', 'main'].map(name => `${folder}/${name}.rs`)].filter(file => file !== path && listed.has(file));
  }
}

// T3 sends these in two reads, which take far less time than one search.
const mostBeside = 64;
const scriptUses = Effect.fn('TraceDecay.scriptUses')(function* (wanted, { listed, holding, search, stars, read, prepare, packageOf, keep }) {
  const outside = [];
  yield* prepare(wanted.map(row => row.path));
  for (const row of wanted) if (leavesFile(row, (yield* read(row.path)) ?? '')) outside.push(row);
  if (!outside.length) return { files: [], support: [] };
  const named = new Set(outside.map(row => row.name)), homes = new Set(outside.map(row => row.path));
  const mentions = yield* search([...named]), whole = new Set(), near = new Set();
  const to = destinations(packageOf), imports = new Map(), barrels = new Set(), asked = new Set();
  const others = new Set(), askedNames = new Set(named);
  const addNames = (path, names) => {
    for (const [name, other] of names) if (named.has(name)) {
      named.add(other);
      if (!askedNames.has(other)) others.add(other);
      // A default import can bind any local name, so also look for its module name. An index file goes by its folder's.
      if (other === 'default') for (const module of modulesOf(path)) others.add(posix.basename(module));
    }
  };
  for (const path of homes) {
    to.add(path);
    addNames(path, exportedBindings(path, (yield* read(path)) ?? '').local);
  }
  const follow = Effect.fnUntraced(function* (paths) {
    const candidates = [...new Set(paths)].filter(path => !imports.has(path) && !homes.has(path) && keep(path));
    yield* prepare(candidates);
    for (const path of candidates) {
      const source = (yield* read(path)) ?? '', rows = specifiers(path, source);
      // `import * as rows from` with `export { rows }`, or `export const all = { rows }`, forwards a module without
      // naming what is in it.
      for (const [, name, , text] of source.matchAll(namespace))
        if (new RegExp(`\\bexport\\b[^;]{0,200}?(?<![\\w$.])${RegExp.escape(name)}(?![\\w$]|\\s*\\.)`).test(source)) rows.push({ forwards: true, ...target(path, text) });
      imports.set(path, { rows, ...exportedBindings(path, source) });
    }
    // A newly reached module or name can make an export in an earlier file relevant.
    const reached = () => barrels.size + named.size;
    for (let known = -1; known !== reached();) {
      known = reached();
      for (const [path, { rows, local, forwards }] of imports) {
        let forwardsName = false;
        for (const row of forwards) if (to.leads(row) && row.names.some(([name]) => named.has(name))) {
          addNames(path, row.names);
          forwardsName = true;
        }
        const exportsLocal = local.some(([name]) => named.has(name));
        if (!barrels.has(path) && (forwardsName || rows.some(row => (row.forwards || exportsLocal) && to.leads(row)))) {
          barrels.add(path);
          to.add(path);
        }
      }
    }
  });
  // Every barrel gives a new name to look for. Most stand in the declaration's own package, where reading them shows a
  // whole chain at once. Looking for the names of one after another would take a search each.
  const packages = new Set([...homes].map(path => nearest(path, 'package.json', listed)));
  yield* follow([...stars, ...mentions].filter(path => keep(path) && packages.has(nearest(path, 'package.json', listed))).slice(0, mostBeside));
  const progress = () => mentions.size + asked.size + barrels.size + others.size;
  for (let size = -1; size !== progress();) {
    size = progress();
    // Many files can hold a common name. Read those that also hold the name of a module that leads here.
    const tails = to.tails().filter(tail => !asked.has(tail.join()));
    for (const tail of tails) asked.add(tail.join());
    const words = tails.map(([, word]) => word).filter(Boolean), modules = tails.map(([name]) => wholeModule + name);
    const newNames = [...others].filter(name => !askedNames.has(name));
    const held = yield* holding([...newNames, ...words, ...modules]);
    for (const name of newNames) {
      askedNames.add(name);
      for (const path of held.get(name)) mentions.add(path);
    }
    for (const word of words) for (const path of held.get(word)) near.add(path);
    // The index marks a file that can forward a whole module by the names of its modules.
    for (const name of modules) for (const path of held.get(name)) whole.add(path);
    yield* follow([...mentions, ...stars, ...whole].filter(path => near.has(path) || to.beside(path)));
  }
  const files = [], direct = [];
  for (const [path, { rows }] of imports) {
    if (!mentions.has(path)) continue;
    const lead = Math.max(0, ...rows.map(to.leads));
    if (lead) files.push(path);
    if (lead > 1) direct.push(path);
  }
  return { files, direct, support: [...barrels] };
});

const crateOf = (path, listed) => nearest(path, 'Cargo.toml', listed)?.slice(0, -'Cargo.toml'.length);
/** The folder whose files can see a private item of this module. */
const moduleFolder = path => /(?:^|\/)(?:mod|lib|main)\.rs$/.test(path) ? posix.dirname(path) + '/' : path.slice(0, -3) + '/';

const rustUses = Effect.fn('TraceDecay.rustUses')(function* (wanted, { listed, holding, search, read, prepare, crateName, keep }) {
  const targets = wanted.map(row => {
    const crate = crateOf(row.path, listed);
    // The engine binds `Owner::method`. A call through a value has no type to follow.
    const owner = row.kind === 'method' ? /([A-Za-z_]\w*)(?:<[^:]*>)?>?::[^:]+$/.exec(row.qualifiedName)?.[1] : undefined;
    return { ...row, crate, crateIdent: crateName(crate), owner, folder: row.visibility === 'private' ? moduleFolder(row.path) : undefined };
  });
  const held = yield* holding(targets.flatMap(row => [row.name, row.owner, row.crateIdent]).filter(Boolean));
  const mentions = new Set(targets.flatMap(row => [...held.get(row.name)]));
  const files = [], support = new Set(), known = new Set(wanted.map(row => row.path));
  for (const path of mentions) {
    if (known.has(path) || !keep(path)) continue;
    const crate = crateOf(path, listed);
    const has = word => held.get(word).has(path);
    if (targets.some(row => has(row.name) && (!row.owner || has(row.owner)) &&
        (row.folder ? path.startsWith(row.folder) : row.crate === crate || (row.crateIdent && has(row.crateIdent))))) files.push(path);
  }
  // A nested module can use the names of the modules around it.
  const nested = [...files];
  for (let offset = 0; offset < nested.length;) {
    const group = nested.slice(offset, offset + 32);
    yield* prepare(group);
    for (const path of group) {
      for (const outer of enclosingModules(path, (yield* read(path)) ?? '', listed)) {
        if (known.has(outer) || support.has(outer)) continue;
        support.add(outer);
        nested.push(outer);
      }
    }
    // Newly discovered parents join the next read window.
    offset += group.length;
  }
  // A path is resolved one module at a time, from the crate root to the item.
  for (const { path, crate } of targets) {
    for (const dir of foldersAbove(path)) {
      if (!dir.startsWith((crate ?? '') + 'src/')) break;
      for (const file of [dir + 'mod.rs', dir.slice(0, -1) + '.rs']) if (listed.has(file) && !known.has(file)) support.add(file);
    }
  }
  return { files, support: [...support] };
});

const packageNames = Effect.fn('TraceDecay.packageNames')(function* (wanted, { listed, read, prepare }) {
  const names = new Map();
  const paths = [...new Set(wanted.flatMap(row => manifestsFor(row.path, listed)))]
    .filter(path => /(?:package\.json|Cargo\.toml)$/.test(path));
  yield* prepare(paths);
  for (const path of paths) {
    const text = (yield* read(path)) ?? '', name = /^\s*"?name"?\s*[:=]\s*"([^"]+)"/m;
    // Code names a crate by its library, which can have a name of its own.
    names.set(path, (name.exec(/^\[lib\]\s*$([^[]*)/m.exec(text)?.[1] ?? '') ?? name.exec(text))?.[1]);
  }
  return names;
});
const crateNames = names => crate =>
  crate === undefined ? undefined : (names.get(crate + 'Cargo.toml') ?? posix.basename(crate)).replaceAll('-', '_');

/** Each name with the files of one language that hold it. */
function lookup(words, test) {
  const holding = names => {
    const unique = [...new Set(names)];
    return Effect.map(words.find(unique), rows => new Map(rows.map((found, i) => [unique[i], new Set(found.keys().filter(test))])));
  };
  return { holding, search: names => Effect.map(holding(names), rows => new Set(rows.values().flatMap(found => found))) };
}

// `pub use a::name as other;` and `from a import name as other`.
const renames = { rust: name => new RegExp(`\\buse\\b[^;]*\\b${name}\\s+as\\s+(\\w+)`, 'g'), '.py': name => new RegExp(`\\bimport\\s*(?:\\([^)]*|[^\\n(]*)\\b${name}\\s+as\\s+(\\w+)`, 'g') };
/** The same declarations under the names that Rust and Python files give them. */
const renamed = Effect.fn('TraceDecay.renamedUses')(function* (wanted, { words, read, prepare, keep }) {
  const found = [], seen = new Set(wanted.map(({ path, name }) => `${path}\0${name}`));
  for (const row of wanted) {
    const family = familyOf(row.path), pattern = renames[family.name];
    if (!pattern) continue;
    const { search } = lookup(words, family.test), pending = [row.name], sources = new Map();
    for (const name of pending) {
      const holders = [...yield* search([name])].filter(keep), unread = holders.filter(path => !sources.has(path));
      if (sources.size + unread.length > 400) continue;
      yield* prepare(unread);
      for (const path of unread) sources.set(path, (yield* read(path)) ?? '');
      const alias = pattern(RegExp.escape(name));
      for (const path of holders) for (const [, other] of sources.get(path).matchAll(alias)) {
        const key = `${row.path}\0${other}`;
        if (other === '_' || seen.has(key)) continue;
        seen.add(key);
        found.push({ ...row, name: other });
        if (family.name === '.py') pending.push(other);
      }
    }
  }
  return found;
});

/**
 * The files that can use one of `wanted`, and the ones that lead to it.
 * `read` returns a file's text, `keep` refuses files the caller will not read.
 */
export const usesOf = Effect.fn('TraceDecay.usesOf')(function* (wanted, { listed, words, read, prepare = () => Effect.void, keep }) {
  const names = yield* packageNames(wanted, { listed, read, prepare });
  const packageOf = path => names.get(nearest(path, 'package.json', listed)), modules = destinations(packageOf);
  for (const { path } of wanted) if (familyOf(path).name === 'script') modules.add(path);
  // Later lookups of these ask T3 nothing. Each of its searches takes seconds on a large checkout. When the first names
  // take none, the barrels beside the declaration add theirs to the next one.
  const first = [starExport, ...wanted.map(row => row.name)];
  const [stars] = yield* words.find(words.known(first) ? first :
    [...first, ...modules.tails().flatMap(([name, word]) => [word, wholeModule + name]).filter(Boolean)]);
  wanted = [...wanted, ...yield* renamed(wanted, { words, read, prepare, keep })];
  const files = new Set(), direct = new Set(), support = new Set();
  for (const [name, rows] of Map.groupBy(wanted, row => familyOf(row.path).name)) {
    const family = familyOf(rows[0].path);
    const { holding, search } = lookup(words, family.test);
    const context = { listed, holding, search, stars: [...stars.keys()].filter(family.test), read, prepare, keep, packageOf,
      crateName: crateNames(names) };
    const found = name === 'script' ? yield* scriptUses(rows, context) : name === 'rust' ? yield* rustUses(rows, context) :
      { files: [...yield* search(rows.map(row => row.name))].filter(keep), support: [] };
    for (const path of found.support) support.add(path);
    for (const path of found.direct ?? found.files) direct.add(path);
    for (const path of found.files) files.add(path);
  }
  return { files: [...files].filter(path => !support.has(path)), direct, support: [...support] };
});
