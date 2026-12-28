// A relation shows one use of a declaration. It says nothing about uses that the
// engine cannot see, as in a template, a script or a setting. So the reader also
// looks at every place where the name stands, in any text file, and lists those
// that no relation explains. The engine explains places, see `accounts.rs`. That
// does not prove that there is no other use: code can be loaded without its name.
import { lstat } from 'node:fs/promises';
import { join, posix } from 'node:path';
import * as Effect from 'effect/Effect';
import { git } from './git.mjs';
import { source } from './workerSources.mjs';

const mostHolders = 400, placesShown = 10;
/** Files whose bytes can spell a name only by chance. */
const media = /\.(?:png|jpe?g|gif|webp|avif|heic|ico|icns|bmp|tiff?|psd|woff2?|ttf|otf|eot|mp[34]|m4[av]|mov|webm|ogg|wav|flac|pdf|zip|gz|tgz|bz2|xz|zst|7z|glb)$/i;
const short = path => path.length > 128 ? '…' + path.slice(-127) : path;
const list = rows => rows.slice(0, 5).map(short).join(', ') + (rows.length > 5 ? `, … and ${rows.length - 5} more` : '');

/** What belongs to the folder of the checkout and was not searched. */
const notSearched = Effect.fn('TraceDecay.notSearched')(function* (root, { nested, links, unreadable, skipped, searched }) {
  const tagged = (yield* git(root, ['ls-files', '-t', '-z'])).split('\0');
  const folders = yield* Effect.filter(links, path => Effect.promise(() => lstat(join(root, path)).then(stat => stat.isDirectory(), () => false)), { concurrency: 16 });
  const rows = ['all files that Git ignores'], add = (label, paths) => { if (paths.length) rows.push(`${label}: ${list(paths)}`); };
  if (searched) rows.unshift('binary files and UTF-16 text', 'folders that T3 excludes');
  else if (skipped) rows.unshift(`${skipped} images, fonts, archives and the like`);
  add('submodules and other repositories', [...nested, ...folders]);
  add('files that this sparse checkout leaves out', tagged.filter(row => row.startsWith('S ')).map(row => row.slice(2)));
  add('files that could not be read', unreadable);
  return `Not searched: ${rows.join('; ')}.`;
});

