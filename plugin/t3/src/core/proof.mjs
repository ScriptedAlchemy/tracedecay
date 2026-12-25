// An answer about uses is complete only when it is proven. A relation shows one
// use. Nothing shows that there is no other, except to look at every place in
// the checkout that holds one of the names, and to explain each of them.
import { lstat, readFile } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { join, posix } from 'node:path';
import * as Effect from 'effect/Effect';
import { git } from './git.mjs';
import { familyOf, foldersAbove, unplacedUses } from './nameUses.mjs';

// Code that the engine does not read, by the language whose names it can use.
// Prose, data and styles call nothing.
const templates = 'astro mdx html htm xhtml ejs hbs handlebars mustache pug njk liquid coffee';
const otherCode = {
  script: templates,
  // A Rust name leaves its language only through an attribute, which is reported on its own.
  rust: '',
  default: templates + ' erb haml slim twig jinja jinja2 j2 tmpl gohtml cshtml razor jsp ipynb pyi pyx pxd rake gemspec gradle groovy kts ' +
    'lua ex exs erl hrl clj cljs cljc dart zig elm ml mli fs fsx vb pl pm r jl nim cr m mm asm s metal proto el lisp scm hs bzl bazel ps1 bash zsh fish bat cmd mk cmake awk sql',
};
const codeOf = family => new Set((otherCode[family] ?? otherCode.default).split(' ').filter(Boolean).map(name => '.' + name));
const largestSearched = 64 * 1024 * 1024;

const scheme = /^(?:node|bun|deno|cloudflare|npm|jsr|https?):/;
/** Whether an import leads out of the checkout: to the runtime, or to a package that a manifest above the file gets from elsewhere. */
const foreignTo = ({ listed, read, workspacePackages }) => {
  const outside = new Map();
  const dependencies = Effect.fn(function* (path) {
    const manifest = foldersAbove(path).map(dir => dir + 'package.json').filter(file => listed.has(file)).toArray();
    const names = new Set();
    for (const file of manifest) {
      if (!outside.has(file)) {
        const found = [];
        try {
          const rows = JSON.parse((yield* read(file)) ?? '{}');
          for (const key of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'])
            for (const [name, version] of Object.entries(rows[key] ?? {})) if (!/^(?:workspace|link|file|portal):/.test(version)) found.push(name);
        } catch {}
        outside.set(file, found);
      }
      for (const name of outside.get(file)) names.add(name);
    }
    return names;
  });
  return Effect.fn(function* (path, specifier) {
    if (path.endsWith('.rs')) return /^(?:std|core|alloc)(?:::|$)/.test(specifier);
    if (scheme.test(specifier) || builtinModules.includes(specifier)) return true;
    const name = specifier.split('/', specifier.startsWith('@') ? 2 : 1).join('/');
    return !(yield* workspacePackages()).has(name) && (yield* dependencies(path)).has(name);
  });
};

const list = rows => rows.slice(0, 5).join(', ') + (rows.length > 5 ? `, … and ${rows.length - 5} more` : '');
const files = count => `${count} ${count === 1 ? 'file' : 'files'}`;

/**
 * What keeps an answer from being complete, or nothing. `followed` are the
 * declarations whose users the answer shows, `sample` the files that it read,
 * and `account` is what the engine says about every place of a name in them.
 */
export const openEnds = Effect.fn('TraceDecay.openEnds')(function* ({ root, followed, chosen, sample, account, uses }) {
  const names = [...new Set(followed.map(row => row.name).filter(name => /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(name)))];
  const gaps = [];
  const sampled = new Set(sample.map(file => file.path));
  const { listed, words, keep, read } = uses;
  const foreign = foreignTo(uses);

  const { truncated, unread, sites, open, renamed, dispatched, attributes, unnamed } = yield* account;
  const elsewhere = new Set();
  for (const site of sites) if (site.specifier !== undefined && (yield* foreign(site.path, site.specifier))) elsewhere.add(site);
  const left = open - elsewhere.size, shown = sites.filter(site => !elsewhere.has(site)).map(site => `${site.name} at ${site.path}:${site.line}`);
  const places = shown.slice(0, 5).join(', ') + (left > 5 ? `, … and ${left - 5} more` : '');
  if (truncated) gaps.push('More declarations were reached than one walk follows.');
  if (left) gaps.push(`${left} ${left === 1 ? 'place uses' : 'places use'} one of these names in a way that was not followed, such as a value that is passed on: ${places}.`);
  if (renamed.length) gaps.push(`Other files can use these under another name or as a default export: ${list(renamed)}.`);
  if (dispatched.length) gaps.push(`A trait, a base class, a framework or a value of unknown type can call these without a visible relation: ${list(dispatched)}.`);
  if (attributes.length) gaps.push(`An attribute can hand these declarations to code that is not visible: ${list(attributes)}.`);
  if (unnamed) gaps.push(`${unnamed} reached ${unnamed === 1 ? 'piece of code has' : 'pieces of code have'} no name, so what uses ${unnamed === 1 ? 'it' : 'them'} was not followed.`);

  // The files that hold a name and that the walk did not read.
  const others = yield* unplacedUses(followed, { ...uses, foreign, sampled });
  const unknown = [...new Set([...unread, ...others, ...chosen.filter(path => !sampled.has(path))])];
  if (unknown.length) gaps.push(`${files(unknown.length)} may use one of these names in a way that could not be ruled out: ${list(unknown)}.`);

  const held = new Set();
  const holds = (path, wanted) => Effect.promise(async () => {
    const stat = await lstat(join(root, path)).catch(() => undefined);
    // A deleted file, a link and the folder of a submodule hold no text here.
    if (!stat?.isFile()) return false;
    if (stat.size > largestSearched) return true;
    return readFile(join(root, path), 'utf8').then(text => (posix.extname(path) || text.startsWith('#!')) && wanted.test(text), () => true);
  });
  for (const [family, rows] of Map.groupBy(followed.filter(row => names.includes(row.name)), row => familyOf(row.path))) {
    const wanted = new RegExp(`(?<![\\p{L}\\p{N}_$])(?:${[...new Set(rows.map(row => RegExp.escape(row.name)))].join('|')})(?![\\p{L}\\p{N}_$])`, 'u');
    const extensions = codeOf(family.name);
    // Scripts often have no extension. Their first line says what they are.
    const unsearched = [...words.leftOut.filter(family.test), ...uses.others.filter(path => extensions.has(posix.extname(path).toLowerCase()) ||
      (family.name !== 'rust' && !posix.extname(path) && !posix.basename(path).startsWith('.')))].filter(path => !sampled.has(path));
    yield* Effect.forEach(unsearched, path => Effect.map(holds(path, wanted), found => found && held.add(path)), { concurrency: 16, discard: true });
  }
  if (held.size) gaps.push(`${files(held.size)} that cannot be analyzed ${held.size === 1 ? 'holds' : 'hold'} one of these names: ${list([...held])}.`);

  // A sparse checkout lists files that are not on the disk.
  const absent = (yield* git(root, ['ls-files', '-t', '-z'])).split('\0').filter(row => row.startsWith('S ') && keep(row.slice(2)));
  if (absent.length) gaps.push(`${files(absent.length)} of this sparse checkout ${absent.length === 1 ? 'is' : 'are'} not on the disk and could not be searched.`);
  return gaps;
});
