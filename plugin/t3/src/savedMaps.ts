import type { PluginOperationJson } from '@t3tools/contracts';
import {
  FeatureProjectStorage, FeatureProjectStorageError, FeatureProjectStorageWriter,
  type FeatureProjectStorageCommit, type FeatureProjectStorageJson, type FeatureProjectStoragePage,
} from '@t3tools/plugin-api/feature-project-storage';
import { FeatureProjectWorker } from '@t3tools/plugin-api/feature-project-workers';
import * as Clock from 'effect/Clock';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Queue from 'effect/Queue';
import * as Schedule from 'effect/Schedule';
import * as Schema from 'effect/Schema';
import { partsOf, problemOf } from './core/lastingMap.mjs';
import { catalogueFile, changesFile, forget, mapFile, readJson, tidy, writeJson } from './core/mapFiles.ts';
import { saveOver } from './core/mapRules.ts';
import { WorkerMapReply, workerMapSelection } from './core/survey.ts';

// The lots of every repository in a project, saved with the project. T3 never
// evicts this collection, so a worker update, a new worktree or a lost cache
// moves nothing. The project's own worker is the only writer in this process.
// Another T3 on the same data folder is held off by the collection's revision.
//
// A map is a head and its parts. Parts are named by their content and written
// first. Replacing the head switches to them in one commit, so a crash leaves
// a whole map. `writing:` marks a save that needs several commits. A retry
// finishes cleanup if it already published the head. An abandoned save's parts
// are removed by the next save of that map or at the next start.
type Json = typeof PluginOperationJson.Type;
type Change = FeatureProjectStorageCommit['changes'][number];
type Unkept = NonNullable<typeof workerMapSelection.Type['unkept']>;

export const mapCollection = { localId: 'map', schemaVersion: 1, minimumReaderVersion: 1, migrations: [] } as const;
// A stricter schema would hide a newer record. The reader tells such a map from a damaged one.
export const mapStorage = { declaration: mapCollection, schema: Schema.Json, migrations: [] };

const headKey = (id: string) => 'map:' + id;
const partKey = (id: string, stamp: string) => `part:${id}:${stamp}`;
const markKey = (id: string) => 'writing:' + id;
/** T3 lists 129 checkouts at most. Maps of the ones that left are kept for their return. */
const maxMaps = 512;
/** Below T3's own limits of 64 changes and 256 KiB. */
const commitChanges = 60, commitBytes = 200_000;
const refusalMillis = 30_000;
const retryDelay = Schedule.spaced(100).pipe(Schedule.jittered);

const Stamp = Schema.String.check(Schema.isPattern(/^[\w-]{24}$/));
const Head = Schema.Struct({ stamp: Stamp });
const Changes = Schema.Struct({
  id: Stamp, revision: Schema.Int,
  base: Schema.NullOr(Stamp), head: Schema.Json, puts: Schema.Array(Schema.Tuple([Stamp, Schema.Json])), drops: Schema.Array(Stamp),
  /** How many other checkouts had saved a map of their own, if this one was brought over. */
  others: Schema.optionalKey(Schema.Int),
});
const decodeChanges = Schema.decodeUnknownOption(Changes);
const decodeHead = Schema.decodeUnknownOption(Head);
const decodeReply = Schema.decodeUnknownOption(WorkerMapReply);
const stampIn = (head: unknown) => Option.getOrUndefined(Option.map(decodeHead(head), ({ stamp }) => stamp)) ?? null;

type Catalogue = { readonly revision: number; readonly heads: readonly (readonly [id: string, head: FeatureProjectStorageJson])[] };
type Save = { readonly stamp: string; readonly reply: Deferred.Deferred<'saved' | 'again' | Unkept, FeatureProjectStorageError> };
type Desk = {
  readonly directory: string;
  readonly inbox: Queue.Queue<Save>;
  catalogue?: Catalogue;
  /** The revision whose catalogue lies in the cache folder. */
  laidOut?: number;
  /** Storage that just refused a map is not asked again for every page. */
  refusal?: { readonly reason: Unkept; readonly until: number };
};
const desks = new Map<string, Desk>();
const deskKey = ({ environmentId, projectId }: { environmentId: string; projectId: string }) => JSON.stringify([environmentId, projectId]);
const failed = (reason: FeatureProjectStorageError['reason']) => new FeatureProjectStorageError({ reason });
const files = <A>(work: () => Promise<A>) => Effect.tryPromise({ try: work, catch: () => failed('unavailable') });

