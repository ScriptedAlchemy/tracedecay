// A relation shows one use of a declaration. It says nothing about uses that the
// engine cannot see, as in a template, a script or a setting. So the reader also
// looks at every place where the name stands, in any text file, and lists those
// that no relation explains. The engine explains places, see `accounts.rs`. That
// does not prove that there is no other use: code can be loaded without its name.
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import * as Effect from 'effect/Effect';
import { git } from './git.mjs';
import { source } from './workerSources.mjs';

const mostHolders = 400, placesShown = 10;
/** Files whose bytes can spell a name only by chance. */
const media = /\.(?:png|jpe?g|gif|webp|avif|heic|ico|icns|bmp|tiff?|psd|woff2?|ttf|otf|eot|mp[34]|m4[av]|mov|webm|ogg|wav|flac|pdf|zip|gz|tgz|bz2|xz|zst|7z|glb)$/i;
const short = path => path.length > 128 ? '…' + path.slice(-127) : path;
const list = rows => rows.slice(0, 5).map(short).join(', ') + (rows.length > 5 ? `, … and ${rows.length - 5} more` : '');

/** What belongs to the folder of the checkout and was not searched. */
const notSearched = Effect.fn('TraceDecay.notSearched')(function* (root, { nested, links, unreadable, skipped }) {
  const tagged = (yield* git(root, ['ls-files', '-t', '-z'])).split('\0');
  const folders = yield* Effect.filter(links, path => Effect.promise(() => lstat(join(root, path)).then(stat => stat.isDirectory(), () => false)), { concurrency: 16 });
  const rows = ['files that Git ignores'], add = (label, paths) => { if (paths.length) rows.push(`${label}: ${list(paths)}`); };
  if (skipped) rows.push(`${skipped} images, fonts, archives and the like`);
  add('submodules and other repositories', [...nested, ...folders]);
  add('files that this sparse checkout leaves out', tagged.filter(row => row.startsWith('S ')).map(row => row.slice(2)));
  add('files that could not be read', unreadable);
  return `Not searched: ${rows.join('; ')}.`;
});

/**
 * Notes about every place that names one of the `followed` declarations. `sample`
 * are the files that the answer read, and `explain` asks the engine about the
 * places in them and in others.
 */
export const openMentions = Effect.fn('TraceDecay.openMentions')(function* ({ root, followed, sample, uses, explain, budget }) {
  const { listed, nested, tier } = uses, words = yield* uses.everyWord(budget);
  if (words.pending) return [`There was no time to look for other mentions in ${words.pending} files. Ask again to continue.`];

  // The index knows words. The parts of a name around a `$` are words of their own.
  const names = [...new Set(followed.map(row => row.name))].filter(name => /^[A-Za-z_$][\w$]*$/.test(name) && /\w/.test(name));
  if (!names.length) return [];
  const word = name => name.split('$').reduce((a, b) => b.length > a.length ? b : a);
  const holding = new Set(words.holders(names.map(word)).flatMap(found => [...found.keys()]));
  const sampled = new Set(sample.map(file => file.path));
  const unknown = [...words.leftOut, ...words.data], opaque = unknown.filter(path => !media.test(path)), skipped = unknown.length - opaque.length;
  const kind = path => tier(path) * 4 + (source(path) ? 0 : /\.(?:mdx?|txt|rst|adoc)$/i.test(path) ? 2 : 1);
  const others = [...holding, ...opaque].filter(path => !sampled.has(path)).sort((a, b) => kind(a) - kind(b) || (a < b ? -1 : 1));
  const { truncated, places, morePlaces, unreadable } = yield* explain(others.slice(0, mostHolders));
  if (truncated) return ['More declarations were reached than one walk follows.'];

  const several = names.length > 1, subject = several ? `${names.length} followed names` : `\`${names[0].slice(0, 64)}\``;
  const left = Math.max(0, others.length - mostHolders), open = places.length + morePlaces;
  // A few of each file, so that one file does not hide the others.
  const perFile = Map.groupBy(places, place => place.path).values().flatMap(rows => rows.slice(0, 3));
  const shown = [...new Set(perFile.map(({ path, line, name, form }) => `${short(path)}${line ? ':' + line : ''}${several ? ' ' + name.slice(0, 64) : ''} (${form})`))].slice(0, placesShown);
  return [(left ? `Looked at the mentions of ${subject} in all but ${left} of the files that hold them.` : `Looked at every mention of ${subject} in ${listed.size - skipped} searched files.`) +
    (open ? ` ${open} ${open === 1 ? 'mention is' : 'mentions are'} not explained: ${shown.join(', ')}${open > shown.length ? `, … and ${open - shown.length} more` : ''}.` :
      ' Each is a relation or an import that was resolved, or something else of that name.') +
    ' Code can also be loaded without naming it, so this does not prove that nothing else uses it.',
  yield* notSearched(root, { nested, links: words.links, unreadable, skipped })].map(note => note.slice(0, 2000));
});
