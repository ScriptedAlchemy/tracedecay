// T3 keeps a file index of each checkout and watches it. A hosted worker reads the folders
// of a checkout itself, which misses nothing. When a slow disk does not let it finish in time,
// the names in T3's index still let it answer, as hints that Git confirms.
//
// They are never proof. On macOS the watcher reports no event for `.git/info/exclude`, a
// force-added file or `git rm --cached`, comes late for others, and does not say when it stops.
//
// This needs the `query-v3` reads of our T3 fork. Keep it when either side is brought
// in line with upstream T3. It can go once upstream gives workers a file index of its
// own. The standalone server and CLI have no host, so they keep the listing by Git.
import { createHash } from 'node:crypto';
import { isAbsolute, relative, sep } from 'node:path';
import type {
  FeatureCheckoutBytesFrame, FeatureCheckoutBytesResult, FeatureCheckoutExclusionsPage, FeatureCheckoutFilesPage, FeatureCheckoutFilesQuery,
  FeatureCheckoutGitQuery, FeatureCheckoutGitReply, FeatureCheckoutSearchFrame,
} from '@t3tools/plugin-api/feature-project-workers';
import * as Context from 'effect/Context';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Semaphore from 'effect/Semaphore';
import { physicalPath, physicalPathSync } from './checkoutRoot.ts';
import { HostGit } from './hostGit.ts';
import { retainedCheckouts } from './codeEngines.ts';
import { queryFrameBytes } from './queryFrame.ts';

type ReadyPage = Extract<FeatureCheckoutFilesPage, { readonly state: 'ready' }>;
/** What is used of a page. */
export type IndexPage = Exclude<FeatureCheckoutFilesPage, ReadyPage> | Omit<ReadyPage, 'gaps' | 'observedAt'> & { readonly gaps: readonly string[] };
/** The index of the checkout that T3 authorized for this request, or undefined without a host. */
export type CheckoutHost = {
  readonly root: string;
  readonly read: (query: FeatureCheckoutFilesQuery) => Effect.Effect<IndexPage>;
  readonly readExclusions?: (paths: readonly string[]) => Effect.Effect<FeatureCheckoutExclusionsPage, Error>;
};

export const HostFiles = Context.Reference<CheckoutHost | undefined>('TraceDecay.HostFiles', { defaultValue: () => undefined });

/** A large checkout takes T3 several seconds to index the first time. T3 gives a whole code query 18. */
const patienceMs = 4_000;
const retryMs = 250;
// Leave room in T3's 1,024 reads per query for a second capture.
const pageBudget = 512;
/** The names of each root at a revision. T3 then only sends what changed. */
const kept = new Map<string, HostIndex>();
/** Without a revision nothing watches the checkout, so T3 cannot say what changed. */
type HostIndex = { readonly names: Set<string>; readonly gaps: readonly string[] } & ({ revision: string } | { readonly revision: undefined });
type ReadIndex = (query: FeatureCheckoutFilesQuery) => Effect.Effect<IndexPage, Error>;

const slow = () => Object.assign(new Error("T3's file index was not ready in time"), { code: 'ETIMEDOUT' });

/** Adds what changed since `entry`. False when T3 lost track, so only a new snapshot can tell. */
const catchUp = Effect.fn('TraceDecay.catchUpWithHost')(function* (read: ReadIndex, entry: HostIndex & { revision: string }) {
  for (;;) {
    const page = yield* read({ since: entry.revision });
    if (page.state !== 'ready') return false;
    if (page.kind !== 'changes' || page.revision === undefined || (page.more && page.revision === entry.revision))
      return yield* Effect.fail(slow());
    for (const name of page.files) entry.names.add(name);
    entry.revision = page.revision;
    if (!page.more) return true;
  }
});

const snapshot = Effect.fn('TraceDecay.readHostSnapshot')(function* (read: ReadIndex) {
  const names = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = yield* read(cursor === undefined ? {} : { cursor });
    if (page.state !== 'ready') return undefined;
    if (page.kind !== 'snapshot' || (page.more && (!page.cursor || cursor === page.cursor)))
      return yield* Effect.fail(slow());
    for (const name of page.files) names.add(name);
    if (page.cursor === undefined) return { names, revision: page.revision, gaps: page.gaps } satisfies HostIndex;
    cursor = page.cursor;
  }
});

/**
 * The names that T3 has indexed, relative to `host.root`. They only say what to ask Git about: a name
 * can be gone or ignored, and `gaps` says why some can be missing beyond those T3 always leaves out.
 */