const listAll = Effect.fn('TraceDecay.listMapRecords')(function* (prefix: string) {
  const storage = yield* FeatureProjectStorage;
  const records: FeatureProjectStoragePage['records'][number][] = [];
  let cursor: FeatureProjectStoragePage['nextCursor'];
  while (true) {
    const page: FeatureProjectStoragePage = yield* storage.list(mapCollection.localId, { prefix, limit: 64, ...(cursor && { cursor }) });
    records.push(...page.records);
    if (page.complete) return { revision: page.revision, records };
    cursor = page.nextCursor;
  }
});
/** Pages never mix revisions. Another writer's commit starts the listing over. */
const patiently = <A, R>(work: Effect.Effect<A, FeatureProjectStorageError, R>) =>
  work.pipe(Effect.retry({ while: error => error.reason === 'conflict', times: 8 }));

const readCatalogue = Effect.fn('TraceDecay.readMapCatalogue')(function* (desk: Desk) {
  const storage = yield* FeatureProjectStorage;
  const { revision } = yield* storage.read(mapCollection.localId, headKey('revision'));
  if (desk.catalogue?.revision !== revision) {
    const listed = yield* patiently(listAll('map:'));
    desk.catalogue = { revision: listed.revision, heads: listed.records.map(({ key, value }) => [key.slice(4), value] as const) };
  }
  return desk.catalogue;
});

/** Remove the parts that no head names and the mark of the save that left them. Returns the new revision. */
const clearRemains = Effect.fn('TraceDecay.clearMapRemains')(function* (id: string, head: unknown, revision: number, generation: string) {
  const writer = yield* FeatureProjectStorageWriter;
  const needed = new Set(head === undefined || problemOf(head) ? [] : partsOf(head).map(part => partKey(id, part)));
  const parts = yield* listAll(partKey(id, ''));
  if (parts.revision !== revision) return yield* failed('conflict');
  // A newer release may name its parts in fields this one cannot read.
  const own = head === undefined || !problemOf(head);
  const keys = [...(own ? parts.records.map(({ key }) => key).filter(key => !needed.has(key)) : []), markKey(id)];
  let current = revision;
  for (let at = 0; at < keys.length; at += commitChanges) {
    const [first, ...others] = keys.slice(at, at + commitChanges).map(key => ({ type: 'delete', key } as const));
    ({ revision: current } = yield* writer.commit(mapCollection.localId, {
      mutationId: `${generation}.map.${current}`, expectedRevision: current, changes: [first!, ...others] }));
  }
  return current;
});

/** Save one longer map. Nothing is replaced unless storage still holds the map it grew from. */
const commitMap = Effect.fn('TraceDecay.commitMap')(function* (desk: Desk, stamp: string, generation: string) {
  const storage = yield* FeatureProjectStorage;
  const writer = yield* FeatureProjectStorageWriter;
  const change = Option.getOrUndefined(decodeChanges(yield* files(() => readJson(desk.directory, changesFile(stamp)))));
  if (!change || stampIn(change.head) !== stamp) return 'again' as const;
  const { id, base, head, puts, drops, others } = change;
  const { revision, heads } = yield* readCatalogue(desk);
  const held = heads.find(([other]) => other === id)?.[1];
  const decision = held === undefined ? saveOver(undefined, false, base === null && change.revision === revision)
    : saveOver(problemOf(held), stampIn(held) === stamp, stampIn(held) === base);
  if (decision !== 'write' && decision !== 'saved') return decision;
  if (held === undefined && heads.length >= maxMaps) return 'limit' as const;

  const marked = yield* storage.read(mapCollection.localId, markKey(id));
  if (marked.revision !== revision) return yield* failed('conflict');
  // A retry of a published head can clean up its own mark. A later save may be staging new parts.
  let current = marked.record && (decision === 'write' || stampIn(marked.record.value) === stamp)
    ? yield* clearRemains(id, held, revision, generation) : revision;
  if (decision === 'saved') {
    desk.catalogue = { revision: current, heads };
    return decision;
  }

  const parts: Change[] = puts.map(([part, value]) => ({ type: 'put', key: partKey(id, part), value }));
  const last: Change[] = [{ type: 'put', key: headKey(id), value: head },
    ...drops.map(part => ({ type: 'delete', key: partKey(id, part) } as const))];
  const size = (changes: readonly Change[]) => new TextEncoder().encode(JSON.stringify(changes)).length;
  const whole = parts.length + last.length <= commitChanges && size([...parts, ...last]) <= commitBytes;
  const batches: Change[][] = [];
  if (whole) batches.push([...parts, ...last]);
  else {
    const mark = { type: 'put', key: markKey(id), value: { stamp } } as const;
    let batch: Change[] = [mark], bytes = 0;
    for (const part of [...parts, ...last]) {
      const more = size([part]);
      // The head opens a batch of its own, once every part it names is saved.
      if (batch.length >= commitChanges || bytes + more > commitBytes || part.type === 'put' && part.key === headKey(id)) {
        batches.push(batch);
        [batch, bytes] = [[], 0];
      }
      batch.push(part);
      bytes += more;
    }
    if (batch.length >= commitChanges) batches.push(batch.splice(0));
    batches.push([...batch, { type: 'delete', key: markKey(id) }]);
  }
  for (const changes of batches) {
    const [first, ...others] = changes;
    if (!first) continue;
    ({ revision: current } = yield* writer.commit(mapCollection.localId, {
      mutationId: `${generation}.map.${current}`, expectedRevision: current, changes: [first, ...others] }));
  }
  desk.catalogue = { revision: current, heads: [...heads.filter(([other]) => other !== id), [id, head]] };
  if (others !== undefined) yield* Effect.logInfo('Kept the map of the first listed checkout for the whole repository', { map: id, otherMaps: others });
  return 'saved' as const;
});

