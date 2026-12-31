import { basename, dirname, extname, posix } from 'node:path';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { listNames } from './checkoutListing.mjs';
import { git } from './git.mjs';
import { manifestsFor, usesOf } from './nameUses.mjs';
import { codePath, maxSourceBytes, relativePath } from './path.ts';
import { checkSources, digest, readSource, readSources, sourceHost, sourceSizes } from './sourceReader.mjs';
import { canHold, findWords, nameParts, openWords, searchAhead, starExport, wholeIndex, wordParts } from './wordIndex.mjs';

export { digest, readSource, sourceStamps } from './sourceReader.mjs';
export const placeSuffix = path => (posix.extname(path).slice(1) || posix.basename(path)).toLowerCase();
export const sample = Object.freeze({
  context: { files: 64, bytes: 512 * 1024 },
  relevant: { files: 256, bytes: maxSourceBytes },
  // The files that use a declaration, over every hop of one walk.
  walk: { files: 400, bytes: 2.5 * maxSourceBytes },
  // A caller that shows what is missing gets the best answer found by then.
  scanMs: 9000,
  // Bound the checkout work separately from the graph and each native handoff.
  // One handoff must be large enough to keep every engine worker busy, but the
  // scan can only stop between two of them.
  declarations: { files: 32768, bytes: 128 * 1024 * 1024, batch: { few: 8, files: 512, bytes: 1024 * 1024 } },
  // The word index stops reading files a little after a walk stops growing, so a slow first question leaves less
  // to the next. T3 awaits the whole answer for 18 seconds.
  wordMs: 14_000,
  // A person waits for a search in T3. It answers from the files read by then, and the next one reads on.
  searchMs: 7000,
  opens: 512,
  concurrency: 4,
  discoveryFiles: 4096,
});
export const extensions = new Set('rs ts tsx js jsx cjs mjs cts mts py go java kt c cc cpp cxx h hh hpp hxx rb cs swift scala php sh vue svelte proto sql gw bas'.split(' '));
export const source = name => extensions.has(extname(name).slice(1).toLowerCase());
export const testPath = path => /(?:^|[/._-])(?:__tests__|tests?|specs?)(?:[/._-]|$)/i.test(path);

const copiedFolders = /^(?:.*\/)?(?:\.repos|third[_-]party|node_modules)\/(?:@[^/]+\/)?[^/]+\//;
const vendorFolder = /^((?:.*?\/)?)vendor(?:ed)?\/(?:@[^/]+\/)?[^/]+\//;
/**
 * The copy of another project that holds a file, up to the name of its package.
 * `src/vendor/` can be about vendors, so that name needs the place where a
 * package manager puts it: the checkout's root, or beside a manifest.
 */
function copiedPackage(name, listed) {
  const [copy] = copiedFolders.exec(name) ?? [];
  if (copy) return copy;
  const [folder, parent] = vendorFolder.exec(name) ?? [];
  return folder && (!parent || ['go.mod', 'Cargo.toml', 'composer.json', 'Gemfile'].some(file => listed.has(parent + file))) ? folder : undefined;
}
const generatedName = /(?:^|\/)_*generated_*\/|\.(?:gen|generated)\.[^/]+$/i;

/** Project files are tier 0, generated files 1 and vendored files 2. Budgets are spent in that order. */
const readTiers = Effect.fn('TraceDecay.readTiers')(function* (root, paths, home, listed, words) {
  const generated = words?.generated() ?? new Set(), vendored = new Set();
  // These only order the files, so a checkout that cannot answer is read by name alone.
  if (paths?.size >= sample.context.files) {
    yield* git(root, ['check-attr', '--stdin', '-z', 'linguist-generated', 'linguist-vendored'], { patterns: [[...paths, ''].join('\0')] }).pipe(
      Effect.map(output => {
        const fields = output.split('\0');
        for (let i = 0; i + 2 < fields.length; i += 3) {
          if (fields[i + 2] === 'set' || fields[i + 2] === 'true') (fields[i + 1] === 'linguist-vendored' ? vendored : generated).add(fields[i]);
        }
      }), Effect.ignore);
  }
  const roots = home.map(path => path && copiedPackage(path, listed)).filter(Boolean);
  return name => {
    const root = copiedPackage(name, listed);
    if (root ? !roots.includes(root) : vendored.has(name)) return 2;
    return Number(generated.has(name) || generatedName.test(name));
  };
});

/**
 * The words of all these files. An index without some of them would hide users,
 * so past `wordsBy` this is a timeout. The next question reads the rest.
 */
const completeWords = Effect.fn('TraceDecay.completeWords')(function* (api, root, paths, documents, wordsBy, uses) {
  const budget = wordsBy && Math.max(0, wordsBy - (yield* Clock.currentTimeMillis));
  const words = yield* uses ? findWords(api, root, paths, documents, budget, uses) : openWords(api, root, paths, documents, budget);
  return yield* wholeIndex(words);
});

const maxSearchTerms = 8;

/** Words that select files and declarations for a symbol search. A lone
 * character occurs in nearly every name, so it only counts on its own. */