export const hostNames = Effect.fn('TraceDecay.hostNames')(function* (host: CheckoutHost) {
  let remaining = pageBudget;
  const read = Effect.fnUntraced(function* (query: FeatureCheckoutFilesQuery) {
    if (remaining-- <= 0) return yield* Effect.fail(slow());
    const page = yield* host.read(query);
    if (page.state === 'unavailable') return yield* Effect.fail(slow());
    return page;
  });
  let found: HostIndex | undefined = kept.get(host.root);
  kept.delete(host.root);
  for (;;) {
    // T3 takes the revision before enumerating and can reuse that snapshot.
    // Even a first read or an overflow page needs all subsequent journal pages.
    found ??= yield* snapshot(read);
    if (found && (found.revision === undefined || (yield* catchUp(read, found)))) {
      if (found.revision !== undefined && !found.gaps.length) kept.set(host.root, found);
      for (const oldest of kept.keys()) if (kept.size > retainedCheckouts) kept.delete(oldest);
      return found;
    }
    found = undefined;
    yield* Effect.sleep(retryMs);
  }
}, Effect.timeoutOrElse({ duration: patienceMs, orElse: () => Effect.fail(slow()) }));

export class CheckoutExclusionsUnavailable extends Error {
  constructor() {
    super("T3's checkout exclusions are unavailable");
  }
}

const maxCandidates = 128;
const maxCandidateBytes = queryFrameBytes - Buffer.byteLength(
  JSON.stringify({ id: Number.MAX_SAFE_INTEGER, read: { checkoutExclusions: { paths: [] } } }) + '\n',
);
const validCandidate = (path: string) => path.length > 0 && path.length <= 4096 && !/[\\:\0]/.test(path)
  && path.split('/').every(part => part && part !== '.' && part !== '..');

/** Only a complete host decision can authorize these candidates. Paths in the
 * reply map remain relative to the checkout being inspected, including submodules.
 */
export const hostExclusions = Effect.fn('TraceDecay.hostCheckoutExclusions')(function* (host: CheckoutHost | undefined, root: string, paths: readonly string[]) {
  const excluded = new Set<string>();
  if (!paths.length) return excluded;
  if (!host?.readExclusions) return yield* Effect.fail(new CheckoutExclusionsUnavailable());
  const base = yield* Effect.tryPromise({
    try: () => physicalPath(host.root),
    catch: () => new CheckoutExclusionsUnavailable(),
  });
  const relativeRoot = relative(base, root);
  const prefix = relativeRoot.split(sep).join('/');
  if (isAbsolute(relativeRoot) || (prefix && !validCandidate(prefix)))
    return yield* Effect.fail(new CheckoutExclusionsUnavailable());

  // Both loops below stay inside `paths`, so each `!` stands for a listed name.
  for (let start = 0; start < paths.length;) {
    const candidates: string[] = [];
    let bytes = 0;
    for (let index = start; index < paths.length && candidates.length < maxCandidates; index++) {
      const candidate = prefix ? prefix + '/' + paths[index] : paths[index]!;
      if (!validCandidate(candidate)) return yield* Effect.fail(new CheckoutExclusionsUnavailable());
      const size = Buffer.byteLength(JSON.stringify(candidate)) + 1;
      if (bytes + size > maxCandidateBytes) break;
      candidates.push(candidate);
      bytes += size;
    }
    const reply = yield* host.readExclusions(candidates);
    if (reply?.state !== 'ready' || !Array.isArray(reply.decisions) || reply.decisions.length !== candidates.length)
      return yield* Effect.fail(new CheckoutExclusionsUnavailable());
    for (let index = 0; index < candidates.length; index++) {
      const decision = reply.decisions[index];
      if (decision === 'excluded') excluded.add(paths[start + index]!);
      else if (decision !== 'included') return yield* Effect.fail(new CheckoutExclusionsUnavailable());
    }
    start += candidates.length;
  }
  return excluded;
});

/** What T3 said about the names of one question. `stamps` holds the stamp that each tracked file had before T3 searched. */
export type Searched = {
  readonly found: Map<string, Set<string>>; readonly unsearched: Set<string>; failed: boolean;
  stamps?: ReadonlyMap<string, string | null>; since?: number; took?: number;
};
export type SourceQuery = {
  readonly files: readonly { readonly path: string; readonly version?: string }[]; readonly maxBytes: number; readonly validateOnly?: true;
};
/** One file of a checked reply. Its bytes have the digest that T3 gave. */
export type SourceRow = Exclude<FeatureCheckoutBytesResult, { readonly state: 'read' }> |
  Extract<FeatureCheckoutBytesResult, { readonly state: 'read' }> & { readonly bytes: Buffer };
/**
 * The byte reader for one authorized invocation. `left` says how much of T3's limits for one question remains.
 * A host that can search has `search`, and `searched` keeps what it said during this question.
 */
