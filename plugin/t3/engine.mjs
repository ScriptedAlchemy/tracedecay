import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { constants, lstatSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { access, lstat, readlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, extname, isAbsolute, join, posix, resolve } from 'node:path';
import * as Clock from 'effect/Clock';
import * as Cause from 'effect/Cause';
import * as Deferred from 'effect/Deferred';
import * as Duration from 'effect/Duration';
import * as Stream from 'effect/Stream';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Queue from 'effect/Queue';
import * as Schema from 'effect/Schema';
import { staticAuthorities } from '../../dashboard/scripts/bramblewick-index/callLink.mjs';
import { inStreetOrder, neighbourhood } from '../../dashboard/scripts/bramblewick-index/districts.mjs';
import { mustGiveUp, nameIn, placeOn } from './src/core/lastingMap.mjs';
import { homeOf, MapAsk, mapDesk } from './src/core/mapDesk.mjs';
import { folderMark, holdsCommit, isLinked, isShallow, markCommits, memberKey } from './src/core/repositoryMark.mjs';
import { sameCheckout } from './src/core/checkoutIdentity.mjs';
import { seekCheckout } from './src/core/seekCheckout.mjs';
import { roundDeadline } from './src/core/walkTime.mjs';
import { drain, ownCodeEngines, rankedSources, retainedCheckouts, roster } from './src/core/codeEngines.mjs';
import { argumentBatches, listNames } from './src/core/checkoutListing.mjs';
import { CheckoutExclusionsUnavailable, HostFiles, HostSources, hostReader, submoduleSources } from './src/core/hostFiles.mjs';
import { HostGit, readHostGit, submoduleHost } from './src/core/hostGit.mjs';
import { readFrameLines, writeFrames } from './src/core/stdioFrames.ts';
import { DeadlineExceeded } from './src/core/deadline.ts';
import { workerReads } from './src/core/readLimits.ts';
import { graphTruncated } from './src/core/graphCoverage.ts';
import { observeCheckout } from './src/core/standaloneIdentity.ts';
import { acquireReader, readerIdleTime } from './src/core/standaloneQuerySession.ts';
import { physicalPath, physicalPathSync } from './src/core/checkoutRoot.ts';
import { git, worktreeList } from './src/core/git.mjs';
import { readFileChange, readProposal } from './src/core/fileChange.mjs';
import { openMentions } from './src/core/mentions.mjs';
import { capture, captureWalk, digest, extensions, impactPath, largerThanSample, logicalPath, nameScorer, openUses, placeSuffix, readHead, readSource, sample, searchTerms,
  source, sourceStamps, stillSample, testPath, verified } from './src/core/workerSources.mjs';
import { CitedPaths } from './src/core/impact.ts';
import { HostedEngineCodeResult, ProjectCodeQuery, ProjectCodeQueryResult, untracedTests } from './src/core/projectCode.ts';
import { queryFrameBytes as frameBytes, queryResultBytes as resultBytes } from './src/core/queryFrame.ts';
import { readWordSources, searchAhead, walkNames } from './src/core/wordIndex.mjs';
import { readSources, sourceHost } from './src/core/sourceReader.mjs';
import { HostedSourceResult, WorkerSourceQuery } from './src/core/hostedSource.ts';
import { workerSource } from './src/core/workerSource.ts';
import { readSourceRange } from './src/core/sourceRange.ts';
import { maxSourceBytes } from './src/core/path.ts';
import { checkoutIndex, checkoutMark, checkoutMembers, dropMemberFiles, insideMember, folderCensus, maxFolderFiles, maxMembers, ownSample, submoduleCheckout, localExclusions } from './src/core/memberCheckouts.mjs';
import { dependencyEdges } from './src/core/dependencyEdges.mjs';
import { surveyCursor } from './src/core/surveyCursor.mjs';
import { FileCheckpointInput, maxProgramBytes, Places, PlaceSearchHit, placeSliceBytes, RepositoryGraph, StandaloneSurvey, Survey,
  submoduleSteps, workerGraphInput, workerMapSelection, workerMemberInput, workerMembersInput, workerPlacesInput, workerSurveyInput } from './src/core/survey.ts';
import { verifyEngineAddon } from './src/core/verifyEngineAddon.mjs';
import { isQueryFailure, queryFailure } from './src/core/queryFailure.ts';

const unavailable = queryFailure('internal');
const invalidInput = queryFailure('invalid-input');
const checkoutChanged = queryFailure('stale');
const tooLarge = queryFailure('limit');
const timedOut = queryFailure('timeout');
const missingFile = queryFailure('missing');
const unreadable = queryFailure('unreadable');
const timedOutError = error => Cause.isTimeoutError(error) || error?.code === 'ETIMEDOUT';

// A room can also run out of time in the queue or in the native engine, which
// reports its own work budget as a plain failure.
const slowPlace = error => timedOutError(error) || error instanceof DeadlineExceeded ||
  /exceeded its \d+ second work budget/.test(error?.message);
// Worker stdout is framed. Never print exception messages, stacks, paths or arbitrary error codes.
function internalFailure(operation, kind) {
  console.error('TraceDecay worker failed', operation, kind);
  return unavailable;
}

function failedRead(input, error) {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  let failure;
  if (slowPlace(cause) || slowPlace(error)) failure = timedOut;
  else if (cause instanceof CheckoutExclusionsUnavailable) failure = unavailable;
  else if (cause?.reason === 'out-of-range' || cause?.reason === 'invalid-input') failure = invalidInput;
  else if (cause?.code === 'ESTALE') failure = checkoutChanged;
  else if (['ENOENT', 'ENOTDIR'].includes(cause?.code)) failure = missingFile;
  else if (['EACCES', 'EPERM', 'EILSEQ'].includes(cause?.code) ||
    (typeof cause?.code === 'number' && typeof cause.stderr === 'string')) failure = unreadable;
  else {
    const kind = cause instanceof TypeError ? 'TypeError' : cause instanceof RangeError ? 'RangeError' :
      cause instanceof SyntaxError ? 'SyntaxError' : cause?.code === 'EIO' ? 'EIO' : 'Error';
    failure = internalFailure(input?.projectCode ? 'code' : input?.survey ? 'survey' :
      input?.worldPlaces ? 'places' : input?.worldGraph ? 'graph' : 'read', kind);
  }
  return validWorldGraph(input?.worldGraph) ? unavailableGraph(input.worldGraph, failure) : failure;
}
const staleRead = Object.freeze({ ...checkoutChanged, state: 'stale' });
// These operations resolve declarations and follow edges in the native
// selector. Values are the default depths of their walks.
const walkDepths = new Map([['symbols', 1], ['callers', 1], ['callees', 1], ['references', 1],
  ['impact', 3], ['tests', 3], ['affected', 3], ['path', 6]]);
// Walks that follow uses outward from a declaration, round by round.
const followed = new Set(['callers', 'references', 'impact', 'tests', 'affected', 'path']);
// One round looks for at most this many names. A walk plans to finish in time
// for the reply, which T3 awaits for 18 seconds. A walk that has no user to show
// yet may start its first round until `wordMs`, because it can only fail otherwise.
const roundNames = 400, walkMs = 11_000, { wordMs } = sample;
// Citations are checked while a list of facts waits for 5 seconds, which can include starting this reader.
// The engine cannot stop inside a file, and hostile text takes it 1 second at this size and 4 at twice the size.
const citedMs = 3000, citedParseBytes = 64 * 1024;
function validates(schema) {
  const decode = Schema.decodeUnknownOption(schema, { onExcessProperty: 'error' });
  return input => Option.isSome(decode(input));
}
const validQuery = validates(ProjectCodeQuery);
const validSourceQuery = validates(WorkerSourceQuery);
const validSourceResult = validates(HostedSourceResult);
const validWorldGraph = validates(workerGraphInput);
const validWorldPlaces = validates(workerPlacesInput);
const validSurveyInput = validates(workerSurveyInput);
const validMembersInput = validates(workerMembersInput);
const validMemberInput = validates(workerMemberInput);
const validSubmodule = validates(submoduleSteps);
const validMapSelection = validates(workerMapSelection);
const validProjectCodeResult = validates(ProjectCodeQueryResult);
const validHostedCodeResult = validates(HostedEngineCodeResult);
const validCitedPaths = validates(CitedPaths);
const validGraph = validates(RepositoryGraph);
const validPlaces = validates(Places);
const validCheckpointInput = validates(FileCheckpointInput);
const validSurvey = validates(Survey);
const validStandaloneSurvey = validates(StandaloneSurvey);
const validSearchHit = Schema.is(PlaceSearchHit);

function directoryIdentity(path) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory()) throw new Error('Expected a directory');
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function repository(path) {
  return typeof path === 'string' && isAbsolute(path) ? observeCheckout(path) : Effect.succeed(null);
}

// A checkout that is gone or replaced is null. A slow Git process proves neither, so its timeout is passed on.
const lookup = path => repository(path).pipe(Effect.catchIf(error => !timedOutError(error), () => Effect.succeed(null)));

function sameCommonDirectory(a, b) {
  return a.projectId === b.projectId;
}

// Only disclose file presence for canonical paths admitted by the same Git
// inventory as capture. A directory is never a file-impact target.
const unavailableImpact = Effect.fn('TraceDecay.unavailableImpact')(function* (root, path) {
  if (yield* sourceHost(root)) {
    const observed = yield* Effect.result(readSource(root, path, { raw: true }));
    return observed.failure?.code === 'ENOENT' ? { state: 'missing' } : observed.success ? { state: 'unindexed' } : unreadable;
  }
  const file = join(root, path);
  const stat = yield* Effect.tryPromise({ try: async () =>
    await physicalPath(file) === file ? lstat(file) : null, catch: error => error,
  }).pipe(Effect.catchIf(error => error.code === 'ENOENT' || error.code === 'EILSEQ', () => Effect.succeed(null)));
  if (!stat) return { state: 'missing' };
  if (stat.isDirectory()) return { state: 'invalid-path' };
  if (!stat.isFile()) return unreadable;
  const names = yield* git(root, ['--literal-pathspecs', 'ls-files', '--cached', '--others',
    '--exclude-standard', '-z', '--', path]);
  return { state: names.split('\0').includes(path) ? 'unindexed' : 'missing' };
}, Effect.orElseSucceed(() => unreadable));

/** Where the manifest of a Go or Rust file can stand, nearest first. */
function manifestsAbove(path) {
  const name = path.endsWith('.rs') ? 'Cargo.toml' : path.endsWith('.go') ? 'go.mod' : undefined, found = [];
  for (let folder = path; name && folder !== '.';) found.push(posix.join(folder = posix.dirname(folder), name));
  return found;
}

function qualifyDefinitions(path, entries, facts) {
  const declarations = Map.groupBy(facts.symbols.filter(row => row.path === path), row => row.name);
  for (const entry of entries) {
    const matches = declarations.get(entry.name);
    if (!matches || matches.length < 2) continue;
    const onLine = matches.filter(row => row.startLine === entry.line);
    if (onLine.length === 1) entry.qualifiedName = onLine[0].qualifiedName;
  }
}

function bounded(value) {
  for (const list of [value.symbols, value.callers, value.tests, value.importers ?? []]) {
    let bytes = 0;
    const cutoff = list.findIndex(entry => (bytes += Buffer.byteLength(JSON.stringify(entry)) + 1) > 10000);
    if (cutoff >= 0) {
      list.length = cutoff;
      value.coverage.resultLimitReached = true;
    }
  }
  return value;
}

const require = createRequire(import.meta.url);
function loadStagedEngine() {
  const staged = join(import.meta.dirname, 'engine.node');
  const info = lstatSync(staged, { throwIfNoEntry: false });
  if (!info?.isFile() || (info.mode & 0o6222) !== 0) throw new Error('Invalid staged code engine addon.');
  return require(staged);
}

// Walk the working diff and then first-parent commits from newest to oldest.
// A relocation sees the final address of its destination at *that* point in
// history. Reusing an intermediate name later must not redirect an older move.
function recentMoves(paths, working, history, search) {
  const changed = new Set();
  const addresses = new Map();
  const additions = new Map();
  const changes = [];
  let at = null;
  let partial = false;
  let commit = 0;
  for (const raw of [working, history]) {
    const parts = raw.split('\0');
    for (let i = 0; i < parts.length - 1; ) {
      const status = parts[i++].trim();
      if (!status) {
        // Git records whole seconds. An edit in that second cannot identify
        // which file occupied a name that has since been reused.
        at = Number(parts[i++]) * 1000;
        commit++;
        continue;
      }
      const from = parts[i++];
      const to = status.startsWith('R') ? parts[i++] : status === 'D' ? null : from;
      if (commit <= 1 && to) changed.add(to);
      if (status === 'A' || status.startsWith('R')) additions.set(to, commit);
      if (to === from) continue;
      const destination = addresses.get(to);
      const final = destination ? destination.at(-1).to : to;
      const moves = addresses.get(from) ?? [];
      const reused = paths.has(from) || moves.length > 0;
      moves.push({ from, to: final, ...(reused && { before: at }) });
      addresses.set(from, moves);
    }
  }
  // Every incarnation of a name is needed to disambiguate an earlier observation.
  for (const [from, moves] of addresses) {
    if (search && !from.toLowerCase().includes(search) &&
        !moves.some(({ to }) => to?.toLowerCase().includes(search))) continue;
    if (changes.length + moves.length > 48 || !logicalPath(from) || from.includes('\uFFFD') ||
        moves.some(({ to }) => to !== null && (!logicalPath(to) || to.includes('\uFFFD') || !paths.has(to)))) {
      partial = true;
      continue;
    }
    changes.push(...moves);
  }
  return { changed, partial, changes, additions, retired: [...addresses.keys()] };
}

const admitted = path => logicalPath(path) && !path.includes('\uFFFD');
/** The recent additions of a repository without a map, oldest first, so its next files are placed as if they arrived later. */
function arrivals(current, untracked, { additions, retired }) {
  if (!additions.size && !untracked.size && !retired.length) return [];
  const batches = new Map();
  for (const path of new Set([...current, ...retired])) {
    if (!admitted(path)) continue;
    const age = additions.get(path) ?? (untracked.has(path) ? 0 : Infinity);
    if (age === 0) continue;
    const batch = batches.get(age) ?? [];
    batch.push(path);
    batches.set(age, batch);
  }
  return [...batches].sort(([a], [b]) => b - a).map(([, batch]) => batch);
}