export function searchTerms(text) {
  const words = [...new Map(text.trim().split(/\s+/).map(word => [word.toLowerCase(), word])).values()];
  const usable = words.filter(word => word.length > 1);
  const terms = usable.length ? usable.slice(0, maxSearchTerms) : [text.trim() || text];
  return { terms, ignored: usable.length ? words.length - terms.length : 0 };
}

// Scores a lowercase declaration name. With several words, a name that is
// exactly one of them ranks high only when its qualified name has the rest.
export function nameScorer(terms) {
  const words = terms.map(term => term.toLowerCase());
  if (words.length === 1) {
    const [text] = words;
    return (name, qualified) => ({ covered: 1, score: name === text ? 4 : name.startsWith(text) ? 3 :
      name.includes(text) ? 2 : qualified.includes(text) ? 1 : 0 });
  }
  const joined = words.join('');
  return (name, qualified) => {
    const compact = name.replace(/[\s_-]+/g, '');
    const named = words.filter(word => name.includes(word)).length;
    const covered = words.filter(word => name.includes(word) || qualified.includes(word)).length;
    const every = covered === words.length;
    const score = compact === joined ? 7 : every && words.includes(name) ? 6 : compact.startsWith(joined) ? 5 :
      named === words.length ? 4 : words.includes(name) ? 3 : named ? 2 : covered ? 1 : 0;
    return { score, covered };
  };
}

export const logicalPath = Schema.is(codePath);
export const impactPath = Schema.is(relativePath);
/**
 * Which files can declare what is asked for. For a search, `bound` is the best
 * score that a declaration in each file can reach, because every name in a
 * file is also one of its words. `declared` is the same for the words that seem
 * declared there. The index misses about one declaration in a hundred.
 */
function findFiles(words, { literals, search }, places) {
  if (!search) {
    const mentions = new Set(), declarations = new Set();
    const names = places ? [] : literals.filter(text => /^[\w$\u0080-\uffff]+$/.test(text));
    for (const found of words.holders(names)) for (const [path, evidence] of found) {
      mentions.add(path);
      if (evidence > 1) declarations.add(path);
    }
    for (const text of literals) {
      const parts = names.includes(text) ? [] : wordParts(text);
      if (parts.length) for (const path of words.every(parts)) mentions.add(path);
    }
    return { mentions, declarations };
  }
  const texts = literals.map(text => text.toLowerCase()), parts = texts.flatMap(wordParts);
  if (!parts.length) return { mentions: new Set(), declarations: new Set(), bound: new Map(), declared: new Map() };
  const ranked = words.rank(parts), keys = key => new Set(ranked.keys().filter(path => ranked.get(path)[key]));
  const best = key => new Map(Array.from(ranked, ([path, row]) => [path, row[key]]));
  // Text between other characters is no identifier, so only a file with all its parts can have it.
  const every = parts.length > 1 ? keys('every') : undefined, plain = texts.every(text => wordParts(text)[0] === text);
  return { bound: best('score'), declared: best('declared'), every, declarations: keys('declared'),
    mentions: plain ? new Set(ranked.keys()) : every ?? new Set(ranked.keys()) };
}

export const readHead = root => git(root, ['rev-parse', '--quiet', '--verify', 'HEAD']).pipe(
  Effect.map(value => value.trim()),
  Effect.catchIf(error => error.code === 1, () => Effect.succeed(undefined)),
);

export const stillSample = Effect.fn('TraceDecay.stillSample')(function* (root, head, files, hostedHead = false) {
  if (!hostedHead && head !== (yield* readHead(root))) return false;
  return yield* checkSources(root, files.filter(file => !file.editor));
});

export const verified = Effect.fn('TraceDecay.verifySample')(function* (root, snapshot, confirmSample) {
  const paths = snapshot.files.filter(file => !file.editor).map(file => file.path);
  if (paths.length) {
    const names = yield* git(root, ['--literal-pathspecs', 'ls-files', '--cached', '--others',
      '--exclude-standard', '-z', '--', ...paths]);
    const listed = new Set(names.split('\0'));
    if (paths.some(path => !listed.has(path))) return null;
  }
  const hosted = yield* sourceHost(root);
  const pending = snapshot.files.filter(file => !file.editor && (!hosted || !file.bytes));
  const reads = yield* readSources(root, pending, { raw: true });
  const files = [];
  for (const file of snapshot.files) {
    if (file.editor) {
      files.push({ ...file, source: Buffer.from(file.source) });
      continue;
    }
    const read = reads.get(file.path);
    const current = read ? read.success : file.bytes && { ...file, source: file.bytes };
    if (!current || current.sha !== file.sha) return null;
    files.push(current);
  }
  return (yield* confirmSample(snapshot.head, files)) ? { ...snapshot, files } : null;
});

