import { resolve } from 'node:path';
import { digest } from './core/digest.ts';
import { folderSurvey } from './core/folderSurvey.ts';
import { isQueryFailure, queryFailure } from './core/queryFailure.ts';
import type { PluginOperationJson, ThreadId } from '@t3tools/contracts';
import { FeatureEvidence, FeatureEvidenceError, FeatureProjectEvidence } from '@t3tools/plugin-api/feature-evidence';
import {
  FeatureProjectStorage, FeatureProjectStorageCursor, FeatureProjectStorageWriter, FeatureProjectStorageError, FeatureProjectStorageRecord,
  type FeatureProjectStorageCommit, type FeatureProjectStoragePage,
} from '@t3tools/plugin-api/feature-project-storage';
import {
  FeatureProjectWorker, FeatureProjectWorkerError,
} from '@t3tools/plugin-api/feature-project-workers';
import {
  FeatureDomainReadError, FeatureInvocation, implementFeatureOperation, type ServerFeaturePlugin,
} from '@t3tools/plugin-api/feature-server';
import { FeatureServiceError, FeatureServiceInvocation, type FeatureProjectFolder } from '@t3tools/plugin-api/feature-services';
import * as Clock from 'effect/Clock';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Result from 'effect/Result';
import * as Schedule from 'effect/Schedule';
import * as Schema from 'effect/Schema';
import * as Semaphore from 'effect/Semaphore';
import type { FileObservation, ToolObservation } from '../../../dashboard/src/workspaces/agents/squad/model.ts';

import { codeQuery, codeSource, codeRepositories } from './codeQuery.ts';
import { codeLineage } from './lineage/host.ts';
import { delegationDiscovery } from './delegation/discover.ts';
import { expandDelegation } from './delegation/expand.ts';
import { decisionContext } from './context.ts';
import { facts, factsStorage, memorySearch } from './facts/host.ts';
import { announceLand, keepLand, landStorage, readLand } from './land.ts';
import { keepMaps, mapStorage, readPlaced, savedMapOf } from './savedMaps.ts';
import { decisionReview, decisionReviewReceiptStorage, modelReviewReader } from './curation/assist.ts';
import { clearLeftoverAnswers } from './curation/leftoverAnswers.ts';
import { decisionCuration, decisionCurationReader, decisionFeedbackStorage } from './curation/host.ts';
import { decisionSearch } from './decisionSearch.ts';
import { interruptedScanGap, maxRefusals, readThread, type MessageScan, type ThreadHistory } from './evidence.ts';
import { readProviderChoices } from './generationModel.ts';
import { Decision, decisions } from './impact.ts';
import { issueWork, openPullRequestWork } from './threadWork.ts';
import { impact, inspectBoat, knowledge } from './impactHost.ts';
import { fileOrder, linkedWorkGap, threadKey, toolOrder, unreadGap, withoutAttribution } from './projection.ts';
import { collection, landWorker, skills, worker } from './release.ts';
import { readSkillMarkdown } from './skillMarkdown.ts';
import { linkedWork } from './linkedWork.ts';
import { threadSearch } from './threadSearch.ts';
import { earlierTurns, projectSummaryReader, projectSummarySearch, projectSummarySettings, threadSummaries } from './lcm/projectRead.ts';
import { projectSummaryScreen } from './lcm/projectSummaryScreen.ts';
import { projectSummaries, projectSummaryStorage } from './lcm/projectSummaries.ts';
import { peerActivity, threadActivity } from './peerActivity.ts';
import { listMembers } from './projectMembers.ts';
import { addressWorktrees, worktreeBudgetMs } from './projectWorktrees.ts';
import { FileCheckpointInput, MappedPage, MemberIdentity, type workerSurveyInput } from './core/survey.ts';
import { Checkpoint, ThreadSummary, rowFormat, generationModels, identity, openIssues, openPullRequests, readSquad, projectRepositories, projectWorktrees, projectMembers, projectLand, projectSurvey, threadSurvey, Survey, FileAccessRefusal, projectGraph, threadGraph, RepositoryGraph, projectPlaces, threadPlaces, Places } from './schema.ts';
import { heldAfter, rememberAnswer, rosterDifference } from './heldRosters.ts';
import { agentListIds, bramblewickScreen, readBramblewickScreen, refresh, residentTargets, rosterListIds, screenView, squadPageModel, visualSha256 } from './bramblewickScreen.ts';
import { projectSymbolSearchScreen } from './symbolSearchScreen.ts';
import { askRoster, awaitRoster, demandFor, nowMs, projectKey, settleWants, untilAsked } from './rosterDemand.ts';
import {
  askedSince, currentOutsideWindow, isUnattended, lookAgain, parentHolds, partialPosition, resumedWindow,
  revisionSequence, rowsHoldThrough, savedStart, threadCurrent, type SavedRow, type Scan,
} from './core/scanRules.ts';
import { activeWorkspace, hasGit, registeredWorkspace, repositoryChoice } from './workspaceScope.ts';

const PREFIX = 'thread/';
const CHECKPOINT_KEY = 'checkpoint';
type Change = FeatureProjectStorageCommit['changes'][number];
const decodeCheckpoint = Schema.decodeUnknownEffect(Checkpoint);
const decodeThread = Schema.decodeUnknownEffect(ThreadSummary);
const encodeThread = Schema.encodeSync(ThreadSummary);
const byteLength = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
const threadDisplayBudget = 48000;
const maxMembershipReads = 64;
const maxRetainedHistories = 8;
// A scan keeps only message IDs and receipts. Hundreds of threads can wait for another scan, so only their size counts.
const maxRetainedMessages = 100_000;
// More failures than this mean the evidence source is failing, not a thread.
const maxUnreadThreads = 64;
const maxUnreadRetryMs = 60_000;
// Any project event can cut a scan short, so many threads can owe one. A pass repeats a few and then looks for new activity.
const maxRescans = 8;
// An open panel asks every five seconds. A thread that changes many times a second is read no more often than that.
const refreshMs = 5000;
// T3 runs the workers of all projects in its main thread, so they read one thread at a time between them. A first scan
// also rests after each thread for as long as the read took.
const readTurn = Semaphore.makeUnsafe(1);
const maxScanRestMs = 250;
// A read that hangs must not keep the turn from the other projects. Its thread is read again later.
const maxReadMs = 30_000;
// A scan can take minutes. Saving it this often shows its threads early and keeps them when the reader leaves.
const saveScanMs = 5000;
const isStorageKey = Schema.is(FeatureProjectStorageRecord.fields.key);

const isEvidenceError = Schema.is(FeatureEvidenceError);
const isWorkerError = Schema.is(FeatureProjectWorkerError);
const isStorageError = Schema.is(FeatureProjectStorageError);
const rejectedCursor = (error: FeatureEvidenceError) =>
  error.reason === 'stale' || error.reason === 'invalid-input';
const transient = (error: unknown) =>
  (isEvidenceError(error) && ['stale', 'unavailable', 'internal'].includes(error.reason)) ||
  (isWorkerError(error) && ['unavailable', 'storage'].includes(error.reason)) ||
  (isStorageError(error) && ['unavailable', 'storage', 'conflict', 'stale'].includes(error.reason));

type Owed = Map<ThreadId, { dueAt: number; delay: number }>;
/** Each thread waits for its own time. */
const readLater = (owed: Owed, id: ThreadId) => Effect.map(nowMs, now => {
  const delay = owed.get(id)?.delay ?? 100;
  owed.set(id, { dueAt: now + delay, delay: Math.min(maxUnreadRetryMs, delay * 2) });
});

type Progress = {
  state: 'updating' | 'retrying' | 'ready'; delay: number;
  readonly cache: string;
  readonly worktrees: FeatureProjectWorker['Service']['worktrees'];
};
const workers = new Map<string, Progress>();

// Only membership matters here, so T3 need not read each thread's checkout.
function rosterPage(afterThreadId?: ThreadId) {
  return { limit: 64, checkouts: false as const, ...(afterThreadId && { afterThreadId }) };
}