/** Remove what an interrupted save left behind. A finished map names every part it needs. */
const sweep = Effect.gen(function* () {
  const { generation } = yield* FeatureProjectWorker;
  const marks = yield* listAll('writing:');
  if (!marks.records.length) return;
  const heads = yield* listAll('map:');
  let { revision } = heads;
  for (const mark of marks.records) {
    const id = mark.key.slice(8);
    revision = yield* clearRemains(id, heads.records.find(({ key }) => key === headKey(id))?.value, revision, generation);
  }
});

const refusalOf = ({ reason }: FeatureProjectStorageError): Unkept | undefined =>
  reason === 'storage' ? 'storage' : reason === 'incompatible' || reason === 'migration-history' ? 'newer'
    : reason === 'invalid-record' || reason === 'invalid-input' ? 'limit' : undefined;

/** Run by the project's worker for as long as it lives. */
export const keepMaps = Effect.gen(function* () {
  const { project, generation, cache } = yield* FeatureProjectWorker;
  const key = deskKey(project);
  yield* sweep.pipe(Effect.ignore);
  yield* files(() => tidy(cache.directory)).pipe(Effect.ignore);
  const desk: Desk = { directory: cache.directory, inbox: yield* Queue.unbounded<Save>() };
  yield* Effect.acquireRelease(Effect.sync(() => { desks.set(key, desk); }),
    () => Effect.sync(() => { if (desks.get(key) === desk) desks.delete(key); }));
  while (true) {
    const { stamp, reply } = yield* Queue.take(desk.inbox);
    const saved = commitMap(desk, stamp, generation).pipe(
      // Start over from what storage holds now. A write that meets another process waits for it briefly.
      Effect.tapError(() => Effect.sync(() => { delete desk.catalogue; })),
      Effect.retry({ while: ({ reason }) => reason === 'conflict' || reason === 'storage', times: 4, schedule: retryDelay }),
      Effect.catch(error => {
        const reason = error.reason === 'conflict' ? 'again' as const : refusalOf(error);
        return reason ? Effect.succeed(reason) : Effect.fail(error);
      }),
      Effect.ensuring(Effect.promise(() => forget(desk.directory, changesFile(stamp)).catch(() => {}))),
    );
    yield* Deferred.done(reply, yield* Effect.exit(saved));
  }
});

const findDesk = Effect.fn('TraceDecay.findMapDesk')(function* (scope: { environmentId: string; projectId: string }) {
  // The worker starts with the project. A read can arrive a moment earlier.
  for (let wait = 0; wait < 50; wait++) {
    const desk = desks.get(deskKey(scope));
    if (desk) return desk;
    yield* Effect.sleep('100 millis');
  }
  return yield* failed('unavailable');
});

