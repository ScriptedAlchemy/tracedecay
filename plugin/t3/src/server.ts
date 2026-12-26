import { isQueryFailure, queryFailure } from './core/queryFailure.ts';
import { summaryReader } from './summaryRead.ts';
import { memoryPlanner } from './memoryPlan.ts';
import { memorySearcher } from './memorySearch.ts';
import { summaryPlanner } from './summaryPlan.ts';
import type { PluginOperationJson, ThreadId } from '@t3tools/contracts';
import { FeatureEvidence, FeatureEvidenceError, FeatureProjectEvidence } from '@t3tools/plugin-api/feature-evidence';
import {
  FeatureProjectStorage, FeatureProjectStorageWriter, FeatureProjectStorageError, FeatureProjectStorageRecord,
  type FeatureProjectStorageCommit, type FeatureProjectStoragePage,
} from '@t3tools/plugin-api/feature-project-storage';
import {
  FeatureProjectWorker, FeatureProjectWorkerError,
} from '@t3tools/plugin-api/feature-project-workers';
import {
  FeatureInvocation, implementFeatureOperation, type ServerFeaturePlugin,
} from '@t3tools/plugin-api/feature-server';
import { FeatureServiceError, FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Result from 'effect/Result';
import * as Schedule from 'effect/Schedule';
import * as Schema from 'effect/Schema';
import * as Semaphore from 'effect/Semaphore';
import type { FileObservation, ToolObservation } from '../../../dashboard/src/workspaces/agents/squad/model.ts';

import { codeQuery, codeRepositories } from './codeQuery.ts';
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
import { ProviderChoice } from './generationModel.ts';
import type { HostReads, SelectedQuery } from './hostReads.ts';
import { Decision, decisions } from './impact.ts';
import { issueWork, openPullRequestWork } from './threadWork.ts';
import { impact, inspectBoat, knowledge } from './impactHost.ts';
import { fileOrder, linkedWorkGap, toolOrder, unreadGap, withoutAttribution } from './projection.ts';
import { collection, landWorker, worker } from './release.ts';
import { earlierTurns, projectSummaryReader, projectSummarySearch, projectSummarySettings } from './lcm/projectRead.ts';
import { projectSummaries, projectSummaryStorage } from './lcm/projectSummaries.ts';
import { peerActivity, threadActivity } from './peerActivity.ts';
import { listMembers } from './projectMembers.ts';
import { MappedPage, MemberIdentity, type surveyInput } from './core/survey.ts';
import { Checkpoint, ThreadSummary, rowFormat, generationModels, identity, maxRosterPages, openIssues, openPullRequests, readSquad, projectRepositories, projectWorktrees, projectMembers, projectLand, projectSurvey, threadSurvey, Survey, projectGraph, threadGraph, RepositoryGraph, projectPlaces, threadPlaces, Places } from './schema.ts';
import { maxMembershipReads, pagePacker, referencesOf, rosterLedger } from './rosterLedger.ts';
import { askRoster, demandFor, nowMs, projectKey, settleWants, untilAsked } from './rosterDemand.ts';
import {
  askedSince, currentOutsideWindow, isUnattended, lookAgain, partialPosition, resumedWindow, savedStart,
  threadCurrent, type Scan,
} from './core/scanRules.ts';
import { activeWorkspace } from './workspaceScope.ts';

const PREFIX = 'thread/';
const CHECKPOINT_KEY = 'checkpoint';
type Change = FeatureProjectStorageCommit['changes'][number];
const decodeCheckpoint = Schema.decodeUnknownEffect(Checkpoint);
const decodeThread = Schema.decodeUnknownEffect(ThreadSummary);
const encodeThread = Schema.encodeSync(ThreadSummary);
const byteLength = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
const threadDisplayBudget = 48000;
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
  readonly ledger: ReturnType<typeof rosterLedger>;
  readonly loading: Semaphore.Semaphore;
  readonly calling: Semaphore.Semaphore;
  roll?: RollCall;
};
const workers = new Map<string, Progress>();