function bounded(thread: ThreadSummary) {
  const actors = [...thread.actors];
  const operations = [...thread.operations];
  const requests = [...thread.requests];
  const gaps = [...thread.gaps];
  const value = { ...thread, actors, operations, requests, gaps };
  if (value.deliveries?.length && byteLength(value) > threadDisplayBudget) {
    delete value.deliveries;
    gaps.push('Message receipts exceeded the thread display budget.');
  }
  if (byteLength(value) > threadDisplayBudget) {
    gaps.push('Some records exceeded the thread display budget.');
    const declined = actors.flatMap(({ refusals }) => refusals ?? []).sort(fileOrder);
    if (declined.length > maxRefusals) {
      const kept = new Set(declined.slice(-maxRefusals));
      gaps.push('Some declined edits exceeded the thread display budget.');
      actors.splice(0, actors.length, ...actors.map(({ refusals, ...actor }) => {
        const rows = refusals?.filter(row => kept.has(row));
        return rows?.length ? { ...actor, refusals: rows } : actor;
      }));
    }
    const history = actors.flatMap(({ id, files, tools }) => [
      ...(files ?? []).map(event => ({ id, event })), ...(tools ?? []).map(event => ({ id, event })),
    ]);
    const previouslyIncomplete = new Set(actors.filter(actor => actor.historyIncomplete).map(actor => actor.id));
    const recordedActors = new Set(history.map(row => row.id));
    const fileCount = history.filter(({ event }) => 'path' in event).length;
    const toolCount = history.length - fileCount;
    const fileGap = 'Some file history exceeded the thread display budget.';
    const toolGap = 'Some tool history exceeded the thread display budget.';
    if (fileCount) gaps.push(fileGap);
    if (toolCount) gaps.push(toolGap);
    if (history.length) actors.splice(0, actors.length, ...actors.map(({ files: _files, tools: _tools, ...actor }) => ({
      ...actor, ...(recordedActors.has(actor.id) && { historyIncomplete: true as const }),
    })));
    const root = actors[0];
    const work = [...(root?.work ?? [])];
    if (root?.work) actors[0] = { ...root, work };
    const priority = new Set([
      actors[0]?.id, ...requests.flatMap(({ implicated }) => [implicated?.actorId, implicated?.ancestorId]),
      ...operations.map(operation => operation.actorId),
    ]);
    const keep = (actor: ThreadSummary['actors'][number]) =>
      priority.has(actor.id) || ['running', 'waiting', 'pending'].includes(actor.status ?? '');
    const essential = actors.filter(keep);
    actors.splice(0, actors.length, ...essential, ...actors.filter(actor => !keep(actor)));
    for (const [list, minimum] of [
      [actors, essential.length], [work, 0], [operations, 0], [actors, 1], [requests, 0],
    ] as const) {
      const linked = work.length;
      if (list === work && linked > 0 && byteLength(value) > threadDisplayBudget) {
        gaps.push(linkedWorkGap);
        // The count is never longer than this one, so correcting it below stays within the budget.
        value.omittedWork = linked;
      }
      while (list.length > minimum && byteLength(value) > threadDisplayBudget)
        list.length = Math.max(minimum, Math.floor(list.length * 0.8));
      if (list === work && value.omittedWork) value.omittedWork = linked - work.length;
    }
    if (history.length) {
      const byActor = new Map(actors.map((actor, index) => [actor.id, index]));
      const filesByActor = new Map<number, FileObservation[]>();
      const toolsByActor = new Map<number, ToolObservation[]>();
      let remaining = threadDisplayBudget - byteLength(value);
      let filesRetained = 0;
      let toolsRetained = 0;
      history.sort(({ event: a }, { event: b }) => 'path' in a && 'path' in b ? fileOrder(b, a) : toolOrder(b, a));
      const latestFile = history.find(({ id, event }) => byActor.has(id) && 'path' in event);
      const latestTool = history.find(({ id, event }) => byActor.has(id) && !('path' in event));
      const first = [latestFile, latestTool].filter(entry => entry !== undefined);
      for (const { id, event } of [...first, ...history.filter(entry => entry !== latestFile && entry !== latestTool)]) {
        const index = byActor.get(id);
        if (index === undefined) continue;
        if ('path' in event) {
          const files = filesByActor.get(index);
          const bytes = files ? 1 + byteLength(event) : byteLength({ files: [event] }) - 1;
          if (bytes > remaining) continue;
          remaining -= bytes;
          filesRetained++;
          if (files) files.push(event);
          else filesByActor.set(index, [event]);
        } else {
          const tools = toolsByActor.get(index);
          const bytes = tools ? 1 + byteLength(event) : byteLength({ tools: [event] }) - 1;
          if (bytes > remaining) continue;
          remaining -= bytes;
          toolsRetained++;
          if (tools) tools.push(event);
          else toolsByActor.set(index, [event]);
        }
      }
      for (const [index, files] of filesByActor) actors[index] = { ...actors[index]!, files: files.reverse() };
      for (const [index, tools] of toolsByActor) actors[index] = { ...actors[index]!, tools: tools.reverse() };
      for (const [index, actor] of actors.entries()) {
        if (previouslyIncomplete.has(actor.id)) continue;
        const held = [...(actor.files ?? []).filter(file => file.kind === 'file_change'), ...(actor.tools ?? [])];
        const key = (event: FileObservation | ToolObservation) => JSON.stringify([event.id, 'path' in event ? event.path : null]);
        const keys = new Set(held.map(key));
        const times = held.map(event => Date.parse(event.at));
        const first = Math.min(...times), last = Math.max(...times);
        const hole = history.some(({ id, event }) => id === actor.id &&
          (!('path' in event) || event.kind === 'file_change') && !keys.has(key(event)) &&
          Date.parse(event.at) >= first && Date.parse(event.at) <= last);
        // A clean retained prefix/suffix still supports adjacent journeys. A
        // skipped event inside that window makes their ordering unknown.
        if (!hole) {
          const { historyIncomplete: _incomplete, ...complete } = actor;
          actors[index] = complete;
        }
      }
      if (fileCount && filesRetained === fileCount) gaps.splice(gaps.indexOf(fileGap), 1);
      if (toolCount && toolsRetained === toolCount) gaps.splice(gaps.indexOf(toolGap), 1);
    }
  }
  return encodeThread(value);
}