// A name is a discovery hint only. The graph still has to extract the selected
// file and verify its current bytes before returning a declaration or an edge.
const discover = Effect.fn('TraceDecay.discoverDeclarations')(function* (
  root, paths, previous, editorDocuments, parse, unfinished, enough, phase, own,
) {
  const files = new Map();
  let ours, batch = [], window = [], size = 0, failed = 0, bytes = 0, limited = false, stopped = false;
  const flush = Effect.fn(function* (next) {
    for (const row of batch.length ? yield* parse(batch) : []) {
      const file = Object.assign(files.get(row.path), row);
      // A deadline discards this scan. The next one starts from what it parsed.
      if (!file.editor) unfinished?.set(row.path, file);
    }
    stopped = Boolean(enough?.(window, next));
    batch = [];
    window = [];
    size = 0;
  });
  const hosted = yield* sourceHost(root);
  const width = hosted ? 32 : sample.concurrency;
  for (let offset = 0; !limited && !stopped && offset < paths.length; offset += width) {
    // Discovery can reach files outside the graph sample. Check ownership before sending them to the parser.
    if (own && offset % sample.declarations.batch.files === 0)
      ours = new Set((yield* own(paths.slice(offset, offset + sample.declarations.batch.files).map(path => ({ path })))).map(file => file.path));
    const group = paths.slice(offset, offset + width).filter(path => !ours || ours.has(path));
    const reads = yield* readSources(root, group.filter(path => !editorDocuments?.get(path)).map(path => ({
      path, cached: previous?.get(path) ?? unfinished?.get(path),
    })));
    for (const path of group) {
      const document = editorDocuments?.get(path);
      const file = document ? { path, source: document.text, sha: document.digest, size: document.size, editor: true }
        : reads.get(path)?.success;
      if (!file) { failed++; continue; }
      if (files.size === sample.declarations.files || bytes + file.size > sample.declarations.bytes) {
        limited = true;
        break;
      }
      // Cached files count too, so a repeated scan stops at the same place.
      const { batch: limit } = sample.declarations;
      if (parse && (window.length >= limit.files || (size && size + file.size > limit.bytes * (window.length < limit.few ? 4 : 1)) ||
          (phase && window.length && phase(window.at(-1).path) !== phase(file.path)))) yield* flush(file.path);
      if (stopped) break;
      bytes += file.size;
      size += file.size;
      const { source, bytes: _bytes, ...hint } = file;
      const prior = previous?.get(file.path) ?? unfinished?.get(file.path);
      if (prior?.sha === file.sha) {
        const { names, language, partial } = prior;
        files.set(file.path, { ...hint, names, language, partial });
        if (!file.editor) unfinished?.set(file.path, files.get(file.path));
        window.push(files.get(file.path));
        continue;
      }
      files.set(file.path, hint);
      if (!parse) continue;
      window.push(hint);
      batch.push({ path: file.path, source });
    }
  }
  if (parse && !stopped) yield* flush();
  return { files, failed, limited, stopped, bytes };
});

function fingerprint(root, head, files) {
  return digest(JSON.stringify([root, head, files.map(file => [file.path, file.sha]).sort()]));
}

const missingSource = error => error?.code === 'ENOENT' || error?.code === 'ENOTDIR';

// If every candidate fits, parsing them for discovery would repeat the graph's work.
const exceeds = Effect.fn(function* (root, paths, limit, editorDocuments, known) {
  if (paths.length > limit.files) return true;
  const diskPaths = paths.filter(path => !editorDocuments?.get(path));
  const diskSizes = known ?? new Map(diskPaths.map((path, at) => [path, at]));
  const observed = known ? undefined : yield* sourceSizes(root, diskPaths);
  const sizes = paths.map(path => editorDocuments?.get(path)?.size ??
    (known ? diskSizes.get(path) : observed[diskSizes.get(path)]) ?? 0);
  return sizes.reduce((total, size) => total + (size <= maxSourceBytes ? size : 0), 0) > limit.bytes;
});

