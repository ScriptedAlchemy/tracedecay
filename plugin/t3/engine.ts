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
import { inStreetOrder, neighbourhood } from '../../dashboard/scripts/bramblewick-index/districts.ts';
import { scriptProgram } from '../../dashboard/scripts/bramblewick-index/scripts.ts';
import { mustGiveUp, nameIn, placeOn } from './src/core/lastingMap.ts';
import { homeOf, MapAsk, mapDesk } from './src/core/mapDesk.ts';
import { folderMark, holdsCommit, isLinked, isShallow, markCommits, memberKey } from './src/core/repositoryMark.ts';
import { sameCheckout } from './src/core/checkoutIdentity.ts';
import { seekCheckout } from './src/core/seekCheckout.ts';
import { roundDeadline } from './src/core/walkTime.ts';
import { drain, generationCensus, ownCodeEngines, rankedSources, retainedCheckouts, roster } from './src/core/codeEngines.ts';
import { CheckoutExclusionsUnavailable, HostSources, hostReader, submoduleSources } from './src/core/hostFiles.ts';
import { HostGit, readHostGit, submoduleHost } from './src/core/hostGit.ts';
import { readFrameLines, writeFrames } from './src/core/stdioFrames.ts';
import { DeadlineExceeded } from './src/core/deadline.ts';
import { unreadCount } from './src/core/graphCoverage.ts';
import { recordedSelector } from './src/core/walkScope.ts';
import { workerReads } from './src/core/readLimits.ts';
import { observeCheckout } from './src/core/standaloneIdentity.ts';
import { acquireReader, readerIdleTime } from './src/core/standaloneQuerySession.ts';
import { physicalPath, physicalPathSync } from './src/core/checkoutRoot.ts';
import { git, worktreeList } from './src/core/git.ts';
import { readFileChange, readProposal } from './src/core/fileChange.ts';
import { openMentions } from './src/core/mentions.ts';
import { reviewLimitations, reviewUnused, shownNotes, spelledOnce } from './src/core/unusedCode.ts';
import { capture, captureWalk, digest, extensions, impactPath, largerThanSample, logicalPath, openUses, placeSuffix, readHead, readSource, sample, searchTerms,
  source, sourceStamps, stillSample, testPath, verified } from './src/core/workerSources.ts';
import { CitedPaths } from './src/core/impact.ts';
import { HostedEngineCodeResult, ProjectCodeQuery, ProjectCodeQueryResult, untracedTests } from './src/core/projectCode.ts';
import { queryFrameBytes as frameBytes, queryResultBytes as resultBytes } from './src/core/queryFrame.ts';
import { readWordSources, searchAhead, walkNames } from './src/core/wordIndex.ts';
import { readSources, sourceHost } from './src/core/sourceReader.ts';
import { HostedSourceResult, WorkerSourceQuery } from './src/core/hostedSource.ts';
import { workerSource } from './src/core/workerSource.ts';
import { readSourceRange } from './src/core/sourceRange.ts';
import { maxSourceBytes } from './src/core/path.ts';
import { checkoutIndex, checkoutMark, checkoutMembers, dropMemberFiles, insideMember, folderCensus, maxFolderFiles, maxMembers, ownSample, submoduleCheckout, localExclusions } from './src/core/memberCheckouts.ts';
import { surveyCursor } from './src/core/surveyCursor.ts';
import { FileCheckpointInput, maxProgramBytes, Places, PlaceSearchHit, placeSliceBytes, RepositoryGraph, StandaloneSurvey, Survey,
  submoduleSteps, workerGraphInput, workerMapSelection, workerMemberInput, workerMembersInput, workerPlacesInput, workerSurveyInput } from './src/core/survey.ts';
import { verifyEngineAddon } from './src/core/verifyEngineAddon.ts';
import { isQueryFailure, queryFailure } from './src/core/queryFailure.ts';


import type { ReaderAddon, ReaderEngine, ReaderFrame, ReaderSelection } from './src/core/readerEngine.ts';
import type { EditorDocuments } from './src/core/standaloneQuerySession.ts';
import type { ReadLimits } from './src/core/readLimits.ts';
import type { Hint, Terms, Retained, Memo, Round, VerifiedFile, Declaration } from './src/core/workerSources.ts';
import type { DistrictSurvey } from '../../dashboard/scripts/bramblewick-index/districts.ts';
import type { GitEvidence } from './src/core/hostGit.ts';
import type { MemberRow, Withheld } from './src/core/memberCheckouts.ts';
import { scriptFamily, type RunNative } from './src/core/nameUses.ts';
import type { LineageSymbol, PostimageStatus, WorkerResult } from './src/lineage/definition.ts';
import type { Postimage } from './src/lineage/patch.ts';
import type { Success as EffectSuccess } from 'effect/Effect';
import type { Generation } from './src/core/codeEngines.ts';
import type { SourceFailure } from './src/core/sourceReader.ts';
import type { QueryFailure } from './src/core/queryFailure.ts';

type ReaderProject = { workspaceRoot: string; projectId: string; projectFolder?: string | undefined };
type ReaderCache = Parameters<typeof mapDesk>[0] | null;
type Checkout = Effect.Success<ReturnType<typeof observeCheckout>>;
type RankArgs = Parameters<ReaderAddon['rankBatch']>;
type UnionKeys<T> = T extends unknown ? keyof T : never;
type Complete<T, Keys extends PropertyKey = UnionKeys<T>> = T extends unknown ? T & Partial<Record<Exclude<Keys, keyof T>, never>> : never;
type ReaderInput = {
  projectCode?: Complete<typeof ProjectCodeQuery.Type>;
  codeSource?: typeof WorkerSourceQuery.Type;
  worldGraph?: typeof workerGraphInput.Type;
  worldPlaces?: typeof workerPlacesInput.Type;
  survey?: typeof workerSurveyInput.Type;
  map?: typeof workerMapSelection.Type;
  members?: typeof workerMembersInput.Type;
  member?: typeof workerMemberInput.Type;
  submodule?: typeof submoduleSteps.Type;
  codeLineage?: LineageRequest;
  citedFiles?: typeof CitedPaths.Type;
  memoryRank?: { query: string; tokens: RankArgs[1]; candidates: RankArgs[2]; now: number };
  partial?: boolean;
  path?: string;
  symbol?: string;
};

/** T3 accepts this many notes. */
const mostNotes = 16;
const unavailable = queryFailure('internal');
const invalidInput = queryFailure('invalid-input');
const checkoutChanged = queryFailure('stale');
const tooLarge = queryFailure('limit');
const timedOut = queryFailure('timeout');
const engineTimedOut = queryFailure('engine-timeout');
const missingFile = queryFailure('missing');
const unreadable = queryFailure('unreadable');
const errorFields = (error: unknown) => error as { code?: unknown; message?: string; reason?: unknown; stderr?: unknown } | undefined;
const timedOutError = (error: unknown) => Cause.isTimeoutError(error) || errorFields(error)?.code === 'ETIMEDOUT';

// The native engine reports its own work budget as a plain failure.
const overBudget = (error: unknown) => /exceeded its \d+ second work budget/.test(errorFields(error)?.message ?? '');
// A room can also run out of time in the queue or in the native engine.
const slowPlace = (error: unknown) => timedOutError(error) || error instanceof DeadlineExceeded || overBudget(error);
// Worker stdout is framed. Never print exception messages, stacks, paths or arbitrary error codes.
function internalFailure(operation: string, kind: string) {
  console.error('TraceDecay worker failed', operation, kind);
  return unavailable;
}