/** Names that stand in the repository's other worktrees. One that cannot be read may hold any of them. */
const heldElsewhere = Effect.fn('TraceDecay.heldElsewhere')(function* (worktrees, name) {
  const listed = yield* Effect.forEach(worktrees, path => git(path, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'])
    .pipe(Effect.option), { concurrency: sample.concurrency });
  if (!listed.every(Option.isSome)) return () => true;
  const names = new Set(listed.flatMap(({ value }) => value.split('\0')).map(name));
  return id => names.has(id);
});

/** A file has a lot. A folder has the entrance of its neighbourhood instead. */
const standing = ({ path, folder }, plan) => folder ? plan.entrances.get(path)?.row : plan.parcels.get(path);
function directoryRevision(ordered, plan) {
  return digest(JSON.stringify(ordered.map(entry => [entry.path, entry.folder, plan && standing(entry, plan)])));
}

/** Another checkout has one entrance here. It has a lot of its own among the files, which are neither counted nor listed. */
const memberEntrance = member => member && { folder: true, repository: true, files: 0,
  ...(member.checkoutId && { checkoutId: member.checkoutId }), ...(member.closed && { closed: member.closed }) };

/** Entries on a page of the map. A standalone request can ask for more. */
const mapPage = 12;
// Leaves room in an answer for the branches, changes and surroundings beside its entries.
const entryBytes = 32 * 1024;
/** Up to `limit` rows from `offset`. A longer page than the map's stops where its entries would crowd out the rest. */
function entryPage(rows, offset, limit, entry) {
  const page = [];
  let bytes = 0;
  for (const row of rows.slice(offset, offset + limit)) {
    const item = entry(row);
    bytes += Buffer.byteLength(JSON.stringify(item));
    if (page.length >= mapPage && bytes > entryBytes) break;
    page.push(item);
  }
  return page;
}

function directoryEntries(paths, directory, changed, search, offset, filesOnly, locate, plan, members, limit = mapPage) {
  if (insideMember(directory, members)) return;
  const children = new Map();
  const files = [];
  const whole = { files: 0, changed: 0, types: new Map() };
  let partial = false, count = 0;
  const prefix = directory ? directory + '/' : '';
  for (const path of paths) {
    if (search ? !path.toLowerCase().includes(search) : !path.startsWith(prefix)) continue;
    const vacant = path.endsWith('/');
    if (vacant && (path === prefix || search || filesOnly)) continue;
    if (!logicalPath(vacant ? path.slice(0, -1) : path) || path.includes('\uFFFD')) {
      partial = true;
      continue;
    }
    if (search || filesOnly) {
      if (search || !members.has(path)) files.push(path);
      continue;
    }
    const key = prefix + path.slice(prefix.length).split('/', 1)[0];
    const child = children.get(key) ?? {
      path: key,
      folder: key !== path,
      files: 0,
      changed: 0,
      types: new Map(),
    };
    const member = members.get(path);
    if (!member && !vacant) {
      child.files++;
      count++;
    } else if (key === path) child.member = member;
    if (changed.has(path)) child.changed++;
    const ext = member ? '' : extname(path).toLowerCase().slice(0, 16);
    child.types.set(ext, (child.types.get(ext) ?? 0) + 1);
    if (!member && !vacant) whole.files++;
    if (changed.has(path)) whole.changed++;
    whole.types.set(ext, (whole.types.get(ext) ?? 0) + 1);
    children.set(key, child);
  }
  if (search || filesOnly) {
    // Sort paths, building objects for just the requested window. In a mixed
    // directory the first addresses on the street belong to this folder.
    const rank = path => (search ? path.toLowerCase() === search ? -2 : 0 :
      path.includes('/', prefix.length) ? 2 : 0) + Number(basename(path).startsWith('.'));
    files.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    const entries = entryPage(files, offset, limit, path => ({
      path, folder: false, files: 1, changed: Number(changed.has(path)), extension: extname(path).toLowerCase().slice(0, 16),
      ...memberEntrance(members.get(path)),
    }));
    return { partial, count: files.length, total: files.length, largest: [], entries, offset, orderedFiles: files };
  }
  const ordered = inStreetOrder(plan, [...children.values()]);
  const commonest = types => [...types].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
  const entry = ({ types, member, ...item }) => ({
    ...item, ...memberEntrance(member), ...(item.folder ? { entrance: plan.entrances.get(item.path) } : { parcel: plan.parcels.get(item.path) }),
    extension: commonest(types),
  });
  // A search has its own ordering. Following a resident needs the exact
  // window and ordinal the player would reach by paging this directory.
  if (locate !== undefined) {
    const ordinal = ordered.findIndex(item => item.path === locate);
    if (ordinal < 0) return;
    ordered[ordinal].ordinal = ordinal;
    offset = ordinal - ordinal % Math.min(limit, mapPage);
  }
  const largest = !offset ? ordered.filter(child => child.folder)
    .sort((a, b) => b.files - a.files).slice(0, 6)
    .map(child => ({ ...entry(child), ordinal: ordered.indexOf(child) })) : [];
  const quarter = neighbourhood(plan, directory), entrance = plan.entrances.get(directory);
  return {
    partial, count, total: ordered.length, largest, offset, directoryRevision: directoryRevision(ordered, plan),
    hills: plan.hills, ...(entrance && { entrance }),
    ...(quarter && { neighbourhood: { ...quarter, files: whole.files, changed: whole.changed, extension: commonest(whole.types) } }),
    entries: entryPage(ordered, offset, limit, entry),
  };
}

const measureEntries = (root, entries) => Effect.forEach(entries, entry => Effect.tryPromise(async () => {
  if (entry.folder || source(entry.path)) return;
  const path = join(root, entry.path);
  if (await physicalPath(path) !== path) return;
  const stat = await lstat(path);
  if (stat.isFile() && Number.isSafeInteger(stat.size)) entry.bytes = stat.size;
}).pipe(Effect.ignore), { concurrency: sample.concurrency, discard: true });

/** The address a reader gives a checkout. Whoever opens the entrance can check it leads to the same one. */
const checkoutAddress = (environmentId, path) => digest(JSON.stringify([environmentId, resolve(path)]));
const memberIndex = (rows, environmentId) => new Map(rows.map(({ path, kind, checkout, closed }) => [path, {
  kind, ...(checkout && { checkoutId: checkoutAddress(environmentId, checkout.root), generation: checkout.checkoutId }),
  ...(closed && { closed }),
}]));

/** The project's folder can disappear at any time. That fails the read, not the worker. */
const physicalFolder = path => Effect.try({ try: () => physicalPathSync(path), catch: error => error });

// A directory census uses Git's index and visible paths, independent of the
// bounded symbol sample. No file bodies or checkout paths go into a map frame.
/** Project only the branch tips and current checkout that T3 admitted. */
function hostedTips({ head, defaultRef, divergence, refs }, checkoutId) {
  const nameOf = ref => ref?.startsWith('refs/heads/') ? ref.slice(11) : null;
  const branch = nameOf(head.ref);
  const shortRef = ref => ref?.replace(/^refs\/(heads|remotes)\//, '') ?? null;
  const baseline = shortRef(defaultRef?.ref);
  const primary = nameOf(defaultRef?.ref);
  const current = { name: branch, checkoutId, worktree: null, current: true, prunable: false };
  const local = new Map(refs.map(({ ref, at }) => [nameOf(ref), at]));
  const rows = [current, ...[...local.keys()].filter(name => name && name !== branch)
    .map(name => ({ name, checkoutId: null, worktree: null, current: false, prunable: false }))];
  return { branch, baseline, rows: rows.map(row => ({
    ...row, primary: row.name !== null && row.name === primary, at: local.get(row.name) ?? null,
    ahead: row.current ? divergence?.ahead ?? null : null,
    behind: row.current ? divergence?.behind ?? null : null,
    ...(row.current && divergence && divergence.ref !== defaultRef?.ref && { divergenceRef: shortRef(divergence.ref) }),
  })) };
}

/** Feed status into the same relocation analysis as the standalone working diff. */
function workingMoves(changes) {
  const rows = [];
  for (const { path, previousPath, index, working } of changes) {
    if (!admitted(path) || (previousPath !== null && !admitted(previousPath))) continue;
    if (previousPath && (index === 'R' || working === 'R')) {
      if (working === 'D') rows.push('D', previousPath);
      else rows.push('R', previousPath, path);
    } else {
      const status = working === 'D' || index === 'D' ? 'D' : index === 'A' || index === '?' ? 'A' : 'M';
      rows.push(status, path);
    }
  }
  return rows.length ? rows.join('\0') + '\0' : '';
}

const survey = Effect.fn('TraceDecay.survey')(function* (
  { root, commonDirectory, physicalCheckoutId, checkoutPath, registeredRoot, workspaceRoot, projectFolder, land, selection, withheld },
  { directory, offset, branches, environmentId, search = '', filesOnly = false, locate, standalone, worktreeId },
) {
  search = search.trim().toLowerCase();
  /** The name that development builds saved this checkout's own map under. */
  const checkoutName = id => digest(JSON.stringify([environmentId, land.projectId, id]));
  const placed = !branches && !search && !filesOnly;
  const home = homeOf(environmentId, land.projectId, commonDirectory);
  // The host says whether this read names a place in the project. A thread's own worktree does not.
  const member = selection?.member === 'repository' ? memberKey(yield* physicalFolder(projectFolder), root) : selection?.member && '';
  const mark = selection || !standalone ? yield* folderMark(commonDirectory) : undefined;
  if (selection?.seek !== undefined) return yield* Effect.fail(new MapAsk({ stands: mark === selection.seek }));
  const bound = yield* HostGit;
  if (bound && standalone) return invalidInput;
  const host = bound?.submodule ? undefined : bound;
  const hostSnapshot = host ? yield* Effect.cached(readHostGit(host, checkoutPath).pipe(Effect.map(evidence => evidence.snapshot))) : null;
  const checkout = placed && selection ? {
    id: mark,
    /** Whether a Git folder still stands anywhere in the project's folder. */
    seek: id => Effect.flatMap(physicalFolder(projectFolder), folder => seekCheckout(folder, id)),
    commits: () => hostSnapshot
      ? Effect.map(hostSnapshot, ({ head, defaultRef }) => [...new Set([defaultRef?.oid, head.oid].filter(Boolean))])
      : markCommits(root),
    holds: commit => holdsCommit(root, commit),
    shallow: () => hostSnapshot ? Effect.map(hostSnapshot, snapshot => snapshot.shallow) : isShallow(root),
    linked: () => isLinked(root, commonDirectory),
    /** Whether the project's own folder is a worktree of this repository. */
    inProjectFolder: () => repository(projectFolder).pipe(
      Effect.map(own => own?.commonDirectory === commonDirectory), Effect.orElseSucceed(() => false)),
  } : undefined;
  const checkouts = host ? Effect.succeed([checkoutName(physicalCheckoutId)]) : Effect.gen(function* () {
    // The project's own checkout, then its worktrees in Git's order.
    const listed = (yield* worktreeList(root)).split('\0')
      .filter(line => line.startsWith('worktree ')).map(line => line.slice(9));
    const found = [];
    for (const path of new Set([registeredRoot, ...listed])) {
      const checkout = yield* repository(path).pipe(Effect.orElseSucceed(() => null));
      if (checkout?.commonDirectory === commonDirectory) found.push(checkoutName(checkout.checkoutId));
    }
    return [...new Set(found)];
  });
  // Ask first. A map that has to be fetched or cannot be read ends the survey before Git lists anything.
  let chart = placed ? yield* land.desk({ selection, home, folder: commonDirectory, member, checkout, checkouts }) : undefined;
  if (!branches && directory) {
    const folder = join(root, directory);
    const valid = yield* Effect.tryPromise(async () =>
      await physicalPath(folder) === folder && (await lstat(folder)).isDirectory()).pipe(Effect.orElseSucceed(() => false));
    if (!valid) return checkoutChanged;
  }
  const run = (...args) => git(root, args);
  const id = (path) => checkoutAddress(environmentId, path);
  const checkoutId = id(checkoutPath);
  const noMatch = Effect.catchIf(error => error.code === 1, () => Effect.succeed(null));
  const branchOf = run('symbolic-ref', '--quiet', '--short', 'HEAD').pipe(Effect.map(s => s.trim()), noMatch);
  const refsOf = run(
    'for-each-ref',
    '--format=%(refname)%00%(committerdate:unix)%00%(symref)' + (standalone && branches ? '%00%(objectname)' : ''),
    'refs/heads',
    'refs/remotes/origin/HEAD',
  );
  const treesOf = worktreeList(root);
  const listPaths = Effect.all([
    run('ls-files', '--cached', '--others', '--exclude-standard', '-t', '-z'),
    run('ls-files', '--deleted', '-z'),
  ], { concurrency: sample.concurrency });
  let evidence, branch, baseline, head, shallow, rows, local, elsewhere = [], inventory, distances;
  let partial = false;
  if (hostSnapshot) {
    evidence = yield* hostSnapshot;
    if (worktreeId !== undefined && evidence.association.worktreeId !== worktreeId) return checkoutChanged;
    ({ branch, baseline, rows } = hostedTips(evidence, checkoutId));
    ({ shallow, partial } = evidence);
    head = evidence.head.oid;
    local = new Map(rows.map(row => [row.name, row.at]));
  } else {
    const [localHead, localBranch, refs, trees, localShallow] = yield* Effect.all([
      readHead(root), branchOf, refsOf, treesOf, isShallow(root),
    ], { concurrency: sample.concurrency });
    let base = null;
    local = new Map();
    for (const line of refs.trimEnd().split('\n')) {
      const [ref, date, target] = line.split('\0');
      if (ref === 'refs/remotes/origin/HEAD' && target?.startsWith('refs/remotes/origin/')) base = target;
      if (ref.startsWith('refs/heads/')) local.set(ref.slice(11), Number(date) * 1000 || null);
    }
    if (!base) base = ['refs/heads/main', 'refs/heads/master'].find((ref) => local.has(ref.slice(11))) ?? null;
    baseline = base?.replace(/^refs\/(heads|remotes)\//, '') ?? null;
    const baseBranch = base?.replace(/^refs\/(heads\/|remotes\/origin\/)/, '') ?? null;
    rows = [];
    const checked = new Set();
    for (const block of trees.split('\0\0')) {
      const [entry, ...info] = block.split('\0');
      if (!entry.startsWith('worktree ') || info.includes('bare')) continue;
      const path = entry.slice(9);
      const name = info.find((line) => line.startsWith('branch refs/heads/'))?.slice(18) ?? null;
      if (name) checked.add(name);
      const rowRoot = resolve(path);
      const current = rowRoot === root;
      const suppliedPath = rowRoot === registeredRoot ? workspaceRoot : path;
      const prunable = info.some((line) => line === 'prunable' || line.startsWith('prunable '));
      if (!current && !prunable) elsewhere.push(path);
      rows.push({
        name,
        checkoutId: current ? checkoutId : id(suppliedPath),
        worktree: basename(path).slice(0, 255),
        current,
        prunable,
      });
    }
    for (const name of local.keys()) {
      if (!checked.has(name))
        rows.push({ name, checkoutId: null, worktree: null, current: false, prunable: false });
    }
    head = localHead;
    branch = localBranch;
    shallow = localShallow;
    inventory = [refs, trees];
    distances = Effect.fnUntraced(function* (window) {
      const delta = new Map();
      const compare = window.flatMap((row) => (row.name && local.has(row.name) ? ['refs/heads/' + row.name] : []));
      let partial = false;
      if (base && compare.length) {
        yield* Effect.gen(function* () {
          const oid = (yield* run('rev-parse', '--verify', base)).trim();
          const output = yield* run('for-each-ref', '--format=%(refname)%00%(ahead-behind:' + oid + ')', ...compare);
          for (const line of output.trimEnd().split('\n')) {
            const [ref, distance] = line.split('\0');
            if (!/^\d+ \d+$/.test(distance)) continue;
            if (!compare.includes(ref)) continue;
            const [ahead, behind] = distance.split(' ').map(Number);
            if (ahead && behind) {
              const common = yield* run('merge-base', oid, ref).pipe(noMatch);
              if (!common) continue;
            }
            delta.set(ref.slice(11), { ahead, behind });
          }
        }).pipe(Effect.orElseSucceed(() => {
          // Older Git versions lack ahead-behind. A missing comparison is not zero.
          partial = true;
        }));
      }
      return { delta, partial, baseBranch };
    });
  }
  const visible = rows
    .filter((row) => {
      if (!row.name || logicalPath(row.name))
        // The dashboard hides folder names, so a search there must not confirm one.
        return !branches || !search || [row.name, standalone ? null : row.worktree].some(name => name?.toLowerCase().includes(search));
      partial = true;
      return false;
    })
    .sort(
      (a, b) =>
        Number(b.current) - Number(a.current) ||
        Number(b.prunable) - Number(a.prunable) ||
        Number(!a.worktree) - Number(!b.worktree) ||
        (local.get(a.name) ?? Infinity) - (local.get(b.name) ?? Infinity) ||
        (a.name ?? '').localeCompare(b.name ?? ''),
    );
  const worktrees = visible.filter((r) => r.current || r.worktree);
  const window = branches ? visible.slice(offset, offset + 12) : worktrees.slice(0, 12);
  if (!branches && worktrees.length > window.length) partial = true;
  let tips = window;
  if (distances) {
    const result = yield* distances(window);
    partial ||= result.partial;
    tips = window.map(row => ({
      ...row, at: local.get(row.name) ?? null, primary: !!row.name && row.name === result.baseBranch,
      ahead: null, behind: null, ...result.delta.get(row.name),
    }));
  }
  let entries = [], largest = [], revision, entrance, quarter, hills, planned;
  let pageOffset = offset;
  let ordering, members;
  if (standalone && branches) ordering = visible.map(row => [row.name, row.checkoutId]);
  const changes = [];
  let total = visible.length;
  let count = 0;
  if (!branches) {
    const diff = [
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--name-status',
      '--find-renames=60%',
      '-l200',
      '-z',
    ];
    const [listing, working, committed] = yield* Effect.all([
      evidence ? checkoutIndex(root) : listPaths,
      evidence ? Effect.succeed(workingMoves(evidence.changes)) : head ? run(...diff, head, '--') : Effect.succeed(''),
      head
        ? run(
            '-c',
            'log.showRoot=false',
            'log',
            '--first-parent',
            '--max-count=16',
            '--diff-merges=first-parent',
            '--format=%x00%ct',
            '--no-notes',
            '--no-show-signature',
            '--no-ext-diff',
            '--no-textconv',
            '--name-status',
            '-z',
            '--find-renames=60%',
            '-l200',
            head,
            '--',
          ).pipe(Effect.orElseSucceed(() => {
            // A very large commit can exceed the bounded Git output buffer.
            // Keep the live census and working changes usable without that history.
            partial = true;
            return '';
          }))
        : Effect.succeed(''),
    ], { concurrency: sample.concurrency });
    const paths = new Set();
    const untracked = new Set();
    if (evidence) {
      for (const path of listing.tracked) paths.add(path);
      for (const { path, index, working } of evidence.changes) {
        if (index === '?') untracked.add(path);
        else if (working === 'D') paths.delete(path);
      }
      for (const path of untracked) paths.add(path);
      inventory = [[...paths].join('\0'), [...untracked].join('\0')];
    } else {
      const [listed, deleted] = listing;
      for (const item of listed.split('\0')) {
        if (!item) continue;
        const path = item.slice(2);
        paths.add(path);
        if (item.startsWith('? ')) untracked.add(path);
      }
      for (const path of deleted.split('\0')) paths.delete(path);
      inventory = listing;
    }
    const found = yield* checkoutMembers(root, withheld, untracked, evidence ? listing : undefined);
    partial ||= found.partial;
    members = memberIndex(found.rows, environmentId);
    for (const path of untracked) if (path.endsWith('/')) paths.delete(path);
    dropMemberFiles(paths, members);
    for (const path of members.keys()) paths.add(path);
    const recent = recentMoves(paths, working, committed, search);
    const { changed } = recent;
    partial ||= recent.partial;
    changes.push(...recent.changes);
    // The current census owns every name. Only the lots come from the map,
    // which outlives this process, this checkout and the relocation window.
    if (chart) {
      const key = createHash('sha256').update(inventory[0]).update('\0').update(inventory[1]).update('\0' + [...members.keys()].join('\0')).digest('hex');
      let current;
      const census = () => current ??= [...paths].filter(admitted);
      if (chart.resolve) chart = yield* chart.resolve(census());
      const prior = land.current?.home === home && land.current.root === root && land.current.map === chart.map ? land.current : undefined;
      if (prior?.key === key) planned = { ...prior, chart };
      else {
        census();
        const { map, owner } = chart, salt = map?.salt ?? chart.salt, name = nameIn(salt);
        let held;
        // A repository that may be another one takes no lot from the files of this map.
        if (chart.unsure) held = () => true;
        else if (map && chart.shared && mustGiveUp(map, current, name))
          // The host scoped this read to one checkout. An unobserved checkout may still hold an address.
          held = host ? () => true : yield* heldElsewhere(elsewhere, name);
        planned = { key, home, root, chart, ...placeOn(map, current, { salt, owner, held, name, history: arrivals(current, untracked, recent) }) };
      }
    }
    const page = directoryEntries(paths, directory, changed, search, offset, filesOnly, locate, planned?.survey, members, standalone?.limit);
    if (!page) return invalidInput;
    partial ||= page.partial;
    ({ count, total, largest, entries, offset: pageOffset, directoryRevision: revision, entrance, neighbourhood: quarter, hills } = page);
    ordering = revision ?? page.orderedFiles;
    // Keep a physical scale for non-code doors (stylesheets, assets, docs).
    // Inspect only the visible page of this Git checkout, without opening
    // files or following links to another location.
    yield* measureEntries(root, entries);
  }
  let next, generation;
  if (standalone) {
    const current = yield* (branches ? Effect.all([refsOf, treesOf], { concurrency: sample.concurrency }) : listPaths);
    if (inventory.some((snapshot, index) => snapshot !== current[index])) return staleRead;
    // A replacement checkout can have the same path, HEAD and visible entries.
    generation = digest(JSON.stringify([
      'survey-v1', physicalCheckoutId, head, branch, directory, branches, search, filesOnly, inventory, ordering,
      ...(members?.size ? [[...members]] : []),
    ]));
    if (offset > 0 && standalone.continuation !== surveyCursor(generation, offset).continuation) return staleRead;
    const nextOffset = pageOffset + (branches ? tips.length : entries.length);
    next = nextOffset < total ? surveyCursor(generation, nextOffset) : null;
  }
  if (!host && (head !== (yield* readHead(root)) || branch !== (yield* branchOf)))
    return standalone ? staleRead : checkoutChanged;
  const result = {
    checkoutId,
    ...(!standalone && { repository: mark }),
    branch,
    baseline,
    tips,
    largest,
    entries,
    count,
    total,
    ...(revision !== undefined && { directoryRevision: revision }),
    ...(entrance && { entrance }),
    ...(quarter && { neighbourhood: quarter }),
    ...(hills?.length && { hills }),
    ...(next !== undefined && { next, generation }),
    changes,
    partial,
    observedAt: yield* Clock.currentTimeMillis,
    head: head ?? null,
    shallow,
  };
  while (Buffer.byteLength(JSON.stringify(result)) > resultBytes && changes.length) {
    result.partial = true;
    const { from } = changes.pop();
    while (changes.at(-1)?.from === from) changes.pop();
  }
  if (Buffer.byteLength(JSON.stringify(result)) > resultBytes) return tooLarge;
  if (planned) land.pending = planned;
  return result;
});

const lineageSymbolLimit = 64;
const lineageSpanLimit = 32;

function validLineage(value) {
  return logicalPath(value?.filePath) &&
    (value.symbol === undefined || (typeof value.symbol === 'string' && value.symbol.trim() && value.symbol.length <= 512)) &&
    Array.isArray(value.postimages) && value.postimages.length <= 64 &&
    value.postimages.every(row => Number.isSafeInteger(row?.startLine) && row.startLine > 0 &&
      Number.isSafeInteger(row.lineCount) && row.lineCount > 0 && row.lineCount <= 2048 &&
      (row.changedLines === undefined || (Array.isArray(row.changedLines) && row.changedLines.length <= lineageSpanLimit &&
        row.changedLines.every(line => Number.isSafeInteger(line) && line >= row.startLine && line < row.startLine + row.lineCount))) &&
      typeof row.digest === 'string' && /^[a-f0-9]{64}$/.test(row.digest));
}

// Match exact saved lines, including terminators. Duplicate context is not
// sufficient to attribute a change to any one occurrence.
function verifyPostimages(bytes, requests) {
  const lines = [0];
  for (let i = 0; i < bytes.length; i++) if (bytes[i] === 10) lines.push(i + 1);
  if (lines.at(-1) !== bytes.length) lines.push(bytes.length);
  return requests.map(({ startLine, lineCount, digest: expected }) => {
    const start = lines[startLine - 1], end = lines[startLine - 1 + lineCount];
    if (end === undefined) return 'historical';
    const window = bytes.subarray(start, end);
    if (digest(window) !== expected) return 'historical';
    if (window.at(-1) === 10) {
      // A leading LF also proves the start boundary. Check BOF separately.
      if (start && bytes.subarray(0, window.length).equals(window)) return 'ambiguous';
      const bordered = Buffer.concat([Buffer.from('\n'), window]);
      const first = bytes.indexOf(bordered);
      if (first >= 0 && (first !== start - 1 || bytes.indexOf(bordered, first + 1) >= 0)) return 'ambiguous';
    }
    return 'matched';
  });
}

const prioritizeLineage = Effect.fn('TraceDecay.prioritizeLineage')(function* (native, request, states, selected) {
  // Take one line per verified hunk before spending more work on larger edits.
  const matched = request.postimages.filter((_, i) => states[i] === 'matched');
  if (!matched.length) return selected.symbols;
  const lines = new Set();
  for (let i = 0; i < lineageSpanLimit && lines.size < lineageSymbolLimit; i++) {
    for (const { startLine, lineCount, changedLines } of matched) {
      if (i >= (changedLines?.length ?? lineCount)) continue;
      lines.add(changedLines?.[i] ?? startLine + i);
      if (lines.size === lineageSymbolLimit) break;
    }
  }
  // Reuse the sealed single-file index. Bound both native calls and total
  // additional rows, including duplicate occurrences across changed lines.
  const rows = new Map();
  const lastStart = selected.symbols.at(-1).startLine;
  let remaining = lineageSymbolLimit;
  for (const line of lines) {
    let candidates = selected.symbols;
    // Native rows are ordered by declaration start. A page can split a line.
    if (line >= lastStart && remaining) {
      const focus = yield* native(engine => engine.selectProjectCodeV1('symbols', remaining, 1, request.filePath, undefined, { line }));
      remaining -= focus.symbols.length;
      if (focus.state !== 'not-required' || focus.truncated || focus.files.length !== 1 ||
          focus.files[0].path !== request.filePath || focus.files[0].digest !== selected.files[0].digest) continue;
      candidates = focus.symbols;
    }
    for (const row of candidates) {
      if (row.startLine <= line && line <= row.endLine) rows.set(row.id, row);
    }
  }
  for (const row of selected.symbols) rows.set(row.id, row);
  return [...rows.values()].slice(0, lineageSymbolLimit);
});

function unavailableLineage(checkoutPath, filePath, failure = unreadable) {
  return { checkoutPath, filePath, ...failure, digest: null,
    symbolsComplete: false, symbols: [], postimages: [] };
}

// A file proof needs neither a repository grep nor a project-wide rebuild.
// Keep its short-lived index independent of the retained navigation generation.
const proveLineage = Effect.fn('TraceDecay.proveLineage')(function* (root, checkoutPath, request, native, confirmSample, own) {
  const { filePath, symbol, postimages } = request;
  const empty = unavailableLineage(checkoutPath, filePath);
  if (!(yield* own([{ path: filePath }])).length) return empty;
  const names = yield* git(root, ['--literal-pathspecs', 'ls-files', '--cached', '--others',
    '--exclude-standard', '-z', '--', filePath]).pipe(Effect.orElseSucceed(() => null));
  if (names === null) return empty;
  if (!names.split('\0').includes(filePath)) {
    if (yield* sourceHost(root)) return { ...empty, ...missingFile, state: 'missing' };
    return yield* Effect.promise(() => lstat(join(root, filePath)).then(() => empty, error =>
      error.code === 'ENOENT' ? { ...empty, ...missingFile, state: 'missing' } : empty));
  }
  const head = yield* readHead(root);
  const sourceRead = yield* Effect.result(readSource(root, filePath, { raw: true }));
  if (sourceRead._tag === 'Failure') return sourceRead.failure.code === 'ENOENT' ? { ...empty, ...missingFile, state: 'missing' } : empty;
  const file = sourceRead.success;
  if (!file) return empty;
  const snapshot = { head, files: [file] };
  const proof = { checkoutPath, filePath, symbolsComplete: false, symbols: [], state: 'verified', digest: file.sha, postimages: verifyPostimages(file.source, postimages) };
  // Hunk digests describe bytes. Malformed text cannot supply symbol coordinates.
  if (source(filePath) && isUtf8(file.source)) {
    const text = file.source.toString('utf8');
    const { coverage } = yield* native(engine => engine.index([
      { path: filePath, source: text, pathRank: 0 },
    ], head));
    const selected = yield* native(engine => engine.selectProjectCodeV1('symbols', lineageSymbolLimit, 1, filePath, symbol));
    const view = sourceEvidence(selected.files, snapshot).get(filePath);
    if (view && selected.state === 'not-required') {
      const extracted = coverage.filesIndexed === 1 && !coverage.filesPartial && !coverage.filesUnsupported;
      proof.symbolsComplete = extracted && !selected.truncated;
      const rows = extracted && selected.truncated && selected.symbols.length === lineageSymbolLimit && symbol === undefined
        ? yield* prioritizeLineage(native, request, proof.postimages, selected)
        : selected.symbols;
      for (const row of rows) {
        const node = row.path === filePath && displaySymbol(row, view);
        if (!node || (symbol && symbol !== node.name && symbol !== node.qualifiedName)) {
          proof.symbolsComplete = false;
          continue;
        }
        const { id, name, qualifiedName, startLine, endLine, startColumn, endColumn } = node;
        proof.symbols.push({ id, name, qualifiedName, startLine, endLine, startColumn, endColumn });
      }
      while (proof.symbols.length && Buffer.byteLength(JSON.stringify(proof)) > resultBytes) {
        proof.symbols.pop();
        proof.symbolsComplete = false;
      }
    }
  }
  return (yield* verified(root, snapshot, confirmSample)) ? proof : unavailableLineage(checkoutPath, filePath, checkoutChanged);
});

function folderBinding(root) {
  try {
    if (isAbsolute(root) && physicalPathSync(root) === root &&
        !lstatSync(join(root, '.git'), { throwIfNoEntry: false })) return directoryIdentity(root);
  } catch {}
  return null;
}

// Without Git there is no revision, ignore rule or change to report. The names
// and sizes are the folder's own, and `partial` says that they prove no more.
const workspacePage = Effect.fn('TraceDecay.workspacePage')(function* ({ root, identity, land, withheld }, query) {
  const { directory, offset, branches, environmentId, filesOnly = false, locate, standalone } = query;
  const search = (query.search ?? '').toLowerCase().trim();
  const visible = part => !part.startsWith('.') && part !== 'node_modules';
  if (!identity || branches || (directory && !directory.split('/').every(visible))) return invalidInput;
  const folder = join(root, directory);
  const present = () => Effect.sync(() => {
    try { return folderBinding(root) === identity && physicalPathSync(folder) === folder && directoryIdentity(folder); } catch { return false; }
  });
  const before = yield* present();
  if (!before) return missingFile;
  const { files, empty, limited, rows } = yield* folderCensus(root, withheld);
  const members = memberIndex(rows, environmentId);
  // A trailing slash reserves the empty folder’s entrance in the plan. It cannot
  // name a file and never appears as one in a count, search or file listing.
  const paths = new Set([...files, ...members.keys(), ...empty.map(path => path + '/')]);
  let planned;
  if (!search && !filesOnly) {
    const home = homeOf(environmentId, land.projectId, root), key = digest(JSON.stringify([...paths]));
    const chart = yield* land.desk({ home });
    const prior = land.current?.home === home && land.current.map === chart.map ? land.current : undefined;
    planned = prior?.key === key ? { ...prior, chart }
      : { key, home, root, chart, ...placeOn(chart.map, [...paths], { salt: chart.map?.salt ?? chart.salt, history: [] }) };
  }
  const page = directoryEntries(paths, directory, new Set(), search, offset, filesOnly, locate, planned?.survey, members, standalone?.limit);
  if (!page) return invalidInput;
  yield* measureEntries(root, page.entries);
  if ((yield* present()) !== before) return standalone ? staleRead : checkoutChanged;
  const { count, total, largest, entries, directoryRevision: revision, orderedFiles, entrance: gate, neighbourhood: quarter, hills } = page;
  let next, generation;
  if (standalone) {
    generation = digest(JSON.stringify(['folder-v1', root, identity, directory, search, filesOnly, revision ?? orderedFiles, [...members]]));
    if (offset > 0 && standalone.continuation !== surveyCursor(generation, offset).continuation) return staleRead;
    const nextOffset = page.offset + entries.length;
    next = nextOffset < total ? surveyCursor(generation, nextOffset) : null;
  }
  const result = {
    source: 'workspace', checkoutId: checkoutAddress(environmentId, root), branch: null, head: null,
    baseline: null, shallow: false, partial: true, observedAt: yield* Clock.currentTimeMillis, tips: [], largest, changes: [],
    ...(gate && { entrance: gate }), ...(quarter && { neighbourhood: quarter }), ...(hills?.length && { hills }),
    ...(limited && { fileLimit: maxFolderFiles }), ...(revision !== undefined && { directoryRevision: revision }),
    ...(next !== undefined && { next, generation }), count, total, entries,
  };
  if (planned) land.pending = planned;
  return result;
});

function codeEngineOwner(api, projectId, limits) {
  verifyEngineAddon(api);
  return ownCodeEngines({ limits, open: root => new api.CodeEngine(projectId, digest(root)) });
}

export function createReader(project, addon, limits, cache) {
  const worker = createWorker(project, addon ? require(addon) : loadStagedEngine(), cache, limits, { standalone: true });
  return {
    ready: worker.ready, close: worker.close,
    query: (worktreePath, input) => worker.query({ worktreePath, input }),
    // The unsaved text of open files belongs to one read, so no reader ever holds it for the next.
    read: (worktreePath, input, editorDocuments) => worker.read({ worktreePath, input }, editorDocuments),
  };
}

// Names parsed for an answer that a deadline stopped, for one checkout at a
// time. They outlive the reader, because the standalone server closes a reader
// that was interrupted. File stamps show which names still hold.
let progress = { names: new Map() };
function unfinishedNames({ checkoutId }) {
  clearTimeout(progress.timer);
  if (progress.checkoutId !== checkoutId) progress = { checkoutId, names: new Map() };
  const { names } = progress;
  progress.timer = setTimeout(() => names.clear(), Duration.toMillis(readerIdleTime)).unref();
  return names;
}

function boundReader({ workspaceRoot, projectId, projectFolder = workspaceRoot }, api, owner, selection) {
  const { engines, cache, standalone } = owner;
  const validCodeResult = standalone ? validProjectCodeResult : validHostedCodeResult;
  const codeSymbol = (row, file) => displaySymbol(row, file, standalone);
  const { catalog, rankBatch } = api;
  let languages, placePage;
  const land = { desk: cache, projectId };
  const folder = folderBinding(workspaceRoot);
  // Undefined means Git was too slow to say. The next read asks again.
  let binding = selection ? Promise.resolve(selection) :
    owner.start(lookup(workspaceRoot).pipe(Effect.catch(() => Effect.succeed(undefined))));
  function present({ root, rootIdentity, commonDirectory, commonIdentity }) {
    try {
      return physicalPathSync(root) === root && directoryIdentity(root) === rootIdentity &&
        directoryIdentity(commonDirectory) === commonIdentity;
    } catch {
      return false; // A removed checkout no longer owns a retained generation.
    }
  }
  const retainedSlot = Effect.fn('TraceDecay.retainedSlot')(function* (checkout) {
    const slot = yield* engines.peek(checkout.root);
    if (slot && !sameCheckout(slot.current.checkout, checkout)) {
      yield* engines.release(checkout.root);
      return undefined;
    }
    return slot;
  });
  function close() {
    land.current = land.pending = undefined;
    placePage = undefined;
  }
  const query = (worktreePath, input, editorDocuments) => answer(worktreePath, input, editorDocuments).pipe(
    Effect.catchIf(error => error instanceof MapAsk, ({ reply }) => Effect.succeed(reply)),
    Effect.catchCauseIf(cause => !Cause.hasInterrupts(cause) &&
      Boolean(input?.codeSource || input?.projectCode || input?.codeLineage || input?.worldGraph || input?.worldPlaces || input?.survey),
      cause => Effect.sync(() => {
        const error = Cause.squash(cause);
        return isQueryFailure(error) ? error : failedRead(input, error);
      })));
  const answer = Effect.fn('TraceDecay.workerQuery')(function* (worktreePath, input, editorDocuments, replans = 8) {
    const graph = input?.worldGraph;
    if (graph !== undefined && !validWorldGraph(graph)) return invalidInput;
    land.pending = undefined;
    const reading = read(worktreePath, input, editorDocuments);
    const result = yield* input?.citedFiles === undefined ? reading :
      Effect.timeoutOrElse(reading, { duration: citedMs, orElse: () => Effect.succeed(timedOut) });
    if (isQueryFailure(result)) return graph ? unavailableGraph(graph, result) : result;
    if (graph) return validGraph(result) ? result : unavailableGraph(graph, internalFailure('graph', 'invalid-result'));
    if (input?.worldPlaces !== undefined && result?.state === 'stale') return staleRead;
    if (input?.worldPlaces !== undefined) {
      if (result?.checkpointInput !== undefined) {
        const { checkpointInput, ...place } = result;
        if (!input.worldPlaces.checkpointEvidence || !validCheckpointInput({ checkpointInput }) || !validPlaces(place))
          return internalFailure('places', 'invalid-result');
        return result;
      }
      return validPlaces(result) ? result : internalFailure('places', 'invalid-result');
    }
    if (input?.codeSource !== undefined) {
      if (Buffer.byteLength(JSON.stringify(result)) > resultBytes) return tooLarge;
      return validSourceResult(result) ? result : internalFailure('code-source', 'invalid-result');
    }
    if (input?.projectCode !== undefined) return validCodeResult(result) ? result : internalFailure('code', 'invalid-result');
    if (input?.survey !== undefined) {
      if (input.survey?.standalone && result === staleRead) return result;
      const valid = input.survey?.standalone ? validStandaloneSurvey : validSurvey;
      if (!valid(result)) return internalFailure('survey', 'invalid-result');
      const plan = land.pending;
      if (plan) {
        // Save only after the final checkout and reply checks. The host shows
        // no door before it is saved, or the page says that it is not.
        const kept = yield* plan.chart.keep(plan.map).pipe(Effect.catch(error => {
          land.current = plan;
          return Effect.fail(error);
        }));
        if (kept === false) {
          // Another dashboard placed this checkout's files first. Build on its lots.
          land.current = undefined;
          return replans ? yield* answer(worktreePath, input, editorDocuments, replans - 1) : checkoutChanged;
        }
        land.current = plan;
        // Land follows the map of a repository, so the host is told which one this is.
        const { id, unsure } = plan.chart;
        return { ...result, ...(kept?.unkept && { unkept: kept.unkept }), ...(id && { mapped: { id, ...(unsure && { unsure }) } }) };
      }
    }
    return result;
  });
  const read = Effect.fn('TraceDecay.workerRead')(function* (worktreePath, input, editorDocuments) {
    if (input?.codeSource !== undefined && (standalone || Object.keys(input).length !== 1 ||
        !validSourceQuery(input.codeSource) || !(yield* HostSources))) return invalidInput;
    const places = input?.worldPlaces;
    if (places !== undefined && (!validWorldPlaces(places) || Object.keys(input).length !== 1)) return invalidInput;
    if (input?.survey !== undefined && (!validSurveyInput(input.survey) || Object.keys(input).some(key => key !== 'survey' && key !== 'map') ||
        (input.map !== undefined && !validMapSelection(input.map)))) return invalidInput;
    // Only a caller that shows coverage limitations may ask for a partial search. Any other caller gets the timeout.
    const partial = input?.partial === true;
    if (input?.projectCode !== undefined && (!validQuery(input.projectCode) || Object.keys(input).length !== (partial ? 2 : 1))) return invalidInput;
    if (input?.worldGraph !== undefined && Object.keys(input).length !== 1) return invalidInput;
    if (input?.codeLineage !== undefined && Object.keys(input).length !== 1) return invalidInput;
    if (input?.memoryRank !== undefined) {
      const { query, tokens, candidates, now } = input.memoryRank;
      if (!projectId || !Array.isArray(candidates) ||
          candidates.length === 0 || candidates.length > 32 || typeof rankBatch !== 'function') return invalidInput;
      return yield* drain(signal => rankBatch(query, tokens, candidates, now, signal));
    }
    const code = input?.projectCode;
    if (input?.codeLineage !== undefined) {
      if (!validLineage(input.codeLineage)) return invalidInput;
    } else if (input?.citedFiles !== undefined) {
      if (Object.keys(input).length !== 1 || !validCitedPaths(input.citedFiles)) return invalidInput;
    } else if (!input?.codeSource && !code && !input?.worldGraph && !places && !input?.survey && (!impactPath(input?.path) ||
        (input.symbol !== undefined && (typeof input.symbol !== 'string' || !input.symbol.trim() || input.symbol.length > 256)))) {
      return { state: 'invalid-path' };
    }
    // T3 keys responses by the registered path. Keep file access, generations
    // and citations bound to the physical checkout, even through a symlink.
    let registered = yield* Effect.promise(() => binding);
    if (registered === undefined) {
      registered = yield* lookup(workspaceRoot);
      binding = Promise.resolve(registered);
    }
    if (!registered) {
      if (!folder || !input?.survey ||
          (worktreePath != null && worktreePath !== workspaceRoot)) return missingFile;
      return yield* localExclusions(projectFolder).pipe(
        Effect.flatMap(withheld => workspacePage({ root: workspaceRoot, identity: folder, land, withheld }, input.survey)),
        Effect.catch(error => Effect.succeed(failedRead(input, error))));
    }
    yield* engines.releaseWhere(({ current }) => !present(current.checkout));
    const checkoutPath = resolve(worktreePath ?? workspaceRoot);
    if (checkoutPath.length > 4096) return invalidInput;
    const boundCheckout = Effect.fn('TraceDecay.bindCheckout')(function* () {
      const main = yield* lookup(workspaceRoot);
      if (!sameCheckout(registered, main)) {
        yield* engines.releaseWhere(({ current }) => sameCommonDirectory(current.checkout, registered));
        return null;
      }
      if (worktreePath == null) return main;
      const linked = yield* lookup(worktreePath);
      if (linked && sameCommonDirectory(registered, linked)) return linked;
      // Release an invalidated physical checkout without disturbing its peers.
      // realpath also handles a registered alias whose target was replaced.
      let root = checkoutPath;
      try { root = physicalPathSync(worktreePath); } catch { /* The path was removed. */ }
      yield* engines.release(root);
      return null;
    });
    const checkout = selection ?? (yield* boundCheckout());
    if (!checkout || checkout.root.length > 4096) return missingFile;
    const { root } = checkout;
    let stillBound;
    // Check HEAD and sampled file identities after the final Git lookup.
    const confirmSample = (head, files, hostedHead) => boundCheckout().pipe(Effect.flatMap(current => {
      stillBound = sameCheckout(checkout, current);
      return stillBound ? stillSample(root, head, files, hostedHead) : Effect.succeed(false);
    }));
    const result = yield* readCheckout(checkout, checkoutPath, input, confirmSample, registered.root, editorDocuments).pipe(Effect.result);
    stillBound ??= sameCheckout(checkout, yield* boundCheckout());
    if (stillBound) return yield* Effect.fromResult(result);
    yield* engines.release(root);
    return input.codeLineage ? unavailableLineage(checkoutPath, input.codeLineage.filePath, checkoutChanged) : checkoutChanged;
  });

  const readCheckout = Effect.fn('TraceDecay.readCheckout')(function* (checkout, checkoutPath, input, confirmSample, registeredRoot, editorDocuments) {
    // A linked worktree of the project has the same repositories inside it.
    const asked = yield* Clock.currentTimeMillis;
    const withheld = yield* localExclusions(projectFolder,
      projectFolder === workspaceRoot && checkout.root !== registeredRoot ? checkout.root : undefined);
    const own = files => ownSample(checkout.root, files, withheld);
    if (input.survey) {
      return yield* survey({
        root: checkout.root, commonDirectory: checkout.commonDirectory, checkoutPath, registeredRoot, workspaceRoot, projectFolder, land,
        selection: input.map, physicalCheckoutId: checkout.checkoutId, withheld,
      }, input.survey);
    }
    const { root } = checkout;
    if (input.codeSource) return yield* workerSource(root, checkoutPath, input.codeSource,
      projectCode => query(checkoutPath, { projectCode }),
      (head, files) => verified(root, { head, files }, confirmSample).pipe(Effect.map(Boolean)));
    const code = input.projectCode;
    const graph = input.worldGraph;
    if (graph) {
      if (graph.checkoutId !== digest(JSON.stringify([graph.environmentId, checkoutPath]))) return invalidInput;
      if (graph.head !== ((yield* readHead(root)) ?? null)) return unavailableGraph(graph, checkoutChanged);
    }
    const previous = yield* retainedSlot(checkout);
    const retained = previous?.current;
    if (input.citedFiles) return yield* readCited(root, input.citedFiles, previous, own, confirmSample);
    if (input.worldPlaces) return yield* readPlaces(checkout, checkoutPath, input.worldPlaces, confirmSample, own);
    if (input.codeLineage) return yield* engines.temporary(root, native =>
      proveLineage(root, checkoutPath, input.codeLineage, native, confirmSample, own));
    if (code && !languages) {
      const { revision, languages: descriptors } = catalog();
      languages = { catalogRevision: revision, languages: descriptors
        .filter(row => row.extensions.some(ext => extensions.has(ext.toLowerCase()))).map(row => row.name) };
    }
    const compare = code?.operation === 'freshness';
    const focus = code ? code.filePath ?? code.symbol?.filePath ?? code.from?.filePath ?? code.to?.filePath : input.path;
    const inspect = compare || code?.operation === 'status';
    const path = inspect ? retained?.path : focus;
    const other = inspect ? retained?.other : code?.to?.filePath;
    // For path-only impact, prioritize files mentioning the module in an import.
    const module = path && posix.basename(path, posix.extname(path));
    const imported = module && module !== 'index' ? '/' + module : undefined;
    const words = code?.operation === 'search' ? searchTerms(code.text).terms : [];
    // Files that declare the joined name are likely to define the match.
    const joined = words.length > 1 ? [words.join(''), words.join('_')] : [];
    const terms = graph ? undefined : inspect ? retained?.terms : {
      literals: [
        ...words, !code?.filePath && code?.name, code?.symbol?.name, code?.from?.name, code?.to?.name,
        code ? (code.operation === 'affected' || code.direction === 'imported-by') && imported :
          input.symbol ?? imported,
      ].filter(value => typeof value === 'string' && value.trim() && !/[\0\n\r]/.test(value)),
      identifiers: [...words, ...joined, !code?.filePath && code?.name,
        ...[code?.symbol, code?.from, code?.to].map(selector => !selector?.filePath && selector?.name)]
        .filter(name => name && /^[A-Za-z_$][\w$]*$/.test(name)),
      search: code?.operation === 'search', limit: code?.limit ?? 50, only: code?.operation === 'symbols',
      walks: followed.has(code?.operation),
    };
    const withParser = use => {
      const scan = native => use(files => native(engine => engine.declarationNames(files)));
      return previous ? scan(work => engines.runNative(previous, work)) : engines.temporary(root, scan);
    };
    // A walk starts from its own file and follows names from there. A small
    // checkout fits in one sample, and a bare name has to be found first.
    // The symbols of one file need that file alone, which is a walk that goes nowhere.
    const alone = code?.operation === 'symbols' && path && source(path);
    const walks = code && (inspect ? retained?.walk !== undefined : alone || (followed.has(code.operation) && path && (!code.to || other)));
    // Every question about one declaration goes on from the last one's walk.
    const walkKey = code && JSON.stringify([code.filePath, code.lineRanges, code.symbol, code.from, code.to]);
    let walk = walks ? (inspect ? retained.walk : alone ? { starts: [path] } : retained?.walk?.key === walkKey ? resumed(retained.walk) :
      { key: walkKey, starts: [...new Set([path, other].filter(Boolean))], rounds: [] }) : undefined;
    const memo = new Map([['named', [focus, path, other]]]), mentions = mentionsIn(root, editorDocuments);
    // Nobody has asked about this checkout yet. Counting its declarations would mean parsing all of it.
    if (inspect && !retained?.agent && (yield* largerThanSample(root, memo))) {
      const { head, cached, others, note } = memo.get('listing');
      return projectReport(checkoutPath, code.operation, languages, { listed: cached.length + others.length, failed: 0, head, note });
    }
    const wordsBy = asked + wordMs;
    const sampleWalk = walk => captureWalk(root, walk, { retained, editorDocuments, own, memo, api, wordsBy, inspect });
    const subject = code?.symbol ?? code?.to;
    if (walk && followed.has(code.operation) && path)
      yield* Effect.all([largerThanSample(root, memo), searchAhead(root, walkNames({ name: subject?.name, path: subject?.filePath ?? path }), wordMs)], { concurrency: 2 });
    const unfinished = code && unfinishedNames(checkout);
    let snapshot = walk && (inspect || (yield* largerThanSample(root, memo))) ? yield* sampleWalk(walk) : (walk = undefined, yield* capture(root, path, { other, compare, allowMissing: inspect, partial: code?.operation === 'search' && input.partial === true, terms,
      api, wordsBy: followed.has(code?.operation) ? wordsBy : undefined, unfinished,
      withParser: code ? withParser : undefined,
      retained: graph && retained?.agent ? undefined : retained, visiblePaths: graph?.paths, editorDocuments, own }));
    if (graph && snapshot && graph.head !== (snapshot.head ?? null)) return unavailableGraph(graph, checkoutChanged);
    // A map may warm the engine before the first code query. Its visible
    // paths are not a project code roster to compare against a wider sample.
    // A search that ran out of time chose its files differently, so a different sample does not prove an edit.
    const incomparable = compare && (retained?.relevant?.timedOut || retained?.relevant?.unfinished) && snapshot?.fingerprint !== retained.fingerprint;
    if (incomparable) return timedOut;
    if (compare) return snapshot && (yield* confirmSample(snapshot.head, snapshot.files))
      ? projectReport(checkoutPath, code.operation, languages, snapshot, retained?.agent ? retained : undefined) : checkoutChanged;
    if (inspect && snapshot && !snapshot.files.length && !snapshot.failed) {
      if (!(yield* confirmSample(snapshot.head, snapshot.files))) return checkoutChanged;
      if (retained?.agent) yield* engines.release(root);
      return projectReport(checkoutPath, code.operation, languages, snapshot);
    }
    if (!snapshot || !snapshot.files.length || (!inspect && other && !snapshot.files.some(file => file.path === other))) {
      if (graph) return unavailableGraph(graph, missingFile, snapshot?.listed, snapshot?.candidates === 0);
      if (!code) return yield* unavailableImpact(root, path);
      const unsupported = [path, other].filter(name => name && !source(name));
      if (!unsupported.length || code.operation === 'path') return missingFile;
      yield* largerThanSample(root, memo);
      const { head, cached, others } = memo.get('listing'), listed = new Set([...cached, ...others]);
      return unsupported.every(name => listed.has(name))
        ? projectReport(checkoutPath, code.operation, languages, { listed: listed.size, failed: 0, head, unsupported }) : missingFile;
    }
    if (graph && retained?.agent && (retained.outline || retained.fingerprint !== snapshot.fingerprint)) {
      return yield* readMapSample(checkout, graph, snapshot, retained, confirmSample);
    }
    let sampleSelector = graph ? undefined : { agent: true, path, other, terms, declarations: snapshot.declarations,
      limited: snapshot.limited, listed: snapshot.listed, failed: snapshot.failed, relevant: snapshot.relevant, leftOut: snapshot.leftOut, walk };
    // A bare name was looked up in this same sample before. The engine still holds the walk that
    // followed from there, and indexing the sample again would only drop it.
    if (!walk && code && followed.has(code.operation) && retained?.walk?.key === walkKey && retained.walk.from === snapshot.fingerprint) {
      const held = resumed(retained.walk), sampled = yield* sampleWalk(held);
      if (sampled) {
        walk = held;
        snapshot = sampled;
        sampleSelector = { ...sampleSelector, relevant: snapshot.relevant, walk };
      }
    }
    // A search shows declarations only, so it needs no graph. When one sample holds
    // the whole checkout, the next question can use that graph.
    const outlined = Boolean(inspect ? retained?.outline : code?.operation === 'search' && snapshot.omitted > 0);
    const reused = retained?.fingerprint === snapshot.fingerprint && Boolean(retained.outline) === outlined;
    const hosted = yield* sourceHost(root);
    // The last check covers a sample that the engine already holds.
    if (hosted && !reused && !(yield* confirmSample(snapshot.head, snapshot.files))) return checkoutChanged;
    let slot = reused ? previous : yield* (outlined ? engines.outline : engines.index)(checkout, snapshot, sampleSelector);
    const native = use => engines.runNative(slot, use);
    // Until this question makes a generation of its own, the last one belongs to an earlier answer.
    const answered = retained?.generation;
    const walked = code && followed.has(code.operation) && (walk || (!graph && !path && snapshot.omitted > 0))
      ? yield* followWalk({ code, asked, key: walkKey, walk, sampled: snapshot, native, sampleWalk, index: next => Effect.gen(function* () {
        if (hosted && !(yield* confirmSample(next.snapshot.head, next.snapshot.files)))
          return yield* Effect.fail(Object.assign(new Error('Checkout changed before indexing'), { code: 'ESTALE' }));
        return yield* engines.index(checkout, next.snapshot, { ...sampleSelector, relevant: next.snapshot.relevant, walk: next.walk },
          slot.current.generation !== answered);
      }) }) : undefined;
    if (walked) {
      slot = walked.slot ?? slot;
      snapshot = walked.snapshot;
      sampleSelector = { ...sampleSelector, relevant: snapshot.relevant, walk: walked.walk };
    }
    const { current } = slot;
    // Identical samples can have distinct selectors. Refresh follows the most recent one.
    if ((reused || walked) && sampleSelector) Object.assign(current, sampleSelector);
    // Only the hints transferred to this generation can leave the unfinished scan.
    if (unfinished && code.operation !== 'status') {
      for (const [path, hint] of current.declarations ?? []) if (unfinished.get(path) === hint) unfinished.delete(path);
    }
    const verifySnapshot = verified(root, snapshot, confirmSample).pipe(Effect.tap(checked => Effect.sync(() => {
      const unread = new Set(current.indexed.coverage.notRead?.map(file => file.path));
      // A file the engine could not read needs text the next time it is indexed.
      current.sourceStamps = checked && new Map(checked.files.filter(file => !file.editor && (file.bytes || !unread.has(file.path)))
        .map(({ path, sha, size, stamp, bytes }) => [path, { path, sha, size, stamp, ...(bytes && { bytes, source: bytes.toString('utf8') }) }]));
    })));
    if (graph) return yield* readGraph(root, graph, snapshot, native, current.indexed, verifySnapshot);
    if (code) {
      if (code.operation === 'status') {
        // The native selector already owns the census. A first status read
        // needs neither graph rows nor a traversal across the addon boundary.
        const census = current.stats ? undefined : generationCensus(
          (yield* native(engine => engine.selectProjectCodeV1('status', 1, 1))).summary, current.indexedAt);
        if (!(yield* verifySnapshot)) return checkoutChanged;
        if (census) Object.assign(current, census);
        return projectReport(checkoutPath, code.operation, languages, snapshot, current);
      }
      if (walkDepths.has(code.operation)) {
        const selector = code.symbol ?? code.from ?? code;
        const clamp = line => line && Math.min(line, 0xffffffff);
        const { to } = code;
        const filter = { line: clamp(selector.line),
          ranges: code.lineRanges?.map(({ start, end }) => ({ start: clamp(start), end: clamp(end) })),
          to: to && { path: to.filePath, name: to.name, line: clamp(to.line) } };
        // The engine does not trace tests that together reach too much. Still resolve the symbol, and say that no test was looked for.
        const untraced = code.operation === 'tests' && current.indexed.coverage.testAttributionLimited;
        const operation = untraced ? 'callees' : code.operation;
        let member;
        const select = Effect.fn('TraceDecay.selectProjectCode')(function* (limit) {
          const page = () => native(engine => engine.selectProjectCodeV1(operation, limit,
            code.depth ?? walkDepths.get(code.operation), selector.filePath, selector.name, { ...filter, member }));
          let value = yield* page();
          if (!member && value.memberCalls) {
            const [method] = value.symbols;
            const language = value.files.find(file => file.path === method.path)?.language;
            member = memberPattern(method, language, value.memberCalls.sameNameCount);
            // The sample holds the files that can use this method, not every method of its name.
            if (member && snapshot.rustDeclarations && (yield* snapshot.rustDeclarations(method.name)) > 1) {
              member = undefined;
              value = { ...value, memberCalls: { ...value.memberCalls, sameNameCount: 2 } };
            }
            if (member) value = yield* page();
          }
          return value;
        });
        let limit = code.limit ?? 50;
        let selection = yield* select(limit);
        if (untraced && selection.state === 'matched') selection = { ...yield* select(limit = 1), truncated: true };
        const census = generationCensus(selection.summary, current.indexedAt);
        const depth = walkDepth(code);
        const report = projectReport(checkoutPath, code.operation, languages, snapshot, { ...current, ...census }, depth);
        const followsUses = followed.has(code.operation) && ['matched', 'not-required'].includes(selection.state);
        const rows = followsUses && !untraced ? walked?.rows ?? (yield* native(reachedBy(code))) : undefined;
        const gaps = rows && knownGaps(report, { selection, rows, stopped: walked?.stopped, depth, asked: code.depth, snapshot });
        // Other mentions are worth a look unless the walk already left files out.
        const followedAll = rows?.length && !walked?.stopped && !walkCoverage(snapshot.relevant, depth)?.omitted;
        if (selection.unresolvedImports) report.coverage.limitations.push(unresolvedImports);
        if (untraced) report.coverage.limitations.push(untracedTests);
        if (followed.has(code.operation) && selection.state === 'ambiguous') report.coverage.limitations.unshift(
          'Several declarations have this name, so no users were looked for. Ask again with the line of one of them.');
        if (code.operation === 'affected' || code.operation === 'impact') report.coverage.limitations.push(
          'Import edges indicate static dependencies. Only calls establish direct callers and test paths.');
        const checked = yield* verifySnapshot;
        if (!checked) return checkoutChanged;
        // Whoever asked for a route has it.
        if (followedAll && !(code.operation === 'path' && selection.pathSearch?.found))
          gaps.unshift(...yield* mentions({ code, asked, selection, rows, depth, walk: walked?.walk, files: checked.files, native, memo, current }));
        report.coverage.limitations.unshift(...gaps ?? []);
        while (limit > 0) {
          const rendered = fitAnswer(renderSelection(selection, report, checked, limit,
            code.depth ?? walkDepths.get(code.operation), codeSymbol));
          // T3 accepts 16 notes. The ones that say what is missing come first.
          if (rendered.coverage) rendered.coverage.limitations = rendered.coverage.limitations.slice(0, 16);
          const size = Buffer.byteLength(JSON.stringify(rendered));
          if (size <= resultBytes) {
            Object.assign(current, census);
            return rendered;
          }
          // The rows shown can be far fewer than the limit allows.
          const shown = Math.min(limit, Math.max(rendered.nodes.length, rendered.edges.length, rendered.selection.candidates.length));
          limit = Math.min(limit - 1, Math.floor(shown * resultBytes / size * 0.98));
          if (limit > 0) selection = yield* select(limit);
        }
        return tooLarge;
      }
      const facts = current.outline ?? (yield* native(engine => engine.facts(code.operation !== 'search')));
      const indexed = { ...current.indexed, coverage: factsCoverage(current.indexed.coverage, facts) };
      const unused = code.operation === 'dead-code'
        ? yield* unusedFunctions(root, [code.filePath], facts, indexed)
        : undefined;
      // An incomplete read cannot count the generation it came from.
      const census = generationCensus(facts.notRead?.length
        ? (yield* native(engine => engine.selectProjectCodeV1('status', 1, 1))).summary
        : { nodes: facts.symbols.length, edges: facts.relations.length, files: facts.files.length,
          indexedLanguages: [...new Set(facts.files.map(file => file.language))].sort(),
          pending: facts.unresolved.length }, current.indexedAt);
      const checked = yield* verifySnapshot;
      if (!checked) return checkoutChanged;
      if (unused?.ids.size) yield* excludeImplicitUses(native, facts, checked, unused);
      Object.assign(current, census);
      const report = projectReport(checkoutPath, code.operation, languages, snapshot, { ...current, indexed });
      return projectQuery(code, report, facts, checked, unused, codeSymbol);
    }
    const impact = yield* native(engine => engine.impact(input.path, input.symbol));
    if (!impact.sourceDigest) return { state: 'unindexed' };
    const moduleFacts = input.symbol === undefined ? yield* native(engine => engine.facts?.(true)) : undefined;
    const checked = yield* verifySnapshot;
    if (!checked) return { state: 'changed' };
    // A caller or test may live in a different file from the inspected symbol.
    // Bind each jump to the original bytes verified above, before applying the frame budget.
    for (const rows of [impact.symbols, impact.callers, impact.tests]) {
      for (const row of rows) row.sha256 = current.roster.get(row.path);
    }
    if (moduleFacts) qualifyDefinitions(input.path, impact.symbols, moduleFacts);
    const importers = moduleFacts && importingModules(input.path, moduleFacts, checked);
    const coverage = factsCoverage(impact.coverage, moduleFacts ?? {});
    return bounded({ state: 'ready', ...impact, coverage, ...(importers && { importers }), worktree: digest(checkout.root), digest: snapshot.files[0].sha,
      head: snapshot.head ?? null, omitted: snapshot.omitted, reused });
  });

  // A citation is judged by the bytes of its file. Finding the callers and tests of each one, as impact does,
  // samples and indexes the checkout once per file. The files that count are the same: listed by Git, in this
  // checkout, readable, and accepted by the engine. A large file is not parsed to find out whether it gives up on it.
  const readCited = Effect.fn('TraceDecay.readCitedFiles')(function* (root, cited, previous, own, confirmSample) {
    const head = yield* readHead(root);
    const names = yield* git(root, ['--literal-pathspecs', 'ls-files', '--cached', '--others',
      '--exclude-standard', '-z', '--', ...new Set(cited.flatMap(path => [path, ...manifestsAbove(path)]))]);
    const listed = new Set(names.split('\0')), suffixes = new Set(catalog().languages.flatMap(row => row.extensions));
    const ours = yield* own([...new Set(cited)].filter(path => listed.has(path) && source(path) && suffixes.has(placeSuffix(path)))
      .map(path => ({ path })));
    const manifests = new Map(ours.map(({ path }) => [path, manifestsAbove(path).find(name => listed.has(name))]));
    const paths = new Set([...manifests.keys(), ...[...manifests.values()].filter(Boolean)]);
    const read = yield* readSources(root, [...paths].map(path => ({ path })));
    const files = ours.flatMap(({ path }) => {
      const file = read.get(path)?.success;
      return file ? [{ ...file, manifest: read.get(manifests.get(path))?.success?.sha }] : [];
    });
    const [large, small] = [files.filter(file => file.size > citedParseBytes), files.filter(file => file.size <= citedParseBytes)];
    const parse = engine => engine.outline(small.map(({ path, source }) => ({ path, source })));
    const parsed = !small.length ? [] : (yield* previous ? engines.runNative(previous, parse) :
      engines.temporary(root, native => native(parse))).files.map(file => file.path);
    if (!(yield* confirmSample(head, [...read.values()].map(result => result.success).filter(Boolean)))) return checkoutChanged;
    return { state: 'cited-files', worktree: digest(root),
      files: [...large, ...small.filter(file => parsed.includes(file.path))]
        .map(({ path, sha, manifest }) => ({ path, digest: sha, ...(manifest && { manifest }) })) };
  });

  /** Where else in the checkout the names of a finished walk stand. */
  const mentionsIn = (root, editorDocuments) => Effect.fn('TraceDecay.findMentions')(function* ({ code, asked, selection, rows, depth, walk, files, native, memo, current }) {
    const budget = asked + wordMs - (yield* Clock.currentTimeMillis);
    if (budget <= 0) return ['There was no time left to look for other mentions. Ask again to continue.'];
    const followed = rows.filter(row => row.hop < depth);
    // The files of the answer were just read and checked. Nothing here opens them again.
    const sample = files.map(file => ({ ...file, source: file.source.toString() }));
    for (const file of sample) memo.set(file.path, file);
    const starts = walk?.starts ?? [...new Set(rows.filter(row => row.hop === 0).map(row => row.path))];
    const uses = yield* openUses(root, starts, { editorDocuments, api, memo });
    const { selector, filter } = walkSelector(code);
    const origins = new Set(rows.filter(row => row.hop === 0).map(row => JSON.stringify([row.path, row.qualifiedName])));
    const own = selection.symbols.filter(row => origins.has(JSON.stringify([row.path, row.qualifiedName])));
    // A declaration's own file always holds it, which is no use.
    const known = new Set(own.flatMap(row => [row.id, 'file:' + row.path]));
    const used = selection.nodes.some(id => !known.has(id));
    // An explanation parses every file that holds the name. The last one belongs to this graph,
    // and still holds while the files outside the graph that the engine read are the same.
    const explain = Effect.fn('TraceDecay.explainMentions')(function* (others) {
      const stamps = yield* sourceStamps(root, others);
      const key = stamps && JSON.stringify([code.operation, depth, selector.filePath, selector.name, filter,
        files.map(({ path, sha }) => [path, sha]), others, stamps]);
      if (key && current.explained?.key === key) return current.explained.account;
      const bytes = yield* readWordSources(root, others, undefined, false);
      const account = yield* native(engine => engine.account(code.operation, depth,
        sample.map(({ path, source }) => ({ path, source })), root, others, selector.filePath, selector.name, filter, bytes?.files));
      if (key && !account.unreadable.length) current.explained = { key, account };
      return account;
    });
    // T3 waits for the finished answer, so it cannot wait for a slow read of these files, nor for another search.
    return yield* openMentions({ root, operation: code.operation, selected: own, used, followed, sample, uses, budget, explain }).pipe(
      Effect.timeout(budget), Effect.catchIf(Cause.isTimeoutError, () => Effect.succeed(['There was no time to look for other mentions.'])));
  });

  // Ask the engine which declarations the walk has reached, add the files that
  // can use them, and repeat until the depth or the names run out.
  const followWalk = Effect.fn('TraceDecay.followWalk')(function* ({ code, asked, key: walkKey, walk, sampled, native, sampleWalk, index }) {
    const depth = walkDepth(code);
    const key = row => JSON.stringify([row.path, row.qualifiedName]);
    let slot, snapshot = sampled, rows, stopped = 'names', rate = walk?.rate ?? 0, size = 0;
    let rounds = walk?.rounds ?? [], seen;
    // The rate of an earlier question is what new files cost. The engine still holds the ones it read then.
    let held = rate ? sampled.files.reduce((total, file) => total + file.size, 0) : 0;
    // Files that found no room leave none for another round. Its rebuild would add next to nothing.
    const full = () => (walk?.bytes ?? Infinity) >= sample.walk.bytes && snapshot.relevant?.rounds?.slice(0, rounds.length).some(round => round.omitted);
    // Nobody looked for users yet. An answer that names none would pass for one that found none.
    const empty = () => !rounds.length && !rows.some(row => row.hop > 0);
    // Each round reaches at least one hop further.
    for (let round = 0; round <= depth; round++) {
      rows = yield* native(reachedBy(code));
      if (!walk) {
        const origins = [...new Set(rows.filter(row => row.hop === 0).map(row => row.path))];
        // Several declarations answer to the name. The caller has to choose one first.
        if (rows.filter(row => row.hop === 0).length !== 1) return undefined;
        walk = { key: walkKey, from: sampled.fingerprint, starts: [...origins, ...(code.operation === 'path' && code.from.filePath ? [code.from.filePath] : [])], rounds: [] };
      }
      if (code.operation === 'path' && rows.some(row => row.name === code.from.name && (!code.from.filePath || row.path === code.from.filePath))) { stopped = undefined; break; }
      if (!seen) {
        // Who can use a declaration depends on its kind and visibility. After an edit of
        // either, the walk goes on from the round before it.
        const now = new Map(rows.map(row => [key(row), row]));
        const changed = rounds.findIndex(({ declarations }) => declarations.some(row => {
          const current = now.get(key(row));
          return current && (current.kind !== row.kind || current.visibility !== row.visibility);
        }));
        if (changed >= 0) rounds = rounds.slice(0, changed);
        seen = new Set(rounds.flatMap(({ declarations }) => declarations.map(key)));
      }
      const fresh = rows.filter(row => row.hop < depth && !seen.has(key(row)) && !row.name.startsWith('<')).slice(0, roundNames);
      if (!fresh.length || full()) { stopped = undefined; break; }
      for (const row of fresh) seen.add(key(row));
      // A rebuild costs about as much per byte as the last one did.
      const until = roundDeadline(asked, empty(), { walkMs, wordMs });
      const affordable = Effect.map(Clock.currentTimeMillis, now => now > until ? 0 : rate ? held + (until - now) / rate : Infinity);
      const bytes = yield* affordable;
      if (bytes <= size) { stopped = 'time'; break; }
      // An edit can add declarations at a hop an earlier question already explored.
      const added = Array.from(Map.groupBy(fresh, row => row.hop), ([hop, declarations]) => ({ hop, declarations }));
      let next = { ...walk, bytes, rounds: [...rounds, ...added] };
      let grown = yield* sampleWalk(next).pipe(Effect.catchIf(Cause.isTimeoutError, () => Effect.sync(() => { stopped = 'time'; })));
      if (!grown) break;
      // Finding the files took time too. Take as many as there is still time for.
      const now = yield* affordable;
      if (now < grown.files.reduce((total, file) => total + file.size, 0)) {
        if (now <= size) { stopped = 'time'; break; }
        next = { ...next, bytes: now };
        grown = yield* sampleWalk(next);
        if (!grown) break;
      }
      walk = next;
      ({ rounds } = walk);
      const before = snapshot.fingerprint;
      snapshot = grown;
      size = grown.files.reduce((total, file) => total + file.size, 0);
      if (grown.fingerprint === before) continue;
      const began = yield* Clock.currentTimeMillis;
      slot = yield* index({ snapshot, walk });
      // Small samples mostly measure the fixed cost.
      if (size > sample.context.bytes) walk.rate = rate = ((yield* Clock.currentTimeMillis) - began) / size, held = 0;
    }
    if (stopped === 'time' && empty()) return yield* Effect.fail(new Cause.TimeoutError('No use was followed in time'));
    // Until a bare-name walk takes its first step, the initial name sample still owns the graph.
    return { slot, snapshot, rows, stopped, walk: walk.from && !rounds.length ? undefined : walk };
  });

  // Both the retained and temporary indexes review the full native sample
  // before the renderer drops nodes or edges.
  const readGraph = Effect.fn('TraceDecay.readGraph')(function* (root, graph, snapshot, native, indexed, verify) {
    const facts = yield* native(engine => engine.facts(true));
    const coverage = factsCoverage(indexed.coverage, facts);
    const unused = graph.reviewUnused ? yield* unusedFunctions(root, snapshot.files.map(file => file.path), facts, { ...indexed, coverage })
      .pipe(Effect.orElseSucceed(() => undefined)) : undefined;
    const checked = yield* verify;
    if (!checked) return unavailableGraph(graph, checkoutChanged);
    if (unused?.ids.size) yield* excludeImplicitUses(native, facts, checked, unused);
    return yield* Effect.tryPromise(() => repositoryGraph(graph, facts, checked, coverage, unused));
  });

  // Panning to a different sample must not replace the agent's retained index
  // or change the focus used by its next status or freshness query.
  const readMapSample = Effect.fn('TraceDecay.readMapSample')(function* (checkout, graph, snapshot, retained, confirmSample) {
    const key = digest(JSON.stringify([graph.checkoutId, [...graph.paths].sort(), snapshot.fingerprint, snapshot.listed,
      snapshot.failed, snapshot.omitted, snapshot.files.map(file => file.path)]));
    const verify = verified(checkout.root, snapshot, confirmSample);
    const stale = () => unavailableGraph(graph, checkoutChanged);
    // The review also depends on Git-visible text outside this sample.
    if (!graph.reviewUnused && retained.mapSample?.key === key) {
      if (!(yield* verify)) return stale();
      return { ...structuredClone(retained.mapSample.result), observedAt: Date.now() };
    }
    return yield* engines.temporary(checkout.root, native => Effect.gen(function* () {
      const indexed = yield* native(engine => engine.index(rankedSources(snapshot.files).map(
        ({ path, source, pathRank }) => ({ path, source, pathRank })), snapshot.head));
      const result = yield* readGraph(checkout.root, graph, snapshot, native, indexed, verify);
      if (!graph.reviewUnused && result.state === 'partial') retained.mapSample = { key, result: structuredClone(result) };
      return result;
    }));
  });

  // Null means that no native analyzer covers the file.
  const inspectDeclarations = Effect.fn('TraceDecay.inspectDeclarations')(function* (root, file, head) {
    const suffixes = new Set(catalog().languages.flatMap(row => row.extensions));
    if (!suffixes.has(placeSuffix(file.path))) return null;
    return yield* engines.temporary(root, native => Effect.gen(function* () {
      const { path } = file;
      yield* native(engine => engine.index([
        { path, source: file.source.toString('utf8'), pathRank: 0 }], head ?? undefined));
      const facts = yield* native(engine => engine.facts(false));
      const view = sourceEvidence(facts.files, { files: [file] }).get(path);
      return view ? nativePlaces(file, view, facts.symbols).definitions : null;
    }));
  });

  // The callers and tests that impact names, from a sample that leaves the agent's retained index alone.
  const readReach = Effect.fn('TraceDecay.readReach')(function* (root, request, confirmSample, own) {
    const { checkoutId, head, path, digest: sha, reach: symbol } = request;
    const name = symbol.split('::').at(-1);
    const snapshot = yield* capture(root, path, { own, api, terms: { literals: [name], identifiers: /^[A-Za-z_$][\w$]*$/.test(name) ? [name] : [] } });
    if (!snapshot) return missingFile;
    if (head !== (snapshot.head ?? null) || snapshot.files[0]?.sha !== sha) return staleRead;
    const impact = yield* engines.temporary(root, native => Effect.gen(function* () {
      yield* native(engine => engine.index(rankedSources(snapshot.files).map(
        ({ path, source, pathRank }) => ({ path, source, pathRank })), snapshot.head));
      return yield* native(engine => engine.impact(path, symbol));
    }));
    if (!impact.sourceDigest) return unreadable;
    if (!(yield* verified(root, snapshot, confirmSample))) return staleRead;
    const digests = new Map(snapshot.files.map(file => [file.path, file.sha]));
    const rows = list => list.slice(0, 64).map(({ path, name, line }) => ({ path, name, line, digest: digests.get(path) }));
    return { state: 'reach', checkoutId, head, path, digest: sha, symbol, selection: impact.selection,
      callers: rows(impact.callers), tests: rows(impact.tests),
      limited: impact.coverage.resultLimitReached || impact.coverage.testAttributionLimited ||
        snapshot.omitted > 0 || impact.callers.length > 64 || impact.tests.length > 64 };
  });

  const readPlaces = Effect.fn('TraceDecay.readPlaces')(function* (checkout, checkoutPath, request, confirmSample, own) {
    const { root } = checkout;
    const { environmentId, checkoutId, head, path, search, generation, offset = 0 } = request;
    if (checkoutId !== digest(JSON.stringify([environmentId, checkoutPath]))) return invalidInput;
    const host = yield* HostGit;
    const evidence = host && !host.submodule && (request.change || request.proposal) ? yield* readHostGit(host, checkoutPath, !request.proposal) : null;
    if (head !== (evidence ? evidence.snapshot.head.oid : ((yield* readHead(root)) ?? null))) return staleRead;

    if (path && !(yield* own([{ path }])).length) return missingFile;
    if (request.change) {
      const inspect = (bytes, sha) => inspectDeclarations(root, { path, source: bytes, sha }, head);
      return (yield* readFileChange(root, head, request, {
        inspect, confirm: files => confirmSample(head ?? undefined, files, !!evidence), evidence,
      })) ?? unreadable;
    }
    if (request.reach) return yield* readReach(root, request, confirmSample, own);
    if (request.proposal) return yield* readProposal(root, head, request, evidence);

    if (request.source) {
      const { startLine, endLine } = request;
      const snapshot = { head: head ?? undefined, files: [{ path, sha: request.digest }] };
      const checked = yield* verified(root, snapshot, confirmSample);
      if (!checked) return staleRead;
      const [file] = checked.files;
      if (!isUtf8(file.source) || file.source.includes(0)) return unreadable;
      const text = file.source.toString('utf8');
      // The range reader uses LF and CRLF coordinates. The JS/TS analyzer
      // also recognizes standalone CR and Unicode separators.
      if (/\r(?!\n)|[\u2028\u2029]/.test(text)) return unreadable;
      const admitted = yield* engines.temporary(root, native => Effect.gen(function* () {
        yield* native(engine => engine.index([{ path, source: text, pathRank: 0 }], snapshot.head));
        const facts = yield* native(engine => engine.facts(false));
        return sourceEvidence(facts.files, checked).has(path);
      }));
      if (!admitted) return unreadable;
      if (!(yield* confirmSample(snapshot.head, checked.files))) return staleRead;
      const readLines = (startLine, endLine) => readSourceRange({ path, startLine, endLine, maxBytes: 4096 },
        () => Effect.succeed(file.source));
      // A compiler point after the final newline has no physical source line.
      const { range, eofLine } = yield* readLines(startLine, endLine).pipe(
        Effect.map(range => ({ range })),
        Effect.catchIf(error => error.reason === 'out-of-range' && error.totalLines > 0
          && startLine === endLine && startLine === error.totalLines + 1 && file.source.at(-1) === 10,
        error => readLines(error.totalLines, error.totalLines).pipe(Effect.map(range => ({ range, eofLine: startLine })))),
      );
      return { state: 'source', checkoutId, head, path, digest: range.digest,
        startLine: range.startLine, endLine: range.endLine, text: range.text, truncated: range.truncated,
        nextLine: range.endLine < range.totalLines && range.endLine < endLine ? range.endLine + 1 : null,
        ...(eofLine !== undefined && { eofLine }) };
    }

    // Retain one encoded program, never compiler state or original source.
    // Revalidate every dependency even when only a later byte slice is requested.
    let page = placePage?.checkoutId === checkoutId && placePage.path === path &&
      sameCheckout(placePage.checkout, checkout) ? placePage : undefined;
    if (!generation || page?.generation !== generation) {
      const { revision, languages } = catalog();
      const suffixes = new Set(languages.flatMap(row => row.extensions));
      const scripts = new Set(languages.find(row => row.name === 'typescript').extensions);
      const related = search ? suffixes : scripts.has(placeSuffix(path)) ? scripts : new Set();
      const terms = search ? { literals: [search] } : undefined;
      const snapshot = yield* capture(root, path, { terms, placeExtensions: related, own, api });
      if (!snapshot) {
        if (search || generation || request.digest) return search ? missingFile : staleRead;
        const boundary = yield* placeBoundary(root, path);
        if (!boundary.limitation) return boundary;
        const bytes = boundaryProgram(path, head, boundary);
        if (!(yield* confirmSample(head ?? undefined, []))) return staleRead;
        return { state: 'page', checkoutId, head, generation: digest(bytes), offset: 0, gzip: false, next: null,
          data: bytes.toString('base64') };
      }
      if (head !== (snapshot.head ?? null) || (request.digest && request.digest !== snapshot.files[0]?.sha)) return staleRead;
      if (search || page?.fingerprint !== snapshot.fingerprint || page.failed !== snapshot.failed || page.omitted !== snapshot.omitted) {
        const result = yield* engines.temporary(root, native =>
          collectPlaces(root, snapshot, native, { revision, scripts, suffixes }, request));
        if (!result) return unreadable;
        if (search) {
          const valid = snapshot.files.length ? yield* verified(root, snapshot, confirmSample) :
            yield* confirmSample(snapshot.head, []);
          return valid ? result : staleRead;
        }
        if (result.length > maxProgramBytes) return tooLarge;
        const packed = result.length > placeSliceBytes ? gzipSync(result, { level: 1 }) : result;
        const gzip = packed.length < result.length;
        page = { checkout, checkoutId, path, generation: digest(result), bytes: gzip ? packed : result, gzip,
          fingerprint: snapshot.fingerprint, failed: snapshot.failed, omitted: snapshot.omitted,
          head: snapshot.head, files: snapshot.files.map(({ path, sha }) => ({ path, sha })) };
      }
    }
    if ((generation && generation !== page.generation) || head !== (page.head ?? null) ||
        (request.digest && request.digest !== page.files[0].sha)) return staleRead;
    if (offset >= page.bytes.length) return invalidInput;
    if (!(yield* verified(root, page, confirmSample))) return staleRead;
    const end = Math.min(offset + placeSliceBytes, page.bytes.length);
    placePage = page;
    return { state: 'page', checkoutId, head, generation: page.generation, offset, gzip: page.gzip,
      next: end < page.bytes.length ? end : null, data: page.bytes.toString('base64', offset, end) };
  });

  return { query, close, ready: binding.then(() => undefined) };
}

// The registered reader and each selected repository reader borrow from one
// engine owner. Repository readers keep only their own survey and place state.
export function createWorker(project, api, cache, limits = workerReads, { standalone = false } = {}) {
  const owner = { ...codeEngineOwner(api, project.projectId, limits), cache: mapDesk(cache), standalone };
  const reader = boundReader(project, api, owner);
  const repositories = new Map();
  function close() {
    reader.close();
    for (const entry of repositories.values()) entry.reader.close();
    repositories.clear();
    return owner.close();
  }
  // T3 can register the project by a link. Keys compare physical folders.
  const projectFolder = project.projectFolder ?? project.workspaceRoot;
  const projectRoot = physicalFolder(projectFolder);
  const readWithheld = localExclusions(projectFolder);
  const identifyMember = Effect.fn('TraceDecay.identifyMember')(function* (root, { environmentId }) {
    const checkout = yield* repository(root).pipe(Effect.orElseSucceed(() => null));
    if (!checkout && !folderBinding(root)) return missingFile;
    const answer = { checkoutId: checkoutAddress(environmentId, root), key: memberKey(yield* projectRoot, checkout?.root ?? root) };
    if (!checkout) return answer;
    answer.checkout = yield* checkoutMark(checkout);
    return sameCheckout(checkout, yield* repository(root).pipe(Effect.orElseSucceed(() => null))) ? answer : checkoutChanged;
  });
  const listMembers = Effect.fn('TraceDecay.listMembers')(function* (root, { environmentId }) {
    const checkout = yield* repository(root).pipe(Effect.orElseSucceed(() => null));
    const folder = checkout ? null : folderBinding(root);
    if (!checkout && !folder) return missingFile;
    const { rows, partial, limited } = yield* (checkout ? checkoutMembers(checkout.root, yield* readWithheld) : folderCensus(root, yield* readWithheld));
    if (checkout ? !sameCheckout(checkout, yield* repository(root).pipe(Effect.orElseSucceed(() => null))) : folderBinding(root) !== folder)
      return checkoutChanged;
    const home = yield* projectRoot, base = checkout?.root ?? root;
    const unchecked = ({ closed }) => closed === 'not-listed' || closed === 'limit';
    let remaining = maxMembers - rows.filter(row => !unchecked(row)).length;
    const listed = rows.filter(row => !unchecked(row) || remaining-- > 0);
    return { checkoutId: checkoutAddress(environmentId, root), key: memberKey(home, base),
      partial: !!(partial || limited || listed.length < rows.length),
      members: [...memberIndex(listed, environmentId)]
        .map(([path, member]) => ({ path, key: memberKey(home, join(base, path)), ...member })) };
  });
  const dispatch = Effect.fn('TraceDecay.dispatchWorkerRead')(function* ({ input: request, ...frame }, editorDocuments) {
    if (request?.codeSource !== undefined && request.submodule !== undefined) return invalidInput;
    const { submodule, ...input } = request ?? {};
    const { members, member } = input;
    if (((members !== undefined || member !== undefined) && Object.keys(input).length !== 1) ||
        (members !== undefined && !validMembersInput(members)) || (member !== undefined && !validMemberInput(member)) ||
        (submodule !== undefined && !validSubmodule(submodule))) return invalidInput;
    const inspect = members ? root => listMembers(root, members) : member && (root => identifyMember(root, member));
    const base = frame.repositoryRoot ?? frame.worktreePath ?? project.workspaceRoot;
    if (submodule === undefined) return yield* inspect ? inspect(base) : readCheckout({ ...frame, input }, editorDocuments);
    // The project's own checkout records the submodule. Nothing the caller
    // sends is a location, and the record must still hold after the read.
    const resolveSubmodule = Effect.gen(function* () {
      const root = yield* physicalFolder(base);
      return yield* submoduleCheckout(root, submodule, yield* readWithheld);
    }).pipe(Effect.catchIf(error => !(error instanceof CheckoutExclusionsUnavailable), () => Effect.succeed(null)));
    const before = yield* resolveSubmodule;
    if (!before) return missingFile;
    const host = submoduleHost(yield* HostGit, resolve(base));
    const sources = submoduleSources(yield* HostSources, resolve(base), before.root);
    const answer = yield* (inspect ? inspect(before.root) : readCheckout({ repositoryRoot: before.root, input }))
      .pipe(Effect.provideService(HostGit, host), Effect.provideService(HostSources, sources));
    return sameCheckout(before, yield* resolveSubmodule) ? answer : checkoutChanged;
  });
  const readCheckout = Effect.fn('TraceDecay.readSelectedCheckout')(function* ({ repositoryRoot: root, worktreePath, input }, editorDocuments) {
    if (root === undefined) return yield* reader.query(worktreePath, input, editorDocuments);

    // Only the host envelope authorizes a fresh selection. This replaces the
    // reader's initial checkout lookup. Its final check stays pinned.
    const checkout = yield* lookup(root).pipe(Effect.catch(() => Effect.succeed(undefined)));
    if (checkout === undefined) return timedOut;
    let entry = repositories.get(root);
    repositories.delete(root);
    if (entry && !sameCheckout(entry.checkout, checkout)) {
      entry.reader.close();
      entry = undefined;
    }
    if (!checkout) return missingFile;
    if (!entry) {
      if (repositories.size >= retainedCheckouts) {
        const oldest = repositories.keys().next().value;
        repositories.get(oldest).reader.close();
        repositories.delete(oldest);
      }
      entry = { checkout, reader: boundReader({ ...project, projectFolder, workspaceRoot: root }, api, owner, checkout) };
    }
    repositories.set(root, entry);
    return yield* entry.reader.query(null, input);
  });
  const read = (frame, editorDocuments) => owner.read(dispatch(frame, editorDocuments), () => validWorldGraph(frame.input?.worldGraph)
    ? unavailableGraph(frame.input.worldGraph, timedOut) : timedOut);
  const query = frame => {
    const projectRead = frame.repositoryRoot !== undefined || frame.input?.memoryRank !== undefined;
    if (projectRead && owner.signal.aborted) return Promise.resolve(unavailable);
    return owner.run(read(frame)).catch(error => {
      if (slowPlace(error) && (frame.input?.worldPlaces || frame.input?.worldGraph || frame.input?.survey || frame.input?.projectCode))
        return failedRead(frame.input, error);
      throw error;
    });
  };
  return { query, read, readWithin: frame => owner.within(read(frame)), close, ready: reader.ready };
}

function serve() {
  const write = writeFrames(process.stdout);
  // T3 ends the input and then signals. The handlers stay, so that signal cannot stop the cleanup.
  const stopped = Effect.callback(resume => {
    function shutdown() {
      process.stdin.destroy();
      resume(Effect.void);
    }
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  });
  let worker, project;
  const host = hostReader(write);
  const dispatch = Effect.fn('TraceDecay.workerFrame')(function* ({ frame, cancelled }) {
    if (!worker) {
      if (frame.format !== 1 || !frame.project?.projectId) return yield* Effect.fail(new Error('Expected a worker envelope'));
      worker = yield* acquireReader(Effect.try(() => {
        const api = loadStagedEngine();
        verifyEngineAddon(api, { hosted: true });
        return createWorker(frame.project, api, frame.cache, workerReads);
      }));
      project = frame.project;
      return;
    }
    const root = frame.repositoryRoot ?? frame.worktreePath ?? project.workspaceRoot;
    const query = host.during(frame.id, resolve(root), worker.readWithin(frame), frame.checkoutGit, frame.checkoutSearch);
    const value = yield* Effect.raceFirst(query, Deferred.await(cancelled)).pipe(Effect.catch(error =>
      Effect.succeed(isQueryFailure(error) ? error : failedRead(frame.input, error))));
    const reply = { id: frame.id, value };
    yield* write(Buffer.byteLength(JSON.stringify(reply)) <= frameBytes ? reply : { id: frame.id, value: tooLarge });
  });
  // T3 answers a read of its file index while the request that needs it still runs.
  const frames = Effect.gen(function* () {
    const requests = yield* Queue.unbounded();
    // T3 sends one query at a time. Register it before queueing so a cancellation
    // in the same input chunk also interrupts the read and reaps its Git child.
    let pending;
    const receive = Stream.runForEach(readFrameLines(process.stdin, frameBytes), Effect.fnUntraced(function* (line) {
      if (typeof line !== 'string') return yield* Effect.fail(new Error('Invalid worker frame'));
      const frame = yield* Effect.try(() => JSON.parse(line));
      if (frame.cancel === true) {
        if (pending && pending.frame.id === frame.id) Deferred.doneUnsafe(pending.cancelled, Effect.succeed(null));
      } else if (frame.read !== undefined) host.receive(frame);
      else {
        pending = { frame, cancelled: Deferred.makeUnsafe() };
        yield* Queue.offer(requests, pending);
      }
    })).pipe(Effect.ensuring(Effect.suspend(() => {
      host.end();
      return Queue.end(requests);
    })));
    yield* Effect.all([receive, Stream.runForEach(Stream.fromQueue(requests), dispatch)], { concurrency: 2, discard: true });
  });
  return Effect.runPromise(Effect.scoped(Effect.raceFirst(frames, stopped)));
}


function fileSize(bytes) {
  const mib = Number(bytes) / (1024 * 1024);
  return mib < 1024 ? mib.toFixed(1) + ' MiB' : (mib / 1024).toFixed(1) + ' GiB';
}

// Explains a listed file that the sampler could not read. A link is named and
// never followed. A large file is described from its metadata.
const placeBoundary = Effect.fn('TraceDecay.placeBoundary')(function* (root, path) {
  const names = yield* git(root, ['--literal-pathspecs', 'ls-files', '--cached', '--others',
    '--exclude-standard', '-z', '--', path]);
  if (!names.split('\0').includes(path)) return missingFile;
  if (yield* sourceHost(root)) {
    const observed = yield* Effect.result(readSource(root, path, { raw: true }));
    const error = observed.failure;
    if (error?.code === 'ENOENT') return missingFile;
    if (error?.code === 'EFBIG') return {
      digest: digest(JSON.stringify([path, error.size])),
      limitation: `This file is ${fileSize(error.size)}. Files over ${fileSize(maxSourceBytes)} are not read.`,
    };
    return observed.success ? staleRead : unreadable;
  }
  const file = join(root, path);
  return yield* Effect.tryPromise({ try: async () => {
    if (await physicalPath(dirname(file)) !== dirname(file)) return unreadable;
    const stat = await lstat(file, { bigint: true });
    if (stat.isSymbolicLink()) {
      const target = await readlink(file);
      return { digest: digest(target), limitation: `This is a symbolic link to ${target}. The link is not followed.` };
    }
    if (stat.isFile() && stat.size > maxSourceBytes) return {
      digest: digest(JSON.stringify([path, String(stat.size), String(stat.mtimeNs)])),
      limitation: `This file is ${fileSize(stat.size)}. Files over ${fileSize(maxSourceBytes)} are not read. ` +
        'The digest covers the size and time of the last change, not the contents.',
    };
    if (!stat.isFile()) return unreadable;
    // A case-insensitive disk also answers to the old spelling of a renamed file.
    if (await physicalPath(file) !== file) return missingFile;
    await access(file, constants.R_OK);
    return staleRead; // It is readable now, so it changed while it was sampled.
  }, catch: error => error }).pipe(Effect.catch(error =>
    Effect.succeed(['ENOENT', 'ENOTDIR'].includes(error?.code) ? missingFile : unreadable)));
});

function boundaryProgram(path, head, { digest, limitation }) {
  return Buffer.from(JSON.stringify({ format: 'bramblewick.program/1', revision: head, dirty: null,
    analyzer: 'TraceDecay', configuration: 'File details only.', limitations: [],
    files: [{ path, digest, read: false, status: 'unsupported', definitions: [], diagnostics: [], limitations: [limitation] }] }));
}

// Compare only the captured bytes to HEAD. Git status/diff against the working
// tree could execute a checkout's configured clean filters.
const placeDirty = Effect.fn('TraceDecay.placeDirty')(function* (root, head, files) {
  if (!head) return null;
  const tree = yield* git(root, ['--literal-pathspecs', 'ls-tree', '-z', head, '--', ...files.map(file => file.path)]);
  const blobs = new Map();
  for (const row of tree.split('\0')) {
    const match = /^100(?:644|755) blob ([a-f0-9]+)\t(.+)$/.exec(row);
    if (match) blobs.set(match[2], match[1]);
  }
  return files.some(file => blobs.get(file.path) !== createHash(head.length === 64 ? 'sha256' : 'sha1')
    .update(`blob ${file.size}\0`).update(file.source).digest('hex'));
});

// The engine names a Go method without its receiver and calls every package variable static.
const goReceiver = /^func\s*\(\s*(?:[\p{L}\p{N}_]+\s+)?\*?\s*([\p{L}\p{N}_]+)/u;
const goKinds = { static: 'var', struct_method: 'method' };

function nativePlaces(file, view, symbols, relations, interiors) {
  const limitation = `TraceDecay ${view.language} symbols only. Statements, control flow and export status are unavailable.`;
  const definitions = [], limitations = [limitation];
  const admitted = new Map();
  const ids = new Set(), duplicates = new Set();
  for (const row of symbols) {
    if (ids.has(row.id)) duplicates.add(row.id);
    ids.add(row.id);
  }
  if (duplicates.size) limitations.push('Ambiguous declaration identities and their calls are omitted.');
  for (const row of symbols) {
    if (duplicates.has(row.id) || row.path !== file.path || !Number.isSafeInteger(row.startByte) ||
        !Number.isSafeInteger(row.endByte) || row.startByte < 0 || row.endByte > file.size) continue;
    const node = displaySymbol(row, view);
    if (!node) continue;
    const { id, name, qualifiedName, startLine, endLine } = row;
    const go = view.language === 'go', kind = go ? goKinds[row.kind] ?? row.kind : row.kind;
    const prefix = file.path + '::', suffix = '::' + name;
    const enclosing = qualifiedName.startsWith(prefix) && qualifiedName.endsWith(suffix)
      ? qualifiedName.slice(prefix.length, -suffix.length) : '';
    const owner = enclosing || (go && kind === 'method' && goReceiver.exec(row.signature)?.[1]) || '';
    definitions.push({ id, name, kind, owner, line: startLine, endLine, exported: false,
      blocks: [], limitations: interiors ? [] : [limitation] });
    admitted.set(id, { row, node });
  }
  let edges = relations ?? [];
  if (interiors) {
    const { added, settled, limitations: gaps } = interiors({ path: file.path, source: file.source, relations: edges
      .filter(edge => admitted.has(edge.source) && admitted.has(edge.target)),
    declarations: definitions.map(definition => ({ definition, row: admitted.get(definition.id).row })) });
    limitations.splice(0, 1, ...gaps);
    definitions.push(...added);
    // A drawn call carries its own target, and a refused link has none. List only what no station settles.
    edges = edges.filter(edge => !settled.has(edge));
  }
  definitions.sort((a, b) => a.line - b.line || a.endLine - b.endLine);
  // These are native relationships within this one verified file. Preserve
  // them without fabricating statement order or using a separate map sample.
  const links = new Map();
  for (const edge of edges) {
    const { source, target, authority, startByte, endByte } = edge;
    const from = admitted.get(source);
    if (edge.kind !== 'calls' || !staticAuthorities.has(authority) || !from || !admitted.has(target) ||
        !Number.isSafeInteger(startByte) || !Number.isSafeInteger(endByte) || startByte >= endByte ||
        startByte < from.row.startByte || endByte > from.row.endByte) continue;
    const site = referenceSite(edge, from.row, view, from.node);
    const line = site && view.callName(edge) ? site.line : undefined;
    const key = JSON.stringify([source, target, authority, line]);
    if (links.has(key)) continue;
    if (links.size >= 200) {
      limitations.push('Only the first 200 distinct same-file call links are shown.');
      break;
    }
    links.set(key, { source, target, authority, ...(line && { line }) });
  }
  return { path: file.path, digest: file.sha, status: 'partial', definitions, diagnostics: [], limitations,
    ...(links.size && { nativeCalls: [...links.values()] }) };
}

// The engine's own tree supplies statement order. Its digest must name the
// bytes the spans are read from, and a refused tree leaves the signs in place.
const readInteriors = Effect.fn('TraceDecay.readInteriors')(function* (runNative, file, view) {
  const { interiorLanguages, syntaxInteriors } = yield* Effect.tryPromise(() =>
    import('../../dashboard/scripts/bramblewick-index/syntaxFlow.mjs'));
  if (!interiorLanguages.includes(view.language)) return;
  const syntax = yield* runNative(engine => engine.syntax(file.path));
  if (syntax.state !== 'rows') return ({ declarations }) => {
    const limitations = [syntax.state === 'too-large' ?
      'This file is too large to analyze. Its declarations are named without their operations.' :
      'This file could not be analyzed in time. Its declarations are named without their operations.'];
    for (const { definition } of declarations) definition.limitations = limitations;
    return { added: [], settled: new Set(), limitations };
  };
  if (syntax.digest !== 'sha256:' + file.sha) return;
  return input => syntaxInteriors({ ...input, syntax, language: view.language });
});

const collectPlaces = Effect.fn('TraceDecay.collectPlaces')(function* (root, snapshot, runNative, { revision, scripts, suffixes }, request) {
  const { files, head } = snapshot;
  const inputs = rankedSources(files).filter(file => suffixes.has(placeSuffix(file.path)) &&
    isUtf8(file.source) && !file.source.includes(0));
  const limitations = ['Only a bounded sample of Git-listed working files is inspected. Other definitions and calls may be missing.'];
  const native = [], entries = [];
  if (request.path && !inputs.some(file => file.path === request.path)) {
    native.push({ path: request.path, digest: files[0].sha, status: 'unsupported', definitions: [], diagnostics: [],
      limitations: ['No supported source analyzer is available for this file type or encoding.'] });
  } else if (inputs.length) {
    const { coverage } = yield* runNative(engine => engine.index(inputs.map(({ path, source, pathRank }) =>
      ({ path, source: source.toString('utf8'), pathRank })), head));
    const facts = yield* runNative(engine => engine.facts(false));
    const indexed = sourceEvidence(facts.files, snapshot);
    const unread = new Map(factsCoverage(coverage, facts).notRead?.map(({ path, reason }) => [path, reason]));
    const symbols = Map.groupBy(facts.symbols, row => row.path);
    for (const file of inputs) {
      const view = indexed.get(file.path);
      if (unread.has(file.path)) {
        native.push({ path: file.path, digest: file.sha, read: false, status: 'failed', definitions: [], diagnostics: [],
          limitations: [unread.get(file.path)] });
        continue;
      }
      if (!view) continue;
      if (scripts.has(placeSuffix(file.path))) entries.push({ path: file.path, text: file.source.toString('utf8') });
      else {
        const opened = !request.search && file.path === request.path;
        native.push(nativePlaces(file, view, symbols.get(file.path) ?? [], request.search ? undefined : facts.relations,
          opened ? yield* readInteriors(runNative, file, view) : undefined));
      }
    }
  }
  if (entries.length + native.length < files.length || snapshot.failed) {
    limitations.push('Unreadable, unsupported or unverified sources are excluded from analysis.');
  }
  if (request.path && ![...entries, ...native].some(file => file.path === request.path)) return null;
  const dirty = request.search ? null : yield* placeDirty(root, head, files);
  if (!request.search) limitations.push('Dirty compares sampled working file bytes with HEAD. Other files and staged-only changes are unchecked.');
  const metadata = { revision: head ?? null, dirty, limitations };
  if (!entries.length) {
    if (request.search) return searchPlaces(native, request);
    return Buffer.from(JSON.stringify({ format: 'bramblewick.program/1', ...metadata, files: native,
      analyzer: 'TraceDecay ' + revision, configuration: 'Native symbols, call edges and syntax from verified working files. ' +
        'Operations are possible static flow.' }));
  }
  const { analyze } = yield* Effect.tryPromise(() => import('../../dashboard/scripts/bramblewick-index/analyze.mjs'));
  const entryPath = request.path && snapshot.omitted ? request.path : undefined;
  if (entryPath) limitations.push('Only this file and its relative imports available in the sample are included.');
  const compile = inputs => analyze(inputs, { ...metadata, entryPath });
  const program = compile(entries);
  if (request.search) return searchPlaces([...program.files, ...native], request);
  const bytes = Buffer.from(JSON.stringify(program));
  if (bytes.length <= maxProgramBytes || entries.length === 1) return bytes;
  // Dropping files after analysis would leave apparently resolved calls to absent definitions.
  limitations.push('Nearby files exceeded the program size limit. Only the selected file was analyzed.');
  return Buffer.from(JSON.stringify(compile(entries.filter(file => file.path === request.path))));
});

function searchPlaces(files, { checkoutId, head, search, offset = 0 }) {
  const term = search.toLowerCase();
  const matches = [];
  for (const { path, digest, definitions } of files) {
    for (const { id, owner, name, kind, line } of definitions) {
      if (!name.toLowerCase().includes(term)) continue;
      const hit = { path, digest, id, owner, name, kind, line };
      if (validSearchHit(hit)) matches.push(hit);
    }
  }
  matches.sort((a, b) => Number(b.name.toLowerCase() === term) - Number(a.name.toLowerCase() === term) ||
    a.path.localeCompare(b.path) || a.line - b.line);
  const result = { state: 'search', checkoutId, head, next: null, hits: matches.slice(offset, offset + 40),
    limitations: [
      'Partial name search across sampled JavaScript and TypeScript implementations and TraceDecay symbols.',
      'Unverified files are skipped. Working edits may reorder later pages.',
    ] };
  while (Buffer.byteLength(JSON.stringify(result)) > resultBytes - 16) result.hits.pop();
  if (offset + result.hits.length < matches.length) result.next = offset + result.hits.length;
  return result;
}

function unavailableGraph(query, failure, filesListed = 0, noCode = false) {
  const state = failure.cause === 'stale' ? 'stale' : 'unavailable';
  return { checkoutId: query.checkoutId, head: query.head, generation: null, observedAt: Date.now(),
    state, cause: failure.cause, retryable: failure.retryable, nodes: [], edges: [], coverage: { filesListed, filesIndexed: 0, unresolved: 0, truncated: false,
      ...(noCode && { noCode }),
      limitations: [failure === timedOut ? 'Git did not finish reading this checkout in time.' : noCode ? 'These paths hold no code the engine can read.' :
        state === 'stale' ? 'The checkout changed before graph evidence could be verified.' :
        'TraceDecay graph evidence is unavailable for this checkout.'] } };
}

function generationCensus({ nodes, edges, files, indexedLanguages, pending }, lastUpdated) {
  return { stats: { nodes, edges, files, lastUpdated }, indexedLanguages, pending };
}

/** A walk that ran short of time has a new question's time to read more. The engine still holds what it read before. */
const resumed = walk => walk.rate ? { ...walk, bytes: walk.bytes + walkMs / walk.rate } : walk;
const walkDepth = code => code.operation === 'references' ? 1 : code.depth ?? walkDepths.get(code.operation);
/** Asks the engine which declarations a question's walk has reached. */
const reachedBy = code => engine => {
  const { selector, filter } = walkSelector(code);
  return engine.reached(code.operation, 1, walkDepth(code), selector.filePath, selector.name, filter);
};
const walkSelector = code => {
  const selector = code.symbol ?? code.from ?? code;
  return { selector, filter: { line: selector.line, ranges: code.lineRanges,
    to: code.to && { path: code.to.filePath, name: code.to.name, line: code.to.line } } };
};
/** Names what a walk already knows to be missing from an answer that follows uses. */
function knownGaps(report, { selection, rows, stopped, depth, asked, snapshot }) {
  const gaps = [];
  if (stopped) gaps.push((stopped === 'time' ? `Time ran out after ${walkMs / 1000} seconds, before every use was followed. ` :
    'More declarations were reached than one answer follows. ') + 'Callers or tests may be missing.');
  gaps.push(...walkOmission(walkCoverage(snapshot.relevant, depth)));
  if (report.operation === 'impact' && depth > 1) {
    const within = new Set(selection.symbols.map(row => row.path));
    const outside = selection.nodes.filter(id => id.startsWith('file:') && !within.has(id.slice(5))).length;
    if (outside) gaps.push(`${outside} ${outside === 1 ? 'file uses' : 'files use'} these declarations outside any function. ` +
      'What depends on such a file was not followed.');
  }
  // Tests can stand behind the last step. So can what a change reaches, unless the caller chose the number of steps.
  const last = rows.filter(row => row.hop === depth && !testPath(row.path)).length;
  if (last && (report.operation === 'tests' || (['impact', 'affected'].includes(report.operation) && !asked)))
    gaps.push(`The answer goes ${depth} steps far, and ${last} ${last === 1 ? 'declaration' : 'declarations'} at the last step can have users of their own.`);
  if (!rows.length) gaps.push('No declaration stands there, so nothing was followed.');
  return gaps;
}

/** What a walk left out within `depth` steps. A deeper question may have gone further. */
function walkCoverage(relevant, depth = Infinity) {
  if (!relevant?.rounds) return;
  const within = relevant.rounds.filter(round => round.hop < depth);
  const sum = key => within.reduce((total, round) => total + round[key], 0);
  return { matched: sum('matched'), omitted: sum('omitted') };
}

const walkOmission = walk => walk?.omitted ? [`${walk.omitted} of ${walk.matched} source files matching the query were not analyzed. ` +
  `An answer reads at most ${sample.walk.files} files and ${sample.walk.bytes / 1024} KiB. Callers or tests may be missing.`] : [];

function projectReport(checkoutPath, operation, languages, snapshot, current, depth) {
  const indexed = current?.indexed;
  const coverage = indexed?.coverage;
  const changed = [];
  if (indexed && snapshot.fingerprint !== current.fingerprint) {
    const fresh = roster(snapshot);
    for (const path of new Set([...fresh.keys(), ...current.roster.keys()])) {
      if (fresh.get(path) !== current.roster.get(path)) changed.push(path);
    }
  }
  const stale = indexed && snapshot.fingerprint !== current.fingerprint;
  const relevant = stale ? current.relevant : snapshot.relevant;
  const limitations = snapshot.unsupported ? [`TraceDecay cannot read code in this type of file: ${snapshot.unsupported.join(', ')}.`] : !indexed ? ['Nothing is indexed yet. The first question about this checkout reads the files that it needs.'] : [
    (relevant?.alone ? 'Only the named file is analyzed. Freshness compares that file and HEAD.' :
      relevant?.rounds ? 'Only files that can use the selected declaration are analyzed. Freshness compares those files and HEAD.' :
      'Only a bounded sample of Git-listed source files is analyzed. Freshness compares the sampled roster and HEAD.') +
      (operation === 'status' && current.declarations?.size ? ` Declaration hints for ${current.declarations.size} files are cached separately.` : ''),
    'Static relations may miss or misresolve shadowed names. Test reachability does not establish execution.',
    'Unresolved sites belong to the returned declarations. They do not establish edges to the selection.',
    'Declaration spans use TraceDecay symbol anchors. Export flags reflect extractor public visibility.',
  ];
  if (snapshot.note) limitations.push(snapshot.note);
  if (snapshot.waiting?.count) limitations.push((snapshot.waiting.own ? `${snapshot.waiting.count} of ${snapshot.waiting.own} project files ` :
    `${snapshot.waiting.count} files in vendored folders `) + (snapshot.waiting.stuck
    ? 'were not searched, because T3 limits how many files one question can read.' : 'have not been searched yet. Ask again to include them.'));
  if (snapshot.searched) limitations.push('T3 searched the tracked files for the name. Folders that T3 excludes were not searched.');
  if (stale) limitations.push('The checkout differs from the retained generation.');
  if (coverage?.filesPartial) limitations.push(partialExtraction(coverage.filesPartial, indexed.partialPaths, current));
  if (coverage?.edgeAbstentions) limitations.push(coverage.edgeAbstentions + ' parser relations could not be bound.');
  if (coverage?.testAttributionLimited) limitations.push('Native test attribution exceeded its work budget.');
  const filesListed = stale ? current.listed : snapshot.listed;
  const notRead = coverage?.notRead ?? [];
  const filesFailed = (stale ? current.failed : snapshot.failed) + notRead.length;
  limitations.push(...unreadLimitations({ notRead }));
  if ((stale ? current : snapshot).limited) limitations.push('Declaration discovery reached its input budget. Some source files were omitted.');
  const leftOut = stale ? current.leftOut : snapshot.leftOut;
  if (leftOut) limitations.push(`${leftOut} source ${leftOut === 1 ? 'file is' : 'files are'} too large, unreadable or found no room in the word index.`);
  const walk = walkCoverage(relevant, depth);
  if (operation === 'status' || operation === 'freshness') limitations.push(...walkOmission(walk));
  if (relevant?.vendoredFolders) limitations.push('Vendored folders were not searched. Name one of their files to follow its uses there.');
  if (relevant?.omitted) {
    const { omitted, matched, generated, vendored } = relevant;
    limitations.push((relevant.full
      ? `The search found more matches than the answer shows, so ${omitted} of the ${matched} source files that mention the query were not analyzed. ` +
        (relevant.named ? `None of them ${relevant.seems ? 'seems to declare' : 'declares'} exactly this name, but other matches may be among them.` : 'More matches may be among them.')
      : `${omitted} of ${matched} source files matching the query were not analyzed. Query matches are limited to ` +
        `${sample.relevant.files} files, ${sample.relevant.bytes / 1024} KiB and ${sample.opens} opened candidates.`) +
      (generated || vendored ? ` Project files are read first: ${generated} of those left out are generated and ${vendored} are vendored. ` +
        'A match may be in one of them. Name the file to read it.' : ''));
  }
  if (relevant?.timedOut) limitations.push('This search is incomplete. Time ran out while ranking the files that mention the query, ' +
    'so better matches may be missing.');
  const filesIndexed = coverage?.filesIndexed ?? 0;
  const filesUnsupported = snapshot.unsupported?.length ?? coverage?.filesUnsupported ?? 0;
  return {
    operation, checkoutPath, matches: [], nodes: [], edges: [], files: [], unresolvedReferences: [],
    selection: { state: 'not-required', candidates: [] }, sourceDigests: [], stats: current?.stats ?? null,
    coverage: {
      ...languages, ...(current?.indexedLanguages && { indexedLanguages: current.indexedLanguages }),
      state: !indexed ? 'unavailable' : stale ? 'stale' : 'partial',
      columnEncoding: 'utf16-code-units', relationSemantics: 'static-candidates',
      filesListed, filesIndexed, filesUnsupported, filesFailed,
      filesSkipped: Math.max(0, filesListed - filesIndexed - filesUnsupported - filesFailed),
      pendingReferences: current?.pending ?? 0, resultLimitReached: false, limitations,
    },
    index: {
      // Asking again reads on, so a client can show this answer and ask for the rest.
      state: !indexed ? 'unindexed' : stale ? 'stale' : operation === 'search' && snapshot.waiting?.own && !snapshot.waiting.stuck ? 'indexing' : 'partial',
      indexedCommit: indexed?.headCommit ?? null, headCommit: snapshot.head ?? null,
      generation: current?.generation ?? 0, indexedAt: current?.indexedAt ?? null,
      changedFiles: changed.length, changedPaths: changed.sort().slice(0, 20),
    },
  };
}

function coordinates(file, language) {
  const bytes = file.source;
  // Keep raw byte offsets and checksums intact. The editor's first line starts after the UTF-8 signature.
  const firstTextByte = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  let lines;
  function lineOffsets() {
    if (!lines) {
      lines = [0];
      for (let i = 0; i < bytes.length; i++) if (bytes[i] === 10) lines.push(i + 1);
    }
    return lines;
  }
  function position(offset) {
    const lines = lineOffsets();
    let low = 0, high = lines.length;
    while (low + 1 < high) {
      const mid = (low + high) >>> 1;
      if (lines[mid] <= offset) low = mid;
      else high = mid;
    }
    return { line: low + 1, column: bytes.toString('utf8', Math.max(lines[low], firstTextByte), offset).length };
  }
  function declaration(row) {
    const lines = lineOffsets();
    // Published chunks can absorb neighboring whitespace windows.
    let startByte = Math.max(row.startByte, lines[row.startLine - 1]);
    let endByte = Math.min(row.endByte, lines[row.endLine] ?? bytes.length);
    const space = byte => byte === 32 || (byte >= 9 && byte <= 13);
    while (startByte < endByte && space(bytes[startByte])) startByte++;
    // Keep an exclusive end at column zero on its parser-reported line.
    if (endByte !== lines[row.endLine - 1]) {
      while (endByte > startByte && space(bytes[endByte - 1])) endByte--;
    }
    const start = position(startByte), end = position(endByte);
    if (!(startByte < endByte) || start.line !== row.startLine || end.line !== row.endLine) return null;
    return { startColumn: start.column, endColumn: end.column };
  }
  // The spelling at a call site can differ from the resolved declaration.
  // Only expose a single identifier.
  function callName(edge) {
    const length = edge.endByte - edge.startByte;
    if (length <= 0 || length > 512 * 3) return null;
    const token = bytes.toString('utf8', edge.startByte, edge.endByte);
    return token.length <= 512 && /^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u.test(token) ? token : null;
  }
  return { declaration, callName, language, digest: file.sha, get end() { return position(bytes.length); }, position };
}

// A facts read can leave out files that the generation did index. Report them
// for this read only, alongside the files that indexing could not read.
function factsCoverage(coverage, { notRead }) {
  return notRead?.length ? { ...coverage, filesIndexed: coverage.filesIndexed - notRead.length,
    notRead: [...coverage.notRead ?? [], ...notRead] } : coverage;
}

const shortPath = path => path.length > 128 ? '…' + path.slice(-127) : path;

// Name the queried file first. The answer depends on it most.
function partialExtraction(count, paths = [], { path, other }) {
  const queried = name => name === path || name === other;
  const named = [...paths].sort((a, b) => queried(b) - queried(a)).slice(0, 3).map(shortPath);
  return `${count} ${count === 1 ? 'file has' : 'files have'} partial extraction, so some declarations or calls in ` +
    `${count === 1 ? 'it' : 'them'} may be missing${named.length ? `: ${named.join(', ')}${count > named.length ? ', …' : ''}` : ''}.`;
}

// A world graph carries at most 16 limitations of 256 characters. Name a few
// files and count the rest, so many omissions cannot invalidate the answer.
function unreadLimitations({ notRead }) {
  const rows = notRead ?? [];
  const named = rows.length > 6 ? 5 : rows.length;
  const limitations = rows.slice(0, named).map(({ path, reason }) =>
    `${shortPath(path)} was not read because ${reason}.`.slice(0, 256));
  if (rows.length > named) limitations.push(`${rows.length - named} more files were not read.`);
  return limitations;
}

// Coordinates for each indexed file whose digest matches the captured bytes.
function sourceEvidence(files, snapshot) {
  const sources = new Map(snapshot.files.map(file => [file.path, file]));
  const indexed = new Map();
  for (const file of files) {
    const captured = sources.get(file.path);
    if (captured && file.digest === 'sha256:' + captured.sha) indexed.set(file.path, coordinates(captured, file.language));
  }
  return indexed;
}

function unresolvedBySymbol(references, symbols, within) {
  const counts = new Map();
  for (const row of references) {
    const source = symbols.get(row.source);
    if (source && row.startByte !== row.endByte && within(row, source.path)) {
      counts.set(source.id, (counts.get(source.id) ?? 0) + 1);
    }
  }
  return counts;
}

function* checkedImports(facts, indexed, sizes) {
  for (const row of facts.imports) {
    if (row.moduleChecked !== true || !indexed.has(row.path)) continue;
    const { statementStart: startByte, statementEnd: endByte } = row;
    if (Number.isSafeInteger(startByte) && Number.isSafeInteger(endByte) &&
        startByte >= 0 && startByte < endByte && endByte <= sizes.get(row.path)) yield row;
  }
}

function importingModules(path, facts, snapshot) {
  const indexed = sourceEvidence(facts.files, snapshot);
  if (!indexed.has(path)) return;
  const sizes = new Map(snapshot.files.map(file => [file.path, file.size]));
  const imports = new Map();
  for (const row of checkedImports(facts, indexed, sizes)) {
    if (row.targetPath !== path || row.path === path) continue;
    const file = indexed.get(row.path);
    const { line } = file.position(row.statementStart);
    if (!imports.has(row.path) || imports.get(row.path).line > line)
      imports.set(row.path, { path: row.path, sha256: file.digest, line });
  }
  return [...imports.values()].sort((a, b) => a.path.localeCompare(b.path));
}

// Native symbols and links have already passed identity, authority and span
// checks. Count the complete sample before the map's 200-node display limit.
// Multiple authorities for the same call and multiple bindings of a module
// must not produce extra machinery.
function nativeStructure(path, file, nodes, edges) {
  const members = [];
  for (const node of nodes.values()) {
    if (node.path === path && node.kind !== 'file') members.push(node.kind.toLowerCase());
  }
  const calls = new Set(), imports = new Set();
  for (const edge of edges) {
    if (nodes.get(edge.source).path !== path) continue;
    if (edge.kind === 'calls') calls.add(JSON.stringify([edge.source, edge.target]));
    if (edge.kind === 'imports') imports.add(nodes.get(edge.target).path);
  }
  const count = (...kinds) => members.filter(kind => kinds.includes(kind)).length;
  return {
    path, basis: 'graph', declarations: members.length, functions: count('function', 'fn'),
    classes: count('class', 'struct'), methods: count('method', 'constructor'),
    types: count('type', 'type_alias', 'interface', 'trait', 'enum'), fields: count('field', 'property'),
    imports: imports.size, calls: calls.size, branches: 0, loops: 0, awaits: 0, writes: 0, exports: 0,
    // The verified file digest varies decorative details, even for a module
    // with no extracted declarations. It is never used to infer operations.
    shape: Number.parseInt(file.sha.slice(0, 8), 16),
  };
}

// Only exact file doors need individual profiles. A folder's verified native
// declarations are projected by the world using its visible ownership tree.
async function streetBuildings(paths, sources, indexed, nodes, edges) {
  const buildings = [];
  for (const path of new Set(paths)) {
    if (!indexed.has(path)) continue;
    const file = sources.get(path);
    if (!/\.[cm]?[jt]sx?$/i.test(path)) {
      buildings.push(nativeStructure(path, file, nodes, edges));
      continue;
    }
    const text = file.source.toString('utf8');
    if (text.includes('\0')) continue;
    const { sourceStructure } = await import('../../dashboard/scripts/bramblewick-index/structure.mjs');
    const profile = sourceStructure(path, text);
    if (profile) buildings.push({ path, ...profile });
  }
  return buildings;
}

async function repositoryGraph(query, facts, snapshot, coverage, unused) {
  const indexed = sourceEvidence(facts.files, snapshot);
  if (!indexed.size) {
    const graph = unavailableGraph(query, unreadable, snapshot.listed);
    graph.coverage.limitations.push(...unreadLimitations(coverage));
    return graph;
  }
  const sources = new Map(snapshot.files.map(file => [file.path, file]));
  const nodes = new Map(), candidates = new Map();
  const identities = new Map(), conflicts = new Set(), ambiguous = new Set();
  const identifier = value => typeof value === 'string' && value.length > 0 && value.length <= 2048;
  const kind = value => typeof value === 'string' && value.length > 0 && value.length <= 128;
  const within = (row, path) => Number.isSafeInteger(row.startByte) && Number.isSafeInteger(row.endByte) &&
    row.startByte >= 0 && row.endByte >= row.startByte && indexed.has(path) && row.endByte <= sources.get(path).size;
  // Inspect identities before verification: an invalid duplicate must not make
  // its valid peer appear unambiguous, or overwrite a canonical file node.
  for (const row of facts.symbols) {
    const identity = JSON.stringify([row.path, row.kind]);
    if (identities.has(row.id)) {
      if (identities.get(row.id) !== identity) conflicts.add(row.id);
      if (unused?.ids?.has(row.id)) ambiguous.add(row.id);
    }
    identities.set(row.id, identity);
  }
  for (const path of indexed.keys()) {
    const id = 'file:' + path;
    if (identities.has(id) && identities.get(id) !== JSON.stringify([path, 'file'])) conflicts.add(id);
  }
  const review = [];
  for (const row of facts.symbols) {
    const file = indexed.get(row.path);
    if (!conflicts.has(row.id) && file && identifier(row.id) && kind(row.kind) && within(row, row.path) && displaySymbol(row, file)) {
      nodes.set(row.id, { id: row.id, path: row.path, kind: row.kind });
      if (unused?.ids?.has(row.id) && !ambiguous.has(row.id)) {
        const { id, path, name, startLine } = row;
        review.push({ id, path, name, startLine });
      }
    }
  }
  const pending = unresolvedBySymbol(facts.unresolved, nodes, within);
  function relation(source, target, kind, authority) {
    if (!nodes.has(source) || !nodes.has(target)) return;
    const id = digest(JSON.stringify([snapshot.fingerprint, source, target, kind, authority]));
    candidates.set(id, { id, source, target, kind, authority });
  }
  for (const edge of facts.relations) {
    const from = nodes.get(edge.source);
    if (from && staticAuthorities.has(edge.authority) && kind(edge.kind) && within(edge, from.path)) {
      relation(edge.source, edge.target, edge.kind, edge.authority);
    }
  }
  function fileNode(path) {
    const id = 'file:' + path;
    if (conflicts.has(id)) return undefined;
    nodes.set(id, { id, path, kind: 'file' });
    return id;
  }
  const sizes = new Map(snapshot.files.map(file => [file.path, file.size]));
  for (const row of checkedImports(facts, indexed, sizes)) {
    if (nodes.has(row.targetSymbol)) {
      relation(fileNode(row.path), row.targetSymbol, 'imports', 'name_resolved');
    }
    if (row.targetPath !== row.path && indexed.has(row.targetPath)) {
      relation(fileNode(row.path), fileNode(row.targetPath), 'imports', 'module_resolved');
    }
  }
  const visible = new Map(), edges = [];
  const ordered = [...candidates.values()].sort((a, b) => {
    const cross = edge => nodes.get(edge.source).path !== nodes.get(edge.target).path;
    return Number(cross(b)) - Number(cross(a)) || a.id.localeCompare(b.id);
  });
  for (const edge of ordered) {
    const required = [...new Set([edge.source, edge.target])].filter(id => !visible.has(id));
    if (edges.length >= 200 || visible.size + required.length > 200) continue;
    for (const id of required) visible.set(id, nodes.get(id));
    edges.push(edge);
  }
  // Retain isolated native nodes too; absence of a verified edge is not a road.
  const groups = snapshot.files.map(file => [...nodes.values()].filter(node => node.path === file.path));
  for (let offset = 0; visible.size < 200 && groups.some(group => offset < group.length); offset++) {
    for (const group of groups) {
      const node = group[offset];
      if (node && visible.size < 200) visible.set(node.id, node);
    }
  }
  const limitations = [
    'Partial native graph sampled across visible paths: at most 64 files and 512 KiB of source.',
    'Edges project verified canonical static relations and resolved imports; they do not record agent travel.',
  ];
  limitations.push(...unreadLimitations(coverage));
  if (indexed.size < snapshot.files.length) limitations.push('Some captured files had no matching native source digest.');
  if (snapshot.failed) limitations.push('Some source files could not be read safely.');
  if (conflicts.size) limitations.push('Conflicting native node identities and their relations are excluded.');
  if (facts.relations.some(edge => !staticAuthorities.has(edge.authority))) {
    limitations.push('Dynamic, heuristic, and unsupported relation authorities are excluded.');
  }
  if (facts.imports.some(row => row.moduleChecked !== true)) limitations.push('Unresolved imports are excluded.');
  const buildings = await streetBuildings(query.paths, sources, indexed, nodes, ordered);
  const result = { checkoutId: query.checkoutId, head: snapshot.head ?? null, generation: snapshot.fingerprint,
    ...(buildings.length && { buildings }),
    observedAt: Date.now(), state: 'partial', nodes: [...visible.values()].map(node =>
      pending.has(node.id) ? { ...node, unresolved: pending.get(node.id) } : node), edges,
    coverage: { filesListed: snapshot.listed, filesIndexed: indexed.size, unresolved: facts.unresolved.length,
      truncated: graphTruncated({ unread: snapshot.unreadVisible, omitted: snapshot.omitted },
        { nodes: visible.size, allNodes: nodes.size, edges: edges.length, allEdges: candidates.size }), limitations } };
  while (Buffer.byteLength(JSON.stringify(result)) > resultBytes) {
    result.coverage.truncated = true;
    if (edges.length) edges.pop();
    else if (result.nodes.length) result.nodes.pop();
    else return unavailableGraph(query, tooLarge, snapshot.listed);
  }
  if (unused && !unused.withheld) {
    result.unused = { candidates: review, limited: unused.limited || review.length !== unused.ids.size };
    // Budget the review notes with its rows, after fitting the ordinary map.
    limitations.push(...unusedLimitations);
    // Cross-file relations come first. Keep every road in the ordinary view,
    // dropping same-file detail and isolated nodes before dropping warnings.
    let excess = Buffer.byteLength(JSON.stringify(result)) - resultBytes;
    const trim = rows => {
      excess -= Buffer.byteLength(JSON.stringify(rows.pop())) + Number(rows.length > 0);
    };
    while (excess > 0 && edges.length) {
      const last = edges.at(-1);
      if (nodes.get(last.source).path !== nodes.get(last.target).path) break;
      trim(edges);
      result.coverage.truncated = true;
    }
    if (excess > 0) {
      const endpoints = new Set(edges.flatMap(edge => [edge.source, edge.target]));
      while (excess > 0 && result.nodes.length && !endpoints.has(result.nodes.at(-1).id)) {
        trim(result.nodes);
        result.coverage.truncated = true;
      }
      while (excess > 0 && review.length) {
        trim(review);
        result.unused.limited = true;
      }
      if (excess > 0) {
        delete result.unused;
        limitations.splice(-unusedLimitations.length);
      }
    }
  }
  return result;
}

const unresolvedImports = 'The sample contains unresolved imports. ' +
  'Dependencies inferred from calls can disappear when those calls are removed.';

// Structural nodes are evidence, never symbol selector candidates. Import
// bindings and their enclosing statements have different source locations.
function fileNode(path, file) {
  return { id: 'file:' + path, name: basename(path), qualifiedName: path,
    kind: 'file', language: file.language, path, startLine: 1, startColumn: 0,
    endLine: file.end.line, endColumn: file.end.column, signature: null, isExported: false };
}

function displaySymbol(row, file, includeIdentity = true) {
  const span = file.declaration(row);
  if (!span || row.name.length > 512 || row.qualifiedName.length > 2048) return null;
  const { id, identity, name, qualifiedName, kind, path, startLine, endLine } = row;
  return { id, name, qualifiedName, kind, language: file.language, path, startLine, endLine, ...span,
    ...(includeIdentity && identity !== undefined && { identity }),
    signature: row.signature?.length <= 2048 ? row.signature : null, isExported: row.visibility === 'public' };
}

function referenceSite(edge, row, file, node) {
  // An edge spanning the entire declaration cannot locate a reference token.
  if (edge.startByte <= row.startByte || edge.endByte >= row.endByte) return null;
  const location = file.position(edge.startByte);
  if (!node || location.line < node.startLine || location.line > node.endLine ||
      (location.line === node.startLine && location.column <= node.startColumn)) return null;
  return edge.kind === 'calls' && !edge.name ? { ...location, name: file.callName(edge) } : location;
}

function displayRelation(edge, location) {
  const heuristic = edge.authority === 'heuristic_candidate';
  return {
    source: edge.source, target: edge.target, kind: edge.kind, confidence: null,
    resolvedBy: edge.authority, provenance: heuristic ? 'heuristic' : null,
    evidenceGrade: heuristic ? 'heuristic-candidate' : 'static-candidate',
    line: location?.line ?? null, column: location?.column ?? null,
    referenceName: edge.name ?? location?.name ?? null, candidateTargets: [],
  };
}

function displayReference(row, node, position, candidates) {
  return { from: node.id, name: row.name, kind: row.kind, filePath: node.path, language: node.language, ...position, candidates };
}

function citeFiles(result, paths, indexed) {
  for (const path of paths) {
    result.files.push({ path });
    result.sourceDigests.push({ path, digest: indexed.get(path).digest, verified: true });
  }
  return result;
}

function memberPattern(method, language, sameNameCount) {
  if (method?.kind !== 'method' || language !== 'rust' || sameNameCount !== 1) return;
  const owner = method.qualifiedName.split('::').at(-2)?.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  if (!owner || !/^[a-z][a-z0-9_]*$/.test(owner)) return;
  const exact = owner + '.' + method.name;
  if (exact.length <= 512) return { exact, suffix: '_' + exact };
}

function appendDisplayReferences({ result, target, members, unresolved, ids, limit, symbol, language, site, connect }) {
  const member = members && memberPattern(target, target?.language, members.sameNameCount);
  const guesses = member ? unresolved.filter(row => row.kind === 'calls' && row.name.length <= 512 &&
    (row.name === member.exact || row.name.endsWith(member.suffix)) && language(row.source) === 'rust' && site(row)) : [];
  if (member && members.truncated) result.coverage.resultLimitReached = true;
  if (guesses.length) {
    result.coverage.limitations = [...result.coverage.limitations,
      'Rust receiver names suggest possible direct calls. The receiver types are unresolved.'];
    for (const row of guesses) {
      if (!connect({ ...row, target: target.id, authority: 'heuristic_candidate' })) {
        result.coverage.resultLimitReached = true;
        break;
      }
    }
    if (members.incompleteSources?.some(id => ids.has(id))) result.coverage.resultLimitReached = true;
  }
  const possible = new Set(guesses);
  // A call by the selected name is the likeliest missing relation.
  const named = row => target && row.name.split(/::|\./).at(-1) === target.name;
  const ordered = [...guesses, ...unresolved.filter(row => !possible.has(row)).sort((a, b) => named(b) - named(a))];
  for (const row of ordered) {
    if (!ids.has(row.source)) continue;
    if (result.unresolvedReferences.length === limit) {
      omitUnresolved(result);
      break;
    }
    const position = site(row);
    if (!position || row.name.length > 512) continue;
    result.unresolvedReferences.push(displayReference(row, symbol(row.source), position,
      possible.has(row) ? [target.id] : []));
  }
}

/** An unresolved call belongs to a shown declaration. It is part of the answer only when that asks what a declaration calls. */
function omitUnresolved({ operation, coverage }) {
  if (!followed.has(operation)) coverage.resultLimitReached = true;
  else if (!coverage.limitations.includes(unresolvedShown)) coverage.limitations = [...coverage.limitations, unresolvedShown];
}
const unresolvedShown = 'Some unresolved calls were left out to make room for the relations.';

// A match appears twice in an answer. So shorten what describes it before a match is left out.
function fitMatches(result) {
  const size = () => Buffer.byteLength(JSON.stringify(result));
  const shorten = change => {
    const nodes = new Map(result.nodes.map(node => [node.id, change(node)]));
    result.nodes = [...nodes.values()];
    result.matches = result.matches.map(match => ({ ...match, symbol: nodes.get(match.symbol.id) }));
  };
  const sign = length => node => ({ ...node, signature: node.signature?.length > length ? node.signature.slice(0, length) + '…' : node.signature });
  const steps = [sign(160), sign(80), ({ identity: _, ...node }) => node, sign(40), node => ({ ...node, signature: null })];
  let bytes = size();
  while (bytes > resultBytes && steps.length) {
    shorten(steps.shift());
    bytes = size();
  }
  return bytes;
}

// Give up the least useful bytes first, so relations are the last thing cut.
function fitAnswer(result) {
  if (!result.nodes) return result;
  const size = () => Buffer.byteLength(JSON.stringify(result));
  let excess = size() - resultBytes;
  if (excess <= 0) return result;
  if (!result.coverage.limitations.includes(unresolvedShown)) result.coverage.limitations = [...result.coverage.limitations, unresolvedShown];
  excess = size() - resultBytes;
  const { unresolvedReferences: unresolved } = result;
  // Rows that name a candidate come first and are possible relations.
  while (excess > 0 && unresolved.length && !unresolved.at(-1).candidates.length)
    excess -= Buffer.byteLength(JSON.stringify(unresolved.pop())) + 1;
  if (excess <= 0) return result;
  // One edge shows a relation. Its other call sites are detail.
  const joined = new Set();
  result.edges = result.edges.filter(({ source, target, kind }) => {
    const relation = JSON.stringify([source, target, kind]);
    return !joined.has(relation) && joined.add(relation);
  });
  const chosen = new Set(result.selection.candidates.map(node => node.id));
  for (const node of result.nodes) {
    if (chosen.has(node.id)) continue;
    node.signature = null;
    delete node.identity;
  }
  if (size() > resultBytes) shortenIds(result);
  return result;
}

// Node IDs join the rows of one answer. Each row repeats several, so a large
// answer keeps only as many digits as tell its own nodes apart.
function shortenIds(result) {
  const shorter = new Map();
  for (const { id } of result.nodes) {
    const digest = /^(.*:)([0-9a-f]{64})$/.exec(id);
    shorter.set(id, digest ? digest[1] + digest[2].slice(0, 12) : id);
  }
  if (new Set(shorter.values()).size !== shorter.size) return;
  const short = id => shorter.get(id) ?? id;
  const rename = node => ({ ...node, id: short(node.id) });
  result.nodes = result.nodes.map(rename);
  result.selection = { ...result.selection, candidates: result.selection.candidates.map(rename) };
  result.edges = result.edges.map(edge => ({ ...edge, source: short(edge.source), target: short(edge.target),
    candidateTargets: edge.candidateTargets.map(short) }));
  result.unresolvedReferences = result.unresolvedReferences.map(row => ({ ...row, from: short(row.from), candidates: row.candidates.map(short) }));
  if (result.symbolGroups) result.symbolGroups = result.symbolGroups.map(group =>
    ({ symbol: short(group.symbol), callers: group.callers.map(short), tests: group.tests.map(short) }));
}

function renderSelection(selection, report, snapshot, limit, depth, display) {
  if (selection.state === 'unavailable') return missingFile;
  const indexed = sourceEvidence(selection.files, snapshot);
  if (indexed.size !== selection.files.length) return internalFailure('code', 'invalid-selection');
  const symbols = new Map();
  const { memberCalls } = selection;
  if (['callers', 'references'].includes(report.operation) && selection.state === 'matched' &&
      selection.symbols[0]?.kind === 'method' && !memberCalls) return internalFailure('code', 'invalid-selection');
  for (const row of [...selection.symbols, ...(memberCalls?.sources ?? [])]) {
    const file = indexed.get(row.path);
    if (!file) return internalFailure('code', 'invalid-selection');
    const node = display(row, file);
    if (!node) return internalFailure('code', 'invalid-selection');
    symbols.set(row.id, { node, row, file });
  }
  const result = { ...report, coverage: { ...report.coverage, resultLimitReached: selection.truncated },
    files: [], sourceDigests: [], unresolvedReferences: [] };
  if (selection.unresolvedTruncated) omitUnresolved(result);
  for (const id of selection.nodes) {
    if (symbols.has(id)) continue;
    const path = id.slice('file:'.length);
    const file = indexed.get(path);
    if (!file) return internalFailure('code', 'invalid-selection');
    symbols.set(id, { node: fileNode(path, file), file });
  }
  const nodes = result.nodes = selection.nodes.map(id => symbols.get(id).node);
  result.selection = { state: selection.state, candidates: selection.candidates.map(id => symbols.get(id).node) };
  if (selection.symbolGroups) result.symbolGroups = selection.symbolGroups;
  if (selection.pathSearch) {
    const { unresolvedEndpoint, ...search } = selection.pathSearch;
    result.pathSearch = { ...search, maxDepth: depth, unresolvedEndpoint: unresolvedEndpoint ?? null };
  }
  const site = edge => {
    const { row, file, node } = symbols.get(edge.source);
    if (edge.authority === 'file_membership') return null;
    return row ? referenceSite(edge, row, file, node) : file.position(edge.startByte);
  };
  result.edges = selection.relations.map(edge => displayRelation(edge, site(edge)));
  const ids = new Set(nodes.map(node => node.id));
  const paths = memberCalls ? new Set(nodes.map(node => node.path)) : indexed.keys();
  appendDisplayReferences({
    result, target: nodes[0], members: memberCalls, unresolved: selection.unresolved, ids, limit, site,
    symbol: id => symbols.get(id).node, language: id => symbols.get(id)?.file.language,
    connect(edge) {
      if (result.edges.length === limit || (!ids.has(edge.source) && ids.size === limit)) return false;
      if (!ids.has(edge.source)) {
        const { node } = symbols.get(edge.source);
        ids.add(edge.source);
        paths.add(node.path);
        nodes.push(node);
      }
      result.edges.push(displayRelation(edge, site(edge)));
      return true;
    },
  });
  return citeFiles(result, paths, indexed);
}

const unusedBatchSize = 200;
const unusedNameLength = 128;
const unusedLimitations = [
  `Checks up to ${unusedBatchSize} private functions or explicitly private Java methods. ` +
    `Names use ASCII letters, digits or _ and start with a letter or _ (${unusedNameLength} characters max). ` +
    'Skips tests, main, init, test_* and __*__.',
  'Excludes decorated Python functions, C/C++ startup and shutdown hooks, and annotated, native or serialization methods in Java. Escaped JavaScript identifiers are checked only in sampled code.',
  'Each candidate has no observed use and one whole-word match in Git-visible text. ' +
    'Comments, strings, namesakes, self-calls and cycles can hide unused code. ' +
    'Dynamic entrypoints and concurrent edits can be missed. Empty results do not prove reachability.',
];

// Java serialization discovers these methods by convention. Native methods
// have no Java body, and annotations can register entry points externally.
const javaSerializationHooks = new Set(['readObject', 'readObjectNoData', 'readResolve', 'writeObject', 'writeReplace']);

function reviewableJavaMethod(row) {
  return row.kind === 'method' && !javaSerializationHooks.has(row.name) &&
    typeof row.signature === 'string' && /\bprivate\b/.test(row.signature) && !/@|\bnative\b/.test(row.signature);
}

// The C and C++ extractors keep GCC and Clang attributes in the declaration signature.
function lifecycleAttribute(signature) {
  const attributes = signature?.matchAll(/__attribute(?:__)?\s*\(\s*\(.*?\)\s*\)|\[\[\s*(?:gnu|clang)\s*::.*?\]\]/gs);
  return attributes?.some(([list]) => /\b(?:__)?(?:constructor|destructor)(?:__)?\b/.test(list));
}

function identifierSpelling(token) {
  return token.replace(/\\u(?:([\da-fA-F]{4})|\{([\da-fA-F]+)\})/g, (raw, fixed, braced) => {
    const code = Number.parseInt(fixed ?? braced, 16);
    // Only ASCII spellings can match a review candidate.
    return code < 128 ? String.fromCharCode(code) : raw;
  });
}

// The native graph drops decorators and may preserve a reference's escaped spelling.
// Ask its parser only for files where the missing syntax could change the review.
const excludeImplicitUses = Effect.fn('TraceDecay.excludeImplicitUses')(function* (native, facts, snapshot, review) {
  const indexed = sourceEvidence(facts.files, snapshot);
  const candidates = facts.symbols.filter(row => review.ids.has(row.id));
  const byPath = Map.groupBy(candidates, row => row.path);
  const scripts = new Map(candidates.filter(row => indexed.get(row.path)?.language === 'typescript')
    .map(row => [row.name, row.id]));
  for (const { path, source } of snapshot.files) {
    const file = indexed.get(path);
    if (!file) continue;
    const rows = byPath.get(path);
    if (file.language === 'c' || file.language === 'cpp') {
      for (const row of rows ?? []) if (lifecycleAttribute(row.signature)) review.ids.delete(row.id);
      continue;
    }
    const python = file.language === 'python' && rows && source.includes('@');
    const escaped = file.language === 'typescript' && scripts.size && source.includes('\\u');
    if (!python && !escaped) continue;
    const syntax = yield* native(engine => engine.syntax(path));
    if (syntax.state !== 'rows' || syntax.digest !== 'sha256:' + file.digest) {
      review.ids.clear();
      review.withheld = true;
      return;
    }
    const { nodes, names } = syntax;
    // Tree-sitter rows hold kind, field, start byte, end byte and next sibling.
    for (let i = 0; i < nodes.length; i += 5) {
      const kind = names[nodes[i] >>> 1];
      if (python && kind === 'function_definition' && names[nodes[i + 1]] === 'definition') {
        const { line } = file.position(nodes[i + 2]);
        for (const row of rows) if (row.startLine === line) review.ids.delete(row.id);
      }
      if (escaped && kind.endsWith('identifier')) {
        const token = source.toString('utf8', nodes[i + 2], nodes[i + 3]);
        if (token.includes('\\u')) review.ids.delete(scripts.get(identifierSpelling(token)));
      }
    }
  }
});

// Absence from a sampled graph alone is weak evidence. For this explicit
// query only, veto candidates mentioned anywhere else in Git-visible text.
// This includes untracked sources outside the sample and deliberately lets
// comments suppress suggestions. A failed or over-budget scan fails closed.
const unusedFunctions = Effect.fn('TraceDecay.unusedFunctions')(function* (root, paths, facts, { coverage, partialPaths }) {
  if (coverage.resultLimitReached) return yield* Effect.fail(new Error('Incomplete extraction'));
  const eligible = new Set(paths);
  // A test reachability budget limits the transitive join. Native roots
  // still identify every potential test without traversing any calls.
  if (coverage.testAttributionLimited) for (const row of facts.symbols) {
    if (typeof row.potentialTest !== 'boolean') eligible.delete(row.path);
  }
  // Earlier engines only report a total. Never guess which path was damaged.
  if (coverage.notRead?.length) eligible.clear();
  if (coverage.filesPartial) {
    if (partialPaths?.length !== coverage.filesPartial) eligible.clear();
    else for (const path of partialPaths) eligible.delete(path);
  }
  if (!eligible.size) return { ids: new Set(), withheld: true };
  const used = new Set(facts.relations.filter(edge => edge.kind !== 'contains').map(edge => edge.target));
  for (const row of facts.imports) if (row.targetSymbol) used.add(row.targetSymbol);
  const pending = new Set(facts.unresolved.map(row => row.name.split(/::|\./).at(-1)));
  const java = new Set(facts.files.filter(file => file.language === 'java').map(file => file.path));
  const candidates = facts.symbols.filter(row => eligible.has(row.path) &&
    (row.kind === 'function' || (java.has(row.path) && reviewableJavaMethod(row))) &&
    row.visibility === 'private' && !row.test && !row.potentialTest && !used.has(row.id) && !pending.has(row.name) &&
    row.name.length <= unusedNameLength && /^[a-zA-Z_]\w*$/.test(row.name) && !/^(main|init|__.*__|test_.*)$/.test(row.name))
    .sort((a, b) => a.startByte - b.startByte);
  const batch = candidates.slice(0, unusedBatchSize);
  const counts = new Map(batch.map(row => [row.name, 0]));
  if (counts.size) {
    const count = (options, paths = []) => git(root, ['--literal-pathspecs', 'grep', '--no-textconv', ...options,
      '--threads=4', '--no-color', '-I', '-h', '-o', '-w', '-F', '-f', '-', '--', ...paths], { patterns: [...counts.keys()] }).pipe(
      Effect.map(output => { for (const name of output.split('\n')) if (counts.has(name)) counts.set(name, counts.get(name) + 1); }),
      Effect.catchIf(error => error.code === 1, () => Effect.void));
    const untracked = ['--untracked', '--exclude-standard'];
    if (yield* HostFiles) {
      const { others } = yield* listNames(root, paths);
      yield* count([]);
      yield* Effect.forEach(argumentBatches(others), batch => count(untracked, batch), { discard: true });
    } else yield* count(untracked);
  }
  return { ids: new Set(batch.filter(row => counts.get(row.name) === 1).map(row => row.id)),
    limited: eligible.size < paths.length || candidates.length > batch.length };
});

// File-wide reads that rank or list declarations. They never follow edges.
function projectQuery(query, report, facts, snapshot, unused, renderSymbol) {
  const { operation } = query;
  const { limitations } = report.coverage;
  const indexed = sourceEvidence(facts.files, snapshot);
  if (query.filePath && !indexed.has(query.filePath)) return missingFile;
  if (!indexed.size) return missingFile;
  if (unused?.withheld)
    limitations.push('No hints were evaluated because complete extraction of the sample could not be verified.');
  const symbols = new Map(facts.symbols.filter(row => indexed.has(row.path)).map(row => [row.id, row]));
  const declarations = [...symbols.values()].filter(row =>
    !['file', 'use', 'annotation_usage', 'include', 'decorator', 'export'].includes(row.kind))
    .sort((a, b) => a.path.localeCompare(b.path) || a.startLine - b.startLine || a.startByte - b.startByte);
  const display = new Map();
  function symbol(id) {
    if (display.has(id)) return display.get(id);
    const row = symbols.get(id);
    const file = indexed.get(row.path);
    const value = renderSymbol(row, file);
    if (value) display.set(id, value);
    return value;
  }
  function addFileNode(path) {
    const node = fileNode(path, indexed.get(path));
    display.set(node.id, node);
    return node.id;
  }
  const statements = new Map();
  if (operation !== 'search' && facts.imports.some(row => !row.targetPath)) limitations.push(unresolvedImports);
  if (operation === 'dependencies') {
    for (const row of facts.imports) {
      const { path, statementStart, statementEnd } = row;
      if (!indexed.has(path) || statementStart === undefined || statementEnd === undefined) continue;
      const id = 'import:' + path + ':' + statementStart;
      if (!statements.has(id)) statements.set(id, row);
    }
  }
  /** Every import, call and use that leads from one sampled file to another. */
  function* between() {
    for (const { path, specifier, targetPath, moduleChecked, statementStart: at, startByte } of facts.imports) {
      if (!indexed.has(path)) continue;
      const site = { name: specifier, authority: 'name_resolved' };
      const relation = { from: path, kind: 'imports', at: at ?? startByte, site };
      if (targetPath) {
        if (indexed.has(targetPath)) yield { ...relation, to: targetPath };
        continue;
      }
      if (moduleChecked || !/^\.\.?\//.test(specifier)) continue;
      const target = posix.join(posix.dirname(path), specifier);
      const matches = [...indexed.keys()].filter(file => file === target ||
        file.slice(0, -extname(file).length) === target || file.slice(0, -extname(file).length) === target + '/index');
      if (matches.length === 1) yield { ...relation, to: matches[0] };
    }
    for (const edge of facts.relations) {
      if (!staticAuthorities.has(edge.authority) || !['calls', 'uses'].includes(edge.kind)) continue;
      const from = symbols.get(edge.source), to = symbols.get(edge.target);
      if (from && to) yield { from: from.path, to: to.path, kind: edge.kind, at: edge.startByte, site: { name: to.name, authority: edge.authority } };
    }
  }
  // Admit whole rows and their identifiers together to meet the worker's
  // frame budget.
  function render(limit, fileLimit) {
    const result = { ...report, coverage: { ...report.coverage }, nodes: [], matches: [], edges: [],
      files: [], sourceDigests: [], unresolvedReferences: [] };
    const ids = new Set(), paths = new Set();
    const limited = () => { result.coverage.resultLimitReached = true; };
    function add(id) {
      if (ids.has(id)) return true;
      if (ids.size >= limit) return limited();
      const node = symbol(id);
      if (!node) return limited();
      ids.add(id);
      paths.add(node.path);
      result.nodes.push(node);
      return true;
    }

    if (operation === 'dead-code') {
      paths.add(query.filePath);
      if (unused.limited) limited();
      for (const row of declarations) if (unused.ids.has(row.id)) add(row.id);
    } else if (operation === 'search') {
      const scoreName = nameScorer(search.terms);
      const ranked = [];
      for (const row of declarations) {
        const match = scoreName(row.name.toLowerCase(), row.qualifiedName.toLowerCase());
        if (match.score) ranked.push({ id: row.id, ...match, tier: snapshot.tier(row.path), test: Number(row.test || testPath(row.path)) });
      }
      ranked.sort((a, b) => b.score - a.score || b.covered - a.covered || a.tier - b.tier || a.test - b.test);
      if (ranked.length > limit) limited();
      for (const { id, score } of ranked.slice(0, limit)) {
        if (add(id)) result.matches.push({ symbol: symbol(id), score, highlights: [] });
      }
    } else {
      paths.add(query.filePath);
      const related = new Map();
      for (const edge of dependencyEdges(query.filePath, query.direction, between())) {
        const other = query.direction === 'imports' ? edge.to : edge.from;
        related.set(other, [...related.get(other) ?? [], edge]);
      }
      if (related.size > fileLimit) limited();
      for (const path of [...related.keys()].slice(0, fileLimit)) paths.add(path);
      const included = path => related.has(path) && paths.has(path);
      // The files come first, so an answer that is cut keeps how they are joined.
      if (related.size) add(addFileNode(query.filePath));
      const joined = [...paths].filter(path => included(path) && add(addFileNode(path))).map(path => related.get(path));
      const edges = [...joined.map(([first]) => first), ...joined.flatMap(([, ...others]) => others)];
      if (edges.length > limit) limited();
      for (const { from, to, kind, at, site } of edges.slice(0, limit)) {
        result.edges.push(displayRelation({ source: 'file:' + from, target: 'file:' + to, kind, ...site,
          name: site.name.length <= 512 ? site.name : undefined }, indexed.get(from).position(at)));
      }
      for (const row of declarations) if (included(row.path)) add(row.id);
      for (const [id, row] of statements) {
        const { path, specifier: name } = row;
        if (!included(path)) continue;
        if (!name || name.length > 512) { limited(); continue; }
        const file = indexed.get(path);
        const start = file.position(row.statementStart), end = file.position(row.statementEnd);
        display.set(id, { id, kind: 'import', name, qualifiedName: name, path, language: file.language,
          startLine: start.line, startColumn: start.column, endLine: end.line, endColumn: end.column,
          signature: null, isExported: false });
        add(id);
      }
    }
    return citeFiles(result, paths, indexed);
  }

  if (operation === 'dead-code') limitations.push(unusedLimitations.join(' '));
  if (operation === 'dependencies') limitations.push('Dependencies include resolved imports and cross-file call or use candidates.');
  const search = operation === 'search' ? searchTerms(query.text) : undefined;
  if (search) {
    limitations.push(search.terms.length > 1
      ? 'Search ranks names that join every word first, then names containing every word, then partial matches.'
      : 'Search ranks exact names, prefixes, substrings and qualified names in that order.');
    if (search.ignored) limitations.push(`Search used ${search.terms.length} of ${search.terms.length + search.ignored} distinct words. ` +
      'Single characters and words past the limit were ignored.');
  }
  let limit = query.limit ?? 50;
  // A dependency response includes the queried path. Preserve its file list
  // when only the extra declaration rows need to shrink to fit the frame.
  let fileLimit = Math.min(limit, 199);
  while (limit > 0) {
    const result = render(limit, fileLimit);
    const size = operation === 'search' ? fitMatches(result) : Buffer.byteLength(JSON.stringify(result));
    if (size <= resultBytes) return result;
    if (operation === 'dependencies') {
      const withoutNodes = size - Buffer.byteLength(JSON.stringify(result.nodes)) + 2;
      if (withoutNodes >= resultBytes) fileLimit = Math.floor(fileLimit * resultBytes / size);
    }
    limit = Math.floor(limit * resultBytes / size);
  }
  return invalidInput;
}

if (import.meta.main) await serve();