// Older hosts ignore the checkout hint and still return the same thread IDs.
function rosterPage(afterThreadId?: ThreadId) {
  return { limit: 64, checkouts: false, ...(afterThreadId && { afterThreadId }) };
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
      actors[0]?.id, ...requests.map(request => request.implicated?.actorId),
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
  let revision = initial.revision;
  progress.ledger.expect(revision);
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
    const changes: FeatureProjectStorageCommit['changes'] = reset ? [{ type: 'clear' }, checkpoint, ...updates] : [checkpoint, ...updates];
    const committed = yield* writer.commit(collection.localId, {
      mutationId: `${context.generation}.${revision}`, expectedRevision: revision, changes,
    });
    progress.ledger.record(revision, committed.revision, changes);
    revision = committed.revision;
    readable = true;
  });
  const savedThreads = Effect.fn('TraceDecay.savedThreads')(function* () {
    const rows: { id: ThreadId; interrupted: boolean; sequence: number }[] = [];
    let after: FeatureProjectStoragePage['nextCursor'];
    do {
      const page: FeatureProjectStoragePage = yield* storage.list(collection.localId, {
        prefix: PREFIX, limit: 64, ...(after && { cursor: after }),
      });
      for (const { key, value } of page.records) rows.push({ id: key.slice(PREFIX.length) as ThreadId,
        interrupted: JSON.stringify(value).includes(interruptedScanGap),
        // The last part of a thread's revision is the event that changed it last.
        sequence: Number(/\d+$/.exec(String((value as { revision?: unknown }).revision))?.[0] ?? 0) });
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
    if (rebuild) {
      histories.clear();
      scans.clear();
      members.clear();
      if (resumed === undefined) {
        unread.clear();
        rescans.clear();
      }
      const savedRows = readable ? yield* savedThreads() : [];
      if (resumed === undefined) for (const { id } of savedRows) members.set(id, 'removed');
      // A thread that departed after the first attempt began has a change event behind its cursor.
      let batch = yield* context.worktrees(rosterPage(resumed as ThreadId | undefined));
      while (true) {
        for (const row of batch.items) if (!row.archived) present.push(row.threadId);
        if (batch.complete) break;
        batch = yield* context.worktrees(rosterPage(batch.nextThreadId));
      }
      for (const id of present) members.delete(id);
      // Threads without a row are new. Among the others, the one that changed last is the likeliest to run.
      const sequences = new Map(savedRows.map(({ id, sequence }) => [id, sequence]));
      const changedAt = (id: ThreadId) => sequences.get(id) ?? Infinity;
      candidates = present.toSorted((a, b) => changedAt(a) === changedAt(b) ? 0 : changedAt(b) - changedAt(a));
    }
    const departed = rebuild ? [...members.keys()] : [];
    for (const id of present) members.set(id, 'present');
    const changed = members.size > 0;
    const started = yield* nowMs;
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
        if (readAt.has(id) || !(yield* isRunning(id))) continue;
        urgent = true;
      } else {
        const next = queue.next();
        if (next.done) break;
        [id, membership] = next.value;
        if (readAt.has(id)) continue;
      }
      const key = PREFIX + id;
      let change: Change = { type: 'delete', key };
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
          unread.delete(id);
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
          // The marker commits with the cursor, so a restart reads this
          // thread again even though its change event is behind the cursor.
          yield* readLater(unread, id);
          // Its next successful read scans again.
          rescans.delete(id);
          readAt.set(id, at);
          if (failing) continue;
          change = { type: 'put', key, value: yield* unreadThread(id, !clearing) };
        }
      }
      if (change.type === 'delete') {
        unread.delete(id);
        rescans.delete(id);
      }
      const size = byteLength(change);
      if (changes.length >= (reset ? 62 : 63) || bytes + size > 230000) yield* save(checkpointChange(null, position()));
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
  const progress: Progress = { state: 'updating', delay: 100, cache: cache.revision, worktrees,
    ledger: rosterLedger(PREFIX, byteLength), loading: Semaphore.makeUnsafe(1), calling: Semaphore.makeUnsafe(1) };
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