export const capture = Effect.fn('TraceDecay.sampleSources')(function* (
  root, path, { other, compare = false, allowMissing = compare, partial = false, terms, retained, visiblePaths, placeExtensions, editorDocuments,
    withParser, own, unfinished, api, wordsBy },
) {
  const asked = yield* Clock.currentTimeMillis;
  const include = placeExtensions ? name => name === path || placeExtensions.has(placeSuffix(name)) : source;
  // HEAD comes first, so a branch that changes during the listing shows up in the last check.
  const head = yield* readHead(root);
  const hosted = yield* sourceHost(root), freeText = terms?.search || placeExtensions;
  // T3 searches for whole names. Free text can be any part of one.
  const [{ cached, others, note, modules, links }] = yield* Effect.all([listNames(root, [path, other]),
    freeText || visiblePaths || !terms?.literals?.length ? Effect.void :
      // A walk from this name asks for these files next.
      searchAhead(root, [...terms.literals.flatMap(nameParts), ...(terms.walks ? [starExport] : [])], sample.wordMs)], { concurrency: 2 });
  const listed = new Set([...cached, ...others]);
  for (const [name, document] of editorDocuments ?? []) {
    if (document) listed.add(name);
    else listed.delete(name);
  }
  const paths = new Set([...listed].filter(name => (name === path ? impactPath(name) : logicalPath(name)) && include(name)));
  if (!allowMissing && ((path && !paths.has(path)) || (other && !paths.has(other)))) return null;
  const goQuery = path ? path.endsWith('.go') || other?.endsWith('.go') : paths.values().some(name => name.endsWith('.go'));
  if (!placeExtensions && goQuery) {
    for (const name of listed) if ((name === 'go.mod' || name.endsWith('/go.mod')) && logicalPath(name)) paths.add(name);
  }
  const manifests = new Set();
  for (const endpoint of placeExtensions ? [] : [path, other]) {
    const filename = endpoint?.endsWith('.rs') ? 'Cargo.toml' : endpoint?.endsWith('.go') ? 'go.mod' : null;
    if (!filename) continue;
    for (let dir = posix.dirname(endpoint); ; dir = posix.dirname(dir)) {
      const manifest = posix.join(dir, filename);
      if (listed.has(manifest) && logicalPath(manifest)) {
        paths.add(manifest);
        manifests.add(manifest);
        break;
      }
      if (dir === '.' || dir === '/') break;
    }
  }
  const scan = (candidates, enough, phase) => parse =>
    discover(root, candidates, retained?.declarations, editorDocuments, parse, parse && unfinished, enough, phase, own);
  // In a large checkout a walk only has to find where it starts. One sample of a small one is all it sees, so that
  // sample needs the manifests and the files that use the declaration under another name too.
  const only = terms?.only || (terms?.walks && paths.size > sample.context.files);
  let words, searched = false, waiting;
  if (terms?.literals?.length && !visiblePaths && paths.size > sample.context.files) {
    // A question that T3 cancels loses what it read. One that ends by itself keeps it.
    const by = wordsBy ?? (hosted && asked + sample.wordMs);
    const left = by => Effect.map(Clock.currentTimeMillis, now => by && Math.max(0, by - now));
    const holders = freeText ? paths : yield* canHold(root, terms.literals, paths, editorDocuments, yield* left(by),
      new Set(cached).difference(modules).difference(links));
    searched = holders !== paths;
    // T3 limits what one question reads. The project's own files come first, and the answer says how many
    // vendored ones are still to come.
    const home = path && copiedPackage(path, listed), vendored = name => ![undefined, home].includes(copiedPackage(name, listed));
    const { true: last = [], false: first = [] } = freeText && hosted ? Object.groupBy(holders, vendored) : { false: holders };
    if (terms.search && hosted) {
      const wanted = terms.literals.map(word => word.toLowerCase());
      const order = name => (wanted.some(word => name.toLowerCase().includes(word)) ? 0 : 2) + Number(testPath(name));
      // Groups with number keys come out in the order of those numbers.
      const own = Object.values(Object.groupBy(first, order)).flat();
      words = yield* openWords(api, root, own, editorDocuments, yield* left(Math.min(by, asked + sample.searchMs)));
      // Without a single file there is nothing to answer from.
      if (words.pending === own.length) yield* wholeIndex(words);
      if (words.pending) waiting = { own: own.length, count: words.pending, stuck: words.stuck };
    } else words = yield* completeWords(api, root, first, editorDocuments, by);
    if (last.length && !waiting) {
      words = yield* openWords(api, root, [...first, ...last], editorDocuments, yield* left(Math.min(by, asked + sample.scanMs)));
      waiting = { count: words.pending, stuck: words.stuck };
    }
  }
  const hints = words ? findFiles(words, terms, Boolean(placeExtensions)) : {};
  const tier = yield* readTiers(root, hints.mentions, [path, other], listed, words);
  const directory = path ? dirname(path).split('/') : [];
  const searchName = terms?.search && terms.identifiers[0]?.toLowerCase();
  const searchWords = terms?.search && terms.literals.length > 1 && terms.literals.map(word => word.toLowerCase());
  const language = path && extname(path);
  const rank = name => {
    if (name === path) return -3;
    if (name === other) return -2;
    if (manifests.has(name)) return -1;
    if (!path) {
      if (!(searchName || searchWords) || (hints.mentions && !hints.mentions.has(name))) return 0;
      if (searchWords) {
        const path = name.toLowerCase();
        return (hints.declarations?.has(name) ? 0 : 4) + (searchWords.every(word => path.includes(word)) ? 0 : 2) +
          Number(testPath(name));
      }
      const stem = basename(name).split('.', 1)[0].toLowerCase();
      return (stem === searchName ? 0 : 2) + Number(testPath(name));
    }
    const parts = dirname(name).split('/');
    let common = 0;
    while (common < directory.length && directory[common] === parts[common]) common++;
    const distance = directory.length + parts.length - 2 * common;
    return distance * 4 + (extname(name) === language ? 0 : 2) + (/(?:test|spec)/i.test(name) ? 0 : 1);
  };
  const byRank = (a, b) => a.rank - b.rank || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  let declarations = retained?.declarations;
  const scores = new Map();
  // A name that holds every word can only come from a file that does.
  const mentions = searchWords && hints.every || hints.mentions || paths;
  const best = terms?.search && nameScorer(terms.literals)(terms.literals.join('').toLowerCase(), '').score;
  const possible = withParser && terms?.identifiers?.length ? [...mentions].filter(name => paths.has(name)) : [];
  // Files that seem to declare a matching name come first, the best name before
  // others and project files before vendored ones. Then come some of the files
  // that only use one, unless those that can hold the best name are few.
  const bound = name => hints.bound?.get(name) ?? 0;
  const uses = new Set(possible.filter(name => !(hints.declared ? hints.declared.get(name) : hints.declarations?.has(name))));
  const doubtful = [...uses].filter(name => bound(name) >= best);
  if (doubtful.length <= sample.relevant.files) for (const name of doubtful) uses.delete(name);
  const reach = name => uses.has(name) ? 0 : hints.declared?.get(name) || bound(name);
  const phase = name => (uses.has(name) ? bound(name) - 10 : reach(name)) * 3 - tier(name);
  // Small files first: the scan ends as soon as it has enough matches.
  const sizes = words?.sizes();
  const ordered = possible.map(name => ({ name, phase: phase(name), rank: rank(name), size: sizes?.get(name) ?? 0 }))
    .sort((a, b) => b.phase - a.phase || a.rank - b.rank || a.size - b.size || byRank(a, b)).map(({ name }) => name);
  const mentioned = words ? ordered.slice(0, ordered.length - uses.size + sample.relevant.files) : ordered;
  let limited = false, needed, unread, timedOut = false;
  if (mentioned.length > 1 && (yield* exceeds(root, mentioned, hints.mentions ? sample.relevant : sample.context, editorDocuments, sizes))) {
    const score = terms.search && nameScorer(terms.literals);
    const matching = file => {
      const found = { rows: 0, score: 0 };
      for (const name of file.names ?? []) {
        if (!score) { if (terms.identifiers.includes(name)) found.score = 1; continue; }
        const lower = name.toLowerCase(), match = score(lower, lower);
        if (match.covered < terms.literals.length || !match.score) continue;
        if (match.score > found.score) Object.assign(found, { rows: 0, score: match.score });
        if (match.score === found.score) found.rows++;
      }
      return found;
    };
    const clock = yield* Clock.Clock;
    const matched = [];
    const rows = (rows = matched) => rows.reduce((total, file) => total + file.rows, 0);
    // Stop once no unread file seems to hold a row that the answer would show.
    const found = yield* withParser(scan(mentioned, score ? (window, next) => {
      for (const file of window) {
        const match = matching(file);
        if (match.score) matched.push({ path: file.path, tier: tier(file.path), rank: rank(file.path), size: file.size, ...match });
      }
      if (!next) return false;
      const [score, last] = [reach(next), tier(next)];
      unread = ordered.slice(ordered.indexOf(next)).some(name => !uses.has(name) && bound(name) >= best);
      if (rows(matched.filter(file => file.score > score || (file.score === score && file.tier <= last))) > terms.limit) return true;
      timedOut = partial && clock.currentTimeMillisUnsafe() - asked > sample.scanMs;
      return timedOut;
    } : undefined, score ? phase : undefined));
    if (!found.stopped) unread = false;
    limited = found.limited;
    unread ||= limited || found.failed > 0;
    let remaining = sample.declarations.bytes - found.bytes;
    for (const [path, file] of declarations ?? []) {
      if (found.files.size === sample.declarations.files) break;
      if (!paths.has(path) || found.files.has(path) || file.size > remaining) continue;
      found.files.set(path, file);
      remaining -= file.size;
    }
    declarations = found.files;
    if (score && rows() > terms.limit) {
      // Only the files that hold the rows it shows can change the answer. Of
      // equal matches, take small files before large ones, so more of them fit.
      needed = new Set();
      let held = 0;
      for (const file of matched.sort((a, b) => b.score - a.score || a.tier - b.tier || a.rank - b.rank || a.size - b.size)) {
        if (held > terms.limit) break;
        needed.add(file.path);
        held += file.rows;
      }
    }
    for (const path of mentioned) {
      const highest = declarations.has(path) && matching(declarations.get(path)).score;
      if (highest) scores.set(path, highest);
    }
  }
  let candidates = [...paths].map(name => ({
    name, tier: tier(name), priority: name === path || name === other || manifests.has(name) ? 0 : scores.has(name) ? 1 :
      (searchWords ? hints.every : hints.declarations)?.has(name) ? 2 : hints.mentions?.has(name) ? 3 : 4,
    score: scores.get(name) ?? 0, rank: rank(name),
  })).sort((a, b) => a.priority - b.priority || b.score - a.score || a.tier - b.tier || byRank(a, b));
  if (visiblePaths) {
    const groups = [...new Set(visiblePaths)].sort().map(path => candidates.filter(({ name }) =>
      name === path || name.startsWith(path + '/')));
    const ordered = [], seen = new Set();
    for (let offset = 0; groups.some(group => offset < group.length); offset++) {
      for (const group of groups) {
        const row = group[offset];
        if (row && !seen.has(row.name)) { seen.add(row.name); ordered.push(row); }
      }
    }
    candidates = ordered;
  }
  let files = [];
  let size = 0, failed = 0, opens = 0, matched = 0, relevantOmitted = 0;
  const omittedTiers = [0, 0, 0];
  // Once the sample has a file that seems to declare the name, files that do not hold it add nothing.
  let declared = false;
  const noteDeclaration = Effect.fn(function* (path) {
    if (declared || !only || !hints.declarations?.has(path)) return;
    // A file that belongs to another checkout is dropped below.
    declared = !own || (yield* own([{ path }])).length > 0;
  });
  const omit = (name, tier) => {
    relevantOmitted++;
    omittedTiers[tier]++;
    unread ||= scores.get(name) === best;
  };
  // T3 reopens each file and checks its version. Standalone freshness reads the bytes again.
  const cachedSource = name => (compare && !hosted) || (terms?.search && paths.size > sample.context.files) || retained?.outline
    ? undefined : retained?.sourceStamps?.get(name);
  let prefetched = new Map(), holding = -1;
  // Files that do not hold the name are only read when no other declares it.
  const filler = only ? candidates.findIndex(row => row.priority === 4) : -1;
  for (const [at, { name, priority, tier }] of candidates.entries()) {
    if (editorDocuments?.has(name)) { yield* noteDeclaration(name); continue; }
    const relevant = priority < 4;
    if ((declared || (placeExtensions && terms && hints.mentions)) && !relevant) break;
    const limit = !relevant ? sample.context : needed ? sample.walk : sample.relevant;
    if (relevant && priority) matched++;
    if (files.length >= limit.files || size >= limit.bytes || opens >= sample.opens || (needed && priority && !needed.has(name))) {
      if (!relevant) break;
      if (priority) omit(name, tier);
      continue;
    }
    opens++;
    const budget = visiblePaths || files.length ? limit.bytes - size : maxSourceBytes;
    let result;
    if (hosted) {
      if (at >= holding) {
        holding = at + Math.min(32, sample.opens - opens + 1, filler > at ? filler - at : Infinity);
        const next = candidates.slice(at, holding).filter(row => !editorDocuments?.has(row.name) &&
          (!needed || !row.priority || row.priority === 4 || needed.has(row.name)));
        prefetched = yield* readSources(root, next.map(({ name }) => ({ path: name, cached: cachedSource(name) })),
          { raw: !!placeExtensions });
      }
      result = prefetched.get(name);
    } else {
      const read = yield* readSources(root, [{ path: name, budget, cached: cachedSource(name) }], { raw: !!placeExtensions });
      result = read.get(name);
    }
    const missing = missingSource(result?.failure);
    if (result?._tag === 'Failure' && !missing) failed++;
    const file = result?.success;
    if (!file || file.size > budget) {
      if ((name === path || name === other) && !compare && !(allowMissing && missing)) return null;
      if (relevant && priority) omit(name, tier);
      continue;
    }
    size += file.size;
    files.push(file);
    yield* noteDeclaration(name);
  }
  // The resolver places an import of another package or an alias by these files. They come
  // after the sources, so they displace none. A search or a map would show their keys as declarations.
  if (!placeExtensions && !visiblePaths && !terms?.search && !only) {
    const sampled = [...files.map(file => file.path), ...[...editorDocuments?.keys() ?? []].filter(name => paths.has(name))];
    const found = [...new Set(sampled.flatMap(name => manifestsFor(name, listed)))].filter(name => !paths.has(name) && logicalPath(name));
    for (const name of found) paths.add(name);
    const wanted = found.filter(name => !editorDocuments?.has(name))
      .slice(0, Math.max(0, Math.min(sample.relevant.files - files.length, sample.opens - opens)));
    for (let at = 0; at < wanted.length && size < sample.relevant.bytes; at += 32) {
      const budget = sample.relevant.bytes - size;
      const batch = wanted.slice(at, at + 32);
      const reads = yield* readSources(root, batch.map(path => ({ path, budget, cached: cachedSource(path) })));
      // Reads finish in any order. Which files fit must not depend on it.
      for (const { _tag, success: file, failure } of batch.map(path => reads.get(path))) {
        if (_tag === 'Failure' && !missingSource(failure)) failed++;
        if (!file || size + file.size > sample.relevant.bytes) continue;
        size += file.size;
        files.push(file);
      }
    }
  }
  for (const [path, document] of editorDocuments ?? []) {
    if (document && paths.has(path) && (!declared || hints.mentions.has(path))) {
      files.push({ path, source: document.text, size: document.size, sha: document.digest, editor: true });
    }
  }
  // A graph asks only about its visible paths. Files elsewhere in the checkout were never wanted,
  // so only a visible file left unread makes that graph incomplete. Count before other checkouts' files drop out.
  const taken = new Set(files.map(file => file.path));
  const unreadVisible = visiblePaths ? candidates.filter(({ name }) => !taken.has(name)).length : undefined;
  // The index can still name files of a folder that became another checkout.
  if (own) files = yield* own(files);
  if (own && !allowMissing && [path, other].some(name => name && !files.some(file => file.path === name))) return null;
  // A file was left out after all, so this search gets an outline, which needs every text.
  if (terms?.search && files.length < paths.size) {
    const reads = yield* readSources(root, files.filter(file => file.source === undefined));
    files = files.map(file => file.source === undefined ? reads.get(file.path)?.success : file);
    if (files.some(file => !file)) return null;
  }
  return { files, head, fingerprint: fingerprint(root, head, files), declarations, limited, note, searched,
    waiting,
    omitted: paths.size - files.length, listed: listed.size, candidates: candidates.length, failed,
    ...(unreadVisible !== undefined && { unreadVisible }),
    tier, relevant: { matched, omitted: relevantOmitted, generated: omittedTiers[1], vendored: omittedTiers[2],
      full: Boolean(needed), named: Boolean(hints.bound) && !unread && !waiting?.own, seems: doubtful.some(name => uses.has(name)), timedOut,
      unfinished: Boolean(waiting?.own) },
    leftOut: words?.leftOut.length, rustDeclarations: words?.rustDeclarations };
});