/** Keep the saved rows current for as long as somebody reads them. Returns when nobody has for a while. */
const follow = Effect.fn('TraceDecay.follow')(function* (progress: Progress) {
  const context = yield* FeatureProjectWorker;
  const evidence = yield* FeatureProjectEvidence;
  const storage = yield* FeatureProjectStorage;
  const writer = yield* FeatureProjectStorageWriter;
  const demand = demandFor(projectKey(context.project));
  const unattended = Effect.map(nowMs, now => isUnattended(demand.until, now));
  const initial = yield* storage.read(collection.localId, CHECKPOINT_KEY);
  const checkpoint = initial.record && (yield* decodeCheckpoint(initial.record.value));
  const cache = context.cache.revision;
  const saved = checkpoint?.cache === cache ? checkpoint : undefined;
  // The format that every saved row has reached. An older one needs a rebuild, but the replay boundary still holds.
  let savedFormat = saved ? saved.rowFormat : rowFormat;
  let { cursor, unfinished } = savedStart(saved, rowFormat);
  let watermark = saved?.watermark;
  let lastReplayGap = saved?.lastReplayGap;
  let { rebuiltAt, rebuildingSince } = saved ?? {};
  let revision = initial.revision;
  // Rows from this worker's cache stay readable during a rebuild. Any others are cleared first.
  let readable = saved !== undefined;
  // Threads whose read failed. Their saved rows say so.
  const unread: Owed = new Map(saved?.unread?.map(id => [id as ThreadId, { dueAt: 0, delay: 100 }]));
  // Threads whose message scan was cut short.
  const rescans: Owed = new Map();
  const histories = new Map<ThreadId, ThreadHistory>();
  const scans = new Map<ThreadId, MessageScan>();
  const keepScan = (id: ThreadId, scan: MessageScan) => {
    scans.set(id, scan);
    let messages = 0;
    for (const { receipts } of scans.values()) messages += receipts.size;
    for (const [oldest, { receipts }] of scans) {
      if (oldest === id || messages <= maxRetainedMessages) break;
      scans.delete(oldest);
      messages -= receipts.size;
    }
  };
  const publish = Effect.fn('TraceDecay.publish')(function* (
    checkpoint: Change, updates: Change[], reset: boolean,
  ) {
    const committed = yield* writer.commit(collection.localId, {
      mutationId: `${context.generation}.${revision}`, expectedRevision: revision,
      changes: reset ? [{ type: 'clear' }, checkpoint, ...updates] : [checkpoint, ...updates],
    });
    revision = committed.revision;
    readable = true;
  });
  const savedThreads = Effect.fn('TraceDecay.savedThreads')(function* () {
    const rows: (SavedRow & { id: ThreadId; interrupted: boolean; checkout: ThreadSummary['actors'][number]['checkout'] })[] = [];
    let after: FeatureProjectStoragePage['nextCursor'];
    do {
      const page: FeatureProjectStoragePage = yield* storage.list(collection.localId, {
        prefix: PREFIX, limit: 64, ...(after && { cursor: after }),
      });
      for (const { key, value } of page.records) {
        const { revision, watermark, actors } = value as Partial<ThreadSummary>;
        const text = JSON.stringify(value);
        const interrupted = text.includes(interruptedScanGap);
        const root = actors?.[0];
        rows.push({ id: key.slice(PREFIX.length) as ThreadId, interrupted, checkout: root?.checkout,
          // The last part of a thread's revision is the event that changed it last.
          sequence: Number(/\d+$/.exec(String(revision))?.[0] ?? 0), through: watermark ?? -1, parent: root?.parentId ?? null,
          // A checkout without a digest could not be verified, and no event says when it can be.
          whole: root !== undefined && !interrupted && !text.includes(unreadGap) && (!root.checkout || 'digest' in root.checkout) });
      }
      after = page.complete ? undefined : page.nextCursor;
    } while (after);
    return rows;
  });
  const checkpointChange = (cursor: string | null, scan?: Scan) => ({
    type: 'put', key: CHECKPOINT_KEY, value: {
      type: 'checkpoint', cache, cursor,
      // A partial rebuild leaves older rows behind, so only its last commit can raise the format.
      ...(cursor !== null ? { rowFormat } : savedFormat !== undefined && { rowFormat: savedFormat }),
      ...(watermark !== undefined && { watermark }),
      ...(lastReplayGap && { lastReplayGap }),
      ...(rebuiltAt !== undefined && { rebuiltAt }),
      ...(cursor === null && rebuildingSince !== undefined && { rebuildingSince }),
      ...(unread.size > 0 && { unread: [...unread.keys()] }),
      ...(scan && { scan }),
    },
  }) as const;
  // Keep what was last known about the thread and say that it is incomplete.
  const unreadThread = Effect.fn('TraceDecay.unreadThread')(function* (threadId: ThreadId, known: boolean) {
    const { record } = known ? yield* storage.read(collection.localId, PREFIX + threadId) : { record: null };
    const previous = record && (yield* decodeThread(record.value));
    if (previous) {
      // A newer compaction may have replaced this status while the read was unavailable.
      const { compaction: _lastCompaction, ...knownActivity } = previous;
      const carried = { ...knownActivity, gaps: [...new Set([...previous.gaps, unreadGap])] };
      return savedFormat === rowFormat ? encodeThread(carried) : bounded(withoutAttribution(carried));
    }
    return encodeThread({
      type: 'thread', threadId, revision: '', actors: [], operations: [], requests: [], gaps: [unreadGap],
    });
  });
  const readWindow = Effect.fn('TraceDecay.readWindow')(function* (start: string | null) {
    const members = new Map<ThreadId, 'present' | 'removed'>();
    const visited = new Set<string>();
    let next = start;
    while (true) {
      const page = yield* evidence.readChanges({ limit: 100, ...(next ? { cursor: next } : {}) });
      for (const change of page.items) {
        if (change.threadId !== null) members.set(change.threadId, change.membership);
        // A project's own change, such as another folder, reaches its rows only when a rebuild reads them all.
        else rebuiltAt = undefined;
      }
      if (members.size || page.completeness === 'resync-required') progress.state = 'updating';
      if (page.completeness !== 'more') return { page, members };
      if (!page.cursor || page.cursor === start || visited.has(page.cursor))
        return yield* new FeatureEvidenceError({ reason: 'stale' });
      visited.add(page.cursor);
      next = page.cursor;
    }
  });

  // The row and the cursor commit together, so the rows of the last run say which scans it still owed.
  if (cursor !== null || unfinished) for (const { id, interrupted } of yield* savedThreads())
    if (interrupted) rescans.set(id, { dueAt: 0, delay: 100 });

  const resume = Effect.fn('TraceDecay.resume')(function* () {
    if (!unfinished) return;
    const scan = unfinished;
    unfinished = undefined;
    const owed = yield* evidence.readChanges({ limit: 1, cursor: scan.cursor })
      .pipe(Effect.catchIf(rejectedCursor, () => Effect.undefined));
    const resumed = resumedWindow(scan, owed);
    if (resumed) return { ...resumed, members: new Map() } satisfies Window;
    unread.clear();
    rescans.clear();
  });
  type Read = Effect.Success<ReturnType<typeof readWindow>>;
  type Window = Pick<Read, 'members'> & {
    readonly page: Pick<Read['page'], 'cursor' | 'watermark' | 'completeness'>;
    /** The last thread, in T3's order, that an earlier attempt at this scan saved. */
    readonly after?: string;
  };
  const isRunning = (id: ThreadId) => readTurn.withPermits(1)(evidence.thread(id).pipe(
    Effect.flatMap(thread => thread.query({ kind: 'run', activeOnly: true, limit: 1 })),
    Effect.map(page => page.items.length > 0), Effect.timeoutOrElse({ duration: maxReadMs, orElse: () => Effect.succeed(false) }),
    Effect.orElseSucceed(() => false)));

  /** Read and save every thread of the window. False when the last reader left before that. */
  const advance = Effect.fn('TraceDecay.advance')(function* ({ page, members, after: resumed }: Window, windowAt: number) {
    const rebuild = page.completeness === 'resync-required';
    const present: ThreadId[] = [];
    let candidates: ThreadId[] = [];
    const started = yield* nowMs;
    // The saved time outlives this process, so it needs the wall clock.
    const today = yield* Clock.currentTimeMillis;
    const holdsThrough = rebuild ? rowsHoldThrough({ readable, savedFormat, rowFormat, watermark, rebuiltAt }, page, today) : undefined;
    if (holdsThrough !== undefined || !rebuild) rebuildingSince = undefined;
    else if (resumed === undefined) rebuildingSince = today;
    const savedRows = new Map<string, Effect.Success<ReturnType<typeof savedThreads>>[number]>();
    if (rebuild) {
      histories.clear();
      scans.clear();
      members.clear();
      if (resumed === undefined) {
        unread.clear();
        rescans.clear();
      }
      for (const row of readable ? yield* savedThreads() : []) {
        savedRows.set(threadKey(row.id), row);
        if (resumed === undefined) members.set(row.id, 'removed');
      }
      // A thread that departed after the first attempt began has a change event behind its cursor.
      let batch = yield* context.worktrees(rosterPage(resumed as ThreadId | undefined));
      while (true) {
        for (const row of batch.items) if (!row.archived) present.push(row.threadId);
        if (batch.complete) break;
        batch = yield* context.worktrees(rosterPage(batch.nextThreadId));
      }
      for (const id of present) members.delete(id);
      // Threads without a row are new. Among the others, the one that changed last is the likeliest to run.
      const changedAt = (id: ThreadId) => savedRows.get(threadKey(id))?.sequence ?? Infinity;
      candidates = present.toSorted((a, b) => changedAt(a) === changedAt(b) ? 0 : changedAt(b) - changedAt(a));
    }
    const departed = rebuild ? [...members.keys()] : [];
    for (const id of present) members.set(id, 'present');
    const changed = members.size > 0;
    for (const [id, { dueAt }] of unread) if (dueAt <= started && !members.has(id)) members.set(id, 'present');
    const overdue = [...rescans].filter(([id, { dueAt }]) => dueAt <= started && !members.has(id))
      .sort(([, a], [, b]) => a.dueAt - b.dueAt);
    for (const [id] of overdue.slice(0, maxRescans)) members.set(id, 'present');
    // Threads outside the window are as current as the window.
    if (!rebuild) settleWants(demand, windowAt, id => currentOutsideWindow(id, members, unread));

    let changes: Change[] = [];
    let reset = rebuild && !readable;
    const clearing = reset;
    let bytes = 0, savedAt = started;
    /** Somebody waits for an unsaved row, or its thread is running. */
    let urgent = false;
    /** When each thread of this pass was read, and which of those reads are not saved yet. */
    const readAt = new Map<string, number>(), unsaved = new Map<string, number>();
    let ordered = 0;
    /** What a later attempt can rely on once the rows so far are saved. */
    const position = () => {
      const claim = partialPosition({
        rebuild, cursor, window: page, watermark, rowFormat, present, departed, done: readAt, ordered, after: resumed,
      });
      ordered = claim.ordered;
      return claim.scan;
    };
    const save = Effect.fn('TraceDecay.save')(function* (checkpoint: Change) {
      yield* publish(checkpoint, changes, reset);
      reset = false;
      changes = [];
      bytes = 0;
      urgent = false;
      savedAt = yield* nowMs;
      for (const [id, at] of unsaved) settleWants(demand, at, wanted => wanted === id);
      unsaved.clear();
    });
    const wanted = () => {
      for (const { threadId, at } of demand.wants)
        if (threadId !== null && !((readAt.get(threadId) ?? -Infinity) >= at)) return threadId as ThreadId;
    };
    /** When T3 confirmed that nothing changed a thread since its saved read. A resync alone does not say. */
    const confirmed = new Map<string, number | undefined>();
    /** Where each checkout's path leads now. Threads share few checkouts, so a pass asks once for each. */
    const digests = new Map<string, string>();
    const unchangedAt = Effect.fn('TraceDecay.unchangedAt')(function* (key: string) {
      const row = savedRows.get(key);
      if (holdsThrough === undefined || !row?.whole) return;
      if (!confirmed.has(key)) confirmed.set(key, yield* readTurn.withPermits(1)(Effect.gen(function* () {
        const at = yield* nowMs;
        const source = yield* evidence.thread(row.id);
        const { revision, threadArchived, threadDeleted } = yield* source.readWorkspace;
        if (threadArchived || threadDeleted || revisionSequence(revision) > holdsThrough) return;
        const { checkout } = row;
        if (!checkout) return at;
        if (!digests.has(checkout.id) && source.readCheckoutIdentity)
          digests.set(checkout.id, (yield* source.readCheckoutIdentity(revision)).digest);
        return 'digest' in checkout && digests.get(checkout.id) === checkout.digest ? at : undefined;
      }).pipe(Effect.timeoutOrElse({ duration: maxReadMs, orElse: () => Effect.undefined }), Effect.orElseSucceed(() => undefined))));
      return confirmed.get(key);
    });
    const keptAt = Effect.fn('TraceDecay.keptAt')(function* (id: ThreadId) {
      const row = savedRows.get(threadKey(id));
      if (!row || row.parent !== null && !parentHolds(row, savedRows.get(row.parent))) return;
      if (row.parent !== null && (yield* unchangedAt(row.parent)) === undefined) return;
      return yield* unchangedAt(threadKey(id));
    });
    // An empty window can advance past other projects' events. Persist that
    // progress so a restart does not replay the window or hit a pruned cursor.
    if (!rebuild && members.size === 0 && cursor === page.cursor) return true;
    const queue = members.entries();
    let dropped = 0, checked = 0;
    while (true) {
      if (yield* unattended) {
        if (changes.length || rebuild) yield* save(checkpointChange(null, position()));
        return false;
      }
      const asked = wanted();
      // A long scan shows these rows before it goes on.
      if (rebuild && changes.length && (urgent && asked === undefined || (yield* nowMs) - savedAt > saveScanMs))
        yield* save(checkpointChange(null, position()));
      let id: ThreadId, membership: 'present' | 'removed' = 'present';
      if (asked !== undefined && members.get(asked) !== 'removed') {
        id = asked;
        urgent = true;
      } else if (dropped < departed.length) {
        // Departed threads go before the others, so the first commit already drops them.
        id = departed[dropped++]!;
        membership = 'removed';
      } else if (checked < candidates.length) {
        id = candidates[checked++]!;
        if (readAt.has(id)) continue;
        const kept = yield* keptAt(id);
        if (kept !== undefined) {
          readAt.set(id, kept);
          unsaved.set(id, kept);
          continue;
        }
        if (!(yield* isRunning(id))) continue;
        urgent = true;
      } else {
        const next = queue.next();
        if (next.done) break;
        [id, membership] = next.value;
        if (readAt.has(id)) continue;
      }
      const key = PREFIX + id;
      let change: Change = { type: 'delete', key };
      let retry = false;
      const scan = scans.get(id);
      const holdScan = (rescans.get(id)?.dueAt ?? 0) > started;
      const history: ThreadHistory = { ...histories.get(id), ...(scan && { messages: scan }), holdScan };
      histories.delete(id);
      scans.delete(id);
      let at = yield* nowMs;
      if (membership === 'present') {
        const source = yield* readTurn.withPermits(1)(Effect.gen(function* () {
          at = yield* nowMs;
          const result = yield* evidence.thread(id).pipe(
            Effect.flatMap((thread) => readThread(thread, id, context.project, history, evidence.thread)),
            // A thread that is still being written can change during its read.
            Effect.retry({ times: 2, schedule: Schedule.spaced('100 millis'),
              while: error => isEvidenceError(error) && error.reason === 'stale' }),
            Effect.timeoutOrElse({ duration: maxReadMs, orElse: () => Effect.fail(new FeatureEvidenceError({ reason: 'unavailable' })) }),
            Effect.result,
          );
          const spent = (yield* nowMs) - at;
          if (rebuild && spent > 0) yield* Effect.sleep(Math.min(maxScanRestMs, spent));
          return result;
        }));
        if (Result.isSuccess(source)) {
          if (history.messages?.settled !== false) rescans.delete(id);
          else if (!holdScan) yield* readLater(rescans, id);
          change = { type: 'put', key, value: bounded(source.success) };
          if (history.messages) keepScan(id, history.messages);
          delete history.messages;
          histories.set(id, history);
          if (histories.size > maxRetainedHistories) {
            const oldest = histories.keys().next();
            if (!oldest.done) histories.delete(oldest.value);
          }
        } else if (source.failure._tag !== 'FeatureEvidenceError' || source.failure.reason !== 'invalid-scope') {
          const failing = unread.has(id);
          if (!failing && unread.size === maxUnreadThreads) return yield* source.failure;
          if (scan) keepScan(id, scan);
          // Its next successful read scans again.
          rescans.delete(id);
          if (failing) {
            yield* readLater(unread, id);
            readAt.set(id, at);
            continue;
          }
          retry = true;
          change = { type: 'put', key, value: yield* unreadThread(id, !clearing) };
        }
      }
      if (change.type === 'delete') rescans.delete(id);
      const size = byteLength(change);
      if (changes.length >= (reset ? 62 : 63) || bytes + size > 230000) yield* save(checkpointChange(null, position()));
      // A restart relies on the retry marker for the row the checkpoint actually saves.
      if (retry) yield* readLater(unread, id);
      else unread.delete(id);
      changes.push(change);
      bytes += size;
      readAt.set(id, at);
      // A thread that could not be read is saved as such, which answers nobody.
      if (threadCurrent(id, unread)) unsaved.set(id, at);
    }
    // Incomplete batches retain the last published boundary. A snapshot
    // recovers current membership but cannot replay the intervening events.
    if (watermark !== undefined) {
      if (page.watermark < watermark) lastReplayGap = undefined;
      else if (rebuild && page.watermark > watermark)
        lastReplayGap = { afterSequence: watermark, throughSequence: page.watermark };
    }
    watermark = page.watermark;
    rebuiltAt = rebuildingSince ?? rebuiltAt;
    // Another failed retry has nothing to add to the last publication.
    if (rebuild || changed || changes.length > 0 || cursor !== page.cursor) yield* save(checkpointChange(page.cursor));
    savedFormat = rowFormat;
    return true;
  });

  /** Why the worker has to look again. */
  const nextWork = Effect.fn('TraceDecay.nextWork')(function* (cursor: string, windowAt: number) {
    while (true) {
      const now = yield* nowMs;
      const again = lookAgain(demand, now, windowAt);
      if (again) return again;
      const { signal, until } = demand;
      const nextDue = Math.min(...Array.from([...unread.values(), ...rescans.values()], ({ dueAt }) => dueAt));
      const woke = yield* evidence.awaitChange(cursor).pipe(Effect.as('changed' as const),
        Effect.raceFirst(Effect.as(Deferred.await(signal), 'asked' as const)),
        Effect.timeoutOption(Math.max(0, Math.min(nextDue, until) - now)));
      if (Option.isSome(woke)) return woke.value;
      if (nextDue > until) continue;
      // A timer can fire a little early, and nothing is due before its time.
      const early = nextDue - (yield* nowMs);
      if (early > 0) yield* Effect.sleep(early);
      return 'due' as const;
    }
  });

  while (true) {
    const windowAt = yield* nowMs;
    const next = yield* readWindow(cursor).pipe(
      Effect.catchIf(error => cursor !== null && rejectedCursor(error), () => readWindow(null)),
    );
    const resumed = next.page.completeness === 'resync-required' ? yield* resume() : undefined;
    const { page } = resumed ?? next;
    if (!(yield* advance(resumed ?? next, windowAt))) return;
    cursor = page.cursor;
    // A resumed scan still owes the changes since it first began.
    if (resumed) continue;
    progress.state = 'ready';
    settleWants(demand, windowAt, id => threadCurrent(id, unread));
    const woke = yield* nextWork(cursor, windowAt).pipe(Effect.result);
    if (Result.isFailure(woke)) {
      if (!rejectedCursor(woke.failure)) return yield* Effect.fail(woke.failure);
      cursor = null;
      histories.clear();
      scans.clear();
      progress.state = 'retrying';
      yield* Effect.sleep('100 millis');
    } else {
      if (woke.success === 'unattended') return;
      progress.delay = 100;
      if (woke.success === 'changed') {
        // Something changed that this worker has not read, so it is not current while it waits.
        progress.state = 'updating';
        const rest = windowAt + refreshMs - (yield* nowMs);
        if (rest > 0 && !askedSince(demand.wants, windowAt))
          yield* Effect.raceFirst(Effect.sleep(rest), Deferred.await(demand.signal));
      }
    }
  }
});

