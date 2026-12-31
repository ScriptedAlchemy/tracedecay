import { createHash } from 'node:crypto';
import { constants, lstatSync, type BigIntStats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setImmediate as breathe } from 'node:timers/promises';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import { HostSources, hostReadRefused, type SourceHost, type SourceRow } from './hostFiles.ts';
import type { ProcessError } from './git.ts';
import { maxSourceBytes } from './path.ts';
import type { QueryFailure } from './queryFailure.ts';

export const digest = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const text = (bytes: Uint8Array) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);

/** One file as it was read. With `raw` its text stays bytes. */
export type SourceFile<Raw extends boolean = false> = {
  readonly path: string; readonly source: Raw extends true ? Buffer : string; readonly sha: string; readonly size: number; readonly stamp: string;
  /** What T3 sent. Only a hosted read has them. */
  readonly bytes?: Buffer;
};
/** What an earlier read found. A read answers with it while the file still has its stamp. */
export type CachedSource = { readonly size: number; readonly stamp?: string | undefined };
/** Node and T3 give a `code` for each reason that a caller tells apart. */
export type SourceError = Error & { readonly code?: string; readonly size?: number | undefined; readonly hostRead?: boolean };
/** What stops a question: a failed read, Git, the time, or a reason that the caller is told as it is. */
export type SourceFailure = ProcessError | typeof QueryFailure.Type;
/** Either result, with the other side readable as missing. */
export type Read<Value> = (Result.Success<Value, SourceError> & { readonly failure?: undefined }) |
  (Result.Failure<Value, SourceError> & { readonly success?: undefined });
type ReadOptions<Raw, Cached> = { readonly budget?: number | undefined; readonly cached?: Cached | undefined; readonly raw?: Raw | undefined };

