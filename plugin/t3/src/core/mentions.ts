// A relation shows one use of a declaration. It says nothing about uses that the
// engine cannot see, as in a template, a script or a setting. So the reader also
// looks at every place where the name stands, in any text file, and lists those
// that no relation explains. The engine explains places, see `account_evidence.blood`. That
// does not prove that there is no other use: code can be loaded without its name.
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import * as Effect from 'effect/Effect';
import { git } from './git.ts';
import { loadersOf, type RunNative, type UsesEngine } from './nameUses.ts';
import { source, type Declaration, type openUses } from './workerSources.ts';
import type { HostedEngineCodeResult, ProjectCodeQuery } from './projectCode.ts';
import type { ReaderEngine } from './readerEngine.ts';

type MentionAccount = Awaited<ReturnType<ReaderEngine['account']>>;
type MentionEngine = UsesEngine & Pick<ReaderEngine, 'marks'>;
type Selected = Pick<typeof HostedEngineCodeResult.Type.nodes[number], 'path' | 'name' | 'startLine' | 'isExported'>;

type MentionQuery<E> = {
  readonly root: string;
  readonly operation: typeof ProjectCodeQuery.Type.operation;
  readonly selected: readonly Selected[];
  readonly used: boolean;
  readonly followed: readonly Pick<Declaration, 'name'>[];
  readonly sample: readonly Pick<Declaration, 'path'>[];
  readonly uses: Effect.Success<ReturnType<typeof openUses>>;
  readonly explain: (others: readonly string[]) => Effect.Effect<MentionAccount, E>;
  readonly native: RunNative<MentionEngine>;
  readonly budget: number;
};

const mostHolders = 400, placesShown = 10;
/** Files whose bytes can spell a name only by chance. */
const media = /\.(?:png|jpe?g|gif|webp|avif|heic|ico|icns|bmp|tiff?|psd|woff2?|ttf|otf|eot|mp[34]|m4[av]|mov|webm|ogg|wav|flac|pdf|zip|gz|tgz|bz2|xz|zst|7z|glb)$/i;
export const shortPath = (path: string) => path.length > 128 ? '…' + path.slice(-127) : path;
const list = (rows: readonly string[]) => rows.slice(0, 5).map(shortPath).join(', ') + (rows.length > 5 ? `, … and ${rows.length - 5} more` : '');

/** What belongs to the folder of the checkout and was not searched. */
const notSearched = Effect.fn('TraceDecay.notSearched')(function* (root: string, { nested, links, unreadable, skipped, searched }: {
  readonly nested: readonly string[];
  readonly links: readonly string[];
  readonly unreadable: readonly string[];
  readonly skipped: number;
  readonly searched: boolean;
}) {
  const tagged = (yield* git(root, ['ls-files', '-t', '-z'])).split('\0');
  const folders = yield* Effect.filter(links, path => Effect.promise(() => lstat(join(root, path)).then(stat => stat.isDirectory(), () => false)), { concurrency: 16 });
  const rows = ['all files that Git ignores'], add = (label: string, paths: readonly string[]) => { if (paths.length) rows.push(`${label}: ${list(paths)}`); };
  if (searched) rows.unshift('binary files and UTF-16 text', 'folders that T3 excludes');
  else if (skipped) rows.unshift(`${skipped} images, fonts, archives and the like`);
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
export const openMentions = Effect.fn('TraceDecay.openMentions')(function* <E>(
  { root, operation, selected, used, followed, sample, uses, explain, native, budget }: MentionQuery<E>,
) {
  const { nested, tier } = uses, words = yield* uses.everyWord(budget);
  if (words.stuck) return [`Other mentions were not looked for in ${words.pending} files, because T3 limits how many files one question can read.`];
  if (words.pending) return [`There was no time to look for other mentions in ${words.pending} files. Ask again to continue.`];

  // The index knows words. The parts of a name around a `$` are words of their own.
  const names = [...new Set(followed.map(row => row.name))].filter(name => /^[A-Za-z_$][\w$]*$/.test(name) && /\w/.test(name));
  const word = (name: string) => name.split('$').reduce((a, b) => b.length > a.length ? b : a);
  const holding = new Set((yield* words.find(names.map(word))).flatMap(found => [...found.keys()]));
  const sampled = new Set(sample.map(file => file.path));
  const unknown = [...words.leftOut, ...words.data], opaque = unknown.filter(path => !media.test(path)), skipped = unknown.length - opaque.length;
  const kind = (path: string) => tier(path) * 4 + (source(path) ? 0 : /\.(?:mdx?|txt|rst|adoc)$/i.test(path) ? 2 : 1);
  const others = [...holding, ...opaque].filter(path => !sampled.has(path)).sort((a, b) => kind(a) - kind(b) || (a < b ? -1 : 1));
  const { truncated, places, morePlaces, unreadable } = yield* explain(others.slice(0, mostHolders));
  if (truncated) return ['More declarations were reached than one walk follows.'];

  const several = names.length > 1, subject = selected.length === 1 ? `\`${selected[0]!.name.slice(0, 64)}\`` : 'these declarations';
  const left = Math.max(0, others.length - mostHolders), open = places.length + morePlaces, reasons = [];
  // A few of each file, so that one file does not hide the others.
  const perFile = Map.groupBy(places, place => place.path).values().flatMap(rows => rows.slice(0, 3));
  // The one-based column tells a place apart from a resolved use on the same line.
  const shown = [...new Set(perFile.map(({ path, line, column, name, form }) =>
    `${shortPath(path)}${line ? `:${line}:${column + 1}` : ''}${several ? ' ' + name.slice(0, 64) : ''} (${form})`))].slice(0, placesShown);
  if (open) reasons.push(`${open} ${open === 1 ? 'place holds' : 'places hold'} ${several ? 'one of the followed names' : 'the name'} and ${open === 1 ? 'was' : 'were'} not resolved: ` +
    shown.join(', ') + (open > shown.length ? `, … and ${open - shown.length} more` : ''));
  if (left) reasons.push(`${left} more files can hold the name and were not looked at`);
  for (const row of selected.slice(0, 5)) {
    const marks = yield* native(engine => engine.marks(row.path, row.name, row.startLine));
    if (marks.length) reasons.push(`\`${row.name.slice(0, 64)}\` has ${marks.slice(0, 3).join(', ').slice(0, 120)}, so a framework or other code can call it without naming it`);
  }
  const loaders = [...new Set((yield* Effect.forEach(selected.filter(row => row.isExported).slice(0, 5), row => loadersOf(row, words, { ...uses, native }))).flat())];
  if (loaders.length) reasons.push(`these files load the whole module and can use it without naming it: ${list(loaders)}`);
  if (!used && selected.some(row => row.isExported)) reasons.push('it is public or exported, so code outside this repository or a framework can use it');
  if (!used || !reasons.length) reasons.push('code can be loaded and called without its name');
  const [what, missing] = operation === 'tests' ? ['test', 'untested'] as const : ['use', 'unused'] as const;
  return [(used ? `There can be more uses of ${subject} than shown: ` : operation === 'path' ? `No route to ${subject} was found. That does not show that there is none: ` :
    `No ${what} of ${subject} was found. That does not show that it is ${missing}: `) + reasons.join('; ') + '.',
  yield* notSearched(root, { nested, links: words.links, unreadable, skipped, searched: 'searched' in words && words.searched === true })].map(note => note.slice(0, 2000));
});