// A durable checkpoint can be behind on restart. Only the current worker can attest to catch-up.
export const synchronize = Effect.gen(function* () {
  const { project, cache, worktrees } = yield* FeatureProjectWorker;
  const key = projectKey(project);
  const progress: Progress = { state: 'updating', delay: 100, cache: cache.revision, worktrees };
  const run = Effect.gen(function* () {
    while (true) {
      yield* untilAsked(demandFor(key));
      const result = yield* follow(progress).pipe(Effect.result);
      if (Result.isSuccess(result)) {
        // Nobody reads the rows, so they can fall behind. The saved checkpoint says how far they got.
        progress.state = 'updating';
        continue;
      }
      if (!transient(result.failure)) return yield* Effect.fail(result.failure);
      progress.state = 'retrying';
      yield* Effect.sleep(progress.delay);
      progress.delay = Math.min(5000, progress.delay * 2);
    }
  });
  workers.set(key, progress);
  // A failed claim or map must not stop the thread projection.
  const lasting = <E, R>(work: Effect.Effect<unknown, E, R>, stopped: string) => Effect.gen(function* () {
    while (true) {
      const result = yield* Effect.scoped(work).pipe(Effect.result);
      if (Result.isFailure(result) && !transient(result.failure))
        return yield* Effect.logWarning(stopped, { projectKey: key });
      yield* Effect.sleep('1 second');
    }
  });
  // Once per worker start. The project's owner already asked for this by retracting. If storage
  // stays unavailable, the next start tries again.
  const leftovers = clearLeftoverAnswers.pipe(
    Effect.retry({ while: transient, times: 10, schedule: Schedule.min([Schedule.exponential('1 second'), Schedule.spaced('1 minute')]) }),
    Effect.flatMap(skipped => skipped === 0 ? Effect.void :
      Effect.logWarning('Cleanup of retracted reviews skipped unreadable records', { projectKey: key, skipped })),
    Effect.catch(() => Effect.logWarning('Cleanup of retracted reviews stopped', { projectKey: key })),
  );
  yield* Effect.all([run, leftovers, lasting(keepLand, 'Project land stopped'), lasting(keepMaps, 'Project maps stopped')], { concurrency: 'unbounded', discard: true }).pipe(Effect.ensuring(Effect.sync(() => {
    if (workers.get(key) === progress) workers.delete(key);
  })));
});