function sourceStamp(stat: BigIntStats) {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

async function stillSource(file: string, stamp: string | undefined) {
  return await realpath(file) === file && sourceStamp(await lstat(file, { bigint: true })) === stamp;
}

async function stillMissing(file: string) {
  try {
    await lstat(file);
    return false;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

function readLocalSource<Raw extends boolean, Cached extends CachedSource>(
  root: string, path: string, { budget = maxSourceBytes, cached, raw }: ReadOptions<Raw, Cached>,
) {
  const file = join(root, path);
  const acquire = Effect.tryPromise({ try: async () => {
    if (await realpath(file) !== file) throw new Error('Noncanonical source');
    return open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  }, catch: error => error as SourceError });
  return Effect.acquireUseRelease(acquire, handle => Effect.tryPromise({ try: async (signal): Promise<SourceFile<Raw> | Cached | null> => {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) throw new Error('Unsupported source');
    if (stat.size > maxSourceBytes) throw Object.assign(new Error('Oversized source'), { code: 'EFBIG' });
    if (stat.size > budget) return null;
    const size = Number(stat.size);
    const stamp = sourceStamp(stat);
    if (cached?.stamp === stamp) return cached;
    const bytes = Buffer.alloc(size + 1);
    let read = 0;
    while (read < bytes.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, read, bytes.length - read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    if (read !== size || !await stillSource(file, stamp)) throw new Error('Source changed');
    const content = bytes.subarray(0, read);
    // `raw` says which of the two the caller gets.
    const source = (raw ? content : text(content)) as SourceFile<Raw>['source'];
    return { path, source, sha: digest(content), size, stamp };
  }, catch: error => error as SourceError }), handle => Effect.promise(() => handle.close()));
}

// A file changed this recently may change again within one clock tick.
const settlingMs = 2000;

/** What the metadata of each file says, or null for one that could change without a new stamp. Synchronous calls take a third of the time here. */
export const localStamps = Effect.fn('TraceDecay.sourceStamps')(function* (root: string, paths: readonly string[]) {
  const settled = BigInt((yield* Clock.currentTimeMillis) - settlingMs) * 1_000_000n, base = root + '/';
  return yield* Effect.promise(async signal => {
    const stamps: (string | null)[] = [];
    for (const path of paths) {
      if (stamps.length % 1024 === 1023) { await breathe(); if (signal.aborted) return stamps; }
      let stat: BigIntStats | undefined;
      try { stat = lstatSync(base + path, { bigint: true, throwIfNoEntry: false }); } catch { /* A folder on the way is closed to us. */ }
      stamps.push(stat && stat.ctimeNs < settled ? sourceStamp(stat) : null);
    }
    return stamps;
  });
});

async function retainedSourceHint<Cached extends CachedSource>(root: string, path: string, budget: number, cached: Cached) {
  const stat = await lstat(join(root, path), { bigint: true }).catch(() => null);
  if (!stat?.isFile() || sourceStamp(stat) !== cached.stamp) return undefined;
  return cached.size > budget ? null : cached;
}

const errorCodes = { missing: 'ENOENT', denied: 'EACCES', changed: 'ESTALE', unavailable: 'EIO', oversized: 'EFBIG' };
const readError = ({ state, size }: { readonly state: keyof typeof errorCodes; readonly size?: number }): SourceError => Object.assign(new Error('Checkout source: ' + state), { code: errorCodes[state], size });

export const sourceHost = Effect.fnUntraced(function* (root: string) {
  const host = yield* HostSources;
  if (host && resolve(host.root) !== resolve(root)) {
    // The server may admit a registered alias. Its channel still owns the physical path.
    const physical = yield* Effect.tryPromise(() => realpath(host.root)).pipe(Effect.orElseSucceed(() => undefined));
    if (physical !== root) return yield* Effect.fail(hostReadRefused());
  }
  return host;
});

/** Split at the path and JSON frame limits. Only retry files the host explicitly deferred for space. */
export const hostSourceBatches = Effect.fnUntraced(function* (
  host: SourceHost, files: readonly { readonly path: string; readonly stamp?: string | undefined }[],
  use: (path: string, result: SourceRow) => Effect.Effect<void>,
  { validateOnly = false, maxBytes = maxSourceBytes }: { readonly validateOnly?: boolean; readonly maxBytes?: number | undefined } = {},
) {
  const limit = Math.max(0, Math.min(maxBytes, maxSourceBytes));
  let group: { path: string; version?: string }[] = [], frameBytes = 0;
  const flush = Effect.fnUntraced(function* () {
    let pending = group;
    group = [];
    frameBytes = 0;
    while (pending.length) {
      const results = yield* host.read({ files: pending, maxBytes: limit, ...(validateOnly && { validateOnly: true }) });
      const deferred = results.map((row, at) => row.state === 'oversized' && row.reason === 'budget' &&
        row.size <= limit ? pending[at] : undefined).filter(file => file !== undefined);
      const retry = results.some(row => row.state === 'read' && row.size > 0);
      for (const [at, result] of results.entries()) {
        if (retry && result.state === 'oversized' && result.reason === 'budget' && result.size <= limit) continue;
        yield* use(pending[at]!.path, result); // A reply has one row for each file.
      }
      pending = retry ? deferred : [];
    }
  });
  for (const candidate of files) {
    const file = { path: candidate.path, ...(candidate.stamp && { version: candidate.stamp }) };
    if (file.path.length > 4096 || !file.path) {
      yield* use(file.path, { state: 'denied' });
      continue;
    }
    const size = Buffer.byteLength(JSON.stringify(file)) + 1;
    if (group.length === 32 || frameBytes + size > 60 * 1024) yield* flush();
    frameBytes += size;
    group.push(file);
  }
  yield* flush();
});

/** Null stands for a file that is larger than its budget. */
export const readSources = Effect.fnUntraced(function* <Raw extends boolean = false, Cached extends CachedSource = never>(
  root: string, requests: readonly ({ readonly path: string } & Omit<ReadOptions<Raw, Cached>, 'raw'>)[],
  { raw, batchBytes = maxSourceBytes }: { readonly raw?: Raw | undefined; readonly batchBytes?: number | undefined } = {},
) {
  const host = yield* sourceHost(root);
  const files = new Map<string, Read<SourceFile<Raw> | Cached | null>>();
  if (!host) {
    yield* Effect.forEach(requests, ({ path, budget, cached }) => Effect.gen(function* () {
      const hint = cached?.stamp && (yield* Effect.promise(() => retainedSourceHint(root, path, budget ?? maxSourceBytes, cached)));
      const file = hint || hint === null ? Effect.succeed(hint) : readLocalSource(root, path, { budget, cached, raw });
      files.set(path, yield* Effect.result(file));
    }), { concurrency: 4, discard: true });
    return files;
  }
  const wanted = new Map(requests.map(request => [request.path, request]));
  yield* hostSourceBatches(host, requests.map(({ path, cached }) => ({ path, stamp: cached?.stamp })),
    (path, result) => Effect.sync(() => {
      const { cached, budget = maxSourceBytes } = wanted.get(path)!; // Only these were asked for.
      if (result.state === 'oversized' && result.reason === 'budget' ||
          (result.state === 'read' || result.state === 'unchanged') && result.size > budget) {
        files.set(path, Result.succeed(null));
        return;
      }
      if (result.state === 'unchanged') {
        files.set(path, cached?.size === result.size && cached.stamp === result.version
          ? Result.succeed(cached) : Result.fail(hostReadRefused()));
      } else if (result.state === 'read') {
        const { size, sha256: sha, version: stamp } = result;
        const bytes = Buffer.from(result.bytes);
        try {
          const source = (raw ? bytes : text(bytes)) as SourceFile<Raw>['source'];
          files.set(path, Result.succeed({ path, source, bytes, sha, size, stamp }));
        } catch (error) {
          files.set(path, Result.fail(error as SourceError));
        }
      } else {
        files.set(path, Result.fail(readError(result)));
      }
    }), { maxBytes: batchBytes });
  return files;
});

export const readSource = Effect.fnUntraced(function* <Raw extends boolean = false, Cached extends CachedSource = never>(
  root: string, path: string, { budget, cached, raw }: ReadOptions<Raw, Cached> = {},
) {
  const files = yield* readSources(root, [{ path, budget, cached }], { raw, batchBytes: budget });
  return yield* Effect.fromResult(files.get(path)!); // Every requested file has a result.
});

export const checkSources = Effect.fnUntraced(function* (
  root: string, files: readonly { readonly path: string; readonly stamp?: string | undefined; readonly missing?: boolean }[],
) {
  const host = yield* sourceHost(root);
  if (!host) {
    const checks = yield* Effect.forEach(files, ({ path, stamp, missing }) => {
      const file = join(root, path);
      return Effect.tryPromise(() => missing ? stillMissing(file) : stillSource(file, stamp))
        .pipe(Effect.orElseSucceed(() => false));
    }, { concurrency: 4 });
    return checks.every(Boolean);
  }
  // Even an empty sample must prove that its invocation is still authorized.
  if (!files.length) {
    yield* host.read({ files: [{ path: '.' }], maxBytes: 0, validateOnly: true });
    return true;
  }
  let current = true;
  const missing = new Set(files.filter(file => file.missing).map(file => file.path));
  yield* hostSourceBatches(host, files, (path, row) => Effect.sync(() => {
    if (row.state !== (missing.has(path) ? 'missing' : 'unchanged')) current = false;
  }), { validateOnly: true, maxBytes: 0 });
  return current;
});

export const sourceSizes = Effect.fnUntraced(function* (root: string, paths: readonly string[]) {
  const host = yield* sourceHost(root);
  if (!host) return yield* Effect.forEach(paths, path =>
    Effect.promise(() => lstat(join(root, path)).then(stat => stat.isFile() ? stat.size : 0, () => 0)), { concurrency: 4 });
  const sizes = new Map<string, number>();
  yield* hostSourceBatches(host, paths.map(path => ({ path })), (path, row) => Effect.sync(() => {
    sizes.set(path, row.state === 'oversized' ? row.size : 0);
  }), { maxBytes: 0 });
  return paths.map(path => sizes.get(path));
});

export const sourceStamps = Effect.fnUntraced(function* (root: string, paths: readonly string[]) {
  if (yield* sourceHost(root)) return null;
  const stamps = yield* localStamps(root, paths);
  return stamps.includes(null) ? null : stamps;
});