// T3 knows a fixed list of causes and takes any other for a broken plugin, so only a standalone answer says that the engine was slow.
function failedRead(input: ReaderInput, error: unknown, standalone = false) {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  const fields = errorFields(cause);
  const code = fields?.code;
  let failure;
  if (slowPlace(cause) || slowPlace(error)) failure = standalone && (overBudget(cause) || overBudget(error)) ? engineTimedOut : timedOut;
  else if (cause instanceof CheckoutExclusionsUnavailable) failure = unavailable;
  else if (fields?.reason === 'out-of-range' || fields?.reason === 'invalid-input') failure = invalidInput;
  else if (code === 'ESTALE') failure = checkoutChanged;
  else if (['ENOENT', 'ENOTDIR'].includes(typeof code === 'string' ? code : '')) failure = missingFile;
  else if (['EACCES', 'EPERM', 'EILSEQ'].includes(typeof code === 'string' ? code : '') ||
    (typeof code === 'number' && typeof fields?.stderr === 'string')) failure = unreadable;
  else {
    const kind = cause instanceof TypeError ? 'TypeError' : cause instanceof RangeError ? 'RangeError' :
      cause instanceof SyntaxError ? 'SyntaxError' : code === 'EIO' ? 'EIO' : 'Error';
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
function validates<S extends Schema.Top & { DecodingServices: never }>(schema: S) {
  const decode = Schema.decodeUnknownOption(schema, { onExcessProperty: 'error' });
  return (input: unknown): input is S['Type'] => Option.isSome(decode(input));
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

function directoryIdentity(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory()) throw new Error('Expected a directory');
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function repository(path: string): Effect.Effect<Checkout | null, Effect.Error<ReturnType<typeof observeCheckout>>> {
  return typeof path === 'string' && isAbsolute(path) ? observeCheckout(path) : Effect.succeed(null);
}

// A checkout that is gone or replaced is null. A slow Git process proves neither, so its timeout is passed on.
const lookup = (path: string) => repository(path).pipe(Effect.catchIf(error => !timedOutError(error), () => Effect.succeed(null)));

function sameCommonDirectory(a: Checkout, b: Checkout) {
  return a.projectId === b.projectId;
}

// Only disclose file presence for canonical paths admitted by the same Git
// inventory as capture. A directory is never a file-impact target.
const unavailableImpact = Effect.fn('TraceDecay.unavailableImpact')(function* (root: string, path: string) {
  if (yield* sourceHost(root)) {
    const observed = yield* Effect.result(readSource(root, path, { raw: true }));
    return 'failure' in observed && errorFields(observed.failure)?.code === 'ENOENT' ? { state: 'missing' } : 'success' in observed && observed.success ? { state: 'unindexed' } : unreadable;
  }
  const file = join(root, path);
  const stat = yield* Effect.tryPromise({ try: async () =>
    await physicalPath(file) === file ? lstat(file) : null, catch: error => error,
  }).pipe(Effect.catchIf(error => errorFields(error)?.code === 'ENOENT' || errorFields(error)?.code === 'EILSEQ', () => Effect.succeed(null)));
  if (!stat) return { state: 'missing' };
  if (stat.isDirectory()) return { state: 'invalid-path' };
  if (!stat.isFile()) return unreadable;
  const names = yield* git(root, ['--literal-pathspecs', 'ls-files', '--cached', '--others',
    '--exclude-standard', '-z', '--', path]);
  return { state: names.split('\0').includes(path) ? 'unindexed' : 'missing' };
}, Effect.orElseSucceed(() => unreadable));

/** Where the manifest of a Go or Rust file can stand, nearest first. */
function manifestsAbove(path: string) {
  const name = path.endsWith('.rs') ? 'Cargo.toml' : path.endsWith('.go') ? 'go.mod' : undefined, found = [];
  for (let folder = path; name && folder !== '.';) found.push(posix.join(folder = posix.dirname(folder), name));
  return found;
}

function bounded<A extends { symbols: unknown[]; callers: unknown[]; tests: unknown[]; importers?: unknown[]; coverage: { resultLimitReached: boolean } }>(value: A) {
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
function loadStagedEngine(): ReaderAddon {
  const staged = join(import.meta.dirname, 'engine.node');
  const info = lstatSync(staged, { throwIfNoEntry: false });
  if (!info?.isFile() || (info.mode & 0o6222) !== 0) throw new Error('Invalid staged code engine addon.');
  return require(staged);
}

// Walk the working diff and then first-parent commits from newest to oldest.
// A relocation sees the final address of its destination at *that* point in
// history. Reusing an intermediate name later must not redirect an older move.
function recentMoves(paths: ReadonlySet<string>, working: string, history: string, search: string) {
  const changed = new Set<string>();
  const addresses = new Map<string, SurveyChange[]>();
  const additions = new Map<string, number>();
  const changes: SurveyChange[] = [];
  let at: number | null = null;
  let partial = false;
  let commit = 0;
  for (const raw of [working, history]) {
    const parts = raw.split('\0');
    for (let i = 0; i < parts.length - 1; ) {
      const status = parts[i++]!.trim();
      if (!status) {
        // Git records whole seconds. An edit in that second cannot identify
        // which file occupied a name that has since been reused.
        at = Number(parts[i++]) * 1000;
        commit++;
        continue;
      }
      const from = parts[i++];
      const to = status.startsWith('R') ? parts[i++] : status === 'D' ? null : from;
      if (from === undefined || to === undefined) {
        partial = true;
        break;
      }
      if (commit <= 1 && to) changed.add(to);
      if (to !== null && (status === 'A' || status.startsWith('R'))) additions.set(to, commit);
      if (to === from) continue;
      const destination = to === null ? undefined : addresses.get(to)?.at(-1);
      const final = destination ? destination.to : to;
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


type SurveyResult = typeof Survey.Type;
type SurveyChange = SurveyResult['changes'][number];
type SurveyTip = SurveyResult['tips'][number];
type SurveyEntry = Omit<SurveyResult['entries'][number], 'bytes'> & { bytes?: number };
type SurveyMember = Pick<MemberRow, 'kind' | 'closed'> & { checkoutId?: string; generation?: string };
type DirectoryAddress = Pick<SurveyEntry, 'path' | 'folder'>;
type DirectoryChild = DirectoryAddress & {
  files: number;
  changed: number;
  types: Map<string, number>;
  member?: SurveyMember;
  ordinal?: number;
};
type DirectoryPage = Pick<SurveyResult, 'partial' | 'count' | 'total' | 'directoryRevision' | 'hills' | 'entrance' | 'neighbourhood'> & {
  largest: SurveyEntry[];
  entries: SurveyEntry[];
  offset: number;
  orderedFiles?: string[];
};

type MapDesk = ReturnType<typeof mapDesk>;
type SurveyChart = Extract<Effect.Success<ReturnType<MapDesk>>, { map: unknown }>;
type SurveyPlan = ReturnType<typeof placeOn> & { key: string; home: string; root: string; chart: SurveyChart };
type SurveyLand = {
  desk: MapDesk;
  projectId?: string | undefined;
  current?: SurveyPlan | undefined;
  pending?: SurveyPlan | undefined;
};
type SurveyCheckout = {
  root: string;
  commonDirectory: string;
  physicalCheckoutId: string;
  checkoutPath: string;
  registeredRoot: string;
  workspaceRoot: string;
  projectFolder: string;
  land: SurveyLand;
  selection?: typeof workerMapSelection.Type | undefined;
  withheld: Withheld | undefined;
};

const admitted = (path: string) => logicalPath(path) && !path.includes('\uFFFD');
/** The recent additions of a repository without a map, oldest first, so its next files are placed as if they arrived later. */
function arrivals(
  current: readonly string[], untracked: ReadonlySet<string>,
  { additions, retired }: Pick<ReturnType<typeof recentMoves>, 'additions' | 'retired'>,
) {
  if (!additions.size && !untracked.size && !retired.length) return [];
  const batches = new Map<number, string[]>();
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
const heldElsewhere = Effect.fn('TraceDecay.heldElsewhere')(function* (worktrees: readonly string[], name: (path: string) => string) {
  const listed = yield* Effect.forEach(worktrees, path => git(path, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'])
    .pipe(Effect.option), { concurrency: sample.concurrency });
  if (!listed.every(Option.isSome)) return () => true;
  const names = new Set(listed.flatMap(({ value }) => value.split('\0')).map(name));
  return (id: string) => names.has(id);
});

/** A file has a lot. A folder has the entrance of its neighbourhood instead. */
const standing = ({ path, folder }: DirectoryAddress, plan: DistrictSurvey) => folder ? plan.entrances.get(path)?.row : plan.parcels.get(path);
function directoryRevision(ordered: readonly DirectoryAddress[], plan: DistrictSurvey) {
  return digest(JSON.stringify(ordered.map(entry => [entry.path, entry.folder, standing(entry, plan)])));
}

/** Another checkout has one entrance here. It has a lot of its own among the files, which are neither counted nor listed. */
const memberEntrance = (member: SurveyMember | undefined) => member && { folder: true, repository: true as const, files: 0,
  ...(member.checkoutId && { checkoutId: member.checkoutId }), ...(member.closed && { closed: member.closed }) };

/** Entries on a page of the map. A standalone request can ask for more. */
const mapPage = 12;
// Leaves room in an answer for the branches, changes and surroundings beside its entries.
const entryBytes = 32 * 1024;
/** Up to `limit` rows from `offset`. A longer page than the map's stops where its entries would crowd out the rest. */
function entryPage<Row, Entry>(rows: readonly Row[], offset: number, limit: number, entry: (row: Row) => Entry) {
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

function directoryEntries(
  paths: Iterable<string>, directory: string, changed: ReadonlySet<string>, search: string, offset: number,
  filesOnly: boolean, locate: string | undefined, plan: DistrictSurvey | undefined, members: ReadonlyMap<string, SurveyMember>,
  limit = mapPage,
): DirectoryPage | undefined {
  if (insideMember(directory, members)) return;
  const children = new Map<string, DirectoryChild>();
  const files: string[] = [];
  const whole = { files: 0, changed: 0, types: new Map<string, number>() };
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
      types: new Map<string, number>(),
    };
    const member = members.get(path);
    if (!member && !vacant) {
      child.files++;
      count++;
    } else if (key === path && member) child.member = member;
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
    const rank = (path: string) => (search ? path.toLowerCase() === search ? -2 : 0 :
      path.includes('/', prefix.length) ? 2 : 0) + Number(basename(path).startsWith('.'));
    files.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    const entries = entryPage(files, offset, limit, path => ({
      path, folder: false, files: 1, changed: Number(changed.has(path)), extension: extname(path).toLowerCase().slice(0, 16),
      ...memberEntrance(members.get(path)),
    }));
    return { partial, count: files.length, total: files.length, largest: [], entries, offset, orderedFiles: files };
  }
  if (!plan) return;
  const ordered = inStreetOrder(plan, [...children.values()]);
  const commonest = (types: ReadonlyMap<string, number>) => [...types].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
  const entry = ({ types, member, ...item }: DirectoryChild): SurveyEntry => {
    const entrance = item.folder ? plan.entrances.get(item.path) : undefined;
    const parcel = item.folder ? undefined : plan.parcels.get(item.path);
    return {
      ...item, ...memberEntrance(member), ...(entrance && { entrance }), ...(parcel !== undefined && { parcel }),
      extension: commonest(types),
    };
  };
  // A search has its own ordering. Following a resident needs the exact
  // window and ordinal the player would reach by paging this directory.
  if (locate !== undefined) {
    const ordinal = ordered.findIndex(item => item.path === locate);
    const located = ordered[ordinal];
    if (!located) return;
    located.ordinal = ordinal;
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

const measureEntries = (root: string, entries: readonly SurveyEntry[]) => Effect.forEach(entries, entry => Effect.tryPromise(async () => {
  if (entry.folder || source(entry.path)) return;
  const path = join(root, entry.path);
  if (await physicalPath(path) !== path) return;
  const stat = await lstat(path);
  if (stat.isFile() && Number.isSafeInteger(stat.size)) entry.bytes = stat.size;
}).pipe(Effect.ignore), { concurrency: sample.concurrency, discard: true });

/** The address a reader gives a checkout. Whoever opens the entrance can check it leads to the same one. */
const checkoutAddress = (environmentId: string, path: string) => digest(JSON.stringify([environmentId, resolve(path)]));
const memberIndex = (rows: readonly MemberRow[], environmentId: string) => new Map<string, SurveyMember>(rows.map(({ path, kind, checkout, closed }) => [path, {
  kind, ...(checkout && { checkoutId: checkoutAddress(environmentId, checkout.root), generation: checkout.checkoutId }),
  ...(closed && { closed }),
}]));

/** The project's folder can disappear at any time. That fails the read, not the worker. */
const physicalFolder = (path: string) => Effect.try({
  try: () => physicalPathSync(path),
  catch: error => error instanceof Error ? error : new Error('Unable to resolve project folder', { cause: error }),
});

// A directory census uses Git's index and visible paths, independent of the
// bounded symbol sample. No file bodies or checkout paths go into a map frame.
/** Project only the branch tips and current checkout that T3 admitted. */
function hostedTips({ head, defaultRef, divergence, refs }: GitEvidence['snapshot'], checkoutId: string) {
  const nameOf = (ref: string | null | undefined) => ref?.startsWith('refs/heads/') ? ref.slice(11) : null;
  const branch = nameOf(head.ref);
  const shortRef = (ref: string) => ref.replace(/^refs\/(heads|remotes)\//, '');
  const baseline = defaultRef ? shortRef(defaultRef.ref) : null;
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
function workingMoves(changes: GitEvidence['snapshot']['changes']) {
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
  { root, commonDirectory, physicalCheckoutId, checkoutPath, registeredRoot, workspaceRoot, projectFolder, land, selection, withheld }: SurveyCheckout,
  { directory, offset, branches, environmentId, search = '', filesOnly = false, locate, standalone, worktreeId, residentTargets }: typeof workerSurveyInput.Type,
) {
  search = search.trim().toLowerCase();
  /** The name that development builds saved this checkout's own map under. */
  const checkoutName = (id: string) => digest(JSON.stringify([environmentId, land.projectId, id]));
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
  const checkout = placed && selection && mark !== undefined ? {
    id: mark,
    /** Whether a Git folder still stands anywhere in the project's folder. */
    seek: (id: string) => Effect.flatMap(physicalFolder(projectFolder), folder => seekCheckout(folder, id)),
    commits: () => hostSnapshot
      ? Effect.map(hostSnapshot, ({ head, defaultRef }) => [...new Set([defaultRef?.oid, head.oid].filter(oid => oid != null))])
      : markCommits(root),
    holds: (commit: string) => holdsCommit(root, commit),
    shallow: () => hostSnapshot ? Effect.map(hostSnapshot, snapshot => snapshot.shallow) : isShallow(root),
    linked: () => isLinked(root, commonDirectory),
    /** Whether the project's own folder is a worktree of this repository. */
    inProjectFolder: () => Effect.map(Effect.orElseSucceed(repository(projectFolder), () => null),
      own => own?.commonDirectory === commonDirectory),
  } : undefined;
  const checkouts = host ? Effect.succeed([checkoutName(physicalCheckoutId)]) : Effect.gen(function* () {
    // The project's own checkout, then its worktrees in Git's order.
    const listed = (yield* worktreeList(root)).split('\0')
      .filter(line => line.startsWith('worktree ')).map(line => line.slice(9));
    const found = [];
    for (const path of new Set([registeredRoot, ...listed])) {
      const checkout = yield* Effect.orElseSucceed(repository(path), () => null);
      if (checkout?.commonDirectory === commonDirectory) found.push(checkoutName(checkout.checkoutId));
    }
    return [...new Set(found)];
  });
  // Ask first. A map that has to be fetched or cannot be read ends the survey before Git lists anything.
  let chart = placed ? yield* land.desk(selection && checkout
    ? { selection, home, folder: commonDirectory, member, checkout, checkouts }
    : { home }) : undefined;
  if (!branches && directory) {
    const folder = join(root, directory);
    const valid = yield* Effect.tryPromise(async () =>
      await physicalPath(folder) === folder && (await lstat(folder)).isDirectory()).pipe(Effect.orElseSucceed(() => false));
    if (!valid) return checkoutChanged;
  }
  const run = (...args: string[]) => git(root, args);
  const id = (path: string) => checkoutAddress(environmentId, path);
  const checkoutId = id(checkoutPath);
  const noMatch = (read: ReturnType<typeof git>) => read.pipe(Effect.catchIf(error => error.code === 1, () => Effect.succeed(null)));
  const branchOf = noMatch(run('symbolic-ref', '--quiet', '--short', 'HEAD').pipe(Effect.map(s => s.trim())));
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
  let evidence: GitEvidence['snapshot'] | undefined;
  let branch: string | null, baseline: string | null, head: string | null | undefined, shallow: boolean;
  let rows: SurveyTip[], local: Map<string | null, number | null>;
  const elsewhere: string[] = [];
  let inventory: readonly [string, string] | undefined;
  let distances;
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
    let base: string | null = null;
    local = new Map();
    for (const line of refs.trimEnd().split('\n')) {
      const [ref, date, target] = line.split('\0');
      if (ref === 'refs/remotes/origin/HEAD' && target?.startsWith('refs/remotes/origin/')) base = target;
      if (ref?.startsWith('refs/heads/')) local.set(ref.slice(11), Number(date) * 1000 || null);
    }
    if (!base) base = ['refs/heads/main', 'refs/heads/master'].find((ref) => local.has(ref.slice(11))) ?? null;
    baseline = base?.replace(/^refs\/(heads|remotes)\//, '') ?? null;
    const baseBranch = base?.replace(/^refs\/(heads\/|remotes\/origin\/)/, '') ?? null;
    rows = [];
    const checked = new Set();
    for (const block of trees.split('\0\0')) {
      const [entry, ...info] = block.split('\0');
      if (!entry?.startsWith('worktree ') || info.includes('bare')) continue;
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
        at: null, primary: false, ahead: null, behind: null,
      });
    }
    for (const name of local.keys()) {
      if (!checked.has(name))
        rows.push({ name, checkoutId: null, worktree: null, current: false, prunable: false,
          at: null, primary: false, ahead: null, behind: null });
    }
    head = localHead;
    branch = localBranch;
    shallow = localShallow;
    inventory = [refs, trees];
    distances = Effect.fnUntraced(function* (window: readonly SurveyTip[]) {
      const delta = new Map<string | null, Pick<SurveyTip, 'ahead' | 'behind'>>();
      const compare = window.flatMap((row) => (row.name && local.has(row.name) ? ['refs/heads/' + row.name] : []));
      let partial = false;
      const comparisonBase = base;
      if (comparisonBase && compare.length) {
        yield* Effect.gen(function* () {
          const oid = (yield* run('rev-parse', '--verify', comparisonBase)).trim();
          const output = yield* run('for-each-ref', '--format=%(refname)%00%(ahead-behind:' + oid + ')', ...compare);
          for (const line of output.trimEnd().split('\n')) {
            const [ref, distance] = line.split('\0');
            if (!ref || distance === undefined || !/^\d+ \d+$/.test(distance)) continue;
            if (!compare.includes(ref)) continue;
            const [before, after] = distance.split(' ');
            const ahead = Number(before), behind = Number(after);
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
  let entries: SurveyEntry[] = [], largest: SurveyEntry[] = [];
  let revision: DirectoryPage['directoryRevision'], entrance: DirectoryPage['entrance'];
  let quarter: DirectoryPage['neighbourhood'], hills: DirectoryPage['hills'];
  let planned: SurveyPlan | undefined;
  let pageOffset = offset;
  let ordering: string | string[] | (string | null)[][] | undefined;
  let members: ReturnType<typeof memberIndex> | undefined;
  if (standalone && branches) ordering = visible.map(row => [row.name, row.checkoutId]);
  const changes: SurveyChange[] = [];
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
      evidence
        ? checkoutIndex(root).pipe(Effect.map(index => ({ index })))
        : listPaths.pipe(Effect.map(paths => ({ paths }))),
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
    const paths = new Set<string>();
    const untracked = new Set<string>();
    if ('index' in listing && evidence) {
      for (const path of listing.index.tracked) paths.add(path);
      for (const { path, index, working } of evidence.changes) {
        if (index === '?') untracked.add(path);
        else if (working === 'D') paths.delete(path);
      }
      for (const path of untracked) paths.add(path);
      inventory = [[...paths].join('\0'), [...untracked].join('\0')];
    } else if ('paths' in listing) {
      const [listed, deleted] = listing.paths;
      for (const item of listed.split('\0')) {
        if (!item) continue;
        const path = item.slice(2);
        paths.add(path);
        if (item.startsWith('? ')) untracked.add(path);
      }
      for (const path of deleted.split('\0')) paths.delete(path);
      inventory = listing.paths;
    } else return unavailable;
    const found = yield* checkoutMembers(root, withheld, untracked, 'index' in listing ? listing.index : undefined);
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
      let current: string[] | undefined;
      const census = () => current ??= [...paths].filter(admitted);
      if ('resolve' in chart) chart = yield* chart.resolve(census());
      const prior = land.current?.home === home && land.current.root === root && land.current.map === chart.map ? land.current : undefined;
      if (prior?.key === key) planned = { ...prior, chart };
      else {
        const current = census();
        const { map, owner } = chart, salt = map?.salt ?? chart.salt, name = nameIn(salt);
        let held: ((name: string) => boolean) | undefined;
        // A repository that may be another one takes no lot from the files of this map.
        if (chart.unsure) held = () => true;
        else if (map && chart.shared && mustGiveUp(map, current, name))
          // The host scoped this read to one checkout. An unobserved checkout may still hold an address.
          held = host ? () => true : yield* heldElsewhere(elsewhere, name);
        planned = { key, home, root, chart, ...placeOn(map, current, { salt, owner, held, name, history: arrivals(current, untracked, recent) }) };
      }
    }
    if (residentTargets) {
      // Use only doors claimed by the same map as an ordinary directory survey.
      if (!planned || planned.chart.unsure) return unavailable;
      const targets = new Set(residentTargets.filter(target => target.checkoutId === checkoutId && target.branch === branch)
        .map(({ path }) => path));
      for (const path of targets) {
        const parcel = planned.survey.parcels.get(path);
        if (parcel === undefined || !paths.has(path) || members.has(path)) continue;
        entries.push({ path, parcel, folder: false, files: 1, changed: Number(changed.has(path)), extension: extname(path).toLowerCase().slice(0, 16) });
      }
      count = paths.size - members.size;
      total = entries.length;
      hills = planned.survey.hills;
      tips = [];
      changes.splice(0, changes.length, ...recent.changes.filter(({ from, to }) => targets.has(from) || (to !== null && targets.has(to))));
      partial = true;
    } else {
      const page = directoryEntries(paths, directory, changed, search, offset, filesOnly, locate, planned?.survey, members, standalone?.limit);
      if (!page) return invalidInput;
      partial ||= page.partial;
      ({ count, total, largest, entries, offset: pageOffset, directoryRevision: revision, entrance, neighbourhood: quarter, hills } = page);
      ordering = revision ?? page.orderedFiles;
    }
    // Keep a physical scale for non-code doors (stylesheets, assets, docs).
    // Inspect only the visible page of this Git checkout, without opening
    // files or following links to another location.
    yield* measureEntries(root, entries);
  }
  let pagination: Pick<typeof StandaloneSurvey.Type, 'next' | 'generation'> | undefined;
  if (standalone) {
    const current = yield* (branches ? Effect.all([refsOf, treesOf], { concurrency: sample.concurrency }) : listPaths);
    if (!inventory || inventory.some((snapshot, index) => snapshot !== current[index])) return staleRead;
    // A replacement checkout can have the same path, HEAD and visible entries.
    const generation = digest(JSON.stringify([
      'survey-v1', physicalCheckoutId, head, branch, directory, branches, search, filesOnly, inventory, ordering,
      ...(members?.size ? [[...members]] : []),
    ]));
    if (offset > 0 && standalone.continuation !== surveyCursor(generation, offset).continuation) return staleRead;
    const nextOffset = pageOffset + (branches ? tips.length : entries.length);
    pagination = { generation, next: nextOffset < total ? surveyCursor(generation, nextOffset) : null };
  }
  if (!host && (head !== (yield* readHead(root)) || branch !== (yield* branchOf)))
    return standalone ? staleRead : checkoutChanged;
  const result = {
    checkoutId,
    ...(!standalone && mark !== undefined && { repository: mark }),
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
    ...pagination,
    changes,
    partial,
    observedAt: yield* Clock.currentTimeMillis,
    head: head ?? null,
    shallow,
  } satisfies SurveyResult;
  while (Buffer.byteLength(JSON.stringify(result)) > resultBytes && changes.length) {
    result.partial = true;
    const { from } = changes.pop()!;
    while (changes.at(-1)?.from === from) changes.pop();
  }
  if (Buffer.byteLength(JSON.stringify(result)) > resultBytes) return tooLarge;
  if (planned) land.pending = planned;
  return result;
});


type LineagePostimage = Postimage & { readonly changedLines?: readonly number[] };
type LineageRequest = {
  readonly filePath: string;
  readonly symbol?: string;
  readonly postimages: readonly LineagePostimage[];
};
type LineageProof = typeof WorkerResult.Type;
type LineageEngine = Pick<ReaderEngine, 'index' | 'selectProjectCodeV1'>;
type LineageNode = NonNullable<Awaited<ReturnType<LineageEngine['selectProjectCodeV1']>>['rows']>['nodes'][number];

const lineageSymbolLimit = 64;
const lineageSpanLimit = 32;

function validLineage(value: unknown): value is LineageRequest {
  if (!value || typeof value !== 'object') return false;
  const { filePath, symbol, postimages }: Partial<Record<keyof LineageRequest, unknown>> = value;
  return logicalPath(filePath) &&
    (symbol === undefined || (typeof symbol === 'string' && !!symbol.trim() && symbol.length <= 512)) &&
    Array.isArray(postimages) && postimages.length <= 64 &&
    postimages.every((row: unknown) => {
      if (!row || typeof row !== 'object') return false;
      const { startLine, lineCount, changedLines, digest }: Partial<Record<keyof LineagePostimage, unknown>> = row;
      return typeof startLine === 'number' && Number.isSafeInteger(startLine) && startLine > 0 &&
        typeof lineCount === 'number' && Number.isSafeInteger(lineCount) && lineCount > 0 && lineCount <= 2048 &&
        (changedLines === undefined || (Array.isArray(changedLines) && changedLines.length <= lineageSpanLimit &&
          changedLines.every((line: unknown) => typeof line === 'number' && Number.isSafeInteger(line) &&
            line >= startLine && line < startLine + lineCount))) &&
        typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest);
    });
}

// Match exact saved lines, including terminators. Duplicate context is not
// sufficient to attribute a change to any one occurrence.
function verifyPostimages(bytes: Buffer, requests: readonly LineagePostimage[]): PostimageStatus[] {
  const lines = [0];
  for (let i = 0; i < bytes.length; i++) if (bytes[i] === 10) lines.push(i + 1);
  if (lines.at(-1) !== bytes.length) lines.push(bytes.length);
  return requests.map(({ startLine, lineCount, digest: expected }) => {
    const start = lines[startLine - 1], end = lines[startLine - 1 + lineCount];
    if (start === undefined || end === undefined) return 'historical';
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

const prioritizeLineage = Effect.fn('TraceDecay.prioritizeLineage')(function* (
  native: RunNative<LineageEngine>, request: LineageRequest, states: readonly PostimageStatus[], selected: readonly LineageNode[],
) {
  // Take one line per verified hunk before spending more work on larger edits.
  const matched = request.postimages.filter((_, i) => states[i] === 'matched');
  if (!matched.length) return selected;
  const lines = new Set<number>();
  for (let i = 0; i < lineageSpanLimit && lines.size < lineageSymbolLimit; i++) {
    for (const { startLine, lineCount, changedLines } of matched) {
      if (i >= (changedLines?.length ?? lineCount)) continue;
      lines.add(changedLines?.[i] ?? startLine + i);
      if (lines.size === lineageSymbolLimit) break;
    }
  }
  // Reuse the sealed single-file index. Bound both native calls and total
  // additional rows, including duplicate occurrences across changed lines.
  const rows = new Map<string, LineageNode>();
  // The caller has a full page, so a last row is present.
  const lastStart = selected.at(-1)!.startLine;
  let remaining = lineageSymbolLimit;
  for (const line of lines) {
    let candidates = selected;
    // Native rows are ordered by declaration start. A page can split a line.
    if (line >= lastStart && remaining) {
      const { rows: focus } = yield* native(engine => engine.selectProjectCodeV1('symbols', remaining, 1, request.filePath, undefined, { line }));
      if (!focus) continue;
      remaining -= focus.nodes.length;
      if (focus.resultLimitReached) continue;
      candidates = focus.nodes;
    }
    for (const row of candidates) {
      if (row.startLine <= line && line <= row.endLine) rows.set(row.id, row);
    }
  }
  for (const row of selected) rows.set(row.id, row);
  return [...rows.values()].slice(0, lineageSymbolLimit);
});

function unavailableLineage(checkoutPath: string, filePath: string, failure = unreadable): LineageProof {
  return { checkoutPath, filePath, ...failure, digest: null,
    symbolsComplete: false, symbols: [], postimages: [] };
}

// A file proof needs neither a repository grep nor a project-wide rebuild.
// Keep its short-lived index independent of the retained navigation generation.
const proveLineage = Effect.fn('TraceDecay.proveLineage')(function* (
  root: string, checkoutPath: string, request: LineageRequest, native: RunNative<LineageEngine>,
  confirmSample: Parameters<typeof verified>[2], own: (files: readonly { path: string }[]) => Effect.Effect<readonly { path: string }[], SourceFailure>,
) {
  const { filePath, symbol, postimages } = request;
  const empty = unavailableLineage(checkoutPath, filePath);
  if (!(yield* own([{ path: filePath }])).length) return empty;
  const names = yield* git(root, ['--literal-pathspecs', 'ls-files', '--cached', '--others',
    '--exclude-standard', '-z', '--', filePath]).pipe(Effect.orElseSucceed(() => null));
  if (names === null) return empty;
  if (!names.split('\0').includes(filePath)) {
    if (yield* sourceHost(root)) return { ...empty, ...missingFile, state: 'missing' as const };
    return yield* Effect.promise(() => lstat(join(root, filePath)).then(() => empty, error =>
      error.code === 'ENOENT' ? { ...empty, ...missingFile, state: 'missing' as const } : empty));
  }
  const head = yield* readHead(root);
  const sourceRead = yield* Effect.result(readSource(root, filePath, { raw: true }));
  if (sourceRead._tag === 'Failure') return 'code' in sourceRead.failure && sourceRead.failure.code === 'ENOENT'
    ? { ...empty, ...missingFile, state: 'missing' as const } : empty;
  const file = sourceRead.success;
  if (!file) return empty;
  const snapshot = { head, files: [file] };
  const proof = {
    checkoutPath, filePath, symbolsComplete: false as boolean, symbols: [] as LineageSymbol[],
    state: 'verified', digest: file.sha, postimages: verifyPostimages(file.source, postimages),
  } satisfies LineageProof;
  // Hunk digests describe bytes. Malformed text cannot supply symbol coordinates.
  if (source(filePath) && isUtf8(file.source)) {
    const text = file.source.toString('utf8');
    const { coverage } = yield* native(engine => engine.index([
      { path: filePath, source: text, pathRank: 0 },
    ], head));
    const { rows: selected } = yield* native(engine => engine.selectProjectCodeV1('symbols', lineageSymbolLimit, 1, filePath, symbol));
    if (selected) {
      const extracted = coverage.filesIndexed === 1 && !coverage.filesPartial && !coverage.filesUnsupported;
      proof.symbolsComplete = extracted && !selected.resultLimitReached;
      const nodes = extracted && selected.resultLimitReached && selected.nodes.length === lineageSymbolLimit && symbol === undefined
        ? yield* prioritizeLineage(native, request, proof.postimages, selected.nodes)
        : selected.nodes;
      proof.symbols = nodes.map(({ id, name, qualifiedName, startLine, endLine, startColumn, endColumn }) =>
        ({ id, name, qualifiedName, startLine, endLine, startColumn, endColumn }));
      while (proof.symbols.length && Buffer.byteLength(JSON.stringify(proof)) > resultBytes) {
        proof.symbols.pop();
        proof.symbolsComplete = false;
      }
    }
  }
  return (yield* verified(root, snapshot, confirmSample)) ? proof : unavailableLineage(checkoutPath, filePath, checkoutChanged);
});

function folderBinding(root: string) {
  try {
    if (isAbsolute(root) && physicalPathSync(root) === root &&
        !lstatSync(join(root, '.git'), { throwIfNoEntry: false })) return directoryIdentity(root);
  } catch {}
  return null;
}

// Without Git there is no revision, ignore rule or change to report. The names
// and sizes are the folder's own, and `partial` says that they prove no more.
const workspacePage = Effect.fn('TraceDecay.workspacePage')(function* (
  { root, identity, land, withheld }: { root: string; identity: string; land: SurveyLand; withheld: Withheld | undefined },
  query: typeof workerSurveyInput.Type,
) {
  const { directory, offset, branches, environmentId, filesOnly = false, locate, standalone } = query;
  const search = (query.search ?? '').toLowerCase().trim();
  const visible = (part: string) => !part.startsWith('.') && part !== 'node_modules';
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
  let planned: SurveyPlan | undefined;
  if (!search && !filesOnly) {
    const home = homeOf(environmentId, land.projectId, root), key = digest(JSON.stringify([...paths]));
    const choice = yield* land.desk({ home });
    const chart = 'resolve' in choice ? yield* choice.resolve([...paths]) : choice;
    const prior = land.current?.home === home && land.current.map === chart.map ? land.current : undefined;
    planned = prior?.key === key ? { ...prior, chart }
      : { key, home, root, chart, ...placeOn(chart.map, [...paths], { salt: chart.map?.salt ?? chart.salt, history: [] }) };
  }
  const page = directoryEntries(paths, directory, new Set<string>(), search, offset, filesOnly, locate, planned?.survey, members, standalone?.limit);
  if (!page) return invalidInput;
  yield* measureEntries(root, page.entries);
  if ((yield* present()) !== before) return standalone ? staleRead : checkoutChanged;
  const { count, total, largest, entries, directoryRevision: revision, orderedFiles, entrance: gate, neighbourhood: quarter, hills } = page;
  let paging: Pick<typeof StandaloneSurvey.Type, 'next' | 'generation'> | undefined;
  if (standalone) {
    const generation = digest(JSON.stringify(['folder-v1', root, identity, directory, search, filesOnly, revision ?? orderedFiles, [...members]]));
    if (offset > 0 && standalone.continuation !== surveyCursor(generation, offset).continuation) return staleRead;
    const nextOffset = page.offset + entries.length;
    paging = { generation, next: nextOffset < total ? surveyCursor(generation, nextOffset) : null };
  }
  const result = {
    source: 'workspace', checkoutId: checkoutAddress(environmentId, root), branch: null, head: null,
    baseline: null, shallow: false, partial: true, observedAt: yield* Clock.currentTimeMillis, tips: [], largest, changes: [],
    ...(gate && { entrance: gate }), ...(quarter && { neighbourhood: quarter }), ...(hills?.length && { hills }),
    ...(limited && { fileLimit: maxFolderFiles }), ...(revision !== undefined && { directoryRevision: revision }),
    ...paging, count, total, entries,
  } satisfies SurveyResult;
  if (planned) land.pending = planned;
  return result;
});

function codeEngineOwner(api: ReaderAddon, projectId: string, limits: ReadLimits) {
  verifyEngineAddon(api);
  return ownCodeEngines({ limits, open: root => new api.CodeEngine(projectId, digest(root)) });
}

export function createReader(project: ReaderProject | Pick<ReaderProject, 'projectId'>, addon?: string, limits?: ReadLimits, cache?: ReaderCache) {
  // A project with no checkout may rank memories. Only absolute paths can enter repository lookup.
  const worker = createWorker('workspaceRoot' in project ? project : { ...project, workspaceRoot: '' }, addon ? require(addon) : loadStagedEngine(), cache, limits, { standalone: true });
  return {
    ready: worker.ready, close: worker.close,
    query: (worktreePath: string | null, input: unknown) => worker.query({ worktreePath, input }),
    // The unsaved text of open files belongs to one read, so no reader ever holds it for the next.
    read: (worktreePath: string | null, input: unknown, editorDocuments?: EditorDocuments) => worker.read({ worktreePath, input }, editorDocuments),
  };
}

// Names parsed for an answer that a deadline stopped, for one checkout at a
// time. They outlive the reader, because the standalone server closes a reader
// that was interrupted. File stamps show which names still hold.
// What a review found out about each file stays here too, so the next review only reads what changed.
let progress: { names: Map<string, Hint>; reviewed: Map<string, Hint>; timer?: NodeJS.Timeout; checkoutId?: string } = { names: new Map(), reviewed: new Map() };
function scannedFiles({ checkoutId }: Checkout) {
  clearTimeout(progress.timer);
  if (progress.checkoutId !== checkoutId) progress = { checkoutId, names: new Map(), reviewed: new Map() };
  const { names, reviewed } = progress;
  progress.timer = setTimeout(() => { names.clear(); reviewed.clear(); }, Duration.toMillis(readerIdleTime)).unref();
  return { names, reviewed };
}

function boundReader({ workspaceRoot, projectId, projectFolder = workspaceRoot }: ReaderProject,
  api: ReaderAddon, owner: ReturnType<typeof codeEngineOwner> & { cache: MapDesk; standalone: boolean }, selection?: Checkout) {
  const { engines, cache, standalone } = owner;
  const validCodeResult = standalone ? validProjectCodeResult : validHostedCodeResult;
  const { catalog, rankBatch } = api;
  let languages: { catalogRevision: string; languages: string[] } | undefined;
  let placePage: PlacePage | undefined;
  const land: SurveyLand = { desk: cache, projectId };
  const folder = folderBinding(workspaceRoot);
  // Undefined means Git was too slow to say. The next read asks again.
  let binding = selection ? Promise.resolve(selection) :
    owner.start(lookup(workspaceRoot).pipe(Effect.catch(() => Effect.succeed(undefined))));
  function present({ root, rootIdentity, commonDirectory, commonIdentity }: Checkout) {
    try {
      return physicalPathSync(root) === root && directoryIdentity(root) === rootIdentity &&
        directoryIdentity(commonDirectory) === commonIdentity;
    } catch {
      return false; // A removed checkout no longer owns a retained generation.
    }
  }
  type ReaderGeneration = Generation & MapsRetained & MentionInput['current'] & {
    checkout: Checkout;
    agent?: boolean;
    path?: string | undefined;
    other?: string | undefined;
    terms?: Terms | undefined;
    relevant?: Relevant & { unfinished?: boolean };
    walk?: ReaderWalk | undefined;
    declarations?: Map<string, Hint> | undefined;
    sourceStamps?: Retained['sourceStamps'];
  };
  const retainedSlot = Effect.fn('TraceDecay.retainedSlot')(function* (checkout: Checkout) {
    const slot = yield* engines.peek(checkout.root);
    if (slot && (!slot.current || !sameCheckout(slot.current.checkout as Checkout, checkout))) {
      yield* engines.release(checkout.root);
      return undefined;
    }
    return slot;
  });
  function close() {
    land.current = land.pending = undefined;
    placePage = undefined;
  }
  const query = (worktreePath: string | null | undefined, input: ReaderInput, editorDocuments?: EditorDocuments): Effect.Effect<unknown, unknown> => answer(worktreePath, input, editorDocuments).pipe(
    Effect.catchIf(error => error instanceof MapAsk, ({ reply }) => Effect.succeed(reply)),
    Effect.catchCauseIf(cause => !Cause.hasInterrupts(cause) &&
      Boolean(input?.codeSource || input?.projectCode || input?.codeLineage || input?.worldGraph || input?.worldPlaces || input?.survey),
      cause => Effect.sync(() => {
        const error = Cause.squash(cause);
        return isQueryFailure(error) ? error : failedRead(input, error, standalone);
      })));
  const answer = Effect.fn('TraceDecay.workerQuery')(function* (worktreePath: string | null | undefined, input: ReaderInput, editorDocuments?: EditorDocuments, replans = 8): Effect.fn.Return<unknown, unknown> {
    const graph = input?.worldGraph;
    if (graph !== undefined && !validWorldGraph(graph)) return invalidInput;
    land.pending = undefined;
    const reading = read(worktreePath, input, editorDocuments);
    const result = yield* input?.citedFiles === undefined ? reading :
      Effect.timeoutOrElse(reading, { duration: citedMs, orElse: () => Effect.succeed(timedOut) });
    if (isQueryFailure(result)) return graph ? unavailableGraph(graph, result) : result;
    if (graph) return validGraph(result) ? result : unavailableGraph(graph, internalFailure('graph', 'invalid-result'));
    if (input?.worldPlaces !== undefined && result && 'state' in result && result.state === 'stale') return staleRead;
    if (input?.worldPlaces !== undefined) {
      if (result && 'checkpointInput' in result && result.checkpointInput !== undefined) {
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
      const plan = land.pending as SurveyPlan | undefined;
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
        return { ...result, ...(typeof kept === "object" && kept?.unkept && { unkept: kept.unkept }), ...(id && { mapped: { id, ...(unsure && { unsure }) } }) };
      }
    }
    return result;
  });
  const read = Effect.fn('TraceDecay.workerRead')(function* (worktreePath: string | null | undefined, input: ReaderInput, editorDocuments?: EditorDocuments) {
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
      const request = input?.survey;
      if (!folder || !request || request.residentTargets ||
          (worktreePath != null && worktreePath !== workspaceRoot)) return missingFile;
      return yield* localExclusions(projectFolder).pipe(
        Effect.flatMap(withheld => workspacePage({ root: workspaceRoot, identity: folder, land, withheld }, request)),
        Effect.catch(error => Effect.succeed(failedRead(input, error, standalone))));
    }
    yield* engines.releaseWhere(({ current }) => !current || !present(current.checkout as Checkout));
    const checkoutPath = resolve(worktreePath ?? workspaceRoot);
    if (checkoutPath.length > 4096) return invalidInput;
    const boundCheckout = Effect.fn('TraceDecay.bindCheckout')(function* () {
      const main = yield* lookup(workspaceRoot);
      if (!sameCheckout(registered, main)) {
        yield* engines.releaseWhere(({ current }) => !!current && sameCommonDirectory(current.checkout as Checkout, registered));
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
    const confirmSample: ConfirmReaderSample = (head, files, hostedHead) => boundCheckout().pipe(Effect.flatMap(current => {
      stillBound = sameCheckout(checkout, current);
      return stillBound ? stillSample(root, head, files, hostedHead) : Effect.succeed(false);
    }));
    const result = yield* readCheckout(checkout, checkoutPath, input, confirmSample, registered.root, editorDocuments).pipe(Effect.result);
    stillBound ??= sameCheckout(checkout, yield* boundCheckout());
    if (stillBound) return yield* Effect.fromResult(result);
    yield* engines.release(root);
    return input.codeLineage ? unavailableLineage(checkoutPath, input.codeLineage.filePath, checkoutChanged) : checkoutChanged;
  });

  const readCheckout = Effect.fn('TraceDecay.readCheckout')(function* (checkout: Checkout, checkoutPath: string, input: ReaderInput, confirmSample: ConfirmReaderSample, registeredRoot: string, editorDocuments?: EditorDocuments) {
    // A linked worktree of the project has the same repositories inside it.
    const asked = yield* Clock.currentTimeMillis;
    const withheld = yield* localExclusions(projectFolder,
      projectFolder === workspaceRoot && checkout.root !== registeredRoot ? checkout.root : undefined);
    const own: OwnReaderFiles = files => ownSample(checkout.root, files, withheld);
    if (input.survey) {
      return yield* survey({
        root: checkout.root, commonDirectory: checkout.commonDirectory, checkoutPath, registeredRoot, workspaceRoot, projectFolder, land,
        selection: input.map, physicalCheckoutId: checkout.checkoutId, withheld,
      }, input.survey);
    }
    const { root } = checkout;
    if (input.codeSource) return yield* workerSource(root, checkoutPath, input.codeSource,
      projectCode => validQuery(projectCode) ? query(checkoutPath, { projectCode }).pipe(
        Effect.map(answer => validHostedCodeResult(answer) ? answer : unavailable)) : Effect.succeed(invalidInput),
      (head, files) => verified(root, { head, files }, confirmSample).pipe(Effect.map(Boolean)));
    const code = input.projectCode;
    const graph = input.worldGraph;
    if (graph) {
      if (graph.checkoutId !== digest(JSON.stringify([graph.environmentId, checkoutPath]))) return invalidInput;
      if (graph.head !== ((yield* readHead(root)) ?? null)) return unavailableGraph(graph, checkoutChanged);
    }
    const previous = yield* retainedSlot(checkout);
    const retained = previous?.current as ReaderGeneration | undefined;
    if (input.citedFiles) return yield* readCited(root, input.citedFiles, own, confirmSample);
    if (input.worldPlaces) return yield* readPlaces(checkout, checkoutPath, input.worldPlaces, confirmSample, own);
    const lineage = input.codeLineage;
    if (lineage) return yield* engines.temporary(root, native =>
      proveLineage(root, checkoutPath, lineage, native, confirmSample, own));
    if (code && !languages) {
      const { revision, languages: descriptors } = catalog();
      languages = { catalogRevision: revision, languages: descriptors
        .filter(row => row.extensions.some(ext => extensions.has(ext.toLowerCase()))).map(row => row.name) };
    }
    const compare = code?.operation === 'freshness';
    const focus = code ? code.filePath ?? code.symbol?.filePath ?? code.from?.filePath ?? code.to?.filePath : input.path;
    if (code?.operation === 'dead-code') return yield* readUnused(checkout, checkoutPath, code, { asked, own, confirmSample, editorDocuments });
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
      ].filter((value): value is string => typeof value === 'string' && !!value.trim() && !/[\0\n\r]/.test(value)),
      identifiers: [...words, ...joined, !code?.filePath && code?.name,
        ...[code?.symbol, code?.from, code?.to].map(selector => !selector?.filePath && selector?.name)]
        .filter((name): name is string => !!name && /^[A-Za-z_$][\w$]*$/.test(name)),
      search: code?.operation === 'search', limit: code?.limit ?? 50, only: code?.operation === 'symbols',
      walks: !!code && followed.has(code.operation),
    };
    const withEngine = <A, E>(use: (native: ReaderNative) => Effect.Effect<A, E>) => previous ? use(work => engines.runNative(previous, work)) : engines.temporary(root, use);
    const withParser: NonNullable<Parameters<typeof capture>[2]["withParser"]> = use => withEngine(native => use(files => native(engine => engine.declarationNames(files))));
    // A walk starts from its own file and follows names from there. A small
    // checkout fits in one sample, and a bare name has to be found first.
    // The symbols of one file need that file alone, which is a walk that goes nowhere.
    const alone = code?.operation === 'symbols' && path && source(path);
    const outgoing = path && source(path) && scriptFamily.test(path) &&
      (code?.operation === 'callees' || (code?.operation === 'dependencies' && code.direction !== 'imported-by'));
    const walks = code && (inspect ? retained?.walk !== undefined : alone || outgoing || (followed.has(code.operation) && path && (!code.to || other)));
    // The impact tool follows the uses of one named declaration as code-query impact does,
    // so that a test that reaches it through other declarations is read as well.
    const reach: Extract<ReaderCode, { operation: 'impact' }> | undefined = !code && !graph && input.symbol !== undefined && path
      ? { operation: 'impact', symbol: { name: input.symbol, filePath: path } } : undefined;
    // Every question about one declaration goes on from the last one's walk.
    const walkKey = code ? JSON.stringify([code.filePath, code.lineRanges, code.symbol, code.from, code.to])
      : reach && JSON.stringify([reach.operation, reach.symbol]);
    let walk: ReaderWalk | undefined = walks ? (inspect ? retained?.walk : outgoing ?
      { starts: [path], imports: code.operation === 'callees' ? walkDepth(code) : 1 } : alone ? { starts: [path] } : retained?.walk && retained.walk.key === walkKey ? resumed(retained.walk) :
      { key: walkKey!, starts: [...new Set([path, other].filter((value): value is string => !!value))], rounds: [] }) : undefined;
    const memo: Memo = new Map();
    memo.set('named', [focus, path, other]);
    const mentions = mentionsIn(root, editorDocuments);
    // Nobody has asked about this checkout yet. Counting its declarations would mean parsing all of it.
    if (inspect && !retained?.agent && (yield* largerThanSample(root, memo))) {
      const { head, cached, others, note } = memo.get('listing')!;
      return projectReport(checkoutPath, code.operation, languages, { listed: cached.length + others.length, failed: 0, head, note });
    }
    const wordsBy = asked + wordMs;
    const sampleWalk = (walk: ReaderWalk) => captureWalk(root, walk, { retained, editorDocuments, own, memo, api, wordsBy, withEngine, inspect });
    const subject = code?.symbol ?? code?.to;
    // For scripts the resolver can ask for the package, module and name in one
    // search once it has read the manifest. Searching before that costs a full scan.
    if (walk && code && followed.has(code.operation) && path && !scriptFamily.test(subject?.filePath ?? path))
      yield* Effect.all([largerThanSample(root, memo), searchAhead(root, walkNames({ name: subject?.name, path: subject?.filePath ?? path }), wordMs)], { concurrency: 2 });
    const unfinished = code && scannedFiles(checkout).names;
    let snapshot = walk && (inspect || (yield* largerThanSample(root, memo))) ? yield* sampleWalk(walk) : (walk = undefined, yield* capture(root, path, { other, compare, allowMissing: inspect, partial: code?.operation === 'search' && input.partial === true, terms,
      api, wordsBy: code && followed.has(code.operation) ? wordsBy : undefined, unfinished,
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
      if (!code) return path ? yield* unavailableImpact(root, path) : invalidInput;
      const unsupported = [path, other].filter((name): name is string => !!name && !source(name));
      if (!unsupported.length || code.operation === 'path') return missingFile;
      yield* largerThanSample(root, memo);
      const { head, cached, others } = memo.get('listing')!, listed = new Set([...cached, ...others]);
      return unsupported.every(name => listed.has(name))
        ? projectReport(checkoutPath, code.operation, languages, { listed: listed.size, failed: 0, head, unsupported }) : missingFile;
    }
    if (graph && retained?.agent && (retained.outline || retained.fingerprint !== snapshot.fingerprint)) {
      return yield* readMapSample(checkout, graph, snapshot, retained, confirmSample);
    }
    let sampleSelector: Partial<ReaderGeneration> & { limited?: boolean; listed?: number; failed?: number; leftOut?: number | undefined } | undefined = graph ? undefined : { agent: true, path, other, terms, declarations: snapshot.declarations,
      limited: snapshot.limited, listed: snapshot.listed, failed: snapshot.failed, relevant: snapshot.relevant, leftOut: "leftOut" in snapshot ? snapshot.leftOut : undefined, walk };
    // A bare name was looked up in this same sample before. The engine still holds the walk that
    // followed from there, and indexing the sample again would only drop it.
    if (!walk && (reach || (code && followed.has(code.operation))) && retained?.walk && retained.walk.key === walkKey && retained.walk.from === snapshot.fingerprint) {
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
    let slot = reused && previous ? previous : yield* (outlined ? engines.outline : engines.index)(checkout, snapshot, sampleSelector);
    const native: ReaderNative = use => engines.runNative(slot, use);
    // Until this question makes a generation of its own, the last one belongs to an earlier answer.
    const answered = retained?.generation;
    const follower = code && follows(code) ? code : reach;
    const sampledGeneration = slot.current?.generation;
    // A sample of the whole checkout holds every use already.
    const following = follower && (walk || (!graph && (reach || !path) && snapshot.omitted > 0))
      ? followWalk({ code: follower, asked, key: walkKey!, walk, sampled: snapshot, native, sampleWalk, index: next => Effect.gen(function* () {
        if (hosted && !(yield* confirmSample(next.snapshot.head, next.snapshot.files)))
          return yield* Effect.fail(Object.assign(new Error('Checkout changed before indexing'), { code: 'ESTALE' }));
        return yield* engines.index(checkout, next.snapshot, { ...sampleSelector, relevant: next.snapshot.relevant, walk: next.walk },
          slot.current?.generation !== answered);
      }) }) : undefined;
    // The impact tool has no timeout to report. Out of time, it answers from the first sample and says it is cut.
    let outOfTime = false;
    const walked = following && (yield* (reach ? following.pipe(Effect.catchIf(Cause.isTimeoutError,
      () => Effect.sync(() => { outOfTime = true; return undefined; }))) : following));
    if (walked) {
      slot = walked.slot ?? slot;
      snapshot = walked.snapshot;
      sampleSelector = { ...sampleSelector, relevant: snapshot.relevant, walk: walked.walk };
    }
    const current = slot.current as ReaderGeneration;
    // Identical samples can have distinct selectors. Refresh follows the most recent code question. The impact tool
    // changes only a generation that its own walk indexed.
    const selector = recordedSelector(sampleSelector, reach ? 'tool' : walked ? 'code' : 'none', current.generation !== sampledGeneration);
    if ((reused || walked) && selector) Object.assign(current, selector);
    // Only the hints transferred to this generation can leave the unfinished scan.
    if (unfinished && code && code.operation !== 'status') {
      for (const [path, hint] of current.declarations ?? []) if (unfinished.get(path) === hint) unfinished.delete(path);
    }
    const verifySnapshot = verified(root, snapshot, confirmSample).pipe(Effect.tap(checked => Effect.sync(() => {
      const unread = new Set(current.indexed.coverage.notRead?.map(file => file.path));
      // A file the engine could not read needs text the next time it is indexed.
      current.sourceStamps = checked && new Map(checked.files.filter((file): file is Extract<typeof file, { editor?: undefined }> => !file.editor && (!!file.bytes || !unread.has(file.path)))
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
      if (isWalk(code)) {
        const selector: Selector = code.symbol ?? code.from ?? code;
        const clamp = (line: number | undefined) => line && Math.min(line, 0xffffffff);
        const { to } = code;
        const filter = { line: clamp(selector.line),
          ranges: code.lineRanges?.map(({ start, end }) => ({ start: Math.min(start, 0xffffffff), end: Math.min(end, 0xffffffff) })),
          to: to && { path: to.filePath, name: to.name, line: clamp(to.line) } };
        const depth = walkDepth(code), limit = code.limit ?? 50;
        // The engine does not trace tests that together reach too much. It still names the symbol. Say that no test was looked for.
        const untraced = code.operation === 'tests' && current.indexed.coverage.testAttributionLimited;
        const select = (member: boolean, frame?: ReaderFrame) => native(engine => engine.selectProjectCodeV1(code.operation, limit, depth,
          selector.filePath, selector.name, { ...filter, member }, { identity: standalone, frame }));
        let selection = yield* select(false), member = false;
        // The sample holds the files that can use this method, not every method of its name.
        if (selection.method !== undefined && !('rustDeclarations' in snapshot && snapshot.rustDeclarations && (yield* snapshot.rustDeclarations(selection.method)) > 1)) {
          member = true;
          selection = yield* select(member);
        }
        const census = generationCensus(selection.summary, current.indexedAt), { rows: shown } = selection;
        const report = projectReport(checkoutPath, code.operation, languages, snapshot, { ...current, ...census }, depth);
        const followsUses = followed.has(code.operation) && ['matched', 'not-required'].includes(selection.state);
        const rows = followsUses && !untraced ? walked?.rows ?? (yield* native(reachedBy(code))) : undefined;
        const gaps = rows && shown && knownGaps(report, { shown, rows, stopped: walked?.stopped, depth, asked: code.depth, snapshot });
        // Other mentions are worth a look unless the walk already left files out.
        const followedAll = rows?.length && !walked?.stopped && !walkCoverage(snapshot.relevant, depth)?.omitted;
        const { limitations } = report.coverage;
        if (selection.unresolvedImports) limitations.push(unresolvedImports);
        if (untraced) limitations.push(untracedTests);
        if (followed.has(code.operation) && selection.state === 'ambiguous') limitations.unshift(
          'Several declarations have this name, so no users were looked for. Ask again with the line of one of them.');
        if (code.operation === 'affected' || code.operation === 'impact') limitations.push(
          'Import edges indicate static dependencies. Only calls establish direct callers and test paths.');
        const checked = yield* verifySnapshot;
        if (!checked) return checkoutChanged;
        if (!shown) return missingFile;
        // Whoever asked for a route has it.
        if (followedAll && gaps && rows && !(code.operation === 'path' && shown.pathSearch?.found))
          gaps.unshift(...yield* mentions({ code, asked, selection: { ...selection, rows: shown }, rows, depth, walk: walked?.walk, files: checked.files, native, memo, current }));
        limitations.unshift(...gaps ?? []);
        const answer = ({ rows, notes }: Required<Pick<ReaderSelection, "rows" | "notes">>) => withRows({ ...report, coverage: { ...report.coverage, limitations: [...limitations, ...notes] } }, rows);
        let result = answer({ rows: shown, notes: selection.notes });
        if (Buffer.byteLength(JSON.stringify(result)) > resultBytes) {
          const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
          const cut = yield* select(member, { bytes: resultBytes, host: hostBytes(report, shown), notes: Math.max(0, mostNotes - limitations.length),
            spare: jsonBytes(limitations) - jsonBytes(limitations.slice(0, mostNotes)) });
          if (!cut.rows) return cut.state === 'unavailable' ? missingFile : tooLarge;
          result = answer({ rows: cut.rows, notes: cut.notes });
        }
        // The notes that say what is missing come first.
        result.coverage.limitations = result.coverage.limitations.slice(0, mostNotes);
        Object.assign(current, census);
        return result;
      }
      const { limit = 50 } = code;
      const words = code.operation === 'search' ? searchTerms(code.text) : undefined;
      const tiers = words && snapshot.files.map(({ path }) => ({ path, tier: snapshot.tier(path) })).filter(row => row.tier);
      const readPage = (frame?: ReaderFrame) => native(engine => {
        const shown = { identity: standalone, frame };
        if (words && tiers) return engine.search(words.terms, limit, tiers, shown);
        if (code.operation === 'dependencies') return engine.dependencies(code.filePath, code.direction, limit, shown);
        throw new TypeError('Expected a page query');
      });
      const page = yield* readPage();
      if (!(yield* verifySnapshot)) return checkoutChanged;
      if (!page.rows) return missingFile;
      Object.assign(current, generationCensus(page.summary, current.indexedAt));
      const report = projectReport(checkoutPath, code.operation, languages, snapshot,
        { ...current, indexed: { ...current.indexed, coverage: factsCoverage(current.indexed.coverage, page) } });
      report.coverage.limitations.push(...pageNotes(code.operation, page, words));
      const answer = withRows(report, page.rows);
      if (Buffer.byteLength(JSON.stringify(answer)) <= resultBytes) return answer;
      const { rows } = yield* readPage({ bytes: resultBytes, host: hostBytes(report, page.rows) });
      return rows ? withRows(report, rows) : invalidInput;
    }
    const target = input.path;
    if (!target) return invalidInput;
    const impact = yield* native(engine => engine.impact(target, input.symbol));
    if (!impact.sourceDigest) return { state: 'unindexed' };
    const checked = yield* verifySnapshot;
    if (!checked) return { state: 'changed' };
    // A caller or test may live in a different file from the inspected symbol.
    // Bind each jump to the original bytes verified above, before applying the frame budget.
    const cited = (list: typeof impact.symbols) => list.map(({ qualifiedName, ...row }) =>
      ({ ...row, sha256: current.roster.get(row.path), ...(qualifiedName !== undefined && { qualifiedName }) }));
    const { leftOut, importers, ...rows } = impact;
    const found = { ...rows, symbols: cited(rows.symbols), callers: cited(rows.callers), tests: cited(rows.tests) };
    // A walk that stopped early can leave out callers and tests further away.
    const coverage = { ...factsCoverage(impact.coverage, { notRead: leftOut }), ...((outOfTime || walked?.stopped) && { resultLimitReached: true }) };
    return bounded({ state: 'ready', ...found, coverage, ...(importers && { importers }), worktree: digest(checkout.root), digest: snapshot.files[0]!.sha,
      head: snapshot.head ?? null, omitted: snapshot.omitted, reused });
  });

  // A review leaves the graph of the last question alone.
  const readUnused = Effect.fn('TraceDecay.readUnused')(function* (checkout: Checkout, checkoutPath: string,
    { filePath, limit = 50 }: Extract<typeof ProjectCodeQuery.Type, { operation: 'dead-code' }>,
    { asked, own, confirmSample, editorDocuments }: { asked: number; own: OwnReaderFiles; confirmSample: ConfirmReaderSample; editorDocuments: EditorDocuments | undefined }) {
    const { root } = checkout;
    // Only a question from T3 has so little time. The command line has a limit of its own.
    const uses = yield* openUses(root, filePath ? [filePath] : [], { api, editorDocuments, wordsBy: filePath === undefined || standalone ? undefined : asked + wordMs });
    const report = { listed: uses.listed.size, head: uses.head, note: uses.note, failed: 0 };
    if (filePath !== undefined) {
      if (!uses.listed.has(filePath) || !(yield* own([{ path: filePath }])).length) return missingFile;
      if (!source(filePath)) return projectReport(checkoutPath, 'dead-code', languages, { ...report, unsupported: [filePath] });
    }
    const review = yield* engines.temporary(root, native => reviewUnused({ root, path: filePath, limit, identity: standalone, uses, native,
      reviewed: scannedFiles(checkout).reviewed, api, editorDocuments, own, asked }));
    if (!(yield* confirmSample(uses.head, review.files))) return checkoutChanged;
    const fingerprint = digest(JSON.stringify([root, uses.head, review.files.map(file => [file.path, file.sha])]));
    const answer = projectReport(checkoutPath, 'dead-code', languages, { ...report, failed: review.failed, fingerprint, relevant: { reviewed: true } }, {
      checkout, fingerprint, roster: roster(review), generation: (yield* retainedSlot(checkout))?.current?.generation ?? 0, indexedAt: Date.now(),
      indexedLanguages: review.languages,
      indexed: { headCommit: uses.head, partialPaths: [], coverage: { filesListed: report.listed, filesIndexed: review.indexed, filesPartial: 0 } },
    });
    const always = [...answer.coverage.limitations, ...reviewLimitations];
    // The last rows give way when the answer is larger than a frame.
    const { rows } = review, cited = (nodes: typeof rows.nodes) => new Set([...nodes.map(row => row.path), ...filePath === undefined ? [] : [filePath]]);
    for (let left = rows.nodes.length; ; left--) {
      const nodes = rows.nodes.slice(0, left), paths = cited(nodes);
      // The notes that say what is missing come first.
      answer.coverage.limitations = [...review.notes, ...shownNotes(review, nodes, filePath), ...always].slice(0, mostNotes);
      const result = withRows(answer, { nodes, files: rows.files.filter(row => paths.has(row.path)), sourceDigests: rows.sourceDigests.filter(row => paths.has(row.path)),
        resultLimitReached: rows.resultLimitReached || left < rows.nodes.length });
      if (!left || Buffer.byteLength(JSON.stringify(result)) <= resultBytes) return result;
    }
  });

  // A citation is judged by the bytes of its file. Finding the callers and tests of each one, as impact does,
  // samples and indexes the checkout once per file. The files that count are the same: listed by Git, in this
  // checkout, readable, and accepted by the engine. A large file is not parsed to find out whether it gives up on it.
  type OwnReaderFiles = NonNullable<Parameters<typeof capture>[2]['own']>;
  type ConfirmReaderSample = (
    head: Parameters<typeof stillSample>[1],
    files: Parameters<typeof stillSample>[2],
    hostedHead?: boolean,
  ) => ReturnType<typeof stillSample>;
  type ReaderNative = RunNative<ReaderEngine>;
  type ReaderCode = Extract<typeof ProjectCodeQuery.Type, {
    operation: Parameters<ReaderEngine['reached']>[0];
  }>;
  const isWalk = (code: typeof ProjectCodeQuery.Type): code is Exclude<ReaderCode, { operation: 'status' }> => walkDepths.has(code.operation);
  const follows = (code: typeof ProjectCodeQuery.Type): code is ReaderCode => followed.has(code.operation);
  type ReaderSnapshot = NonNullable<Effect.Success<ReturnType<typeof capture | typeof captureWalk>>>;
  type ReaderWalkSnapshot = NonNullable<Effect.Success<ReturnType<typeof captureWalk>>>;
  type WalkRow = Awaited<ReturnType<ReaderEngine['reached']>>[number];
  type ReaderWalk = {
    key?: string;
    from?: string;
    starts: readonly string[];
    rounds?: readonly Round[];
    imports?: number;
    bytes?: number;
    rate?: number;
  };
  type WalkIndexInput = { snapshot: ReaderWalkSnapshot; walk: ReaderWalk };
  type GraphInput = typeof workerGraphInput.Type;
  type GraphSnapshot = Pick<ReaderSnapshot, 'head' | 'files' | 'fingerprint' | 'listed' | 'omitted' | 'failed'> & { unreadVisible?: number };
  type VerifiedGraphSnapshot = Omit<GraphSnapshot, 'files'> & {
    files: readonly VerifiedFile[];
  };
  type MapsRetained = { mapSample?: { key: string; result: ReturnType<ReturnType<typeof repositoryGraph>> } };
  type ReaderPlaceRequest = typeof workerPlacesInput.Type;
  type ReachRequest = Extract<ReaderPlaceRequest, { readonly reach: string }>;
  type PlacePage = {
    checkout: Checkout;
    checkoutId: string;
    path: string;
    generation: string;
    bytes: Buffer;
    gzip: boolean;
    fingerprint: string;
    failed: number;
    omitted: number;
    head: string | undefined;
    files: readonly { path: string; sha: string }[];
  };

  const readCited = Effect.fn('TraceDecay.readCitedFiles')(function* (
    root: string, cited: typeof CitedPaths.Type, own: OwnReaderFiles, confirmSample: ConfirmReaderSample,
  ) {
    const head = yield* readHead(root);
    const names = yield* git(root, ['--literal-pathspecs', 'ls-files', '--cached', '--others',
      '--exclude-standard', '-z', '--', ...new Set(cited.flatMap(path => [path, ...manifestsAbove(path)]))]);
    const listed = new Set(names.split('\0')), suffixes = new Set(catalog().languages.flatMap(row => row.extensions));
    const ours = yield* own([...new Set(cited)].filter(path => listed.has(path) && source(path) && suffixes.has(placeSuffix(path)))
      .map(path => ({ path })));
    const manifests = new Map(ours.map(({ path }) => [path, manifestsAbove(path).find(name => listed.has(name))]));
    const paths = new Set([...manifests.keys(), ...[...manifests.values()].filter(path => path !== undefined)]);
    const read = yield* readSources(root, [...paths].map(path => ({ path })));
    const files = ours.flatMap(({ path }) => {
      const file = read.get(path)?.success;
      const manifest = manifests.get(path);
      return file ? [{ ...file, manifest: manifest === undefined ? undefined : read.get(manifest)?.success?.sha }] : [];
    });
    const [large, small] = [files.filter(file => file.size > citedParseBytes), files.filter(file => file.size <= citedParseBytes)];
    const unread = !small.length ? [] : (yield* engines.temporary(root, native => native(engine =>
      engine.outline(small.map(({ path, source }) => ({ path, source })))))).coverage.notRead.map(file => file.path);
    if (!(yield* confirmSample(head, [...read.values()].map(result => result.success).filter(file => file != null)))) return checkoutChanged;
    return { state: 'cited-files' as const, worktree: digest(root),
      files: [...large, ...small.filter(file => !unread.includes(file.path))]
        .map(({ path, sha, manifest }) => ({ path, digest: sha, ...(manifest && { manifest }) })) };
  });

  type MentionAccount = Awaited<ReturnType<ReaderEngine['account']>>;
  type MentionInput = {
    code: ReaderCode;
    asked: number;
    selection: Required<Pick<ReaderSelection, 'rows' | 'guessed'>>;
    rows: readonly WalkRow[];
    depth: number;
    walk: ReaderWalk | undefined;
    files: readonly VerifiedFile[];
    native: ReaderNative;
    memo: Memo;
    current: { explained?: { key: string; account: MentionAccount } };
  };

  /** Where else in the checkout the names of a finished walk stand. */
  const mentionsIn = (root: string, editorDocuments?: EditorDocuments) => Effect.fn('TraceDecay.findMentions')(function* (
    { code, asked, selection, rows, depth, walk, files, native, memo, current }: MentionInput,
  ) {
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
    const { rows: shown, guessed } = selection;
    const own = [...new Map([...shown.selection.candidates, ...shown.nodes].map(node => [node.id, node])).values()]
      .filter(row => origins.has(JSON.stringify([row.path, row.qualifiedName])));
    // A declaration's own file always holds it, which is no use.
    const known = new Set(own.flatMap(row => [row.id, 'file:' + row.path]));
    // A guess shows a caller that may call another method.
    const used = shown.nodes.slice(0, shown.nodes.length - guessed).some(({ id }) => !known.has(id));
    // An explanation parses every file that holds the name. The last one belongs to this graph,
    // and still holds while the files outside the graph that the engine read are the same.
    const explain = Effect.fn('TraceDecay.explainMentions')(function* (others: readonly string[]) {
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
    return yield* openMentions({ root, operation: code.operation, selected: own, used, followed, sample, uses, budget, explain, native }).pipe(
      Effect.timeout(budget), Effect.catchIf(Cause.isTimeoutError, () => Effect.succeed(['There was no time to look for other mentions.'])));
  });

  // Ask the engine which declarations the walk has reached, add the files that
  // can use them, and repeat until the depth or the names run out.
  const followWalk = Effect.fn('TraceDecay.followWalk')(function* <Slot, IndexError>(
    { code, asked, key: walkKey, walk, sampled, native, sampleWalk, index }: {
      code: ReaderCode;
      asked: number;
      key: string;
      walk: ReaderWalk | undefined;
      sampled: ReaderSnapshot;
      native: ReaderNative;
      sampleWalk: (walk: ReaderWalk) => ReturnType<typeof captureWalk>;
      index: (next: WalkIndexInput) => Effect.Effect<Slot, IndexError>;
    },
  ) {
    const depth = walkDepth(code);
    const key = (row: Declaration) => JSON.stringify([row.path, row.qualifiedName]);
    let slot: Slot | undefined, snapshot = sampled, rows: readonly WalkRow[] = [];
    let stopped: 'names' | 'time' | undefined = 'names', rate = walk?.rate ?? 0, size = 0;
    let rounds = walk?.rounds ?? [], seen: Set<string> | undefined;
    // The rate of an earlier question is what new files cost. The engine still holds the ones it read then.
    let held = rate ? sampled.files.reduce((total, file) => total + file.size, 0) : 0;
    // Files that found no room leave none for another round. Its rebuild would add next to nothing.
    const full = () => (walk?.bytes ?? Infinity) >= sample.walk.bytes && 'rounds' in snapshot.relevant && snapshot.relevant.rounds?.slice(0, rounds.length).some(round => round.omitted);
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
      const previousNames = seen;
      const fresh = rows.filter(row => row.hop < depth && !previousNames.has(key(row)) && !row.name.startsWith('<')).slice(0, roundNames);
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
      rounds = next.rounds;
      const before = snapshot.fingerprint;
      snapshot = grown;
      size = grown.files.reduce((total, file) => total + file.size, 0);
      if (grown.fingerprint === before) continue;
      const began = yield* Clock.currentTimeMillis;
      slot = yield* index({ snapshot: grown, walk });
      // Small samples mostly measure the fixed cost.
      if (size > sample.context.bytes) walk.rate = rate = ((yield* Clock.currentTimeMillis) - began) / size, held = 0;
    }
    if (stopped === 'time' && empty()) return yield* Effect.fail(new Cause.TimeoutError('No use was followed in time'));
    // Until a bare-name walk takes its first step, the initial name sample still owns the graph.
    return { slot, snapshot, rows, stopped, walk: walk?.from && !rounds.length ? undefined : walk };
  });

  // The engine reviews its full sample before the map drops nodes or edges.
  const readGraph = Effect.fn('TraceDecay.readGraph')(function* (
    root: string, graph: GraphInput, snapshot: GraphSnapshot, native: ReaderNative,
    indexed: { coverage: Parameters<typeof factsCoverage>[0] },
    verify: Effect.Effect<VerifiedGraphSnapshot | null, SourceFailure>,
  ) {
    const paths = snapshot.files.map(file => file.path);
    // Without a count of the names the map comes without a review.
    const once = graph.reviewUnused ? yield* native(engine => engine.unusedCandidates()).pipe(
      Effect.flatMap(({ names, withheld }) => withheld ? Effect.succeed(undefined) : spelledOnce(root, paths, names)),
      Effect.orElseSucceed(() => undefined)) : undefined;
    const readMap = (frame?: { bytes: number; host: number; notes: number }) => native(engine =>
      engine.map(snapshot.fingerprint, paths, [...new Set(graph.paths)], once, { omitted: unreadCount(snapshot) > 0, frame }));
    const map = yield* readMap();
    const checked = yield* verify;
    if (!checked) return unavailableGraph(graph, checkoutChanged);
    const unread = unreadLimitations(factsCoverage(indexed.coverage, map));
    if (!map.rows) {
      const answer = unavailableGraph(graph, unreadable, snapshot.listed);
      answer.coverage.limitations.push(...unread);
      return answer;
    }
    const answer = repositoryGraph(graph, checked, { ...map, rows: map.rows }, unread,
      yield* streetBuildings(map.structures, checked, native));
    const whole = answer(map.rows);
    if (Buffer.byteLength(JSON.stringify(whole)) <= resultBytes) return whole;
    const { rows } = yield* readMap({ bytes: resultBytes,
      // Two objects become one, so a pair of braces turns into a comma.
      host: Buffer.byteLength(JSON.stringify(answer({}))) - 1,
      notes: unusedLimitations.reduce((total, note) => total + Buffer.byteLength(JSON.stringify(note)) + 1, 0) });
    return rows ? answer(rows) : unavailableGraph(graph, tooLarge, snapshot.listed);
  });

  // Panning to a different sample must not replace the agent's retained index
  // or change the focus used by its next status or freshness query.
  const readMapSample = Effect.fn('TraceDecay.readMapSample')(function* (
    checkout: Checkout, graph: GraphInput, snapshot: GraphSnapshot, retained: MapsRetained, confirmSample: ConfirmReaderSample,
  ) {
    const key = digest(JSON.stringify([graph.checkoutId, [...graph.paths].sort(), snapshot.fingerprint, snapshot.listed,
      snapshot.failed, unreadCount(snapshot), snapshot.files.map(file => file.path)]));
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
  const inspectDeclarations = Effect.fn('TraceDecay.inspectDeclarations')(function* (
    root: string, file: { path: string; source: Buffer }, head: string | null,
  ) {
    const suffixes = new Set(catalog().languages.flatMap(row => row.extensions));
    if (!suffixes.has(placeSuffix(file.path))) return null;
    return yield* engines.temporary(root, native => Effect.gen(function* () {
      yield* native(engine => engine.index([
        { path: file.path, source: file.source.toString('utf8'), pathRank: 0 }], head ?? undefined));
      const [named] = yield* native(engine => engine.roomProgram());
      type Definitions = Effect.Success<ReturnType<Parameters<typeof readFileChange>[3]['inspect']>>;
      return named ? (JSON.parse(named) as { definitions: Definitions }).definitions : null;
    }));
  });

  // The callers and tests that impact names, from a sample that leaves the agent's retained index alone.
  const readReach = Effect.fn('TraceDecay.readReach')(function* (root: string, request: ReachRequest, confirmSample: ConfirmReaderSample, own: OwnReaderFiles) {
    const { checkoutId, head, path, digest: sha, reach: symbol } = request;
    const name = symbol.split('::').at(-1)!;
    const snapshot = yield* capture(root, path, { own, api, terms: { literals: [name], identifiers: /^[A-Za-z_$][\w$]*$/.test(name) ? [name] : [] } });
    if (!snapshot) return missingFile;
    if (head !== (snapshot.head ?? null) || snapshot.files[0]?.sha !== sha) return staleRead;
    const impact = yield* engines.temporary(root, native => Effect.gen(function* () {
      yield* native(engine => engine.index(rankedSources(snapshot.files).map(
        ({ path, source, pathRank }) => ({ path, source, pathRank })), snapshot.head));
      return yield* native(engine => engine.impact(path, symbol));
    }));
    if (!impact.sourceDigest || impact.selection === 'file_not_indexed') return unreadable;
    if (!(yield* verified(root, snapshot, confirmSample))) return staleRead;
    const digests = new Map(snapshot.files.map(file => [file.path, file.sha]));
    const rows = (list: Awaited<ReturnType<ReaderEngine['impact']>>['callers']) => list.slice(0, 64).map(({ path, name, line }) => {
      const digest = digests.get(path);
      return { path, name, line, ...(digest !== undefined && { digest }) };
    });
    return { state: 'reach' as const, checkoutId, head, path, digest: sha, symbol, selection: impact.selection,
      callers: rows(impact.callers), tests: rows(impact.tests),
      limited: impact.coverage.resultLimitReached || impact.coverage.testAttributionLimited ||
        snapshot.omitted > 0 || impact.callers.length > 64 || impact.tests.length > 64 };
  });

  const readPlaces = Effect.fn('TraceDecay.readPlaces')(function* (
    checkout: Checkout, checkoutPath: string, request: ReaderPlaceRequest, confirmSample: ConfirmReaderSample, own: OwnReaderFiles,
  ) {
    const { root } = checkout;
    const { environmentId, checkoutId, head, path, search, generation, offset = 0 } = request;
    if (checkoutId !== digest(JSON.stringify([environmentId, checkoutPath]))) return invalidInput;
    const host = yield* HostGit;
    const change = 'change' in request && request.change;
    const proposal = 'proposal' in request && request.proposal;
    const evidence = host && !host.submodule && (change || proposal) ? yield* readHostGit(host, checkoutPath, !proposal) : null;
    if (head !== (evidence ? evidence.snapshot.head.oid : ((yield* readHead(root)) ?? null))) return staleRead;

    if (path && !(yield* own([{ path }])).length) return missingFile;
    if ('change' in request && request.change) {
      const inspect = (bytes: Buffer) => inspectDeclarations(root, { path: request.path, source: bytes }, head);
      return (yield* readFileChange(root, head, request, {
        inspect, confirm: files => confirmSample(head ?? undefined, files, !!evidence), evidence,
      })) ?? unreadable;
    }
    if ('reach' in request && request.reach !== undefined) return yield* readReach(root, request, confirmSample, own);
    if ('proposal' in request && request.proposal !== undefined) return yield* readProposal(root, head, request, evidence);

    if (request.source) {
      const { path, startLine, endLine } = request;
      const snapshot = { head: head ?? undefined, files: [{ path, sha: request.digest }] };
      const checked = yield* verified(root, snapshot, confirmSample);
      if (!checked) return staleRead;
      const [file] = checked.files;
      if (!file || !isUtf8(file.source) || file.source.includes(0)) return unreadable;
      const text = file.source.toString('utf8');
      // The range reader uses LF and CRLF coordinates. The JS/TS analyzer
      // also recognizes standalone CR and Unicode separators.
      if (/\r(?!\n)|[\u2028\u2029]/.test(text)) return unreadable;
      const admitted = yield* engines.temporary(root, native => Effect.gen(function* () {
        yield* native(engine => engine.index([{ path, source: text, pathRank: 0 }], snapshot.head));
        return (yield* native(engine => engine.places(path))).files.length > 0;
      }));
      if (!admitted) return unreadable;
      if (!(yield* confirmSample(snapshot.head, checked.files))) return staleRead;
      const readLines = (startLine: number, endLine: number) => readSourceRange({ path, startLine, endLine, maxBytes: 4096 },
        () => Effect.succeed(file.source));
      // A point after the final newline has no physical source line.
      const lines = yield* readLines(startLine, endLine).pipe(
        Effect.map(range => ({ range })),
        Effect.catch(error => {
          const { totalLines } = error;
          if (error.reason !== 'out-of-range' || totalLines === undefined || totalLines <= 0 ||
            startLine !== endLine || startLine !== totalLines + 1 || file.source.at(-1) !== 10) return Effect.fail(error);
          return readLines(totalLines, totalLines).pipe(Effect.map(range => ({ range, eofLine: startLine })));
        }),
      );
      const { range } = lines;
      return { state: 'source' as const, checkoutId, head, path, digest: range.digest,
        startLine: range.startLine, endLine: range.endLine, text: range.text, truncated: range.truncated,
        nextLine: range.endLine < range.totalLines && range.endLine < endLine ? range.endLine + 1 : null,
        ...('eofLine' in lines && { eofLine: lines.eofLine }) };
    }

    // Retain one encoded program, never the original source.
    // Revalidate every dependency even when only a later byte slice is requested.
    let page = placePage?.checkoutId === checkoutId && placePage.path === path &&
      sameCheckout(placePage.checkout, checkout) ? placePage : undefined;
    if (!generation || page?.generation !== generation) {
      const { revision, languages } = catalog();
      const suffixes = new Set(languages.flatMap(row => row.extensions));
      const scriptExtensions = languages.find(row => row.name === 'typescript')?.extensions;
      if (!scriptExtensions) return unreadable;
      const scripts = new Set(scriptExtensions);
      const related = search ? suffixes : path && scripts.has(placeSuffix(path)) ? scripts : new Set<string>();
      const terms = search ? { literals: [search], identifiers: [] } : undefined;
      const snapshot = yield* capture(root, path, { terms, placeExtensions: related, own, api });
      if (!snapshot) {
        if (search || path === undefined || generation || request.digest) return search ? missingFile : staleRead;
        const boundary = yield* placeBoundary(root, path);
        if (boundary.limitation === undefined) return boundary;
        const bytes = boundaryProgram(path, head, boundary);
        if (!(yield* confirmSample(head ?? undefined, []))) return staleRead;
        return { state: 'page' as const, checkoutId, head, generation: digest(bytes), offset: 0, gzip: false, next: null,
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
        if (path === undefined || !Buffer.isBuffer(result)) return unreadable;
        if (result.length > maxProgramBytes) return tooLarge;
        const packed = result.length > placeSliceBytes ? gzipSync(result, { level: 1 }) : result;
        const gzip = packed.length < result.length;
        page = { checkout, checkoutId, path, generation: digest(result), bytes: gzip ? packed : result, gzip,
          fingerprint: snapshot.fingerprint, failed: snapshot.failed, omitted: snapshot.omitted,
          head: snapshot.head, files: snapshot.files.map(({ path, sha }) => ({ path, sha })) };
      }
    }
    if (!page || (generation && generation !== page.generation) || head !== (page.head ?? null) ||
        (request.digest && request.digest !== page.files[0]?.sha)) return staleRead;
    if (offset >= page.bytes.length) return invalidInput;
    if (!(yield* verified(root, page, confirmSample))) return staleRead;
    const end = Math.min(offset + placeSliceBytes, page.bytes.length);
    placePage = page;
    return { state: 'page' as const, checkoutId, head, generation: page.generation, offset, gzip: page.gzip,
      next: end < page.bytes.length ? end : null, data: page.bytes.toString('base64', offset, end) };
  });

  return { query, close, ready: binding.then(() => undefined) };
}

// The registered reader and each selected repository reader borrow from one
// engine owner. Repository readers keep only their own survey and place state.
export function createWorker(
  project: ReaderProject,
  addon: unknown,
  cache?: ReaderCache,
  limits = workerReads,
  { standalone = false } = {},
) {
  const api = addon as ReaderAddon;
  const owner = { ...codeEngineOwner(api, project.projectId, limits), cache: mapDesk(cache ?? undefined), standalone };
  const reader = boundReader(project, api, owner);
  const repositories = new Map<string, { checkout: Checkout; reader: typeof reader }>();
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
  const identifyMember = Effect.fn('TraceDecay.identifyMember')(function* (root: string, { environmentId }: typeof workerMemberInput.Type) {
    const checkout = yield* repository(root).pipe(Effect.orElseSucceed(() => null));
    if (!checkout && !folderBinding(root)) return missingFile;
    const answer = { checkoutId: checkoutAddress(environmentId, root), key: memberKey(yield* projectRoot, checkout?.root ?? root) };
    if (!checkout) return answer;
    const mark = yield* checkoutMark(checkout);
    return sameCheckout(checkout, yield* repository(root).pipe(Effect.orElseSucceed(() => null)))
      ? { ...answer, checkout: mark } : checkoutChanged;
  });
  const listMembers = Effect.fn('TraceDecay.listMembers')(function* (root: string, { environmentId }: typeof workerMembersInput.Type) {
    const checkout = yield* repository(root).pipe(Effect.orElseSucceed(() => null));
    const folder = checkout ? null : folderBinding(root);
    if (!checkout && !folder) return missingFile;
    const withheld = yield* readWithheld;
    const census = yield* (checkout ? checkoutMembers(checkout.root, withheld) : folderCensus(root, withheld));
    const { rows } = census;
    const partial = 'partial' in census ? census.partial : census.limited;
    if (checkout ? !sameCheckout(checkout, yield* repository(root).pipe(Effect.orElseSucceed(() => null))) : folderBinding(root) !== folder)
      return checkoutChanged;
    const home = yield* projectRoot, base = checkout?.root ?? root;
    const unchecked = ({ closed }: (typeof rows)[number]) => closed === 'not-listed' || closed === 'limit';
    let remaining = maxMembers - rows.filter(row => !unchecked(row)).length;
    const listed = rows.filter(row => !unchecked(row) || remaining-- > 0);
    return { checkoutId: checkoutAddress(environmentId, root), key: memberKey(home, base),
      partial: partial || listed.length < rows.length,
      members: [...memberIndex(listed, environmentId)]
        .map(([path, member]) => ({ path, key: memberKey(home, join(base, path)), ...member })) };
  });
  const dispatch = Effect.fn('TraceDecay.dispatchWorkerRead')(function* (frame: WorkerReadFrame, editorDocuments?: EditorDocuments) {
    // The dispatcher and bound reader validate each operation before it runs.
    const request = frame.input as ReaderInput | undefined;
    if (request?.codeSource !== undefined && request.submodule !== undefined) return invalidInput;
    const { submodule, ...input } = request ?? {};
    const { members, member } = input;
    if (((members !== undefined || member !== undefined) && Object.keys(input).length !== 1) ||
        (members !== undefined && !validMembersInput(members)) || (member !== undefined && !validMemberInput(member)) ||
        (submodule !== undefined && !validSubmodule(submodule))) return invalidInput;
    const inspect = members ? (root: string) => listMembers(root, members)
      : member && ((root: string) => identifyMember(root, member));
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
    const after = yield* resolveSubmodule;
    return before.checkoutId === after?.checkoutId ? answer : checkoutChanged;
  });
  const readCheckout = Effect.fn('TraceDecay.readSelectedCheckout')(function* (
    { repositoryRoot: root, worktreePath, input }: WorkerReadFrame & { readonly input: ReaderInput },
    editorDocuments?: EditorDocuments,
  ) {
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
        const oldest = repositories.entries().next();
        if (!oldest.done) {
          const [path, retained] = oldest.value;
          retained.reader.close();
          repositories.delete(path);
        }
      }
      entry = { checkout, reader: boundReader({ ...project, projectFolder, workspaceRoot: root }, api, owner, checkout) };
    }
    repositories.set(root, entry);
    return yield* entry.reader.query(null, input);
  });
  const read = (frame: WorkerReadFrame, editorDocuments?: EditorDocuments) => {
    const graph = (frame.input as ReaderInput | undefined)?.worldGraph;
    return owner.read(dispatch(frame, editorDocuments), () => graph !== undefined && validWorldGraph(graph)
      ? unavailableGraph(graph, timedOut) : timedOut);
  };
  const query = (frame: WorkerReadFrame) => {
    const input = frame.input as ReaderInput | undefined;
    const projectRead = frame.repositoryRoot !== undefined || input?.memoryRank !== undefined;
    if (projectRead && owner.signal.aborted) return Promise.resolve(unavailable);
    return owner.run(read(frame)).catch(error => {
      if (slowPlace(error) && (input?.worldPlaces || input?.worldGraph || input?.survey || input?.projectCode))
        return failedRead(input, error);
      throw error;
    });
  };
  return { query, read, readWithin: (frame: WorkerReadFrame) => owner.within(read(frame)), close, ready: reader.ready };
}

type WorkerReadFrame = {
  readonly id?: number | undefined;
  readonly repositoryRoot?: string | undefined;
  readonly worktreePath?: string | null | undefined;
  readonly input?: unknown;
};

function serve() {
  const write = writeFrames(process.stdout);
  // T3 ends the input and then signals. The handlers stay, so that signal cannot stop the cleanup.
  const stopped = Effect.callback<void>(resume => {
    function shutdown() {
      process.stdin.destroy();
      resume(Effect.void);
    }
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  });
  type Request = { frame: Record<string, unknown>; cancelled: Deferred.Deferred<null> };
  let active: { worker: ReturnType<typeof createWorker>; workspaceRoot: string } | undefined;
  const host = hostReader(write);
  const dispatch = Effect.fn('TraceDecay.workerFrame')(function* ({ frame, cancelled }: Request) {
    if (!active) {
      const { project, cache } = frame;
      if (frame.format !== 1 || typeof project !== 'object' || project === null ||
          !('projectId' in project) || typeof project.projectId !== 'string' || !project.projectId ||
          !('workspaceRoot' in project) || typeof project.workspaceRoot !== 'string')
        return yield* Effect.fail(new Error('Expected a worker envelope'));
      const { projectId, workspaceRoot } = project;
      const projectFolder = 'projectFolder' in project ? project.projectFolder : undefined;
      if (projectFolder !== undefined && typeof projectFolder !== 'string')
        return yield* Effect.fail(new Error('Expected a worker envelope'));
      const registration = { projectId, workspaceRoot, ...(projectFolder !== undefined && { projectFolder }) };
      const worker = yield* acquireReader(Effect.try(() => {
        const api = loadStagedEngine();
        verifyEngineAddon(api, { hosted: true });
        return createWorker(registration, api, cache as ReaderCache, workerReads);
      }));
      active = { worker, workspaceRoot };
      return;
    }
    const { id, repositoryRoot, worktreePath, input, checkoutGit, checkoutSearch } = frame;
    if (typeof id !== 'number' || (repositoryRoot !== undefined && typeof repositoryRoot !== 'string') ||
        (worktreePath != null && typeof worktreePath !== 'string'))
      return yield* Effect.fail(new Error('Invalid worker frame'));
    const root = repositoryRoot ?? worktreePath ?? active.workspaceRoot;
    const query = host.during(id, resolve(root), active.worker.readWithin({ repositoryRoot, worktreePath, input }),
      typeof checkoutGit === 'number' ? checkoutGit : undefined, typeof checkoutSearch === 'number' ? checkoutSearch : undefined);
    const value = yield* Effect.raceFirst(query, Deferred.await(cancelled)).pipe(Effect.catch(error =>
      Effect.succeed(isQueryFailure(error) ? error : failedRead((input as ReaderInput | undefined) ?? {}, error))));
    const reply = { id, value };
    yield* write(Buffer.byteLength(JSON.stringify(reply)) <= frameBytes ? reply : { id, value: tooLarge });
  });
  // T3 answers a read of its file index while the request that needs it still runs.
  const frames = Effect.gen(function* () {
    const requests = yield* Queue.unbounded<Request, Cause.Done>();
    // T3 sends one query at a time. Register it before queueing so a cancellation
    // in the same input chunk also interrupts the read and reaps its Git child.
    let pending: Request | undefined;
    const receive = Stream.runForEach(readFrameLines(process.stdin, frameBytes), Effect.fnUntraced(function* (line) {
      if (typeof line !== 'string') return yield* Effect.fail(new Error('Invalid worker frame'));
      const decoded: unknown = yield* Effect.try(() => JSON.parse(line));
      if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded))
        return yield* Effect.fail(new Error('Invalid worker frame'));
      const frame = decoded as Record<string, unknown>;
      if (frame.cancel === true) {
        if (pending && pending.frame.id === frame.id) Deferred.doneUnsafe(pending.cancelled, Effect.succeed(null));
      } else if (frame.read !== undefined) {
        if (typeof frame.id === 'number') host.receive({ id: frame.id, read: frame.read });
      } else {
        pending = { frame, cancelled: Deferred.makeUnsafe<null>() };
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



type Failure = typeof QueryFailure.Type;
type Graph = typeof RepositoryGraph.Type;
type Building = NonNullable<Graph['buildings']>[number];
type GraphQuery = { readonly checkoutId: string; readonly head: string | null };
type NotRead = { readonly path: string; readonly reason: string };
type NativeRun<Engine> = <A>(use: (engine: Engine) => A | PromiseLike<A>) => Effect.Effect<A, NodeJS.ErrnoException>;
type ShapesEngine = { shapes(files: readonly { path: string; source: string }[]): Promise<readonly string[]> };
/** What the place readers ask of the addon's `CodeEngine`. */
type PlaceEngine = Parameters<typeof scriptProgram>[0] & {
  index(files: readonly { path: string; source: string; pathRank: number }[], head?: string): Promise<{
    readonly coverage: { readonly notRead?: readonly NotRead[] };
  }>;
  roomProgram(path?: string): Promise<readonly string[]>;
};
type PlaceFile = Awaited<ReturnType<typeof scriptProgram>>['files'][number];
/** A sample taken with `placeExtensions` holds the bytes of each file. */
type PlaceSource = { readonly path: string; readonly sha: string; readonly size: number; readonly source: Buffer };
type PlaceSnapshot = {
  readonly files: NonNullable<EffectSuccess<ReturnType<typeof capture>>>['files'];
  readonly head?: string | undefined; readonly failed: number; readonly omitted: number;
};
type PlaceRequest = {
  readonly checkoutId: string; readonly head: string | null; readonly path?: string | undefined;
  readonly search?: string | undefined; readonly offset?: number | undefined;
};
type Boundary = { readonly digest: string; readonly limitation: string } | ((Failure | typeof staleRead) & { readonly limitation?: undefined });
type Selector = { readonly name?: string | undefined; readonly filePath?: string | undefined; readonly line?: number | undefined };
type WalkCode = Selector & {
  readonly operation: string; readonly depth?: number | undefined; readonly symbol?: Selector | undefined;
  readonly from?: Selector | undefined; readonly to?: Selector | undefined;
  readonly lineRanges?: readonly { readonly start: number; readonly end: number }[] | undefined;
};
type ReachedEngine<Rows> = {
  reached(operation: string, hop: number, depth: number, path: string | undefined, name: string | undefined,
    filter: ReturnType<typeof walkSelector>['filter']): Rows;
};
type Relevant = {
  readonly rounds?: readonly { readonly hop: number; readonly matched: number; readonly omitted: number }[] | undefined;
  readonly imports?: { readonly cut: boolean; readonly manifests: boolean };
  readonly alone?: boolean; readonly reviewed?: boolean; readonly vendoredFolders?: boolean; readonly omitted?: number; readonly matched?: number;
  readonly generated?: number | undefined; readonly vendored?: number | undefined; readonly full?: boolean; readonly named?: boolean;
  readonly seems?: boolean; readonly timedOut?: boolean;
};
type ReportSnapshot = {
  readonly fingerprint?: string; readonly files?: Parameters<typeof roster>[0]['files']; readonly head?: string | undefined;
  readonly relevant?: Relevant | undefined; readonly unsupported?: readonly string[] | undefined; readonly note?: string | undefined;
  readonly waiting?: { readonly own?: number; readonly count: number; readonly stuck: boolean } | undefined;
  readonly searched?: boolean; readonly listed: number; readonly failed: number; readonly limited?: boolean | undefined;
  readonly leftOut?: number | undefined;
};
type ReportCoverage = Generation['indexed']['coverage'] & {
  readonly notRead?: readonly NotRead[]; readonly edgeAbstentions?: number; readonly testAttributionLimited?: boolean;
  readonly filesUnsupported?: number;
};
type ReportGeneration = Omit<Generation, 'indexed'> & {
  readonly indexed: Omit<Generation['indexed'], 'coverage'> & { readonly coverage: ReportCoverage };
  readonly relevant?: Relevant | undefined; readonly declarations?: ReadonlyMap<string, unknown> | undefined;
  readonly path?: string | undefined; readonly other?: string | undefined; readonly listed?: number | undefined;
  readonly failed?: number | undefined; readonly limited?: boolean | undefined; readonly leftOut?: number | undefined;
};
type Report = ReturnType<typeof projectReport>;

function fileSize(bytes: number | bigint | undefined) {
  const mib = Number(bytes) / (1024 * 1024);
  return mib < 1024 ? mib.toFixed(1) + ' MiB' : (mib / 1024).toFixed(1) + ' GiB';
}

// Explains a listed file that the sampler could not read. A link is named and
// never followed. A large file is described from its metadata.
const placeBoundary = Effect.fn('TraceDecay.placeBoundary')(function* (root: string, path: string) {
  const names = yield* git(root, ['--literal-pathspecs', 'ls-files', '--cached', '--others',
    '--exclude-standard', '-z', '--', path]);
  if (!names.split('\0').includes(path)) return missingFile;
  if (yield* sourceHost(root)) {
    const observed = yield* Effect.result(readSource(root, path, { raw: true }));
    const error = 'failure' in observed ? observed.failure : undefined;
    const code = error && 'code' in error ? error.code : undefined;
    if (code === 'ENOENT') return missingFile;
    if (error && 'size' in error && code === 'EFBIG') return {
      digest: digest(JSON.stringify([path, error.size])),
      limitation: `This file is ${fileSize(error.size as number | undefined)}. Files over ${fileSize(maxSourceBytes)} are not read.`,
    };
    return 'success' in observed ? staleRead : unreadable;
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
  }, catch: error => error as NodeJS.ErrnoException }).pipe(Effect.catch(error =>
    Effect.succeed(['ENOENT', 'ENOTDIR'].includes(error?.code ?? '') ? missingFile : unreadable)));
}, Effect.map((boundary): Boundary => boundary));

function boundaryProgram(path: string, head: string | null, { digest, limitation }: { readonly digest: string; readonly limitation: string }) {
  return Buffer.from(JSON.stringify({ format: 'bramblewick.program/1', revision: head, dirty: null,
    analyzer: 'TraceDecay', configuration: 'File details only.', limitations: [],
    files: [{ path, digest, read: false, status: 'unsupported', definitions: [], diagnostics: [], limitations: [limitation] }] }));
}

// Compare only the captured bytes to HEAD. Git status/diff against the working
// tree could execute a checkout's configured clean filters.
const placeDirty = Effect.fn('TraceDecay.placeDirty')(function* (root: string, head: string | undefined, files: readonly PlaceSource[]) {
  if (!head) return null;
  const tree = yield* git(root, ['--literal-pathspecs', 'ls-tree', '-z', head, '--', ...files.map(file => file.path)]);
  const blobs = new Map<string, string>();
  for (const row of tree.split('\0')) {
    const match = /^100(?:644|755) blob ([a-f0-9]+)\t(.+)$/.exec(row);
    if (match) blobs.set(match[2]!, match[1]!);
  }
  return files.some(file => blobs.get(file.path) !== createHash(head.length === 64 ? 'sha256' : 'sha1')
    .update(`blob ${file.size}\0`).update(file.source).digest('hex'));
});

const collectPlaces = Effect.fn('TraceDecay.collectPlaces')(function* (root: string, snapshot: PlaceSnapshot, runNative: NativeRun<PlaceEngine>,
  { revision, scripts, suffixes }: { readonly revision: string; readonly scripts: ReadonlySet<string>; readonly suffixes: ReadonlySet<string> },
  request: PlaceRequest) {
  const { head } = snapshot, files = snapshot.files as readonly PlaceSource[];
  const inputs = rankedSources(files).filter(file => suffixes.has(placeSuffix(file.path)) &&
    isUtf8(file.source) && !file.source.includes(0));
  const limitations = ['Only a bounded sample of Git-listed working files is inspected. Other definitions and calls may be missing.'];
  const native: PlaceFile[] = [], entries: { path: string; text: string }[] = [];
  if (request.path && !inputs.some(file => file.path === request.path)) {
    native.push({ path: request.path, digest: files[0]!.sha, status: 'unsupported', definitions: [], diagnostics: [],
      limitations: ['No supported source analyzer is available for this file type or encoding.'] });
  } else {
    const script = (file: PlaceSource) => scripts.has(placeSuffix(file.path));
    for (const { path, source } of inputs.filter(script)) entries.push({ path, text: source.toString('utf8') });
    const parsed = inputs.filter(file => !script(file));
    if (parsed.length) {
      const { coverage } = yield* runNative(engine => engine.index(parsed.map(({ path, source, pathRank }) =>
        ({ path, source: source.toString('utf8'), pathRank })), head));
      const unread = new Map(coverage.notRead?.map(({ path, reason }) => [path, reason]));
      const described = yield* runNative(engine => engine.roomProgram(request.search ? undefined : request.path));
      const places = new Map(described.map(text => JSON.parse(text) as PlaceFile).map(file => [file.path, file]));
      for (const file of parsed) {
        if (unread.has(file.path)) native.push({ path: file.path, digest: file.sha, read: false, status: 'failed', definitions: [], diagnostics: [],
          limitations: [unread.get(file.path)!] });
        else if (places.has(file.path)) native.push(places.get(file.path)!);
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
    if (request.search) return searchPlaces(native, { ...request, search: request.search });
    return Buffer.from(JSON.stringify({ format: 'bramblewick.program/1', ...metadata, files: native,
      analyzer: 'TraceDecay ' + revision, configuration: 'Native symbols, call edges and syntax from verified working files. ' +
        'Operations are possible static flow.' }));
  }
  const entryPath = request.path && snapshot.omitted ? request.path : undefined;
  if (entryPath) limitations.push('Only this file and its relative imports available in the sample are included.');
  const read = (inputs: typeof entries) => runNative(engine =>
    scriptProgram(engine, inputs, { ...metadata, engineRevision: revision, ...(entryPath !== undefined && { entryPath }), names: Boolean(request.search) }));
  const program = yield* read(entries);
  if (request.search) return searchPlaces([...program.files, ...native], { ...request, search: request.search });
  const bytes = Buffer.from(JSON.stringify(program));
  if (bytes.length <= maxProgramBytes || entries.length === 1) return bytes;
  // Dropping files after analysis would leave apparently resolved calls to absent definitions.
  limitations.push('Nearby files exceeded the program size limit. Only the selected file was analyzed.');
  return Buffer.from(JSON.stringify(yield* read(entries.filter(file => file.path === request.path))));
});

function searchPlaces(files: readonly PlaceFile[],
  { checkoutId, head, search, offset = 0 }: PlaceRequest & { readonly search: string }) {
  const term = search.toLowerCase();
  const matches: (typeof PlaceSearchHit.Type)[] = [];
  for (const { path, digest, definitions } of files) {
    for (const { id, owner, name, kind, line } of definitions) {
      if (!name.toLowerCase().includes(term)) continue;
      const hit = { path, digest, id, owner, name, kind, line };
      if (validSearchHit(hit)) matches.push(hit);
    }
  }
  matches.sort((a, b) => Number(b.name.toLowerCase() === term) - Number(a.name.toLowerCase() === term) ||
    a.path.localeCompare(b.path) || a.line - b.line);
  const result = { state: 'search' as const, checkoutId, head, next: null as number | null, hits: matches.slice(offset, offset + 40),
    limitations: [
      'Partial name search across sampled JavaScript and TypeScript implementations and TraceDecay symbols.',
      'Unverified files are skipped. Working edits may reorder later pages.',
    ] };
  while (Buffer.byteLength(JSON.stringify(result)) > resultBytes - 16) result.hits.pop();
  if (offset + result.hits.length < matches.length) result.next = offset + result.hits.length;
  return result;
}

function unavailableGraph(query: GraphQuery, failure: Failure, filesListed = 0, noCode = false) {
  const state: Graph['state'] = failure.cause === 'stale' ? 'stale' : 'unavailable';
  return { checkoutId: query.checkoutId, head: query.head, generation: null, observedAt: Date.now(),
    state, cause: failure.cause, retryable: failure.retryable, nodes: [], edges: [], coverage: { filesListed, filesIndexed: 0, unresolved: 0, truncated: false,
      ...(noCode && { noCode: true as const }),
      limitations: [failure === timedOut ? 'This checkout could not be read in time.' :
        failure === engineTimedOut ? 'The code engine used up its work budget before this map was ready.' : noCode ? 'These paths hold no code the engine can read.' :
        state === 'stale' ? 'The checkout changed before graph evidence could be verified.' :
        'TraceDecay graph evidence is unavailable for this checkout.'] } };
}

/** A walk that ran short of time has a new question's time to read more. The engine still holds what it read before. */
const resumed = <Walk extends { readonly rate?: number; readonly bytes?: number }>(walk: Walk) =>
  walk.rate ? { ...walk, bytes: walk.bytes! + walkMs / walk.rate } : walk;
const walkDepth = (code: WalkCode) => code.operation === 'references' ? 1 : code.depth ?? walkDepths.get(code.operation)!;
/** Asks the engine which declarations a question's walk has reached. */
const reachedBy = (code: WalkCode) => <Rows>(engine: ReachedEngine<Rows>) => {
  const { selector, filter } = walkSelector(code);
  return engine.reached(code.operation, 1, walkDepth(code), selector.filePath, selector.name, filter);
};
const walkSelector = (code: WalkCode) => {
  const selector = code.symbol ?? code.from ?? code;
  return { selector, filter: { line: selector.line, ranges: code.lineRanges,
    to: code.to && { path: code.to.filePath, name: code.to.name, line: code.to.line } } };
};
/** Names what a walk already knows to be missing from an answer that follows uses. */
function knownGaps(report: { readonly operation: string }, { shown, rows, stopped, depth, asked, snapshot }: {
  readonly shown: {
    readonly nodes: readonly { readonly id: string; readonly path: string }[];
    readonly selection: { readonly candidates: readonly { readonly id: string; readonly path: string }[] };
  };
  readonly rows: readonly { readonly path: string; readonly hop: number }[];
  readonly stopped?: string | false | undefined; readonly depth: number; readonly asked?: number | undefined;
  readonly snapshot: { readonly relevant?: Relevant | undefined };
}) {
  const gaps: string[] = [];
  if (stopped) gaps.push((stopped === 'time' ? `Time ran out after ${walkMs / 1000} seconds, before every use was followed. ` :
    'More declarations were reached than one answer follows. ') + 'Callers or tests may be missing.');
  gaps.push(...walkOmission(walkCoverage(snapshot.relevant, depth)));
  if (report.operation === 'impact' && depth > 1) {
    const files = shown.nodes.filter(node => node.id.startsWith('file:'));
    const within = new Set([...shown.selection.candidates, ...shown.nodes].filter(node => !files.includes(node)).map(node => node.path));
    const outside = files.filter(node => !within.has(node.path)).length;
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
function walkCoverage(relevant: Relevant | undefined, depth = Infinity) {
  if (!relevant?.rounds) return;
  const within = relevant.rounds.filter(round => round.hop < depth);
  const sum = (key: 'matched' | 'omitted') => within.reduce((total, round) => total + round[key], 0);
  return { matched: sum('matched'), omitted: sum('omitted') };
}

const walkOmission = (walk: ReturnType<typeof walkCoverage>) => walk?.omitted ? [`${walk.omitted} of ${walk.matched} source files matching the query were not analyzed. ` +
  `An answer reads at most ${sample.walk.files} files and ${sample.walk.bytes / 1024} KiB. Callers or tests may be missing.`] : [];

function projectReport(checkoutPath: string, operation: string,
  languages: { readonly catalogRevision: string; readonly languages: string[] } | undefined,
  snapshot: ReportSnapshot, current?: ReportGeneration, depth?: number) {
  const indexed = current?.indexed;
  const coverage = indexed?.coverage;
  const changed: string[] = [];
  if (indexed && snapshot.fingerprint !== current.fingerprint) {
    const fresh = roster({ files: snapshot.files! });
    for (const path of new Set([...fresh.keys(), ...current.roster.keys()])) {
      if (fresh.get(path) !== current.roster.get(path)) changed.push(path);
    }
  }
  const stale = indexed && snapshot.fingerprint !== current.fingerprint;
  const relevant = stale ? current!.relevant : snapshot.relevant;
  const limitations = snapshot.unsupported ? [`TraceDecay cannot read code in this type of file: ${snapshot.unsupported.join(', ')}.`] : !indexed ? ['Nothing is indexed yet. The first question about this checkout reads the files that it needs.'] :
    relevant?.reviewed ? ['Declaration spans use TraceDecay symbol anchors. Export flags reflect extractor public visibility.'] : [
    (relevant?.imports ? 'Only a bounded sample of imported scripts and their manifests is analyzed. Freshness compares the sampled roster and HEAD.' :
      relevant?.alone ? 'Only the named file is analyzed. Freshness compares that file and HEAD.' :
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
  if (coverage?.filesPartial) limitations.push(partialExtraction(coverage.filesPartial, indexed!.partialPaths, current!));
  if (coverage?.edgeAbstentions) limitations.push(coverage.edgeAbstentions + ' parser relations could not be bound.');
  if (coverage?.testAttributionLimited) limitations.push('Native test attribution exceeded its work budget.');
  const filesListed = stale ? current!.listed! : snapshot.listed;
  const notRead = coverage?.notRead ?? [];
  const filesFailed = (stale ? current!.failed! : snapshot.failed) + notRead.length;
  limitations.push(...unreadLimitations({ notRead }));
  if ((stale ? current! : snapshot).limited) limitations.push('Declaration discovery reached its input budget. Some source files were omitted.');
  const leftOut = stale ? current!.leftOut : snapshot.leftOut;
  if (leftOut) limitations.push(`${leftOut} source ${leftOut === 1 ? 'file is' : 'files are'} too large, unreadable or found no room in the word index.`);
  const walk = walkCoverage(relevant, depth);
  if (operation === 'status' || operation === 'freshness') limitations.push(...walkOmission(walk));
  if (relevant?.imports?.manifests) limitations.push('Some workspace manifests were not read. Package imports may be missing.');
  if (relevant?.imports?.cut) limitations.push('Some imported files could not be followed within the sample. Calls through them may be missing.');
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

// A read can leave out files that the generation did index. Report them
// for this read only, alongside the files that indexing could not read.
function factsCoverage<Coverage extends { readonly filesIndexed: number; readonly notRead?: readonly NotRead[] }>(
  coverage: Coverage, { notRead }: { readonly notRead?: readonly NotRead[] | undefined }): Coverage {
  return notRead?.length ? { ...coverage, filesIndexed: coverage.filesIndexed - notRead.length,
    notRead: [...coverage.notRead ?? [], ...notRead] } : coverage;
}

const shortPath = (path: string) => path.length > 128 ? '…' + path.slice(-127) : path;

// Name the queried file first. The answer depends on it most.
function partialExtraction(count: number, paths: readonly string[] = [],
  { path, other }: { readonly path?: string | undefined; readonly other?: string | undefined }) {
  const queried = (name: string) => name === path || name === other;
  const named = [...paths].sort((a, b) => Number(queried(b)) - Number(queried(a))).slice(0, 3).map(shortPath);
  return `${count} ${count === 1 ? 'file has' : 'files have'} partial extraction, so some declarations or calls in ` +
    `${count === 1 ? 'it' : 'them'} may be missing${named.length ? `: ${named.join(', ')}${count > named.length ? ', …' : ''}` : ''}.`;
}

// A world graph carries at most 16 limitations of 256 characters. Name a few
// files and count the rest, so many omissions cannot invalidate the answer.
function unreadLimitations({ notRead }: { readonly notRead?: readonly NotRead[] | undefined }) {
  const rows = notRead ?? [];
  const named = rows.length > 6 ? 5 : rows.length;
  const limitations = rows.slice(0, named).map(({ path, reason }) =>
    `${shortPath(path)} was not read because ${reason}.`.slice(0, 256));
  if (rows.length > named) limitations.push(`${rows.length - named} more files were not read.`);
  return limitations;
}

// Keep the map's order while describing all script buildings in one native call.
const streetBuildings = Effect.fn('TraceDecay.streetBuildings')(function* (structures: readonly Building[],
  snapshot: { readonly files: readonly { path: string; source: Buffer }[] }, native: NativeRun<ShapesEngine>) {
  const sources = new Map(snapshot.files.map(file => [file.path, file.source]));
  const script = (path: string) => /\.[cm]?[jt]sx?$/i.test(path);
  const inputs: { path: string; source: string }[] = [];
  for (const { path } of structures) {
    if (!script(path)) continue;
    const source = sources.get(path)!;
    if (!source.includes(0)) inputs.push({ path, source: source.toString('utf8') });
  }
  const shapes = inputs.length ? yield* native(engine => engine.shapes(inputs)) : [];
  const profiles = new Map(inputs.map(({ path }, i) => [path, JSON.parse(shapes[i]!) as Omit<Building, 'path'> | null]));
  return structures.flatMap(row => {
    if (!script(row.path)) return [row];
    const profile = profiles.get(row.path);
    return profile ? [{ path: row.path, ...profile }] : [];
  });
});

/** A map around the rows that the engine chose. Without rows it is what this side adds to them. */
function repositoryGraph(query: GraphQuery, snapshot: {
  readonly head?: string | undefined; readonly files: readonly unknown[]; readonly failed: number;
  readonly fingerprint: string; readonly listed: number;
}, map: { readonly rows: { readonly filesIndexed: number }; readonly guesses?: unknown; readonly uncheckedImports?: unknown },
unread: readonly string[], buildings: readonly Building[]) {
  const observedAt = Date.now();
  const notes = [
    'Partial native graph sampled across visible paths: at most 64 files and 512 KiB of source.',
    'Edges project verified canonical static relations and resolved imports; they do not record agent travel.',
    ...unread,
  ];
  if (map.rows.filesIndexed < snapshot.files.length) notes.push('Some captured files had no matching native source digest.');
  if (snapshot.failed) notes.push('Some source files could not be read safely.');
  if (map.guesses) notes.push('Dynamic, heuristic, and unsupported relation authorities are excluded.');
  if (map.uncheckedImports) notes.push('Unresolved imports are excluded.');
  return ({ nodes, edges, filesIndexed, unresolved, truncated, unused }:
    Partial<Pick<Graph, 'nodes' | 'edges' | 'unused'> & Pick<Graph['coverage'], 'filesIndexed' | 'unresolved' | 'truncated'>>) => ({
    checkoutId: query.checkoutId, head: snapshot.head ?? null, generation: snapshot.fingerprint,
    ...(buildings.length && { buildings }), observedAt, state: 'partial' as const, nodes, edges,
    coverage: { filesListed: snapshot.listed, filesIndexed, unresolved, truncated, limitations: unused ? [...notes, ...unusedLimitations] : notes },
    ...(unused && { unused }),
  });
}

const unresolvedImports = 'The sample contains unresolved imports. ' +
  'Dependencies inferred from calls can disappear when those calls are removed.';

/** What a map has to say about its review. */
const unusedLimitations = [
  // The engine picks the candidates by these limits.
  'Checks up to 200 private functions or explicitly private Java methods. ' +
    'Names use ASCII letters, digits or _ and start with a letter or _ (128 characters max). ' +
    'Skips tests, main, init, test_* and __*__.',
  'Excludes decorated Python functions, C/C++ startup and shutdown hooks, and annotated, native or serialization methods in Java. Escaped JavaScript identifiers are checked only in sampled code.',
  'Each candidate has no observed use and one whole-word match in Git-visible text. ' +
    'Comments, strings, namesakes, self-calls and cycles can hide unused code. ' +
    'Dynamic entrypoints and concurrent edits can be missed. Empty results do not prove reachability.',
];

/** What the reader has to say about a page of declarations. */
function pageNotes(operation: string,
  { withheld, unresolvedImports: open }: { readonly withheld?: unknown; readonly unresolvedImports?: unknown },
  words: ReturnType<typeof searchTerms> | undefined) {
  const notes: string[] = [];
  if (withheld) notes.push('No hints were evaluated because complete extraction of the sample could not be verified.');
  if (open) notes.push(unresolvedImports);
  if (operation === 'dependencies') notes.push('Dependencies include resolved imports and cross-file call or use candidates.');
  if (words) {
    notes.push(words.terms.length > 1
      ? 'Search ranks names that join every word first, then names containing every word, then partial matches.'
      : 'Search ranks exact names, prefixes, substrings and qualified names in that order.');
    if (words.ignored) notes.push(`Search used ${words.terms.length} of ${words.terms.length + words.ignored} distinct words. ` +
      'Single characters and words past the limit were ignored.');
  }
  return notes;
}

/** A report with the rows of the engine. Their order of keys is the report's. */
function withRows<Rows extends { readonly resultLimitReached: boolean }>(report: Report, { resultLimitReached, ...rows }: Rows) {
  return { ...report, coverage: { ...report.coverage, resultLimitReached }, ...rows };
}

/** The bytes that a report adds to the JSON of these rows. */
function hostBytes(report: Report, rows: object) {
  const { resultLimitReached: _, ...coverage } = report.coverage, rest: Record<string, unknown> = { ...report, coverage };
  for (const key of Object.keys(rows)) delete rest[key];
  // Two objects become one, so a pair of braces turns into a comma.
  return Buffer.byteLength(JSON.stringify(rest)) - 1;
}

if (import.meta.main) await serve();