const countProjectActors = Effect.fn('TraceDecay.countProjectActors')(function* (revision: number) {
  const storage = yield* FeatureProjectStorage;
  const ids = new Set<string>();
  let cursor: FeatureProjectStoragePage['nextCursor'];
  let remaining = 4 * 1024 * 1024;
  for (let pages = 0; pages < 64; pages++) {
    const page: FeatureProjectStoragePage = yield* storage.list(collection.localId, {
      prefix: PREFIX, limit: 32, ...(cursor && { cursor }),
    });
    if (page.revision !== revision) return yield* new FeatureProjectStorageError({ reason: 'conflict' });
    for (const entry of page.records) {
      remaining -= byteLength(entry.value);
      if (remaining < 0) return undefined;
      const thread = yield* decodeThread(entry.value).pipe(
        Effect.mapError(() => new FeatureProjectStorageError({ reason: 'invalid-record' })));
      if (entry.key !== PREFIX + thread.threadId || thread.gaps.some(gap => !gap.startsWith('Message receipts')))
        return undefined;
      // Each thread-backed delegate is counted by its own project row.
      for (const actor of thread.actors) if (actor.childThreadId === undefined) ids.add(actor.id);
    }
    if (page.complete) return ids.size;
    if (!page.nextCursor || page.nextCursor.afterKey === cursor?.afterKey) return undefined;
    cursor = page.nextCursor;
  }
  return undefined;
});

// A saved row can outlive its thread's place in the project until the worker commits. Ask T3 now.
const confirmThreads = Effect.fn('TraceDecay.confirmThreads')(function* (
  worktrees: Progress['worktrees'], ids: readonly string[], after?: string,
) {
  const sought = new Set(ids);
  const present = new Set<string>();
  const last = ids.reduce((a, b) => a > b ? a : b, '');
  let afterThreadId = after as ThreadId | undefined;
  while (sought.size > 0) {
    const page = yield* worktrees(rosterPage(afterThreadId)).pipe(
      Effect.mapError(() => new FeatureProjectStorageError({ reason: 'unavailable' })));
    for (const { threadId, archived } of page.items) if (sought.delete(threadId) && !archived) present.add(threadId);
    if (page.complete || page.nextThreadId === undefined || page.nextThreadId >= last) break;
    afterThreadId = page.nextThreadId;
  }
  return present;
});

const readSquadPage = Effect.fn('TraceDecay.squadPage')(function* (input: typeof readSquad.input.Type) {
  const storage = yield* FeatureProjectStorage;
  const { scope } = yield* FeatureServiceInvocation;
  if (scope.type !== 'project') return yield* new FeatureProjectStorageError({ reason: 'unavailable' });
  const key = projectKey(scope);
  yield* askRoster(key);
  const progress = workers.get(key);
  const { revision, record } = yield* storage.read(collection.localId, CHECKPOINT_KEY);
  const invalid = () => new FeatureProjectStorageError({ reason: 'invalid-record' });
  const checkpoint = record && (yield* decodeCheckpoint(record.value).pipe(Effect.mapError(invalid)));
  const nothing = (state: 'updating' | 'retrying') => ({ revision, state, threads: [], next: null });
  if (!progress) {
    if (checkpoint?.cursor) return yield* new FeatureProjectStorageError({ reason: 'unavailable' });
    return nothing(checkpoint ? 'retrying' : 'updating');
  }
  const state = progress.state === 'retrying' || (checkpoint && !checkpoint.cursor) ? 'retrying' as const
    : checkpoint ? progress.state : 'updating' as const;
  const current = state === 'ready';
  if (!current && checkpoint?.cache !== progress.cache) return nothing(state);
  const moved = () => workers.get(key) !== progress || (current && progress.state !== 'ready');
  if (current && input.knownRevision === revision && !input.cursor) {
    if (moved()) return yield* new FeatureProjectStorageError({ reason: 'conflict' });
    return { revision, state: 'unchanged' as const, threads: [], next: null };
  }
  const page = yield* storage.list(collection.localId, {
    prefix: PREFIX, limit: 32, ...(input.cursor ? { cursor: input.cursor } : {}),
  });
  if (moved() || revision !== page.revision)
    return yield* new FeatureProjectStorageError({ reason: 'conflict' });
  const confirmed = current ? undefined : yield* confirmThreads(progress.worktrees,
    page.records.map(({ key }) => key.slice(PREFIX.length)), input.cursor?.afterKey.slice(PREFIX.length));
  const threads: ThreadSummary[] = [];
  let references = new Set<string>();
  let next = page.nextCursor ?? null;
  let bytes = 0;
  for (const entry of page.records) {
    if (confirmed && !confirmed.has(entry.key.slice(PREFIX.length))) continue;
    bytes += byteLength(entry.value);
    const thread = yield* decodeThread(entry.value).pipe(Effect.mapError(invalid));
    if (entry.key !== PREFIX + thread.threadId) return yield* invalid();
    const candidates = new Set(references);
    // Check requests and live operations before historical actors if one row exceeds the read budget.
    for (const row of [...thread.requests.flatMap(({ implicated }) => implicated ?? []), ...thread.operations, ...thread.actors]) {
      if (row.childThreadId !== undefined) candidates.add(row.childThreadId);
    }
    for (const { senderThreadId, recipientThreadId } of thread.deliveries ?? []) {
      if (recipientThreadId === thread.threadId && senderThreadId !== thread.threadId)
        candidates.add(senderThreadId);
    }
    if (bytes > 56000 || (threads.length > 0 && candidates.size > maxMembershipReads)) {
      const last = threads.at(-1);
      if (!last) return yield* invalid();
      const afterKey = PREFIX + last.threadId;
      next = { pluginId: identity.pluginId, collectionId: collection.localId, environmentId: scope.environmentId,
        projectId: scope.projectId, revision, afterKey, prefix: PREFIX };
      break;
    }
    references = candidates;
    threads.push(thread);
  }
  const actorCount = current && input.countActors && next ? yield* countProjectActors(revision) : undefined;
  const members = new Set(threads.map(thread => thread.threadId));
  const absent = new Set<string>();
  const related: string[] = [];
  let remaining = maxMembershipReads;
  for (const id of references) {
    if (members.has(id) || !id || !isStorageKey(PREFIX + id)) continue;
    if (remaining-- === 0) break;
    const member = yield* storage.read(collection.localId, PREFIX + id);
    if (member.revision !== revision)
      return yield* new FeatureProjectStorageError({ reason: 'conflict' });
    if (!member.record) {
      absent.add(id);
      continue;
    }
    const owner = yield* decodeThread(member.record.value).pipe(Effect.mapError(invalid));
    if (owner.threadId !== id) return yield* invalid();
    related.push(id);
  }
  for (const id of current ? related : yield* confirmThreads(progress.worktrees, related)) members.add(id);
  if (moved())
    return yield* new FeatureProjectStorageError({ reason: 'conflict' });
  const visible = threads.map(thread => {
    // A child may have left the project or exceeded the display budget.
    // Keep the request's owning thread even when its actor is no longer visible.
    const gaps = [...thread.gaps];
    const present = (row: { childThreadId?: string }) =>
      row.childThreadId === undefined || members.has(row.childThreadId);
    const actors = thread.actors.filter(present);
    const actorIds = new Set(actors.map(actor => actor.id));
    const operations = thread.operations.filter(op => present(op) && (op.actorId === null || actorIds.has(op.actorId)));
    if ([...thread.actors, ...thread.operations].some(row =>
      row.childThreadId !== undefined && !present(row) && !absent.has(row.childThreadId)))
      gaps.push('Delegations without verified project membership were omitted.');
    const requests = thread.requests.map(row => {
      if (!row.implicated) return row;
      const { childThreadId, ancestorId, ...named } = row.implicated;
      if (childThreadId !== undefined && members.has(childThreadId)) return { ...row, implicated: named };
      const implicated = ancestorId === undefined ? named : { actorId: ancestorId, precision: 'ancestor' as const };
      return { ...row, implicated: actorIds.has(implicated.actorId) ? implicated : null };
    });
    const deliveries = thread.deliveries?.filter(row => row.recipientThreadId === thread.threadId &&
      row.senderThreadId !== thread.threadId && members.has(row.senderThreadId));
    if (deliveries?.length !== thread.deliveries?.length)
      gaps.push('Message receipts outside the project were omitted.');
    return { ...thread, actors, operations, requests, gaps, ...(deliveries && { deliveries }) };
  });
  return {
    revision, state, threads: visible, next,
    ...(checkpoint?.lastReplayGap && { lastReplayGap: checkpoint.lastReplayGap }),
    ...(actorCount !== undefined && { actorCount }),
  };
});

