// An answer about uses is complete only when it is proven. A relation shows one
// use. Nothing shows that there is no other, except to look at every place in
// the checkout where one of the names stands, in any file and in any form, and to
// explain each of them. Whatever is not explained is named, so the caller can
// decide. The engine explains places, see `accounts.rs`. Here is the rest: which
// files hold a name, what cannot be searched, and what needs no name at all.
import { lstat, realpath } from 'node:fs/promises';
import { join, posix, relative } from 'node:path';
import * as Effect from 'effect/Effect';
import { git } from './git.mjs';
import { leadsTo, nearest, usesOf } from './nameUses.mjs';
import { source, stampsOf, testPath } from './workerSources.mjs';

const mostHolders = 400, placesShown = 10;
/** Files whose bytes can spell a name only by chance. */
const media = /\.(?:png|jpe?g|gif|webp|avif|heic|ico|icns|bmp|tiff?|psd|woff2?|ttf|otf|eot|mp[34]|m4[av]|mov|webm|ogg|wav|flac|pdf|zip|gz|tgz|bz2|xz|zst|7z|glb)$/i;
/** Ignored folders that hold what a tool installed or built. */
const known = /(?:^|\/)(?:node_modules|bower_components|target|dist|build|out|output|coverage|htmlcov|\.?venv|env|__pycache__|\.[\w.-]+|bazel-[\w.-]+|[\w.-]+\.egg-info|logs?|te?mp|cache|DerivedData|Pods)\/$/;
/** Python and JavaScript that lists or runs what a module holds. */
const reflects = { script: /\beval\s*\(|\bnew\s+Function\b/, '.py': /\b(?:globals|locals|vars|eval|exec|dir)\s*\(|__dict__|\bsys\.modules\b|\binspect\./ };

export const changedMeanwhile = 'Files that hold one of these names changed during the search. Ask again.';
const files = count => `${count} ${count === 1 ? 'file' : 'files'}`;
const short = path => path.length > 128 ? '…' + path.slice(-127) : path;
const list = (rows, most = 5) => rows.slice(0, most).map(short).join(', ') + (rows.length > most ? `, … and ${rows.length - most} more` : '');
const isScript = path => /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/.test(path);
const kebab = name => name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();

/** Whether nobody outside the checkout can depend on the package that holds a file. */
const sealed = Effect.fn(function* (path, { listed, read }) {
  if (path.endsWith('.rs')) {
    const manifest = nearest(path, 'Cargo.toml', listed), text = manifest && (yield* read(manifest));
    return Boolean(text) && (/^\s*publish\s*=\s*(?:false|\[\s*\])/m.test(text) ||
      !(/^\s*\[lib\]/m.test(text) || listed.has(manifest.replace('Cargo.toml', 'src/lib.rs'))));
  }
  if (isScript(path)) {
    const manifest = nearest(path, 'package.json', listed);
    if (!manifest) return false;
    try {
      const { private: own, name, version } = JSON.parse(yield* read(manifest));
      return own === true || !name || !version;
    } catch { return false; }
  }
  return path.endsWith('.py') && !['pyproject.toml', 'setup.py', 'setup.cfg'].some(name => nearest(path, name, listed));
});

/** Code that belongs to the checkout's folder and that Git does not list, or that is not there. */
const unlisted = Effect.fn('TraceDecay.unlistedCode')(function* (root, { listed, nested, links }) {
  const gaps = [], places = [...nested];
  const [tagged, ignored] = yield* Effect.all([['-t', '-z'], ['--others', '--ignored', '--exclude-standard', '--directory', '-z']].map(options =>
    Effect.map(git(root, ['ls-files', ...options]), text => text.split('\0'))), { concurrency: 2 });
  yield* Effect.forEach(links, path => Effect.promise(async () => {
    const stat = await lstat(join(root, path)).catch(() => undefined);
    if (!stat) return;
    // What a link leads to is searched under its own name.
    const target = stat.isSymbolicLink() && await realpath(join(root, path)).then(to => relative(root, to), () => undefined);
    if (stat.isSymbolicLink() && (target === undefined || listed.has(target) || listed.values().some(path => path.startsWith(target + '/')))) return;
    places.push(path);
  }), { concurrency: 16, discard: true });
  if (places.length) gaps.push(`Submodules, other repositories and links that lead out of this one were not searched: ${list(places)}.`);
  const absent = tagged.filter(row => row.startsWith('S '));
  if (absent.length) gaps.push(`${files(absent.length)} of this sparse checkout ${absent.length === 1 ? 'is' : 'are'} not on the disk and could not be searched.`);
  const hidden = ignored.filter(path => path && (path.endsWith('/') ? !known.test(path) : source(path)));
  if (hidden.length) gaps.push(`Git ignores ${hidden.length === 1 ? 'this place, which' : 'these places, which'} can hold code, so ${hidden.length === 1 ? 'it was' : 'they were'} not searched: ${list(hidden)}.`);
  return gaps;
});

/** Modules that are passed on as a whole. Whoever gets one can use what is in it without a name. */
const handedOn = Effect.fn('TraceDecay.modulesHandedOn')(function* (homes, barrels, { words, listed, read, tier }) {
  const found = new Set(), manifest = path => nearest(path, isScript(path) ? 'package.json' : 'pyproject.toml', listed);
  const scripts = homes.filter(isScript), others = homes.filter(path => path.endsWith('.py'));
  for (const path of [...scripts, ...others]) {
    const [, pattern] = Object.entries(reflects).find(([end]) => path.endsWith(end)) ?? [, reflects.script];
    if (pattern.test((yield* read(path)) ?? '')) found.add(path);
  }
  // A copy of another project does not know this one.
  const holders = names => new Set(words.holders(names.map(name => 'whole module ' + name)).flatMap(found => [...found.keys()].filter(path => tier(path) < 2)));
  for (const path of holders(['*']))
    if ([...scripts, ...others].some(home => isScript(home) === isScript(path) && manifest(home) === manifest(path))) found.add(path);
  const leads = yield* leadsTo([...scripts, ...barrels.filter(isScript)], { listed, read });
  const python = others.map(path => posix.basename(path) === '__init__.py' ? posix.basename(posix.dirname(path)) : posix.basename(path, '.py'));
  for (const path of holders(python)) if (path.endsWith('.py')) found.add(path);
  for (const path of holders([...leads.names])) {
    const text = isScript(path) ? yield* read(path) : '';
    if (text === undefined || leads.from(path, text)) found.add(path);
  }
  return [...found];
});

/**
 * What keeps an answer from being complete, or nothing. `followed` are the
 * declarations whose users the answer shows, `sample` the files that it read,
 * and `explain` asks the engine about every place of a name in them and in others.
 */
export const openEnds = Effect.fn('TraceDecay.openEnds')(function* ({ root, followed, walk, sample, uses, explain, still, budget }) {
  const { listed, nested, read, tier, once, memo } = uses, gaps = [];
  const every = yield* uses.everyWord(budget), asked = new Set();
  const words = { ...every, holders: names => { for (const name of names) asked.add(name); return every.holders(names); } };
  if (words.pending) return [`There was no time to search ${files(words.pending)} for other uses. Ask again to continue.`];

  // The index knows words. The parts of a name around a `$` are words of their own.
  const names = [...new Set(followed.map(row => row.name))].filter(name => /^[A-Za-z_$][\w$]*$/.test(name) && name.length < 256 && /\w/.test(name));
  const word = name => name.split('$').reduce((a, b) => b.length > a.length ? b : a);
  const holding = new Set(words.holders(names.map(word)).flatMap(found => [...found.keys()]));
  const sampled = new Set(sample.map(file => file.path));
  const opaque = [...words.leftOut, ...words.data].filter(path => !media.test(path));
  const kind = path => tier(path) * 4 + (source(path) ? 0 : /\.(?:mdx?|txt|rst|adoc)$/i.test(path) ? 2 : 1);
  const others = [...holding, ...opaque].filter(path => !sampled.has(path)).sort((a, b) => kind(a) - kind(b) || (a < b ? -1 : 1));
  const looked = others.slice(0, mostHolders), stamps = yield* stampsOf(root, looked);
  const account = yield* explain(looked);
  // A file that cannot be read here can hold anything.
  const matches = Effect.fn(function* (path, test) {
    const text = yield* read(path);
    return text === undefined || test(text);
  });

  if (account.truncated) gaps.push('More declarations were reached than one walk follows.');
  const { places, declarations } = account;
  const open = places.length + account.morePlaces;
  if (places.length) {
    // A few of each file, so that one file does not hide the others.
    const perFile = Map.groupBy(places, place => place.path).values().flatMap(rows => rows.slice(0, 3));
    const shown = [...new Set(perFile.map(({ path, line, name, form }) => `${short(path)}${line ? ':' + line : ''}${names.length > 1 ? ' ' + name.slice(0, 64) : ''} (${form})`))].slice(0, placesShown);
    gaps.push(`${open} ${open === 1 ? 'place names' : 'places name'} ${names.length > 1 ? 'one of these declarations' : 'this declaration'} or something else of that name, ` +
      `and no relation explains ${open === 1 ? 'it' : 'them'}: ${shown.join(', ')}${open > shown.length ? `, … and ${open - shown.length} more` : ''}.`);
  }
  if (others.length > mostHolders) gaps.push(`${files(others.length - mostHolders)} more ${others.length - mostHolders === 1 ? 'holds' : 'hold'} one of these names and ${others.length - mostHolders === 1 ? 'was' : 'were'} not looked at.`);
  if (account.unreadable.length) gaps.push(`${files(account.unreadable.length)} could not be read: ${list(account.unreadable)}.`);
  const unnamed = account.unnamed + new Set(followed.map(row => row.name).filter(name => !names.includes(name) && /^[\w$]+$/.test(name))).size;
  if (unnamed) gaps.push(`${unnamed} reached ${unnamed === 1 ? 'piece of code has' : 'pieces of code have'} no name that can be searched for, so what uses ${unnamed === 1 ? 'it' : 'them'} was not followed.`);

  // A runner calls a test, and nothing in this answer comes from there.
  const test = ({ hop, path, name }) => hop > 0 && testPath(path) && /^(?:test|Test|Benchmark|Example|Fuzz)/.test(name);
  const marks = row => row.marks.filter(mark => !(row.hop > 0 && /(?:^|[.:])(?:test|rstest)$|^@?pytest\.mark\./.test(mark)));
  const marked = declarations.filter(row => marks(row).length).map(row => `${row.name.slice(0, 64)} (${marks(row).join(' ').slice(0, 60)})`);
  if (marked.length) gaps.push(`A decorator, an attribute or an annotation can hand these to code that calls them without a visible relation: ${list(marked)}.`);
  const members = declarations.filter(row => row.member && !test(row)).map(row => row.name);
  if (members.length) gaps.push(`A value of unknown type, a base class or a framework can lead to these members: ${list(members)}.`);
  const entries = [];
  for (const row of declarations) {
    if (!row.exported || row.member || test(row)) continue;
    // Frameworks load Python and JavaScript by the place of a file. Nothing but `main` starts in Rust without a mark.
    const used = row.path.endsWith('.rs') ? row.name !== 'main' : row.users.some(path => !testPath(path));
    if (!used || (row.hop === 0 && !(yield* once('sealed ' + row.path, () => sealed(row.path, uses))))) entries.push(row.name);
  }
  if (entries.length) gaps.push(`Code outside this checkout, a framework or the system can call these, because they are exported or are entry points: ${list(entries)}.`);

  // A name can be put together, as in `handle_{event}`.
  const parts = names.flatMap(name => [...name.matchAll(/[^_]_(?=[^_])/g)].flatMap(({ index }) => [name.slice(0, index + 2), name.slice(index + 1)]));
  const joints = [...new Set(parts)].map(part => [part, new RegExp(part.endsWith('_') ? `(?<!\\w)${part}(?:["'\`{$%<#]|\\s*##|\\s+\\$)` : `(?:["'\`}>\\])s]|##\\s*|\\$\\w+\\s+)${part}(?!\\w)`)]);
  const built = new Set();
  for (const [at, found] of words.holders(joints.map(([part]) => part)).entries())
    for (const path of found.keys()) if (yield* matches(path, text => joints[at][1].test(text))) built.add(path);
  // Markup can write `PriceTag` as `price-tag`.
  for (const tag of names.filter(name => /^[A-Z][a-z0-9]+[A-Z]/.test(name)).map(kebab)) {
    const found = words.holders(tag.split('-')).map(found => new Set(found.keys()));
    for (const path of found.reduce((a, b) => a.intersection(b)))
      if (/\.(?:vue|html?|cshtml|razor|php|twig|erb|astro|svelte)$/i.test(path) && (yield* matches(path, text => text.includes('<' + tag)))) built.add(path);
  }
  if (built.size) gaps.push(`${files(built.size)} can put one of these names together: ${list([...built])}.`);

  const homes = [...new Set(followed.map(row => row.path))];
  const barrels = walk ? walk.rounds.flatMap(round => memo.get(round)?.support ?? []) :
    (yield* usesOf(followed, uses)).support;
  const whole = yield* handedOn(homes, barrels, { ...uses, words });
  if (whole.length) gaps.push(`These files pass on or list whole modules, so what they use has no name there: ${list(whole)}.`);
  gaps.push(...yield* unlisted(root, { listed, nested, links: words.links }));
  if (!gaps.length && !(yield* still(asked, new Map(looked.map((path, i) => [path, stamps[i]]))))) gaps.push(changedMeanwhile);
  return gaps.map(gap => gap.slice(0, 2000));
});