// A saved row can outlive its thread's place in the project until the worker commits, so a reader asks T3. T3 can start a
// Git process for every worktree on a page, so one pass shares its answers and each request adds only a little.
const maxConfirmMs = 100;
/** The threads that T3 listed, in its order, since the pass that asked began. */
type RollCall = { readonly revision: number; readonly present: Set<string>; after: ThreadId | undefined; complete: boolean };

/** Whether T3 lists each thread up to `last`, or nothing yet when finding out takes longer than one request should. */
const confirmThreads = Effect.fn('TraceDecay.confirmThreads')(function* (progress: Progress, last: string, until: number) {
  const { ledger, calling, worktrees } = progress;
  while (true) {
    const roll = progress.roll;
    if (!roll) return;
    if (roll.complete || (roll.after !== undefined && roll.after >= last)) {
      const { present, revision } = roll;
      // The worker read a row that it saved later, so its thread was listed then.
      return (id: string) => present.has(id) || ledger.changedAt(id) > revision;
    }
    if ((yield* nowMs) >= until) return;
    yield* calling.withPermits(1)(Effect.gen(function* () {
      // Another reader took this step, or began again.
      const { after } = roll;
      if (progress.roll !== roll || roll.complete || (after !== undefined && after >= last)) return;
      const page = yield* worktrees(rosterPage(after)).pipe(
        Effect.mapError(() => new FeatureProjectStorageError({ reason: 'unavailable' })));
      for (const { threadId, archived } of page.items) if (!archived) roll.present.add(threadId);
      roll.after = page.nextThreadId;
      roll.complete = page.complete || page.nextThreadId === undefined;
    }));
  }
});

/** Bring the ledger to this revision. The worker records each commit, so only its first reader scans the rows. */
const loadLedger = Effect.fn('TraceDecay.loadLedger')(function* ({ ledger, loading }: Progress, revision: number) {
  if (ledger.isAt(revision)) return;
  const storage = yield* FeatureProjectStorage;
  const conflict = new FeatureProjectStorageError({ reason: 'conflict' });
  yield* loading.withPermits(1)(Effect.gen(function* () {
    if (ledger.isAt(revision)) return;
    // The worker has committed and is about to record it, or this read is behind.
    if (ledger.loaded()) return yield* conflict;
    const records: FeatureProjectStoragePage['records'][number][] = [];
    let cursor: FeatureProjectStoragePage['nextCursor'];
    do {
      const page: FeatureProjectStoragePage = yield* storage.list(collection.localId, {
        prefix: PREFIX, limit: 64, ...(cursor && { cursor }),
      });
      if (page.revision !== revision) return yield* conflict;
      records.push(...page.records);
      cursor = page.complete ? undefined : page.nextCursor;
    } while (cursor);
    if (!ledger.load(revision, records)) return yield* conflict;
  }));
});