const squadPlace = { after: Schema.optionalKey(Schema.NonEmptyString) };
const squadOffset = Schema.String.check(Schema.isPattern(/^(0|[1-9]\d{0,8})$/));
const decodeSquadParameters = Schema.decodeUnknownEffect(Schema.Union([
  Schema.Struct({ cursor: Schema.optionalKey(Schema.fromJsonString(FeatureProjectStorageCursor)) }),
  Schema.Struct({ ...squadPlace, agent: Schema.NonEmptyString }),
  Schema.Struct({ ...squadPlace, agent: Schema.NonEmptyString, list: Schema.Literals(agentListIds), offset: squadOffset }),
  Schema.Struct({ ...squadPlace, list: Schema.Literals(rosterListIds), offset: squadOffset }),
]), { onExcessProperty: 'error' });
// A first scan saves the threads it has read every five seconds. A saved roster usually catches up at once.
const emptyRosterWaitMs = saveScanMs + 1000;
const savedRosterWaitMs = 1000;
const projectBramblewickScreen = implementFeatureOperation(readBramblewickScreen, Effect.fn('TraceDecay.bramblewickScreen')(function* ({ screenId, parameters, canShowVisual }) {
  const invocation = yield* FeatureServiceInvocation;
  const { scope } = invocation;
  if (screenId !== bramblewickScreen.localId || scope.type !== 'project')
    return yield* Effect.fail({ message: 'Open Bramblewick from a project.' });
  const invalid = { message: 'Open Bramblewick again to start at the first page.' };
  const input = yield* decodeSquadParameters(parameters).pipe(Effect.mapError(() => invalid));
  const cursor = 'cursor' in input ? input.cursor : undefined;
  if (cursor && (cursor.environmentId !== scope.environmentId || cursor.projectId !== scope.projectId ||
      cursor.pluginId !== identity.pluginId || cursor.collectionId !== collection.localId ||
      cursor.prefix !== PREFIX || !cursor.afterKey.startsWith(PREFIX))) return yield* Effect.fail(invalid);
  const agent = 'agent' in input ? input.agent : undefined;
  const after = 'after' in input ? input.after : cursor?.afterKey.slice(PREFIX.length);
  const only = 'list' in input ? { list: input.list, offset: Number(input.offset) } : undefined;
  if (after !== undefined && !isStorageKey(PREFIX + after)) return yield* Effect.fail(invalid);
  const storage = yield* FeatureProjectStorage;
  const readPage = Effect.gen(function* () {
    if (cursor || after === undefined) return yield* readSquadPage(cursor ? { cursor } : {});
    // An agent's link names a place in this project's roster, not a revision, so it still opens after a change.
    const { revision } = yield* storage.read(collection.localId, CHECKPOINT_KEY);
    return yield* readSquadPage({ cursor: { pluginId: identity.pluginId, collectionId: collection.localId,
      environmentId: scope.environmentId, projectId: scope.projectId, revision, afterKey: PREFIX + after, prefix: PREFIX } });
  }).pipe(Effect.result);
  let result = yield* readPage;
  // Waiting could only make a continuation stale.
  const waitMs = cursor ? 0
    : Result.isFailure(result) ? (['conflict', 'unavailable'].includes(result.failure.reason) ? emptyRosterWaitMs : 0)
    : result.success.state === 'ready' ? 0 : result.success.threads.length ? savedRosterWaitMs : emptyRosterWaitMs;
  if (waitMs) {
    yield* awaitRoster(projectKey(scope), null, waitMs);
    const again = yield* readPage;
    if (Result.isSuccess(again) || Result.isFailure(result)) result = again;
  }
  if (Result.isSuccess(result)) {
    const page = result.success;
    let squad = squadPageModel(projectKey(scope), page, after);
    let residentSurvey: typeof Survey.Type | undefined;
    if (page.state === 'ready' && canShowVisual && visualSha256() && agent === undefined && !only) {
      const targets = residentTargets(squad);
      if (targets.length) {
        const mapped = invocation.queryProjectRoot
          ? yield* placedProject(invocation, {}, { directory: '', offset: 0, branches: false, residentTargets: targets })
            .pipe(Effect.flatMap(readSurvey), Effect.result)
          : undefined;
        if (mapped && Result.isSuccess(mapped) && !mapped.success.source && !mapped.success.unkept && mapped.success.entries.length)
          residentSurvey = mapped.success;
        else squad = { ...squad, coverage: { ...squad.coverage,
          reasons: [...squad.coverage.reasons, 'No verified file locations for recent work in this project checkout.'],
        } };
      }
    }
    return screenView(squad, page, { after, agent, only, canShowVisual, residentSurvey, now: yield* Clock.currentTimeMillis });
  }
  if (result.failure.reason === 'conflict') return { sections: [{ items: [
    { kind: 'text' as const, text: 'The roster changed. Refresh to start at the first page.',
      presentation: { icon: 'refresh' as const, status: 'warning' as const } }, refresh,
  ] }] };
  return yield* Effect.fail({ message: 'The project roster is unavailable. Try again.' });
}));

// T3 can start Git processes for each page, so a request only goes on to another page while it is still quick.
const maxAnswerMs = 100;
const maxAnswerBytes = 56_000;
/** An answer with more than this seldom has room for another page. */
const smallAnswerBytes = 8000;

/** Reads the same pages for every reader, and leaves out the threads that this one already holds. */
const read = implementFeatureOperation(readSquad, Effect.fn('TraceDecay.squad')(function* ({ held: name, pages: limit = 1, ...input }) {
  if (name === undefined) return yield* readSquadPage(input);
  const project = projectKey((yield* FeatureServiceInvocation).scope as ProjectScope);
  const until = (yield* nowMs) + maxAnswerMs;
  const known = heldAfter(project, name);
  let difference = rosterDifference(known ?? new Map());
  let restarted = known === undefined, pages = 0, after = '';
  let cursor = restarted ? undefined : input.cursor;
  const first = input.knownRevision === undefined ? {} : { knownRevision: input.knownRevision };
  if (cursor) after = cursor.afterKey.slice(PREFIX.length);
  let answer: typeof readSquad.output.Type | undefined;
  while (true) {
    const result = yield* readSquadPage({ ...(cursor ? { cursor } : first), countActors: pages + 1 === limit }).pipe(Effect.result);
    if (Result.isFailure(result)) {
      // The pages before a commit are still good. The next request finds out.
      if (answer) break;
      return yield* Effect.fail(result.failure);
    }
    const page = result.success;
    // Without a worker or its rows there is nothing to compare.
    if (!answer && (page.state === 'unchanged' || (page.state !== 'ready' && !page.threads.length && !page.next))) return page;
    if (answer && page.state !== answer.state) break;
    const end = page.next && pages + 1 < limit ? page.next.afterKey.slice(PREFIX.length) : undefined;
    if (!difference.add(page.threads, after, end, answer ? maxAnswerBytes - difference.bytes() : maxAnswerBytes + smallAnswerBytes)) {
      if (answer) break;
      // So many threads left that their names do not fit beside a page. Start over without them.
      difference = rosterDifference(new Map());
      restarted = true;
      if (cursor) {
        cursor = undefined;
        after = '';
        continue;
      }
      difference.add(page.threads, after, end, Infinity);
    }
    answer = page;
    pages++;
    if (!page.next || end === undefined || difference.bytes() > smallAnswerBytes || (yield* nowMs) >= until) break;
    cursor = page.next;
    after = end;
  }
  const { digests, threads, removed } = difference;
  const same = known && !restarted && !threads.length && !removed.length;
  return { ...answer, threads, held: {
    name: same && name ? name : rememberAnswer(project, digests), removed, count: digests.size, pages, restarted,
  } };
}));

const orchard = implementFeatureOperation(openIssues, Effect.fn('TraceDecay.orchard')(function* () {
  const { readOpenIssues } = yield* FeatureServiceInvocation;
  if (!readOpenIssues) return yield* new FeatureEvidenceError({ reason: 'unavailable' });
  const page = yield* readOpenIssues.pipe(Effect.mapError(() => new FeatureEvidenceError({ reason: 'unavailable' })));
  return {
    observedAt: page.observedAt, partial: page.partial,
    issues: page.issues.map(issue => ({ ...issueWork(issue), stateName: issue.stateName })),
  };
}));

const harborReader = implementFeatureOperation(openPullRequests, Effect.fn('TraceDecay.harbor')(function* () {
  const { readOpenPullRequests }: ProjectInvocation = yield* FeatureServiceInvocation;
  if (!readOpenPullRequests) return { state: 'unsupported' as const };
  const page = yield* readOpenPullRequests.pipe(Effect.mapError(unavailableMap));
  return { state: 'listed' as const, incomplete: page.truncated || page.failures.length > 0,
    pullRequests: page.pullRequests.map(row => openPullRequestWork(row, page.observedAt)) };
}));