// Every question proves its listing. One that still holds is the same object, so its names are sorted out once.
const sorted = new WeakMap();
function sortNames({ cached, others, note, modules, links }) {
  const plain = names => names.filter(name => logicalPath(name));
  const names = { note, cached: plain(cached), others: plain(others),
    tracked: new Set(cached).difference(modules).difference(links),
    // Git lists another repository in this folder as one name.
    nested: others.filter(name => name.endsWith('/')),
    odd: [...cached, ...others].filter(name => !name.endsWith('/') && !logicalPath(name)) };
  return { ...names, sources: [names.cached, names.others].reduce((total, list) => total + list.filter(source).length, 0) };
}

const listCheckout = Effect.fn('TraceDecay.listCheckout')(function* (root, named) {
  // Read before the files are listed and indexed, so the last check of HEAD covers both.
  const head = yield* readHead(root), listing = yield* listNames(root, named);
  if (!sorted.has(listing)) sorted.set(listing, sortNames(listing));
  return { head, ...sorted.get(listing) };
});

/** Whether a checkout holds more sources than one sample reads. */
export const largerThanSample = Effect.fn('TraceDecay.largerThanSample')(function* (root, memo) {
  const listing = memo.get('listing') ?? (yield* listCheckout(root, memo.get('named')));
  memo.set('listing', listing);
  return listing.sources > sample.context.files;
});

