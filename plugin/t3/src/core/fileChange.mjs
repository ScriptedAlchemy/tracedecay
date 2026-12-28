import { createHash } from 'node:crypto';
import { lstat, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import * as Effect from 'effect/Effect';
import { git } from './git.mjs';
import { diffLines, hunksOf } from './lineDiff.ts';
import { queryFailure } from './queryFailure.ts';
import { maxSourceBytes } from './path.ts';
import { digest, readSource, sourceHost } from './sourceReader.mjs';

const changeRowBytes = 36_000;
const maxDeclarations = 64;
const maxLineLength = 400;
const examinedCheckpoints = 24;
const checkpointRefs = 'refs/t3/orchestration-v2/checkpoints';

const blobId = (bytes, head) => createHash(head?.length === 64 ? 'sha256' : 'sha1')
  .update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const literal = '--literal-pathspecs';
const isText = bytes => !bytes.includes(0);

const settled = new Map();
const settledAnswers = 256;
/** Git's answer about objects named by their full ID. It holds IDs and paths, never file text, and cannot change. */
const lasting = (root, args, options) => Effect.suspend(() => {
  const key = JSON.stringify([root, args]);
  if (settled.has(key)) return Effect.succeed(settled.get(key));
  return Effect.tap(git(root, args, options), value => Effect.sync(() => {
    if (settled.size >= settledAnswers) settled.delete(settled.keys().next().value);
    settled.set(key, value);
  }));
});

/** The regular file that a commit holds at a path. A link or submodule has no lines to compare. */
const entryAt = Effect.fn('TraceDecay.changeEntry')(function* (root, commit, path) {
  if (!commit) return null;
  const listed = yield* lasting(root, [literal, 'ls-tree', '-z', '-l', commit, '--', path]);
  for (const row of listed.split('\0')) {
    const match = /^(\d{6}) (\w+) ([a-f0-9]+) +(\d+|-)\t(.+)$/s.exec(row);
    if (match?.[5] === path) return { path, mode: match[1], blob: match[3], size: Number(match[4]) || 0,
      regular: match[2] === 'blob' && match[1].startsWith('100') };
  }
  return null;
});

const entryOf = Effect.fn('TraceDecay.changeBlob')(function* (root, blob, path) {
  return { path, blob, regular: true, size: Number(yield* git(root, ['cat-file', '-s', blob])) };
});

/** Exact bytes of a blob, or null when they are not UTF-8 text that Git's own object ID confirms. */
const blobBytes = Effect.fn('TraceDecay.changeBytes')(function* (root, entry, head) {
  if (!entry) return Buffer.alloc(0);
  if (!entry.regular || entry.size > maxSourceBytes) return null;
  const bytes = Buffer.from(yield* git(root, ['cat-file', 'blob', entry.blob]));
  return bytes.length === entry.size && blobId(bytes, head) === entry.blob ? bytes : null;
});

/** The index entries at a path. Git's stat check counts only for an entry that nobody told Git to skip. */
const indexed = Effect.fn('TraceDecay.changeIndex')(function* (root, path) {
  const listed = yield* git(root, [literal, 'ls-files', '--stage', '-v', '-z', '--', path]);
  return listed.split('\0').flatMap(row => {
    const match = /^(\S) \d{6} ([a-f0-9]+) ([0-3])\t(.+)$/s.exec(row);
    return match?.[4] === path ? [{ tag: match[1], blob: match[2], stage: match[3] }] : [];
  });
});

/**
 * The blob Git would store for the working file, or null when only the checkout's own filter could say.
 * Git's recorded file times settle an untouched file. The filter is switched off, so nothing here runs it.
 */
const storedBlob = Effect.fn('TraceDecay.changeStored')(function* (root, path, entries, raw, filter, hosted) {
  const entry = entries.find(row => row.stage === '0');
  if (raw && !filter && raw === entry?.blob) return raw;
  if (!hosted && entry?.tag === 'H' && (!filter || /^[\w.-]+$/.test(filter))) {
    const off = filter ? ['clean=', 'process=', 'required=false'].flatMap(rule => ['-c', `filter.${filter}.${rule}`]) : [];
    if (!(yield* git(root, [literal, ...off, 'diff-files', '--ignore-submodules=dirty', '--raw', '-z', '--', path]))) return entry.blob;
  }
  // Without a filter, Git's own line-ending and identifier rules decide.
  return raw && !filter ? (yield* git(root, ['hash-object', '--', path])).trim() : null;
});

/** The text Git would store for these working bytes, when its built-in rules explain that blob. */
function storedText(bytes, blob, head) {
  const text = bytes.toString('latin1');
  const unix = value => value.replaceAll('\r\n', '\n'), ident = value => value.replace(/\$Id: [^$\n]*\$/g, '$$Id$$');
  for (const form of [text, unix(text), ident(text), ident(unix(text))]) {
    const stored = Buffer.from(form, 'latin1');
    if (blobId(stored, head) === blob) return stored;
  }
  return bytes;
}

const refsAt = Effect.fn('TraceDecay.changeRefs')(function* (root, names) {
  const listed = yield* git(root, ['for-each-ref', '--format=%(refname)%00%(symref)%00%(objectname)', ...names]);
  const rows = new Map(listed.trimEnd().split('\n').map(line => line.split('\0')).map(row => [row[0], row]));
  return names.map(name => rows.get(name)).filter(row => row?.[2]);
});

/** The branch that work lands on. A local main is only the base of a repository without a remote. */
const baseBranch = Effect.fn('TraceDecay.changeBase')(function* (root) {
  const [row] = yield* refsAt(root, ['refs/remotes/origin/HEAD', 'refs/remotes/origin/main', 'refs/remotes/origin/master',
    'refs/heads/main', 'refs/heads/master']);
  if (!row) return null;
  const remote = row[0].startsWith('refs/remotes/');
  if (!remote && (yield* git(root, ['remote'])).trim()) return null;
  return { name: (row[1] || row[0]).replace(/^refs\/(heads|remotes)\//, ''), commit: row[2], remote };
});

const forkOf = (ask, root, a, b) => ask(root, ['merge-base', a, b]).pipe(
  Effect.map(value => value.trim()), Effect.catchIf(error => error.code === 1, () => Effect.succeed('')));
const isShallow = root => Effect.map(git(root, ['rev-parse', '--is-shallow-repository']), value => value.trim() !== 'false');

/** Whether the base may hold this file under another name: moved there, or added there since the fork. */
const heldElsewhere = Effect.fn('TraceDecay.changeElsewhere')(function* (root, fork, base, path, { comparison, before, after }, evidence) {
  if (before && before.path !== path) {
    if (evidence) {
      const source = yield* evidence.compare(before.path, fork, base);
      if (!source || source.partial || source.mergeBase !== fork) return null;
      if (source.directBase && !source.after) return true;
    } else if ((yield* entryAt(root, fork, before.path)) && !(yield* entryAt(root, base, before.path))) return true;
  }
  const added = ['diff-tree', '-r', '--name-only', '--no-renames', '--diff-filter=A'];
  if (yield* lasting(root, [...added, '--find-object=' + after.blob, fork, base])) return true;
  // A file that moved with its folder can have other bytes. Lines that no commit holds cannot have moved.
  const name = path.split('/').at(-1).replace(/[\\*?[]/g, '\\$&');
  return comparison === 'commit' && !!(yield* lasting(root, [...added, fork, base, '--', ':(glob)**/' + name]));
});

/**
 * Where a change stands on its base branch now. The dashboard model describes each answer.
 * Only whole files are compared, so a base file with other edits settles nothing. Null means that the
 * history here cannot tell.
 */
const landing = Effect.fn('TraceDecay.changeLanding')(function* (root, head, base, path, shallow, change, evidence) {
  const { comparison, before, after, commit } = change;
  if (after && after.blob === null) return null;
  const committed = comparison === 'commit';
  const ask = shallow ? git : lasting;
  // A commit can change only the file mode. A working file is compared by its bytes.
  const form = entry => !entry ? null : committed ? entry.mode + ' ' + entry.blob : entry.blob;
  // Judge a commit from where it left the base. HEAD may have merged the base again since.
  const tip = committed ? commit.oid : head;
  const pinned = evidence && tip ? yield* evidence.compare(path, base.commit, tip) : null;
  if (evidence && (!pinned || pinned.partial)) return null;
  const now = form(after), held = form(pinned ? pinned.directBase : yield* entryAt(root, base.commit, path));
  const fork = pinned ? pinned.mergeBase : tip && (yield* forkOf(ask, root, tip, base.commit));
  const direct = committed && fork === tip;
  if (now === held && direct) return 'landed';
  if (!fork || shallow) return null;
  const start = form(pinned ? (pinned.before?.path === path ? pinned.before : null) : yield* entryAt(root, fork, path));
  if (now === held && now !== start) return 'landed';
  const log = fork === base.commit ? '' : yield* ask(root, [literal, 'log', '--format=', '--raw', '-m', '--no-abbrev', '--no-renames',
    '--no-ext-diff', '--no-show-signature', '-n200', `${fork}..${base.commit}`, '--', path], { timeoutMs: 10_000 });
  const taken = [...log.matchAll(/^:\d+ (\d+) [a-f0-9]+ ([a-f0-9]+) /gm)]
    .map(([, mode, blob]) => form(/^0+$/.test(blob) ? null : { mode, blob }));
  if (now === held) return taken.length ? null : 'already';
  const received = direct || taken.includes(now);
  if (held === null) {
    if (!received && start === null && !taken.length) {
      const elsewhere = yield* heldElsewhere(root, fork, base.commit, path, change, evidence);
      if (elsewhere === null) return null;
      if (!elsewhere) return 'absent';
    }
  } else if (held === start || (before?.path === path && held === form(before))) return received ? 'undone' : 'absent';
  return received ? 'replaced' : 'changed';
});

/** Whether a pull request changed this path, or null when its commits or its base cannot be read here. */
export const readProposal = Effect.fn('TraceDecay.readProposal')(function* (root, head, { checkoutId, path, proposal, base }, evidence) {
  let touches = null;
  if (base) {
    if (evidence) {
      const pinned = yield* evidence.compare(path, base, proposal);
      if (pinned && !pinned.partial && pinned.mergeBase && pinned.mergeBase !== proposal) {
        touches = pinned.rename !== null || pinned.before?.blob !== pinned.after?.blob ||
          pinned.before?.mode !== pinned.after?.mode;
      }
    } else {
      const commitAt = id => git(root, ['rev-parse', '--quiet', '--verify', id + '^{commit}']).pipe(
        Effect.map(value => value.trim()), Effect.orElseSucceed(() => ''));
      const tip = yield* commitAt(proposal);
      const target = tip && (yield* commitAt(base));
      const fork = target && (yield* forkOf(git, root, tip, target));
      // A base that already contains the request no longer shows what the request changed.
      if (fork && fork !== tip) {
        const before = yield* entryAt(root, fork, path);
        const after = yield* entryAt(root, tip, path);
        touches = before?.blob !== after?.blob || before?.mode !== after?.mode;
      }
    }
  }
  return { state: 'proposal', checkoutId, head, path, proposal, touches };
});

/** The newest saved checkpoint whose tree holds this exact blob. */
const checkpointOf = Effect.fn('TraceDecay.changeCheckpoint')(function* (root, path, blob) {
  if (!blob) return null;
  const refs = yield* git(root, ['for-each-ref', '--sort=-creatordate', '--count=' + examinedCheckpoints,
    '--format=%(objectname) %(creatordate:unix)', checkpointRefs]);
  const saved = refs.split('\n').filter(Boolean).map(line => line.split(' '));
  if (!saved.length) return null;
  const listed = yield* git(root, ['cat-file', '--batch-check=%(objectname)'],
    { patterns: saved.map(([commit]) => commit + ':' + path) });
  const at = listed.split('\n').findIndex(line => line === blob);
  return at < 0 ? null : { commit: saved[at][0], at: Number(saved[at][1]) * 1000 };
});

const renamedFrom = (listed, path) => {
  const parts = listed.split('\0');
  for (let i = 0; i < parts.length - 1;) {
    const status = parts[i++];
    const from = parts[i++];
    if (!/^[RC]/.test(status)) continue;
    const to = parts[i++];
    if (to === path && status.startsWith('R')) return from;
  }
  return undefined;
};
const renames = ['--name-status', '--find-renames=60%', '-l200', '--no-ext-diff', '--no-textconv', '-z'];

const unavailable = queryFailure('internal');

/** T3 proves the entry. Read object size only for regular files that may have lines. */
const sizeEntry = Effect.fn('TraceDecay.changeEntrySize')(function* (root, entry) {
  if (!entry) return null;
  const regular = entry.mode.startsWith('100');
  const size = regular ? Number(yield* lasting(root, ['cat-file', '-s', entry.blob])) : 0;
  return { ...entry, regular, size };
});

/** The last commit that changed this path, and the file it changed. */
const lastCommit = Effect.fn('TraceDecay.changeCommit')(function* (root, head, path, shallow, evidence) {
  if (!head) return null;
  // A shallow history can still grow.
  const line = (yield* (shallow ? git : lasting)(root, [literal, 'log', '-1', '--format=%H %ct %P', '--no-show-signature', head, '--', path],
    { timeoutMs: 10_000 })).trim();
  if (!line) return null;
  const [oid, at, parent = null] = line.split(' ');
  if (evidence) {
    if (shallow && parent === null) return null;
    const pinned = yield* evidence.compare(path, parent ?? oid, oid);
    if (!pinned || (parent !== null && pinned.mergeBase !== parent)) return null;
    // An incomplete rename scan cannot establish an addition.
    if (pinned.partial && parent !== null && !pinned.before) return null;
    return { oid, parent, at: Number(at) * 1000,
      before: parent ? yield* sizeEntry(root, pinned.before) : null, after: yield* sizeEntry(root, pinned.after) };
  }
  let before = yield* entryAt(root, parent, path);
  if (!before && parent) {
    const from = renamedFrom(yield* lasting(root, ['diff-tree', '-r', ...renames, parent, oid]), path);
    if (from) before = yield* entryAt(root, parent, from);
  }
  return { oid, parent, at: Number(at) * 1000, before, after: yield* entryAt(root, oid, path) };
});

function linesOf(bytes) {
  const lines = bytes.toString('utf8').split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

const keyOf = ({ owner, name }) => JSON.stringify([owner, name]);

/** Name each declaration that gained, lost or changed lines. Repeated names are paired in order and marked. */
function changedDeclarations(lines, before, after) {
  const touched = { '-': new Map(), '+': new Map() };
  const outside = { added: 0, removed: 0 };
  for (const { kind, old, new: now } of lines) {
    if (kind === ' ') continue;
    const line = kind === '+' ? now : old;
    let owner;
    for (const row of kind === '+' ? after : before) {
      if (row.line <= line && line <= row.endLine && (!owner || row.endLine - row.line <= owner.endLine - owner.line)) owner = row;
    }
    if (owner) touched[kind].set(owner, (touched[kind].get(owner) ?? 0) + 1);
    else outside[kind === '+' ? 'added' : 'removed']++;
  }
  const old = Map.groupBy(before, keyOf);
  const rows = [];
  const describe = (change, row, removed, added, uncertain) => rows.push({
    change, name: row.name, owner: row.owner, kind: row.kind, line: row.line, endLine: row.endLine, removed, added,
    ...(uncertain && { uncertain: true }),
  });
  for (const [key, current] of Map.groupBy(after, keyOf)) {
    const previous = old.get(key) ?? [];
    old.delete(key);
    const uncertain = current.length > 1 || previous.length > 1;
    current.forEach((row, i) => {
      const was = previous[i];
      const added = touched['+'].get(row) ?? 0, removed = was ? touched['-'].get(was) ?? 0 : 0;
      if (!was) describe('added', row, 0, added, uncertain);
      else if (added || removed) describe('changed', row, removed, added, uncertain);
    });
    for (const was of previous.slice(current.length)) describe('removed', was, touched['-'].get(was) ?? 0, 0, true);
  }
  for (const previous of old.values()) {
    for (const was of previous) describe('removed', was, touched['-'].get(was) ?? 0, 0, previous.length > 1);
  }
  rows.sort((a, b) => a.line - b.line || a.endLine - b.endLine);
  return { declarations: rows.slice(0, maxDeclarations), declarationsOmitted: Math.max(0, rows.length - maxDeclarations), outside };
}

const side = entry => entry && { path: entry.path, blob: entry.blob, size: entry.size,
  ...(entry.digest && { digest: entry.digest }) };

/**
 * One file's change, compared by content. `working` sets HEAD against the working tree and `commit`
 * sets the last commit that touched the path against its parent. Returns null for a path Git does not list.
 * `inspect` names a text's declarations, or returns null when no analyzer covers it. `confirm` rechecks the checkout.
 */
export const readFileChange = Effect.fn('TraceDecay.readFileChange')(function* (root, head, request, { inspect, confirm, evidence }) {
  const { path } = request;
  const stale = { state: 'stale' };
  const address = { checkoutId: request.checkoutId, head, path };
  const pinned = evidence && head ? yield* evidence.compare(path, head, head) : null;
  if (evidence && head && !pinned) return yield* Effect.fail(unavailable);
  const changes = evidence?.snapshot.changes.filter(row => row.path === path);
  const status = changes?.find(row => row.index !== '?');
  const listed = evidence
    ? !!pinned?.index.length || changes?.some(row => row.index === '?') || (!head && status?.index === 'A')
    : (yield* git(root, [literal, 'ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', path]))
      .split('\0').includes(path);
  const headEntry = evidence ? yield* sizeEntry(root, pinned?.after) : yield* entryAt(root, head, path);
  if (!listed && !headEntry) return null;
  const hosted = yield* sourceHost(root);
  const observed = hosted ? yield* Effect.result(readSource(root, path, { raw: true })) : undefined;
  if (observed?.failure?.hostRead) return stale;
  const stat = hosted ? observed.success ? { size: observed.success.size, isFile: () => true } :
    observed.failure?.code === 'ENOENT' ? { missing: true } :
    observed.failure?.code === 'EFBIG' ? { size: observed.failure.size, isFile: () => true } : null
    : yield* Effect.promise(() => lstat(join(root, path)).catch(error => ({ missing: error.code === 'ENOENT' || error.code === 'ENOTDIR' })));
  if (!stat) return stale;
  if (!listed && !stat.missing) return null;
  // Git stores another form of a filtered file. Running the filter would run the checkout's own command.
  const attribute = (yield* git(root, ['check-attr', '-z', 'filter', '--', path])).split('\0')[2];
  const filtered = !!attribute && attribute !== 'unspecified' && attribute !== 'unset';
  const entries = evidence ? (pinned?.index ?? []).map(row => ({ ...row, stage: String(row.stage) })) : yield* indexed(root, path);
  let working = null, workingBytes = null, file;
  if (!stat.missing) {
    const regular = !!stat.isFile?.();
    let raw;
    if (regular && stat.size <= maxSourceBytes) {
      file = hosted ? observed.success : yield* readSource(root, path, { raw: true }).pipe(Effect.orElseSucceed(() => null));
      if (!file) return stale;
      raw = blobId(file.source, head);
    }
    if (stat.isSymbolicLink?.()) {
      const target = yield* Effect.promise(() => readlink(join(root, path), { encoding: 'buffer' }).catch(() => null));
      if (!target) return stale;
      working = { path, blob: blobId(target, head), size: 0, regular };
    } else {
      const blob = hosted
        ? filtered || !file ? null
          : raw === entries.find(row => row.stage === '0')?.blob ? raw
            : (yield* git(root, ['hash-object', '--path=' + path, '--stdin'], { bytes: file.source })).trim()
        : yield* storedBlob(root, path, entries, raw, filtered && attribute, !!evidence).pipe(Effect.orElseSucceed(() => undefined));
      if (blob === undefined) return stale;
      working = { path, blob, size: regular ? stat.size : 0, regular, ...(file && { digest: file.sha }) };
      if (file) workingBytes = filtered ? file.source : storedText(file.source, blob, head);
    }
  }
  const unmerged = entries.filter(row => row.stage !== '0');
  const conflict = unmerged.length > 0;
  // Null means that Git's stored form is unknown, so neither answer would be true.
  const dirty = conflict || (working && working.blob === null ? headEntry ? null : true
    : working?.blob !== headEntry?.blob || !!working !== !!headEntry);
  const shallow = evidence ? evidence.snapshot.shallow : yield* isShallow(root);
  const commit = yield* lastCommit(root, head, path, shallow, evidence);
  const comparison = request.against ?? (dirty !== false || !commit ? 'working' : 'commit');
  if (comparison === 'commit' && !commit) return null;

  let before = headEntry, after = working, afterBytes = workingBytes;
  if (comparison === 'commit') {
    ({ before, after } = commit);
    afterBytes = null;
  } else if (conflict) {
    const ours = unmerged.find(row => row.stage === '2');
    if (ours) before = yield* entryOf(root, ours.blob, path);
  } else if (!before && head) {
    if (evidence) {
      if (status?.index === 'R' && status.previousPath) {
        const prior = yield* evidence.compare(status.previousPath, head, head);
        if (!prior?.after) return yield* Effect.fail(unavailable);
        before = yield* sizeEntry(root, prior.after);
      }
    } else {
      const from = renamedFrom(yield* git(root, ['diff', '--cached', ...renames, head, '--']), path);
      if (from) before = yield* entryAt(root, head, from);
    }
  }
  const ref = evidence?.snapshot.defaultRef;
  const base = evidence ? ref && { name: ref.ref.replace(/^refs\/(heads|remotes)\//, ''), commit: ref.oid,
    remote: ref.source !== 'local-branch' } : yield* baseBranch(root);
  const comparable = !after || after.blob !== null;
  const facts = {
    comparison, dirty, conflict, commit: commit && { oid: commit.oid, parent: commit.parent, at: commit.at },
    committed: !!after === !!headEntry && (!after || after.blob === headEntry.blob),
    base: base && { ...base, standing: yield* landing(root, head, base, path, shallow, { comparison, before, after, commit }, evidence) },
    checkpoint: comparable ? yield* checkpointOf(root, path, after?.blob) : null,
  };
  // Large files have no content identity here, so their size and time stand in only to notice an edit.
  const revision = digest(JSON.stringify([path, head, side(before), side(after), facts,
    file?.stamp ?? (stat.missing ? null : [stat.size, stat.mtimeMs])]));
  const checkedFiles = file ? [file] : hosted && stat.missing ? [{ path, missing: true }] : [];
  if (request.known === revision) return (yield* confirm(checkedFiles))
    ? { ...address, state: 'unchanged', revision } : stale;
  if (request.revision !== undefined && request.revision !== revision) return stale;

  const beforeBytes = yield* blobBytes(root, before, head);
  if (comparison === 'commit') afterBytes = yield* blobBytes(root, after, head);
  else if (!after) afterBytes = Buffer.alloc(0);
  const plain = { rows: [], total: 0, hunks: 0, offset: 0, next: null, added: null, removed: null,
    declarations: null, declarationsOmitted: 0, outside: null, endings: false };
  const finish = body => Effect.map(confirm(checkedFiles), still => still
    ? { ...address, state: 'change', revision, before: side(before), after: side(after), ...facts, ...body } : stale);
  if ([before, after].some(entry => entry && !entry.regular)) return yield* finish({ ...plain, shape: 'special' });
  if (filtered && comparison === 'working') return yield* finish({ ...plain, shape: 'filtered' });
  if ([before, after].some(entry => entry && entry.size > maxSourceBytes)) return yield* finish({ ...plain, shape: 'large' });
  const texts = [beforeBytes, afterBytes].map(bytes => bytes && isText(bytes) && Buffer.from(bytes.toString('utf8')).equals(bytes) ? bytes : null);
  if (texts.some(bytes => bytes === null)) return yield* finish({ ...plain, shape: 'binary' });

  const raw = texts.map(linesOf);
  const trimmed = raw.map(lines => lines.map(line => line.replace(/\r$/, '')));
  const lines = diffLines(...trimmed);
  const counts = { added: 0, removed: 0 };
  for (const { kind } of lines) if (kind !== ' ') counts[kind === '+' ? 'added' : 'removed']++;
  // A checkout can hold CRLF where Git stores LF, or gain a final newline. Report that apart from edited lines.
  const endings = lines.some(line => line.kind === ' ' && raw[0][line.old - 1] !== raw[1][line.new - 1]) ||
    texts.every(bytes => bytes.length) && (texts[0].at(-1) === 10) !== (texts[1].at(-1) === 10);
  const definitions = [];
  for (const bytes of texts) definitions.push(bytes.length ? yield* inspect(bytes, digest(bytes)) : []);
  const named = definitions.every(Boolean) ? changedDeclarations(lines, ...definitions) : {};
  const { rows, hunks } = hunksOf(lines);
  const offset = request.offset ?? 0;
  const page = [];
  let bytes = 0;
  for (const { text, ...row } of rows.slice(offset)) {
    const cut = text.length > maxLineLength;
    const shown = { ...row, text: cut ? text.slice(0, maxLineLength).replace(/[\ud800-\udbff]$/, '') : text, ...(cut && { cut }) };
    bytes += Buffer.byteLength(JSON.stringify(shown)) + 1;
    if (page.length && bytes > changeRowBytes) break;
    page.push(shown);
  }
  return yield* finish({ ...plain, ...counts, endings, shape: 'text', rows: page, total: rows.length, hunks, offset,
    next: offset + page.length < rows.length ? offset + page.length : null, ...named });
});
