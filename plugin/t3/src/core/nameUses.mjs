// The word index knows every file of the checkout that holds a name. A file that
// holds it can only use the declaration when an import, a crate or a module leads
// to it. These checks choose files. The engine still resolves every use before it
// becomes an edge.
import { posix } from 'node:path';
import * as Effect from 'effect/Effect';

const script = /\.(?:d\.)?[cm]?[jt]sx?$/;
const scriptFamily = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/;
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
function specifiers(path, source) {
  const dir = posix.dirname(path);
  return Array.from(source.matchAll(specifier), ([, keyword, , text]) => ({
    forwards: keyword.startsWith('export'), text,
    file: /^\.\.?(?:\/|$)/.test(text) ? posix.join(dir, text).replace(script, '').replace(/\/$/, '') : undefined,
  }));
}

const listExports = source => Array.from(source.matchAll(/\bexport\s*\{([^}]*)\}(?!\s*from)/g), ([, list]) => list);

/** Whether an import can lead to one of a growing set of files. */
function destinations(packageOf) {
  const files = new Set(), names = new Set(), packages = new Set();
  return {
    add(path) {
      const file = path.replace(scriptFamily, '').replace(/\.d$/, '');
      for (const target of posix.basename(file) === 'index' ? [file, posix.dirname(file)] : [file]) {
        files.add(target);
        names.add(posix.basename(target));
      }
      const name = packageOf(path);
      if (name) packages.add(name);
    },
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

/** Files left out although they call a method of this name on some value, whose type is not known here. */
const untypedCalls = Effect.fn('TraceDecay.untypedCalls')(function* (wanted, mentions, chosen, { read, keep }) {
  const methods = new Set(wanted.filter(row => row.kind === 'method').map(row => RegExp.escape(row.name)));
  if (!methods.size) return 0;
  const call = new RegExp(`\\.\\s*(?:${[...methods].join('|')})\\b`);
  let files = 0;
  for (const path of mentions) if (!chosen.has(path) && keep(path) && call.test((yield* read(path)) ?? '')) files++;
  return files;
});

const scriptUses = Effect.fn('TraceDecay.scriptUses')(function* (wanted, { search, stars, read, packageOf, keep }) {
  const outside = [];
  for (const row of wanted) if (leavesFile(row, (yield* read(row.path)) ?? '')) outside.push(row);
  if (!outside.length) return { files: [], support: [], untyped: 0 };
  const mentions = search(outside.map(row => row.name));
  // An export under another name is used by that name. A default export can be
  // used by any, so look for the name of its file.
  const others = new Set(), named = new Set(outside.map(row => row.name));
  const homes = new Map(outside.map(row => [row.path, row.name]));
  for (const path of mentions) {
    const source = keep(path) || homes.has(path) ? yield* read(path) : undefined;
    if (!source?.includes('export')) continue;
    const file = posix.basename(path).replace(scriptFamily, '');
    for (const [, list] of source.matchAll(/\bexport\s*(?:type\s*)?\{([^}]*)\}/g))
      for (const [, name, other] of list.matchAll(/([\w$]+)\s+as\s+([\w$]+)/g)) if (named.has(name)) others.add(other === 'default' ? file : other);
    const [, main] = /\bexport\s+default\s+(?:async\s+)?(?:function\*?\s+|class\s+)?([\w$]+)/.exec(source) ?? [];
    if (homes.has(path) && named.has(main)) others.add(file);
  }
  if (others.size) for (const path of search([...others])) mentions.add(path);
  const imports = new Map();
  for (const path of new Set([...mentions, ...stars])) {
    if (!keep(path)) continue;
    const source = yield* read(path);
    if (!source) continue;
    const rows = specifiers(path, source);
    // `import { name } from` and a later `export { name }` forward it too.
    if (mentions.has(path) && listExports(source).some(list => outside.some(row => new RegExp(`\\b${RegExp.escape(row.name)}\\b`).test(list))))
      for (const row of rows) row.forwards = true;
    imports.set(path, rows);
  }
  const to = destinations(packageOf);
  const targets = new Set(outside.map(row => row.path));
  for (const path of targets) to.add(path);
  const barrels = new Set();
  for (let size = -1; size !== barrels.size;) {
    size = barrels.size;
    for (const [path, rows] of imports) {
      if (barrels.has(path) || targets.has(path) || !rows.some(row => row.forwards && to.leads(row))) continue;
      barrels.add(path);
      to.add(path);
    }
  }
  const files = [], direct = [];
  for (const [path, rows] of imports) {
    if (!mentions.has(path) || targets.has(path)) continue;
    const lead = Math.max(0, ...rows.map(to.leads));
    if (lead) files.push(path);
    if (lead > 1) direct.push(path);
  }
  return { files, direct, support: [...barrels], untyped: yield* untypedCalls(outside, mentions, new Set([...files, ...targets]), { read, keep }) };
});

const crateOf = (path, listed) => nearest(path, 'Cargo.toml', listed)?.slice(0, -'Cargo.toml'.length);
/** The folder whose files can see a private item of this module. */
const moduleFolder = path => /(?:^|\/)(?:mod|lib|main)\.rs$/.test(path) ? posix.dirname(path) + '/' : path.slice(0, -3) + '/';

const rustUses = Effect.fn('TraceDecay.rustUses')(function* (wanted, { listed, holding, search, read, crateName, keep }) {
  const mentions = search(wanted.map(row => row.name));
  const targets = wanted.map(row => {
    const crate = crateOf(row.path, listed);
    // The engine binds `Owner::method`. A call through a value has no type to follow.
    const owner = row.kind === 'method' ? /([A-Za-z_]\w*)(?:<[^:]*>)?>?::[^:]+$/.exec(row.qualifiedName)?.[1] : undefined;
    return { ...row, crate, crateIdent: crateName(crate), owner, folder: row.visibility === 'private' ? moduleFolder(row.path) : undefined };
  });
  const held = holding(targets.flatMap(row => [row.name, row.owner, row.crateIdent]).filter(Boolean));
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
  for (const path of nested) {
    for (const outer of enclosingModules(path, (yield* read(path)) ?? '', listed)) {
      if (known.has(outer) || support.has(outer)) continue;
      support.add(outer);
      nested.push(outer);
    }
  }
  // A path is resolved one module at a time, from the crate root to the item.
  for (const { path, crate } of targets) {
    for (const dir of foldersAbove(path)) {
      if (!dir.startsWith((crate ?? '') + 'src/')) break;
      for (const file of [dir + 'mod.rs', dir.slice(0, -1) + '.rs']) if (listed.has(file) && !known.has(file)) support.add(file);
    }
  }
  return { files, support: [...support], untyped: yield* untypedCalls(wanted, mentions, new Set([...files, ...known]), { read, keep }) };
});

const packageNames = Effect.fn('TraceDecay.packageNames')(function* (wanted, { listed, read }) {
  const names = new Map();
  for (const path of wanted.flatMap(row => manifestsFor(row.path, listed))) {
    if (names.has(path) || !/(?:package\.json|Cargo\.toml)$/.test(path)) continue;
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
    return new Map(words.holders(unique).map((found, i) => [unique[i], new Set(found.keys().filter(test))]));
  };
  return { holding, search: names => new Set(holding(names).values().flatMap(found => found)) };
}

// Every import with the names it brings in: `import a, { b } from`, `export * from`, `import('…')`, `require('…')`.
const statements = /\b(?:import|export)\b([^;'"`]*?)\bfrom\s*(['"])([^'"\n]+)\2|\b(?:import|require)\s*\(\s*(['"`]?)([^'"`\n)]*)/g;

/** Files that hold a name and import from a module whose place is unknown, so that name can be the declaration. */
const unplacedImports = Effect.fn('TraceDecay.unplacedImports')(function* (wanted, { listed, words, read, keep, foreign, sampled, workspacePackages }) {
  const names = [...new Set(wanted.map(row => row.name))], open = [];
  const word = new RegExp(`(?<![\\w$])(?:${names.map(RegExp.escape).join('|')})(?![\\w$])`);
  // An alias such as `~/lib/a` or `src/lib/a` keeps the end of the path.
  let ends;
  const listedAs = specifier => {
    ends ??= Map.groupBy([...listed].filter(path => scriptFamily.test(path)).map(path => path.replace(scriptFamily, '').replace(/\.d$/, '').replace(/(?:^|\/)index$/, '')),
      path => posix.basename(path));
    const tail = specifier.replace(/[?#].*$/, '').replace(script, '').replace(/\/(?:index)?$/, '');
    return [tail, tail.slice(tail.indexOf('/') + 1)].some(end => ends.get(posix.basename(end))?.some(path => path === end || path.endsWith('/' + end)));
  };
  const placed = Effect.fn(function* (path, specifier) {
    if (!specifier || specifier.includes('${')) return false;
    if (/^\.\.?(?:\/|$)/.test(specifier)) {
      const file = posix.join(posix.dirname(path), specifier.replace(/[?#].*$/, ''));
      return listed.has(file) || listedAs('./' + file);
    }
    return (yield* workspacePackages()).has(specifier.split('/', specifier.startsWith('@') ? 2 : 1).join('/')) ||
      (yield* foreign(path, specifier)) || (specifier.includes('/') && listedAs(specifier));
  });
  // A file without imports or exports is no module. Every other file sees what it declares.
  let shared = false;
  for (const row of wanted) shared ||= !/\b(?:import|export|require|module)\b/.test((yield* read(row.path)) ?? '');
  for (const path of lookup(words, scriptFamily.test.bind(scriptFamily)).search(names)) {
    if (sampled.has(path) || !keep(path)) continue;
    const source = yield* read(path);
    if (source === undefined || shared) { open.push(path); continue; }
    for (const [, clause, , from, quote, loaded] of source.matchAll(statements)) {
      if (clause !== undefined && !word.test(clause) && !clause.includes('*')) continue;
      // What a variable names is only known at run time.
      if ((from || quote) && (yield* placed(path, from ?? loaded))) continue;
      open.push(path);
      break;
    }
  }
  return open;
});

/** Rust files that hold a name and can reach the declaration through another crate or another name of its type. */
const unplacedCrates = Effect.fn('TraceDecay.unplacedCrates')(function* (wanted, { listed, words, read, keep, sampled }) {
  const { holding } = lookup(words, path => path.endsWith('.rs') && keep(path));
  const crateName = crateNames(yield* packageNames(wanted, { listed, read }));
  const known = new Map(), open = new Set();
  /** Whether some file that holds `name` matches the pattern. */
  const somewhere = Effect.fn(function* (key, paths, pattern) {
    if (!known.has(key)) {
      let found = false;
      for (const path of paths) if (found ||= pattern.test((yield* read(path)) ?? '')) break;
      known.set(key, found);
    }
    return known.get(key);
  });
  for (const row of wanted) {
    const folder = row.visibility === 'private' ? moduleFolder(row.path) : undefined, crate = crateOf(row.path, listed), ident = crateName(crate);
    const owner = row.kind === 'method' ? /([A-Za-z_]\w*)(?:<[^:]*>)?>?::[^:]+$/.exec(row.qualifiedName)?.[1] : undefined;
    const held = holding([row.name, ...(owner ? [owner] : []), ...(ident ? [ident] : [])]);
    for (const path of held.get(row.name)) {
      if (sampled.has(path) || open.has(path) || (folder && !path.startsWith(folder))) continue;
      const near = crateOf(path, listed) === crate;
      if (!near && !(ident && held.get(ident).has(path))) {
        const outside = held.get(ident) ? [...held.get(ident)].filter(file => crateOf(file, listed) !== crate) : [];
        const passedOn = yield* somewhere('crate ' + ident, outside, new RegExp(`\\bpub\\s*(?:\\([^)]*\\)\\s*)?use\\s+(?:::)?${ident}\\b|\\bextern\\s+crate\\s+${ident}\\b`));
        const renamed = yield* somewhere('manifest ' + ident, [...listed].filter(file => posix.basename(file) === 'Cargo.toml'),
          new RegExp(`\\bpackage\\s*=\\s*"${ident?.replaceAll('_', '[-_]')}"`));
        if (passedOn || renamed) open.add(path);
        continue;
      }
      // Here the file lacks the type that the method belongs to.
      if (!owner || held.get(owner).has(path) ||
        (yield* somewhere('type ' + owner, held.get(owner), new RegExp(`\\btype\\s+\\w+[^=;]*=[^;]*\\b${owner}\\b|\\b${owner}\\s+as\\s+\\w`)))) open.add(path);
    }
  }
  return [...open];
});

/** The files that hold one of `wanted`, are not in the sample, and cannot be ruled out. */
export const unplacedUses = Effect.fn('TraceDecay.unplacedUses')(function* (wanted, context) {
  const open = new Set();
  for (const [name, rows] of Map.groupBy(wanted.filter(row => /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(row.name)), row => familyOf(row.path).name)) {
    const found = name === 'script' ? yield* unplacedImports(rows, context) : name === 'rust' ? yield* unplacedCrates(rows, context) :
      // C headers, Kotlin and Java, and the like use each other's names.
      lookup(context.words, path => !families.some(family => family.test(path)) && context.keep(path) && !context.sampled.has(path)).search(rows.map(row => row.name));
    for (const path of found) open.add(path);
  }
  return [...open];
});

/**
 * The files that can use one of `wanted`, and the ones that lead to it.
 * `read` returns a file's text, `keep` refuses files the caller will not read.
 */
export const usesOf = Effect.fn('TraceDecay.usesOf')(function* (wanted, { listed, words, read, keep }) {
  const names = yield* packageNames(wanted, { listed, read });
  const files = new Set(), direct = new Set(), support = new Set();
  let untyped = 0;
  for (const [name, rows] of Map.groupBy(wanted, row => familyOf(row.path).name)) {
    const family = familyOf(rows[0].path);
    const { holding, search } = lookup(words, family.test);
    const context = { listed, holding, search, stars: [...words.starExports()].filter(family.test), read, keep,
      packageOf: path => names.get(nearest(path, 'package.json', listed)),
      crateName: crateNames(names) };
    const found = name === 'script' ? yield* scriptUses(rows, context) : name === 'rust' ? yield* rustUses(rows, context) :
      { files: [...search(rows.map(row => row.name))].filter(keep), support: [], untyped: 0 };
    untyped += found.untyped;
    for (const path of found.support) support.add(path);
    for (const path of found.direct ?? found.files) direct.add(path);
    for (const path of found.files) files.add(path);
  }
  return { files: [...files].filter(path => !support.has(path)), direct, support: [...support], untyped };
});