const decodeSurvey = Schema.decodeUnknownEffect(Survey);
const unavailableMap = () => new FeatureProjectStorageError({ reason: 'unavailable' });
type ProjectScope = { readonly environmentId: string; readonly projectId: string };
type ProjectInvocation = typeof FeatureServiceInvocation.Service;

function projectSelection({ scope, readProjectRepositories, queryProjectRepository }: ProjectInvocation) {
  if (scope.type === 'project' && Effect.isEffect(readProjectRepositories) && typeof queryProjectRepository === 'function')
    return { readProjectRepositories, queryProjectRepository };
}

const readRepositories = (selection: NonNullable<ReturnType<typeof projectSelection>>) =>
  selection.readProjectRepositories.pipe(Effect.map(rows => ({
    partial: !!rows.incomplete || rows.some(row => row.checkoutUnavailable),
    repositories: rows.filter(row => !row.checkoutUnavailable).map(repositoryChoice),
  })));
const listProjectRepositories = implementFeatureOperation(projectRepositories, Effect.fn('TraceDecay.projectRepositories')(function* () {
  const selection = projectSelection(yield* FeatureServiceInvocation);
  if (!selection) return yield* unavailableMap();
  return yield* readRepositories(selection).pipe(Effect.mapError(unavailableMap));
}));

type MemberSelection = { readonly repository?: string; readonly submodule?: readonly string[]; readonly worktree?: string };
const listProjectMembers = implementFeatureOperation(projectMembers, Effect.fn('TraceDecay.projectMembers')(function* () {
  const invocation = yield* FeatureServiceInvocation;
  const { scope } = invocation;
  if (scope.type !== 'project') return yield* unavailableMap();
  const selection = projectSelection(invocation);
  if (!selection) return yield* unavailableMap();
  const { repositories, partial } = yield* readRepositories(selection).pipe(Effect.mapError(unavailableMap));
  return yield* listMembers(scope, repositories, (selected, input) => queryProjectEngine(invocation, selected, input),
    invocation.readProjectFolder, partial);
}));

const listWorktrees = implementFeatureOperation(projectWorktrees, Effect.fn('TraceDecay.projectWorktrees')(function* ({ repository }) {
  const invocation: ProjectInvocation = yield* FeatureServiceInvocation;
  const { scope: { environmentId }, readProjectWorktrees, queryProjectWorktree } = invocation;
  if (!readProjectWorktrees || !queryProjectWorktree) return { state: 'unsupported' as const };
  const started = yield* nowMs;
  const { worktrees, truncated, partial } = yield* readProjectWorktrees.pipe(Effect.mapError(unavailableMap));
  if (repository === undefined) return { state: 'listed' as const, incomplete: truncated || partial,
    worktrees: worktrees.map(({ id, name, branch }) => ({ id, name, branch })) };
  const found = yield* addressWorktrees(worktrees, repository, started + worktreeBudgetMs - (yield* nowMs), worktree =>
    queryProjectEngine(invocation, { worktree }, { member: { environmentId } }).pipe(Effect.flatMap(decodeIdentity)));
  return { state: 'listed' as const, incomplete: truncated || partial || found.incomplete, worktrees: found.worktrees };
}));

function queryProjectEngine(invocation: ProjectInvocation, { repository, submodule, worktree }: MemberSelection, request: { readonly [key: string]: typeof PluginOperationJson.Type }) {
  if (invocation.scope.type !== 'project' || (worktree !== undefined && (repository !== undefined || submodule)))
    return Effect.fail(new FeatureServiceError({ reason: 'unavailable' }));
  // The worker proves each submodule from the checkout that T3 selected.
  const input = { ...request, ...(submodule && { submodule }) };
  const query = worktree !== undefined ? invocation.queryProjectWorktree?.('project', 'engine', input, worktree)
    : repository === undefined
    ? invocation.queryProjectRoot?.('project', 'engine', input)
    : projectSelection(invocation)?.queryProjectRepository('project', 'engine', input, repository);
  return query ?? Effect.fail(new FeatureServiceError({ reason: 'unavailable' }));
}

/** Absent selectors stay absent, so the project's own folder is never sent as a choice. */
const memberOf = ({ repository, submodule, worktree }: {
  readonly repository?: string | undefined; readonly submodule?: readonly string[] | undefined; readonly worktree?: string | undefined;
}): MemberSelection =>
  ({ ...(repository !== undefined && { repository }), ...(submodule && { submodule }), ...(worktree !== undefined && { worktree }) });
/** A page of a project's streets. Its doors stand on the saved map of the selected repository. */
const placedProject = (invocation: ProjectInvocation, selected: MemberSelection, survey: Omit<typeof workerSurveyInput.Type, 'environmentId' | 'worktreeId' | 'standalone'>) =>
  readPlaced(invocation.scope as ProjectScope, selected.repository === undefined && !selected.submodule && !selected.worktree ? 'project' : 'repository',
    { ...survey, environmentId: invocation.scope.environmentId, ...(selected.worktree && { worktreeId: selected.worktree }) },
    input => queryProjectEngine(invocation, selected, input as { readonly [key: string]: typeof PluginOperationJson.Type }),
    (projectSelection(invocation)?.readProjectRepositories ?? Effect.succeed([])).pipe(Effect.map(rows =>
      rows.filter(({ id, checkoutUnavailable }) => !checkoutUnavailable && (id !== selected.repository || selected.submodule)).map(({ id }) => input =>
        queryProjectEngine(invocation, { repository: id }, input as { readonly [key: string]: typeof PluginOperationJson.Type })))));
const readSurvey = Effect.fn(function* (value: unknown) {
  if (isQueryFailure(value)) return yield* Effect.fail(value);
  return yield* decodeSurvey(value);
});
const mapFailure = (error: unknown) =>
  isQueryFailure(error) || (isStorageError(error) && error.reason === 'incompatible') ? error : unavailableMap();
const refuseFiles = Effect.fail<typeof FileAccessRefusal.Type>({ state: 'forbidden' });
const projectMap = implementFeatureOperation(projectSurvey, Effect.fn('TraceDecay.projectMap')(function* ({ repository, submodule, worktree, ...input }) {
  const invocation = yield* FeatureServiceInvocation;
  if (invocation.scope.type !== 'project') return yield* unavailableMap();
  if (!invocation.queryProjectRoot) return yield* refuseFiles;
  return yield* placedProject(invocation, memberOf({ repository, submodule, worktree }), input)
    .pipe(Effect.flatMap(readSurvey), Effect.filterOrFail(survey => (!repository && !submodule && !worktree) || !survey.source), Effect.mapError(mapFailure));
}));
const decodeIdentity = Schema.decodeUnknownEffect(MemberIdentity), decodeMapped = Schema.decodeUnknownEffect(MappedPage);
const landReader = implementFeatureOperation(projectLand, Effect.fn('TraceDecay.projectLand')(function* ({ more, ...selection }) {
  const invocation = yield* FeatureServiceInvocation;
  const { scope } = invocation;
  if (scope.type !== 'project') return yield* unavailableMap();
  const selected = memberOf(selection);
  const census = placedProject(invocation, selected, { directory: '', offset: 0, branches: false }).pipe(
    Effect.flatMap(page => Effect.all([decodeSurvey(page), decodeMapped(page)])),
    Effect.map(([{ count, unkept }, { mapped }]) => ({ files: count, map: mapped?.id, unsure: mapped?.unsure, later: unkept === 'storage' })),
    Effect.mapError(unavailableMap));
  if (!selected.repository && !selected.submodule) return yield* readLand(scope, !!more, census);
  const { key, checkout } = yield* queryProjectEngine(invocation, selected, { member: { environmentId: scope.environmentId } })
    .pipe(Effect.flatMap(decodeIdentity), Effect.mapError(unavailableMap));
  if (!key) return yield* readLand(scope, !!more, census);
  // A member is always a checkout. Without its Git folder nothing could tell a later one apart.
  if (!checkout) return yield* unavailableMap();
  return yield* readLand(scope, !!more, census, { checkout: checkout.id, linked: checkout.linked, saved: savedMapOf(scope, checkout.id) });
}));
// T3 resolves a repository ID it registered for this thread and rechecks it when the worker
// returns. An unknown or withdrawn ID fails there. The plugin never receives or sends a path.
/**
 * The map of a thread's project folder when that folder is no checkout. T3 lets no worker read it, so the page is
 * built from T3's listing and names only what that lists. T3 offers the listing only to a thread working in the
 * folder, and checks the thread and project before and after it reads.
 */
const folderMap = Effect.fn('TraceDecay.folderMap')(function* (
  listing: FeatureProjectFolder, input: typeof threadSurvey.input.Type, cwd: string,
) {
  const page = folderSurvey(listing, input);
  if (page.state === 'refused') return yield* Effect.fail(queryFailure(page.cause));
  const { state: _page, ...census } = page;
  return yield* decodeSurvey({
    source: 'workspace', checkoutId: digest(resolve(cwd)),
    branch: null, head: null, baseline: null, shallow: false, partial: true, observedAt: Date.parse(listing.observedAt),
    tips: [], largest: [], changes: [], ...census,
  }).pipe(Effect.mapError(unavailableMap));
});