const read = implementFeatureOperation(readSquad, Effect.fn('TraceDecay.squad')(function* (input) {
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
  if (current && input.knownRevision === revision && !input.cursor)
    return { revision, state: 'unchanged' as const, threads: [], next: null };
  const { ledger } = progress;
  yield* loadLedger(progress, revision);
  const log = ledger.log();
  const moved = () => workers.get(key) !== progress || !ledger.isAt(revision) || (current && progress.state !== 'ready');
  const conflict = () => new FeatureProjectStorageError({ reason: 'conflict' });
  const idOf = (key: string) => key.slice(PREFIX.length);
  const cursorAt = (afterKey: string) => ({ pluginId: identity.pluginId, collectionId: collection.localId,
    environmentId: scope.environmentId, projectId: scope.projectId, revision, afterKey, prefix: PREFIX });
  const pages = input.pages ?? maxRosterPages;
  // Each pass asks T3 again. Its later requests go on with what the first ones learned.
  if (!current && (!progress.roll || !input.continues))
    progress.roll = { revision, present: new Set(), after: undefined, complete: false };
  const until = (yield* nowMs) + maxConfirmMs;
  type Confirmed = Effect.Success<ReturnType<typeof confirmThreads>>;
  const confirm = (ids: readonly string[]) => confirmThreads(progress, ids.reduce((a, b) => a > b ? a : b, ''), until);
  // A thread can return without another commit. Its reader has to hear of it then.
  const withhold = (ids: readonly string[], confirmed: Confirmed) => {
    if (confirmed) ledger.withhold(ids.filter(id => !confirmed(id)), revision);
  };
  const unconfirmed = { revision, state, log, unconfirmed: true as const, threads: [], next: null };
  let everyone: Confirmed;
  let restarted = input.log !== undefined && input.log !== log;
  let owed: ReturnType<typeof ledger.changes>;
  let last: string | undefined;
  if (input.since && !restarted) {
    if (!current) {
      everyone = yield* confirm(ledger.threads());
      if (!everyone) return unconfirmed;
      withhold(ledger.threads(), everyone);
    }
    last = ledger.lastShown(pages, everyone);
    owed = ledger.changes({ since: input.since.revision, held: input.since.last, last, confirmed: everyone,
      after: input.cursor && idOf(input.cursor.afterKey) });
    restarted = !owed;
  }
  const cursor = restarted ? undefined : input.cursor;
  // Later pages of the same pass follow the removals.
  const removed = cursor ? [] : owed?.removed ?? [];
  let records: FeatureProjectStoragePage['records'];
  let next: typeof readSquad.output.Type['next'] = null;
  if (owed) {
    const ids = owed.changed.slice(0, 32);
    const rows = yield* Effect.forEach(ids, id => storage.read(collection.localId, PREFIX + id));
    if (rows.some(row => row.revision !== revision)) return yield* conflict();
    records = rows.flatMap(({ record }) => record ?? []);
    if (records.length !== ids.length) return yield* invalid();
    if (owed.changed.length > ids.length) next = cursorAt(PREFIX + ids.at(-1)!);
  } else {
    // The ledger tells a reader of this log what the commits since its first page changed.
    const page = yield* storage.list(collection.localId, {
      prefix: PREFIX, limit: 32, ...(cursor && { cursor: input.log === undefined ? cursor : { ...cursor, revision } }),
    });
    if (revision !== page.revision) return yield* conflict();
    records = page.records;
    next = page.nextCursor ?? null;
  }
  if (moved()) return yield* conflict();
  const listed = records.map(({ key }) => idOf(key));
  const confirmed = current ? undefined : everyone ?? (yield* confirm(listed));
  if (!current && !confirmed) return unconfirmed;
  const threads: ThreadSummary[] = [];
  const packer = pagePacker(removed.length ? owed?.bytes : 0);
  for (const entry of records) {
    if (confirmed && !confirmed(idOf(entry.key))) continue;
    const thread = yield* decodeThread(entry.value).pipe(Effect.mapError(invalid));
    if (entry.key !== PREFIX + thread.threadId) return yield* invalid();
    if (!packer.add({ bytes: byteLength(entry.value), references: referencesOf(thread) })) {
      if (!threads.length && !removed.length) return yield* invalid();
      next = cursorAt(PREFIX + (threads.at(-1)?.threadId ?? ''));
      break;
    }
    threads.push(thread);
  }
  if (!owed) {
    const reaches = (id: string | undefined) => id !== undefined && (!next || idOf(next.afterKey) >= id);
    // Threads that T3 no longer lists take no space, so the roster can only reach further than this.
    last = ledger.lastShown(pages);
    if (reaches(last) && !current) {
      everyone = yield* confirm(ledger.threads());
      if (!everyone) return unconfirmed;
      withhold(ledger.threads(), everyone);
      last = ledger.lastShown(pages, everyone);
    }
    if (reaches(last)) next = null;
  }
  const truncated = !next && last !== undefined;
  const actorCount = current && truncated ? yield* countProjectActors(revision) : undefined;
  const members = new Set(threads.map(thread => thread.threadId));
  const absent = new Set<string>();
  const related: string[] = [];
  let remaining = maxMembershipReads;
  for (const id of packer.references()) {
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
  const verified = current ? undefined : everyone ?? (yield* confirm(related));
  if (!current && !verified) return unconfirmed;
  for (const id of related) if (!verified || verified(id)) members.add(id);
  if (moved()) return yield* conflict();
  withhold(listed, confirmed);
  withhold(related, verified);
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
    const requests = thread.requests.map(row => row.implicated && !actorIds.has(row.implicated.actorId)
      ? { ...row, implicated: null } : row);
    const deliveries = thread.deliveries?.filter(row => row.recipientThreadId === thread.threadId &&
      row.senderThreadId !== thread.threadId && members.has(row.senderThreadId));
    if (deliveries?.length !== thread.deliveries?.length)
      gaps.push('Message receipts outside the project were omitted.');
    return { ...thread, actors, operations, requests, gaps, ...(deliveries && { deliveries }) };
  });
  return {
    revision, state, log, next,
    threads: truncated ? visible.filter(({ threadId }) => threadId <= last!) : visible,
    ...(restarted && { restarted }), ...(removed.length > 0 && { removed }), ...(truncated && { last: last! }),
    ...(checkpoint?.lastReplayGap && { lastReplayGap: checkpoint.lastReplayGap }),
    ...(actorCount !== undefined && { actorCount }),
  };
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
// The pinned SDK predates these members, and a host without them leaves them out.
type ProjectInvocation = typeof FeatureServiceInvocation.Service & HostReads & {
  readonly readProjectRepositories?: Effect.Effect<typeof projectRepositories.output.Type.repositories, FeatureServiceError>;
  readonly queryProjectRepository?: SelectedQuery;
};

function projectSelection({ scope, readProjectRepositories, queryProjectRepository }: ProjectInvocation) {
  if (scope.type === 'project' && Effect.isEffect(readProjectRepositories) && typeof queryProjectRepository === 'function')
    return { readProjectRepositories, queryProjectRepository };
}

const readRepositories = (selection: NonNullable<ReturnType<typeof projectSelection>>) =>
  selection.readProjectRepositories.pipe(Effect.map(rows => rows.map(({ id, name }) => ({
    id, name: /[/\\]/.test(name) ? 'Repository' : name.slice(0, 96).replace(/[\u0000-\u001f\ud800-\udfff]/gu, ' '),
  }))));
const listProjectRepositories = implementFeatureOperation(projectRepositories, Effect.fn('TraceDecay.projectRepositories')(function* () {
  const selection = projectSelection(yield* FeatureServiceInvocation);
  if (!selection) return yield* unavailableMap();
  return { repositories: yield* readRepositories(selection).pipe(Effect.mapError(unavailableMap)) };
}));

type MemberSelection = { readonly repository?: string; readonly submodule?: readonly string[]; readonly worktree?: string };
const listProjectMembers = implementFeatureOperation(projectMembers, Effect.fn('TraceDecay.projectMembers')(function* () {
  const invocation = yield* FeatureServiceInvocation;
  const { scope } = invocation;
  if (scope.type !== 'project') return yield* unavailableMap();
  // A host that cannot select a repository still reads the project's own submodules.
  const selection = projectSelection(invocation);
  const repositories = selection ? yield* readRepositories(selection).pipe(Effect.mapError(unavailableMap)) : [];
  return yield* listMembers(scope, repositories, (selected, input) => queryProjectEngine(invocation, selected, input));
}));

const listWorktrees = implementFeatureOperation(projectWorktrees, Effect.fn('TraceDecay.projectWorktrees')(function* () {
  const { readProjectWorktrees, queryProjectWorktree }: ProjectInvocation = yield* FeatureServiceInvocation;
  if (!readProjectWorktrees || !queryProjectWorktree) return { state: 'unsupported' as const };
  const { worktrees, truncated, partial } = yield* readProjectWorktrees.pipe(Effect.mapError(unavailableMap));
  return { state: 'listed' as const, incomplete: truncated || partial,
    worktrees: worktrees.map(({ id, name, branch }) => ({ id, name, branch })) };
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
const placedProject = (invocation: ProjectInvocation, selected: MemberSelection, survey: typeof surveyInput.Type) =>
  readPlaced(invocation.scope as ProjectScope, selected.repository === undefined && !selected.submodule && !selected.worktree ? 'project' : 'repository',
    { ...survey, environmentId: invocation.scope.environmentId }, input => queryProjectEngine(invocation, selected, input as { readonly [key: string]: typeof PluginOperationJson.Type }),
    (projectSelection(invocation)?.readProjectRepositories ?? Effect.succeed([])).pipe(Effect.map(rows =>
      rows.filter(({ id }) => id !== selected.repository || selected.submodule).map(({ id }) => input =>
        queryProjectEngine(invocation, { repository: id }, input as { readonly [key: string]: typeof PluginOperationJson.Type })))));
const readSurvey = Effect.fn(function* (value: unknown) {
  if (isQueryFailure(value)) return yield* Effect.fail(value);
  return yield* decodeSurvey(value);
});
const mapFailure = (error: unknown) =>
  isQueryFailure(error) || (isStorageError(error) && error.reason === 'incompatible') ? error : unavailableMap();
const projectMap = implementFeatureOperation(projectSurvey, Effect.fn('TraceDecay.projectMap')(function* ({ repository, submodule, worktree, ...input }) {
  const invocation = yield* FeatureServiceInvocation;
  if (invocation.scope.type !== 'project') return yield* unavailableMap();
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
const checkoutMap = implementFeatureOperation(threadSurvey, Effect.fn('TraceDecay.checkoutMap')(function* ({ repository, ...input }) {
  const { queryProjectWorker, scope } = yield* FeatureInvocation;
  if (!queryProjectWorker) return yield* unavailableMap();
  // A thread names a repository by an ID of its own, which says nothing about the member of the project.
  return yield* readPlaced(scope, repository === undefined ? 'project' : undefined, { ...input, environmentId: scope.environmentId },
    input => queryProjectWorker('project', 'engine', input, repository),
    Effect.gen(function* () {
      const evidence = yield* FeatureEvidence;
      const workspace = yield* (evidence.readWorkspaceWithRepositories ?? evidence.readWorkspace);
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
const checkoutDirectory = implementFeatureOperation(threadPlaces, Effect.fn('TraceDecay.checkoutPlaces')(function* ({ repository, ...input }) {
  const { queryProjectWorker, scope } = yield* FeatureInvocation;
  if (!queryProjectWorker) return unavailablePlaces();
  return yield* queryProjectWorker('project', 'engine', { worldPlaces: { ...input, environmentId: scope.environmentId } }, repository)
    .pipe(Effect.flatMap(decodePlaces), Effect.map(scopedPlaces(input)), Effect.orElseSucceed(unavailablePlaces));
}));

const modelChoices = implementFeatureOperation(generationModels, Effect.fn('TraceDecay.modelChoices')(function* () {
  const { generationModels } = yield* FeatureInvocation;
  // One unsupported model ID must not hide other usable choices.
  return generationModels ? (yield* generationModels).filter(Schema.is(ProviderChoice)) : [];
}));

export const featurePlugin = {
  ...identity, target: 'node',
  providedServices: [summaryPlanner, summaryReader, memoryPlanner, memorySearcher],
  domains: [knowledge, decisionCuration, decisionReview, facts, projectSummaries], contexts: [decisionContext],
  projectStorage: [
    { declaration: collection, schema: Schema.Union([Checkpoint, ThreadSummary]), migrations: [] },
    { declaration: decisions, schema: Decision, migrations: [] },
    decisionFeedbackStorage, decisionReviewReceiptStorage, landStorage, mapStorage, factsStorage, projectSummaryStorage,
  ],
  projectWorkers: [{ declaration: worker, run: synchronize }, { declaration: landWorker, run: announceLand }],
  activate: Effect.succeed([read, impact, orchard, harborReader, listWorktrees, inspectBoat, listProjectRepositories, listProjectMembers, projectMap, landReader, checkoutMap, projectWorldGraph, checkoutWorldGraph, projectDirectory, checkoutDirectory,
    codeQuery, codeRepositories, codeLineage, delegationDiscovery, expandDelegation, decisionSearch, threadActivity, peerActivity,
    decisionCurationReader, modelReviewReader, modelChoices, memorySearch,
    projectSummarySettings, projectSummarySearch, projectSummaryReader, earlierTurns]),
} satisfies ServerFeaturePlugin;