// Decorators and attributes that a framework can act on. The rest of these are Rust's own and call nothing.
const mark = /^(?:@[\w.]+|#!?\[\s*[\w:]+|\[\s*[A-Z]\w*|\/\/(?:go:|export )\w*)/, inert = /^#!?\[\s*(?:allow|cfg|cold|deny|deprecated|doc|expect|inline|must_use|track_caller|warn)\b/;
/** The marks right above a declaration, or in front of its name. */
function marksOn({ startLine, name }, text) {
  const lines = text.split('\n').map(line => line.trim()), found = [];
  let at = startLine - 1;
  for (; at < lines.length && !lines[at].includes(name); at++) found.push(lines[at]);
  found.push(lines[at] ?? '');
  // Arguments of a mark can take several lines. Another declaration or an empty line ends them.
  for (at = startLine - 2; at >= 0 && at > startLine - 30 && lines[at] && !/^(?:def|class|function|export|pub|fn|func|return|import|from)\b|[;{}]$/.test(lines[at]); at--) found.push(lines[at]);
  return [...new Set(found.filter(line => !inert.test(line)).map(line => mark.exec(line)?.[0]).filter(Boolean).map(text => /^#?!?\[/.test(text) ? text + ']' : text))];
}

/** Files that load the module of a declaration as a whole and never name it. */
const loadersOf = Effect.fn('TraceDecay.loadersOf')(function* ({ path, name }, { read, prepare, listed, tier }, words) {
  const stem = file => file.replace(/\.[^./]+$/, '').replace(/\/(?:index|__init__|mod)$/, ''), home = stem(path), module = posix.basename(home), tail = RegExp.escape(module);
  const loads = new RegExp(`(?:\\*\\s*as\\s+[\\w$]+\\s+from|\\b(?:import|require|import_module|__import__)\\s*\\()\\s*(?:/\\*[^]*?\\*/\\s*)*(['"\`])((?:[^'"\`\\n]*[/.])?${tail}(?:/index)?(?:\\.\\w+)?)\\1`, 'g');
  const python = new RegExp(`^\\s*(?:import\\s[^\\n]*\\b${tail}\\b|from\\s+[\\w.]+\\s+import\\s*(?:\\([^)]*|[^\\n(]*)\\b${tail}\\b)`, 'm');
  const [holders, named] = yield* words.find([module.split(/[^\w]+/).reduce((a, b) => b.length > a.length ? b : a), name]);
  // T3 only says that a file can hold the name.
  const spelled = new RegExp(`(?<![\\w$])${RegExp.escape(name)}(?![\\w$])`);
  const candidates = [...holders.keys()].filter(file => file !== path && (words.searched || !named.has(file)) && tier(file) < 2)
    .sort((a, b) => named.has(a) - named.has(b)).slice(0, mostHolders);
  yield* prepare(candidates);
  const found = [];
  for (const file of candidates) {
    const text = (yield* read(file)) ?? '';
    if (named.has(file) && spelled.test(text)) continue;
    const leads = specifier => !/^\.\.?\//.test(specifier) || stem(posix.join(posix.dirname(file), specifier)) === home || !listed.has(file);
    if (path.endsWith('.py') ? python.test(text) : text.matchAll(loads).some(([, , specifier]) => leads(specifier))) found.push(file);
  }
  return found;
});

/**
 * Notes about every place that names one of the `followed` declarations. `sample`
 * are the files that the answer read, and `explain` asks the engine about the
 * places in them and in others.
 */
export const openMentions = Effect.fn('TraceDecay.openMentions')(function* ({ root, operation, selected, used, followed, sample, uses, explain, budget }) {
  const { listed, nested, tier } = uses, words = yield* uses.everyWord(budget);
  if (words.tooMany) return [`Other mentions were not looked for in ${words.pending} files, because T3 limits how many files one question can read.`];
  if (words.pending) return [`There was no time to look for other mentions in ${words.pending} files. Ask again to continue.`];

  // The index knows words. The parts of a name around a `$` are words of their own.
  const names = [...new Set(followed.map(row => row.name))].filter(name => /^[A-Za-z_$][\w$]*$/.test(name) && /\w/.test(name));
  const word = name => name.split('$').reduce((a, b) => b.length > a.length ? b : a);
  const holding = new Set((yield* words.find(names.map(word))).flatMap(found => [...found.keys()]));
  const sampled = new Set(sample.map(file => file.path));
  const unknown = [...words.leftOut, ...words.data], opaque = unknown.filter(path => !media.test(path)), skipped = unknown.length - opaque.length;
  const kind = path => tier(path) * 4 + (source(path) ? 0 : /\.(?:mdx?|txt|rst|adoc)$/i.test(path) ? 2 : 1);
  const others = [...holding, ...opaque].filter(path => !sampled.has(path)).sort((a, b) => kind(a) - kind(b) || (a < b ? -1 : 1));
  const { truncated, places, morePlaces, unreadable } = yield* explain(others.slice(0, mostHolders));
  if (truncated) return ['More declarations were reached than one walk follows.'];

  const several = names.length > 1, subject = selected.length === 1 ? `\`${selected[0].name.slice(0, 64)}\`` : 'these declarations';
  const left = Math.max(0, others.length - mostHolders), open = places.length + morePlaces, reasons = [];
  // A few of each file, so that one file does not hide the others.
  const perFile = Map.groupBy(places, place => place.path).values().flatMap(rows => rows.slice(0, 3));
  const shown = [...new Set(perFile.map(({ path, line, name, form }) => `${short(path)}${line ? ':' + line : ''}${several ? ' ' + name.slice(0, 64) : ''} (${form})`))].slice(0, placesShown);
  if (open) reasons.push(`${open} ${open === 1 ? 'place holds' : 'places hold'} ${several ? 'one of the followed names' : 'the name'} and ${open === 1 ? 'was' : 'were'} not resolved: ` +
    shown.join(', ') + (open > shown.length ? `, … and ${open - shown.length} more` : ''));
  if (left) reasons.push(`${left} more files can hold the name and were not looked at`);
  for (const row of selected.slice(0, 5)) {
    const text = (yield* uses.read(row.path)) ?? '', marks = marksOn(row, text);
    if (marks.length) reasons.push(`\`${row.name.slice(0, 64)}\` has ${marks.slice(0, 3).join(', ').slice(0, 120)}, so a framework or other code can call it without naming it`);
  }
  const loaders = [...new Set((yield* Effect.forEach(selected.filter(row => row.visibility === 'public').slice(0, 5), row => loadersOf(row, uses, words))).flat())];
  if (loaders.length) reasons.push(`these files load the whole module and can use it without naming it: ${list(loaders)}`);
  if (!used && selected.some(row => row.visibility === 'public')) reasons.push('it is public or exported, so code outside this repository or a framework can use it');
  if (!used || !reasons.length) reasons.push('code can be loaded and called without its name');
  const what = operation === 'tests' ? ['test', 'untested'] : ['use', 'unused'];
  return [(used ? `There can be more uses of ${subject} than shown: ` : operation === 'path' ? `No route to ${subject} was found. That does not show that there is none: ` :
    `No ${what[0]} of ${subject} was found. That does not show that it is ${what[1]}: `) + reasons.join('; ') + '.',
  yield* notSearched(root, { nested, links: words.links, unreadable, skipped, searched: words.searched })].map(note => note.slice(0, 2000));
});