/** The checkout as a question about uses sees it. `memo` keeps what one query has read. */
export const openUses = Effect.fn('TraceDecay.openUses')(function* (root, starts, { editorDocuments, api, wordsBy, memo = new Map() }) {
  const once = Effect.fn(function* (key, read) {
    if (!memo.has(key)) memo.set(key, yield* read());
    return memo.get(key);
  });
  const { head, cached, others, nested, odd, note, tracked } = yield* once('listing', () => listCheckout(root, memo.get('named') ?? starts));
  const listed = new Set([...cached, ...others]), unread = yield* once('unread', () => Effect.succeed(new Set()));
  const missing = yield* once('missing', () => Effect.succeed(new Set()));
  for (const [name, document] of editorDocuments ?? []) document ? listed.add(name) : listed.delete(name);
  const roots = starts.map(path => copiedPackage(path, listed)).filter(Boolean);
  const tier = path => {
    const vendored = copiedPackage(path, listed);
    return vendored ? (roots.includes(vendored) ? 0 : 2) : Number(generatedName.test(path));
  };
  const load = Effect.fn(function* (path, budget) {
    if (memo.has(path)) return memo.get(path);
    const document = editorDocuments?.get(path);
    if (document) {
      const file = { path, source: document.text, size: document.size, sha: document.digest, editor: true };
      memo.set(path, file);
      return file;
    }
    const { success: file, failure } = yield* Effect.result(readSource(root, path, { budget }));
    if (missingSource(failure)) missing.add(path);
    // A later round or a required manifest can have room for a file that did not fit.
    if (file !== null) memo.set(path, file);
    return file;
  });
  const prepare = Effect.fnUntraced(function* (paths, cached) {
    if (!(yield* sourceHost(root))) return;
    const batch = [...new Set(paths)].filter(path => !memo.has(path) && !editorDocuments?.get(path));
    const reads = yield* readSources(root, batch.map(path => ({ path, cached: cached?.get(path) })));
    for (const [path, result] of reads) {
      memo.set(path, result.success);
      if (missingSource(result.failure)) missing.add(path);
      else if (!result.success) unread.add(path);
    }
  });
  const read = path => load(path).pipe(Effect.map(file => file?.source));
  const keep = path => source(path) && listed.has(path) && tier(path) < 2;
  const sourceWords = () => once('words', () => completeWords(api, root, [...listed].filter(keep), editorDocuments, wordsBy, { tracked, unread }));
  // A name in a page, a script or a setting is no use that the engine sees, but it can be one.
  const everyWord = budget => once('every word', () => findWords(api, root, [...listed, ...odd], editorDocuments, budget, { tracked, unread }));
  return { head, note, once, memo, listed, nested, sourceWords, everyWord, keep, read, load, prepare, tier, roots, missing };
});