const checkoutMap = implementFeatureOperation(threadSurvey, Effect.fn('TraceDecay.checkoutMap')(function* ({ repository, ...input }) {
  const { queryProjectWorker, scope } = yield* FeatureInvocation;
  if (!queryProjectWorker) return yield* refuseFiles;
  const { readProjectFolder } = yield* FeatureServiceInvocation;
  if (repository === undefined && readProjectFolder) {
    const workspace = yield* (yield* FeatureEvidence).readWorkspace.pipe(Effect.mapError(unavailableMap));
    if (!activeWorkspace(workspace, scope)) return yield* unavailableMap();
    // A checkout is mapped by the worker below. T3 would refuse to list it anyway.
    if (!(yield* hasGit(workspace.cwd))) {
      const listed = yield* readProjectFolder.pipe(Effect.mapError(unavailableMap));
      return yield* folderMap(listed, input, workspace.cwd);
    }
  }
  // A thread names a repository by an ID of its own, which says nothing about the member of the project.
  return yield* readPlaced(scope, repository === undefined ? 'project' : undefined, { ...input, environmentId: scope.environmentId },
    input => queryProjectWorker('project', 'engine', input, repository),
    Effect.gen(function* () {
      const evidence = yield* FeatureEvidence;
      const workspace = yield* registeredWorkspace(evidence);
      if (!activeWorkspace(workspace, scope) || !workspace.repositories) return yield* unavailableMap();
      return workspace.repositories.filter(({ id }) => id !== repository)
        .map(({ id }) => (input: typeof PluginOperationJson.Type) => queryProjectWorker('project', 'engine', input, id));
    }))
    .pipe(Effect.flatMap(readSurvey),
      // A registered repository has Git history. A folder page means the checkout is gone.
      Effect.filterOrFail(survey => repository === undefined || !survey.source),
      Effect.mapError(mapFailure));
}));

const decodeGraph = Schema.decodeUnknownEffect(RepositoryGraph);
function unavailableGraph(input: { readonly checkoutId: string; readonly head: string | null }): typeof RepositoryGraph.Type {
  return { checkoutId: input.checkoutId, head: input.head, generation: null, observedAt: Date.now(),
    state: 'unavailable', cause: 'internal', retryable: false, nodes: [], edges: [], coverage: {
      filesListed: 0, filesIndexed: 0, unresolved: 0, truncated: false,
      limitations: ['TraceDecay graph evidence is unavailable for this checkout.'],
    } };
}
const projectWorldGraph = implementFeatureOperation(projectGraph, Effect.fn('TraceDecay.projectWorldGraph')(function* ({ repository, submodule, worktree, ...input }) {
  const invocation = yield* FeatureServiceInvocation;
  return yield* queryProjectEngine(invocation, memberOf({ repository, submodule, worktree }), { worldGraph: { ...input, environmentId: invocation.scope.environmentId } })
    .pipe(Effect.flatMap(decodeGraph), Effect.map(graph => graph.checkoutId === input.checkoutId && graph.head === input.head
      ? graph : unavailableGraph(input)), Effect.orElseSucceed(() => unavailableGraph(input)));
}));
const checkoutWorldGraph = implementFeatureOperation(threadGraph, Effect.fn('TraceDecay.checkoutWorldGraph')(function* ({ repository, ...input }) {
  const { queryProjectWorker, scope } = yield* FeatureInvocation;
  if (!queryProjectWorker) return unavailableGraph(input);
  return yield* queryProjectWorker('project', 'engine', { worldGraph: { ...input, environmentId: scope.environmentId } }, repository)
    .pipe(Effect.flatMap(decodeGraph), Effect.map(graph => graph.checkoutId === input.checkoutId && graph.head === input.head
      ? graph : unavailableGraph(input)), Effect.orElseSucceed(() => unavailableGraph(input)));
}));

const decodePlaces = Schema.decodeUnknownEffect(Places);
const unavailablePlaces = () => queryFailure('internal');
function scopedPlaces(input: { checkoutId: string; head: string | null }) {
  return (result: typeof Places.Type) => 'checkoutId' in result &&
    (result.checkoutId !== input.checkoutId || result.head !== input.head) ? unavailablePlaces() : result;
}
const projectDirectory = implementFeatureOperation(projectPlaces, Effect.fn('TraceDecay.projectPlaces')(function* ({ repository, submodule, worktree, ...input }) {
  const invocation = yield* FeatureServiceInvocation;
  return yield* queryProjectEngine(invocation, memberOf({ repository, submodule, worktree }), { worldPlaces: { ...input, environmentId: invocation.scope.environmentId } })
    .pipe(Effect.flatMap(decodePlaces), Effect.map(scopedPlaces(input)), Effect.orElseSucceed(unavailablePlaces));
}));
const checkpointInput = Schema.decodeUnknownOption(FileCheckpointInput);
const checkoutDirectory = implementFeatureOperation(threadPlaces, Effect.fn('TraceDecay.checkoutPlaces')(function* ({ repository, ...input }) {
  const { queryProjectWorker, scope } = yield* FeatureInvocation;
  if (!queryProjectWorker) return unavailablePlaces();

  const service = yield* Effect.serviceOption(FeatureEvidence);
  const evidence = Option.getOrUndefined(service);
  const readVersion = evidence?.readCheckpointFileVersion;
  const readIdentity = evidence?.readCheckoutIdentity;
  const change = 'change' in input && input.change ? input : undefined;
  // Start with the invocation's own checkout before asking the worker.
  // A selected repository can be another checkout, even with identical bytes.
  const bound = change && change.revision === undefined && readVersion && readIdentity && evidence
    ? yield* Effect.gen(function* () {
      const workspace = yield* evidence.readWorkspace;
      if (!activeWorkspace(workspace, scope)) return undefined;
      const { revision } = workspace;
      return { revision, identity: yield* readIdentity(revision) };
    }).pipe(Effect.orElseSucceed(() => undefined))
    : undefined;

  const reply = yield* queryProjectWorker('project', 'engine', {
    worldPlaces: { ...input, environmentId: scope.environmentId, ...(bound && { checkpointEvidence: true }) },
  }, repository);
  const result = scopedPlaces(input)(yield* decodePlaces(reply));
  if (result.state !== 'change' && result.state !== 'unchanged') return result;

  const candidate = checkpointInput(reply);
  const checkpoint = bound && readVersion && readIdentity && result.path === change?.path &&
    Option.isSome(candidate) && candidate.value.checkpointInput.checkoutDigest === bound.identity.digest
    ? yield* Effect.gen(function* () {
      const found = yield* readVersion({
        revision: bound.revision, checkoutBinding: bound.identity.binding, path: result.path,
        blobOid: candidate.value.checkpointInput.blobOid,
      });
      if (found._tag !== 'match') return null;
      const current = yield* readIdentity(bound.revision);
      return current.binding === bound.identity.binding && current.digest === bound.identity.digest
        ? { observationId: found.observationId, capturedAt: found.capturedAt } : null;
    }).pipe(Effect.orElseSucceed(() => null))
    : null;
  return { ...result, checkpoint };
}, Effect.orElseSucceed(unavailablePlaces)));

const modelChoices = implementFeatureOperation(generationModels, Effect.fn('TraceDecay.modelChoices')(function* () {
  const { generationModels } = yield* FeatureInvocation;
  const choices = yield* readProviderChoices(generationModels);
  if (!choices) return yield* new FeatureDomainReadError({ reason: 'unavailable' });
  return choices;
}));

declare const __TRACEDECAY_SKILLS__: Record<string, string>;
const skillReader = skills.implement({
  version: identity.releaseId,
  skills: typeof __TRACEDECAY_SKILLS__ === 'undefined' ? readSkillMarkdown() : __TRACEDECAY_SKILLS__,
});

export const featurePlugin = {
  ...identity, target: 'node',
  domains: [knowledge, decisionCuration, decisionReview, facts, projectSummaries], contexts: [decisionContext],
  projectStorage: [
    { declaration: collection, schema: Schema.Union([Checkpoint, ThreadSummary]), migrations: [] },
    { declaration: decisions, schema: Decision, migrations: [] },
    decisionFeedbackStorage, decisionReviewReceiptStorage, landStorage, mapStorage, factsStorage, projectSummaryStorage,
  ],
  projectWorkers: [{ declaration: worker, run: synchronize }, { declaration: landWorker, run: announceLand }],
  activate: Effect.succeed([read, projectBramblewickScreen, projectSymbolSearchScreen, impact, orchard, harborReader, listWorktrees, inspectBoat, listProjectRepositories, listProjectMembers, projectMap, landReader, checkoutMap, projectWorldGraph, checkoutWorldGraph, projectDirectory, checkoutDirectory,
    codeQuery, codeSource, codeRepositories, codeLineage, delegationDiscovery, expandDelegation, decisionSearch, threadActivity, peerActivity,
    decisionCurationReader, modelReviewReader, modelChoices, memorySearch,
    threadSearch, threadSummaries, linkedWork, projectSummaryScreen, projectSummarySettings, projectSummarySearch, projectSummaryReader, earlierTurns, skillReader]),
} satisfies ServerFeaturePlugin;