export type SourceHost = {
  readonly root: string;
  readonly read: (query: SourceQuery) => Effect.Effect<readonly SourceRow[], Error>;
  readonly left?: (() => { readonly reads: number; readonly bytes: number }) | undefined;
} & ({ readonly search?: undefined; readonly searched?: undefined } | {
  readonly search: (terms: readonly (readonly string[])[]) =>
    Effect.Effect<{ readonly found: readonly Set<string>[]; readonly unsearched: readonly string[] } | undefined, Error>;
  readonly searched: Searched;
});
export const HostSources = Context.Reference<SourceHost | undefined>('TraceDecay.HostSources', { defaultValue: () => undefined });
export const hostReadRefused = () => Object.assign(new Error('T3 refused the checkout read'), { code: 'EACCES', hostRead: true });
/** T3 serves a submodule's files only by their path below the checkout it bound to this request. */
export const submoduleSources = (host: SourceHost | undefined, base: string, root: string): SourceHost | undefined => {
  if (!host || host.root !== base) return host;
  const prefix = relative(physicalPathSync(base), root).split(sep).join('/');
  if (!prefix || prefix === '..' || prefix.startsWith('../') || isAbsolute(prefix)) return host;
  return { root, left: host.left, read: query => {
    const files = query.files.map(file => ({ ...file, path: prefix + '/' + file.path }));
    return files.some(({ path }) => path.length > 4096) ? Effect.fail(hostReadRefused()) : host.read({ ...query, files });
  } };
};

/** A frame with every field of its union, so that it can be checked before it is known which one it is. */
type Unchecked<Frame, Whole = Frame> = Frame extends unknown
  ? Frame & { readonly [Field in Exclude<Whole extends unknown ? keyof Whole : never, keyof Frame>]?: undefined } : never;
const sized = (size: number | undefined): size is number => size !== undefined && Number.isSafeInteger(size) && size >= 0;

/** What a worker can ask T3 to read. A request has one of these. */
export type HostReads = {
  readonly checkoutFiles?: FeatureCheckoutFilesQuery; readonly checkoutExclusions?: { readonly paths: readonly string[] };
  readonly checkoutBytes?: SourceQuery; readonly checkoutGit?: FeatureCheckoutGitQuery;
  readonly checkoutSearch?: { readonly terms: readonly (readonly string[])[] };
};