/**
 * The files a walk needs: where it starts, then for each round of declarations
 * it has reached, the files that can use them. `memo` keeps each round's search
 * for the rest of one query. Without `rounds` it needs no more than its start.
 */
export const captureWalk = Effect.fn('TraceDecay.sampleWalk')(function* (
  root, { starts, rounds, bytes = Infinity }, { retained, editorDocuments, own, api, wordsBy, withEngine, inspect = false, memo = new Map() },
) {
  const { head, note, once, listed, sourceWords, keep: project, load, tier, roots, read, prepare, missing } = yield* openUses(root, starts, { editorDocuments, api, wordsBy, memo });
  const available = path => listed.has(path) && !missing.has(path);
  // Git still lists tracked files after deletion. Check retained declarations
  // once before using their names to look for callers.
  if (rounds?.length && retained?.walk?.rounds?.length) yield* once('walk declarations', () => Effect.gen(function* () {
    const remembered = new Set(retained.walk.rounds);
    const paths = new Set(rounds.filter(round => remembered.has(round))
      .flatMap(round => round.declarations.map(row => row.path)));
    const probes = [...paths].filter(path => available(path) && !memo.has(path) && !editorDocuments?.get(path));
    const observed = yield* readSources(root, probes.map(path => ({ path, budget: 0 })), { batchBytes: 0 });
    for (const [path, { failure }] of observed) if (missingSource(failure)) missing.add(path);
  }));
  if (!inspect && starts.some(path => !available(path))) return null;
  const words = rounds?.length ? yield* sourceWords() : undefined;
  const copies = roots.length || !rounds ? false : [...listed].some(path => copiedPackage(path, listed));
  const leads = yield* once('leads', () => Effect.succeed(new Map()));
  const context = { listed, words, keep: project, read, prepare, leads };
  // Later hops and tighter byte allowances replay earlier rounds in the same order.
  const rankRound = Effect.fn(function* ({ declarations }) {
    const wanted = declarations.filter(row => available(row.path));
    if (!wanted.length) return { files: [], support: [] };
    const { files, direct, support } = yield* withEngine(native => usesOf(wanted, { ...context, native }));
    const folders = [...new Set(wanted.map(row => dirname(row.path)))].map(dir => dir.split('/'));
    const distance = path => {
      const from = dirname(path).split('/');
      let nearest = Infinity;
      for (const to of folders) {
        let common = 0;
        while (common < from.length && from[common] === to[common]) common++;
        nearest = Math.min(nearest, from.length + to.length - 2 * common);
        if (!nearest) break;
      }
      return nearest;
    };
    const near = new Set(direct);
    const ranked = files.map(path => ({ path, tier: tier(path), direct: near.has(path), distance: distance(path) }));
    ranked.sort((a, b) => a.tier - b.tier || b.direct - a.direct || a.distance - b.distance || (a.path < b.path ? -1 : 1));
    return { files: ranked.map(row => row.path), support };
  });
  // Each file belongs to the first round that needs it.
  const order = new Map(starts.filter(available).map(path => [path, undefined]));
  const tally = [];
  for (const round of rounds ?? []) {
    const { files, support } = yield* once(round, () => rankRound(round));
    const row = { hop: round.hop, matched: 0, omitted: 0 };
    tally.push(row);
    for (const path of [...round.declarations.map(({ path }) => path), ...support])
      if (available(path) && !order.has(path)) order.set(path, row);
    for (const path of files) {
      if (!available(path) || order.has(path)) continue;
      row.matched++;
      order.set(path, row);
    }
  }
  let files = [], size = 0, failed = 0;
  const taken = new Set();
  const take = Effect.fn(function* (path, required) {
    if (taken.has(path)) return true;
    if (!required && files.length >= sample.walk.files) return false;
    const remaining = required ? Infinity : Math.min(bytes, sample.walk.bytes) - size;
    const file = yield* load(path, remaining);
    if (file === undefined) { if (!missing.has(path)) failed++; return false; }
    if (!file || file.size > remaining) return false;
    taken.add(path);
    files.push(file);
    size += file.size;
    return true;
  });
  const hosted = yield* sourceHost(root);
  const ordered = [...order];
  for (const [at, [path, row]] of ordered.entries()) {
    if (hosted && !memo.has(path) && !editorDocuments?.get(path) &&
        (!row || files.length < sample.walk.files && size < Math.min(bytes, sample.walk.bytes))) {
      yield* prepare(ordered.slice(at, at + 32).flatMap(([name]) =>
        [name, ...(rounds ? manifestsFor(name, listed) : [])]), retained?.sourceStamps);
    }
    if (!(yield* take(path, !row))) {
      if (!row) {
        if (inspect && missing.has(path)) continue;
        return null;
      }
      row.omitted++;
      continue;
    }
    for (const manifest of rounds ? manifestsFor(path, listed) : []) yield* take(manifest, true);
  }
  if (own) files = yield* own(files);
  if (starts.some(path => (!inspect || available(path)) && !files.some(file => file.path === path))) return null;
  return { files, head, fingerprint: fingerprint(root, head, files), declarations: retained?.declarations, limited: false, note, tier,
    omitted: listed.size - files.length, listed: listed.size, candidates: order.size, failed,
    // Before the first round nobody knows whether another file declares the same name.
    ...(rounds ? { leftOut: words?.leftOut.length, rustDeclarations: words?.rustDeclarations ?? (() => Effect.succeed(Infinity)),
      relevant: { rounds: tally, vendoredFolders: copies } } : { relevant: { alone: true } }) };
});