/** The saved map that names a Git folder as its own. */
export const savedMapOf = Effect.fn('TraceDecay.savedMapOf')(function* (scope: { environmentId: string; projectId: string }, folder: string) {
  const { heads } = yield* readCatalogue(yield* findDesk(scope));
  return heads.find(([, head]) => (head as { checkout?: { id?: unknown } } | null)?.checkout?.id === folder)?.[0];
});

/**
 * Ask the project's reader for a page whose doors stand on the saved map of
 * its repository. `member` says that the read names the project's own folder or
 * a repository listed in the project. Leave it out for a repository that a
 * thread selects: the reader then finds the map by the Git folder it belongs to.
 */
export const readPlaced = Effect.fn('TraceDecay.readPlaced')(function* <E, R>(
  scope: { environmentId: string; projectId: string }, member: 'project' | 'repository' | undefined, survey: { readonly [key: string]: Json },
  query: (input: Json) => Effect.Effect<Json, E, R>,
  /** The project's other repositories, which can stand outside its folder. */
  others: Effect.Effect<readonly ((input: Json) => Effect.Effect<Json, unknown, R>)[], unknown, R>,
) {
  let unkept: Unkept | undefined, laid: string | undefined, sought: { [id: string]: 'here' | 'gone' | 'unsure' } | undefined;
  for (let attempt = 0; attempt < 12; attempt++) {
    const desk = yield* findDesk(scope);
    const catalogue = yield* readCatalogue(desk);
    const { revision, heads } = catalogue;
    if (desk.laidOut !== revision) {
      const old = desk.laidOut;
      yield* files(() => writeJson(desk.directory, catalogueFile(revision), heads));
      desk.laidOut = revision;
      if (old !== undefined) yield* files(() => forget(desk.directory, catalogueFile(old)));
    }
    if (desk.refusal && desk.refusal.until > (yield* Clock.currentTimeMillis)) unkept ??= desk.refusal.reason;
    const answer = yield* query({ survey, map: { revision, ...(member !== undefined && { member }), ...(unkept && { unkept }), ...(sought && { sought }) } });
    // The reader has taken the parts in by now. A restarted one asks for them again.
    if (laid) yield* files(() => forget(desk.directory, laid!));
    laid = undefined;
    const reply = Option.getOrUndefined(decodeReply(answer));
    if (!reply) return answer;
    if (reply.refused) return yield* failed('incompatible');
    if (reply.need === 'original' && reply.original !== undefined) {
      const seek = reply.original;
      // One that does not answer may be the original.
      const asked = yield* others.pipe(Effect.mapError(() => failed('unavailable')));
      const stands = yield* Effect.forEach(asked, ask => ask({ survey, map: { revision, seek } }).pipe(
        Effect.map(answer => Option.getOrUndefined(decodeReply(answer))?.stands), Effect.orElseSucceed(() => undefined)), { concurrency: 4 });
      sought = { ...sought, [seek]: stands.includes(true) ? 'here' : stands.includes(undefined) ? 'unsure' : 'gone' };
    } else if (reply.need === 'maps') delete desk.laidOut;
    else if (reply.need === 'parts' && reply.id !== undefined) {
      const { id } = reply, stamp = stampIn(heads.find(([other]) => other === id)?.[1]);
      const parts = yield* patiently(listAll(partKey(id, '')));
      if (stamp === null || parts.revision !== revision) continue;
      laid = mapFile(stamp);
      yield* files(() => writeJson(desk.directory, mapFile(stamp),
        parts.records.map(({ key, value }) => [key.slice(partKey(id, '').length), value])));
    } else if (reply.need === 'save' && reply.stamp !== undefined) {
      const saved = yield* Deferred.make<'saved' | 'again' | Unkept, FeatureProjectStorageError>();
      yield* Queue.offer(desk.inbox, { stamp: reply.stamp, reply: saved });
      const outcome = yield* Deferred.await(saved).pipe(Effect.timeoutOrElse({ duration: '15 seconds', orElse: () => Effect.fail(failed('unavailable')) }));
      if (outcome === 'saved') delete desk.refusal;
      else if (outcome !== 'again') {
        unkept = outcome;
        desk.refusal = { reason: outcome, until: (yield* Clock.currentTimeMillis) + refusalMillis };
      }
    }
  }
  return yield* failed('unavailable');
});