/** Keep all host read kinds on the same serialized request channel. */
export function hostReader(write: (frame: { readonly id: number; readonly read: HostReads }) => Effect.Effect<void, Error>) {
  let waiting: { readonly id: number; readonly end: () => void; readonly receive: (read: unknown) => void } | undefined;
  let ended = false;
  return {
    /** Takes a line that T3 sent in answer to a read. One for an earlier request came too late. */
    receive: ({ id, read }: { readonly id: number; readonly read: unknown }) => {
      if (waiting?.id === id) waiting.receive(read);
    },
    /** T3 sends no more pages. */
    end: () => { ended = true; waiting?.end(); },
    /** Lets `use` read evidence for `root` until it returns. T3 refuses a read after the reply. */
    during: <A, E, R>(id: number, root: string, use: Effect.Effect<A, E, R>, checkoutGit?: number, checkoutSearch?: number) => Effect.scoped(Effect.gen(function* () {
      const scope = yield* Effect.scope, turn = Semaphore.makeUnsafe(1);
      let reads = 1024;
      // T3 encodes each frame with the schema of its kind. What an answer rests on is still checked where it is collected.
      type Collect<Frame, Value> = (read: Frame) => Value | undefined;
      const exchange = <Kind extends keyof HostReads, Frame, Value>(kind: Kind, query: NonNullable<HostReads[Kind]>, collect: Collect<Frame, Value>) => turn.withPermits(1)(Effect.suspend(() => {
        if (ended || reads-- <= 0) return Effect.fail(hostReadRefused());
        const reply = Deferred.makeUnsafe<Value, Error>();
        waiting = {
          id,
          end: () => Deferred.doneUnsafe(reply, Effect.fail(hostReadRefused())),
          receive: read => {
            try {
              const value = collect(read as Frame);
              if (value !== undefined) Deferred.doneUnsafe(reply, Effect.succeed(value));
            } catch (error) {
              // Only Errors are thrown while a frame is collected.
              Deferred.doneUnsafe(reply, Effect.fail(error as Error));
            }
          },
        };
        return write({ id, read: { [kind]: query } }).pipe(Effect.andThen(Deferred.await(reply)),
          Effect.ensuring(Effect.sync(() => { waiting = undefined; })));
      }));
      // Let an abandoned read drain before another kind sends a request.
      const read = <Kind extends keyof HostReads, Frame, Value>(kind: Kind, query: NonNullable<HostReads[Kind]>, collect: Collect<Frame, Value>) => Effect.flatMap(Effect.forkIn(exchange(kind, query, collect), scope), Fiber.join);
      const index = (query: FeatureCheckoutFilesQuery) => read('checkoutFiles', query, (page: FeatureCheckoutFilesPage) => page).pipe(
        Effect.orElseSucceed(() => ({ state: 'unavailable' as const })));
      const exclusions = (paths: readonly string[]) => read('checkoutExclusions', { paths }, (page: FeatureCheckoutExclusionsPage) => page).pipe(
        Effect.orElseSucceed(() => ({ state: 'unavailable' as const })));
      let byteBudget = 64 * 1024 * 1024;
      const bytes = (query: SourceQuery) => {
        query = { ...query, maxBytes: Math.min(query.maxBytes, byteBudget) };
        const chunks: Buffer[] = [];
        let size = 0;
        return read('checkoutBytes', query, (read: { readonly checkoutBytes?: Unchecked<FeatureCheckoutBytesFrame> }) => {
          const frame = read.checkoutBytes;
          if (!frame || frame.state === 'denied') throw hostReadRefused();
          if (typeof frame.data === 'string') {
            const chunk = Buffer.from(frame.data, 'base64');
            if (chunk.toString('base64') !== frame.data || !chunk.length || (size += chunk.length) > query.maxBytes)
              throw hostReadRefused();
            chunks.push(chunk);
            return undefined;
          }
          if (frame.state !== 'ready' || frame.results?.length !== query.files.length) throw hostReadRefused();
          const bytes = Buffer.concat(chunks, size);
          let offset = 0;
          const results = frame.results.map((result: Unchecked<FeatureCheckoutBytesResult>, at): SourceRow => {
            const { state, size, version, sha256, reason } = result;
            if (state === 'unchanged' && sized(size) && size <= 1024 * 1024 && version && version === query.files[at]?.version)
              return result;
            if (state === 'oversized' && sized(size) && (reason === 'file' || reason === 'budget')) return result;
            if (state === 'missing' || state === 'denied' || state === 'changed' || state === 'unavailable') return result;
            if (state !== 'read' || query.validateOnly || !sized(size) || offset + size > bytes.length ||
                !/^[a-f0-9]{64}$/.test(version)) throw hostReadRefused();
            const part = bytes.subarray(offset, offset += size);
            if (createHash('sha256').update(part).digest('hex') !== sha256) throw hostReadRefused();
            return { ...result, bytes: part };
          });
          if (offset !== size) throw hostReadRefused();
          byteBudget -= size;
          return results;
        });
      };
      /** The tracked files that can hold each term. Undefined when T3 could not search all of them. */
      const search = (terms: readonly (readonly string[])[]) => {
        const found = terms.map(() => new Set<string>()), unsearched: string[] = [];
        return read('checkoutSearch', { terms }, (read: { readonly checkoutSearch?: Unchecked<FeatureCheckoutSearchFrame> }) => {
          const frame = read.checkoutSearch;
          if (frame?.state === 'ready') return { value: { found, unsearched } };
          if (frame?.state === 'unavailable') return { value: undefined };
          const paths = frame?.unsearched ?? frame?.found?.map(row => row.path);
          if (!frame || frame.state !== undefined || !paths?.every(path => typeof path === 'string')) throw hostReadRefused();
          if (frame.unsearched) for (const path of paths) unsearched.push(path);
          else for (const { path, terms } of frame.found) for (const at of terms) {
            if (!found[at]) throw hostReadRefused();
            found[at].add(path);
          }
        }).pipe(Effect.map(reply => reply.value));
      };
      const git = (query: FeatureCheckoutGitQuery) => read('checkoutGit', query, (page: FeatureCheckoutGitReply) => page).pipe(
        Effect.orElseSucceed(() => ({ state: 'unavailable' as const })));
      const sources = { root, read: bytes, left: () => ({ reads, bytes: byteBudget }) };
      const result = yield* use.pipe(Effect.exit,
        Effect.provideService(HostFiles, { root, read: index, readExclusions: exclusions }),
        Effect.provideService(HostSources, checkoutSearch === 1
          ? { ...sources, search, searched: { found: new Map(), unsearched: new Set<string>(), failed: false } } : sources),
        Effect.provideService(HostGit, { root, read: checkoutGit === 1 ? git : null }),
      );
      // T3 ends a worker that replies while T3 still answers one of its reads, and the index goes with it.
      yield* turn.withPermits(1)(Effect.void);
      return yield* result;
    })),
  };
}
