import { createHash } from 'node:crypto';
import { constants, lstatSync } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setImmediate as breathe } from 'node:timers/promises';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import { HostSources, hostReadRefused } from './hostFiles.mjs';
import { maxSourceBytes } from './path.ts';

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const text = bytes => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);

function sourceStamp(stat) {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

async function stillSource(file, stamp) {
  return await realpath(file) === file && sourceStamp(await lstat(file, { bigint: true })) === stamp;
}

async function stillMissing(file) {
  try {
    await lstat(file);
    return false;
  } catch (error) {
    return error.code === 'ENOENT' || error.code === 'ENOTDIR';
  }
}

function readLocalSource(root, path, { budget = maxSourceBytes, cached, raw = false } = {}) {
  const file = join(root, path);
  const acquire = Effect.tryPromise({ try: async () => {
    if (await realpath(file) !== file) throw new Error('Noncanonical source');
    return open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  }, catch: error => error });
  return Effect.acquireUseRelease(acquire, handle => Effect.tryPromise({ try: async signal => {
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
    const source = raw ? content : text(content);
    return { path, source, sha: digest(content), size, stamp };
  }, catch: error => error }), handle => Effect.promise(() => handle.close()));
}

// A file changed this recently may change again within one clock tick.
const settlingMs = 2000;

/** What the metadata of each file says, or null for one that could change without a new stamp. Synchronous calls take a third of the time here. */
export const localStamps = Effect.fn('TraceDecay.sourceStamps')(function* (root, paths) {
  const settled = BigInt((yield* Clock.currentTimeMillis) - settlingMs) * 1_000_000n, base = root + '/';
  return yield* Effect.promise(async signal => {
    const stamps = [];
    for (const path of paths) {
      if (stamps.length % 1024 === 1023) { await breathe(); if (signal.aborted) return stamps; }
      let stat;
      try { stat = lstatSync(base + path, { bigint: true, throwIfNoEntry: false }); } catch { /* A folder on the way is closed to us. */ }
      stamps.push(stat && stat.ctimeNs < settled ? sourceStamp(stat) : null);
    }
    return stamps;
  });
});

async function retainedSourceHint(root, path, budget, cached) {
  const stat = await lstat(join(root, path), { bigint: true }).catch(() => null);
  if (!stat?.isFile() || sourceStamp(stat) !== cached.stamp) return undefined;
  return cached.size > budget ? null : cached;
}

const errorCodes = { missing: 'ENOENT', denied: 'EACCES', changed: 'ESTALE', unavailable: 'EIO', oversized: 'EFBIG' };
const readError = ({ state, size }) => Object.assign(new Error('Checkout source: ' + state), { code: errorCodes[state], size });

export const sourceHost = Effect.fnUntraced(function* (root) {
  const host = yield* HostSources;
  if (host && resolve(host.root) !== resolve(root)) {
    // The server may admit a registered alias. Its channel still owns the physical path.
    const physical = yield* Effect.tryPromise(() => realpath(host.root)).pipe(Effect.orElseSucceed(() => undefined));
    if (physical !== root) return yield* Effect.fail(hostReadRefused());
  }
  return host;
});

/** Split at the path and JSON frame limits. Only retry files the host explicitly deferred for space. */
/**
 * @type {(host: NonNullable<typeof HostSources.Service>, files: readonly { path: string, stamp?: string }[],
 * use: (path: string, result: any) => Effect.Effect<void>,
 * options?: { validateOnly?: boolean, maxBytes?: number }) => Effect.Effect<void, Error>}
 */
export const hostSourceBatches = Effect.fnUntraced(function* (host, files, use, { validateOnly = false, maxBytes = maxSourceBytes } = {}) {
  const limit = Math.max(0, Math.min(maxBytes, maxSourceBytes));
  let group = [], frameBytes = 0;
  const flush = Effect.fnUntraced(function* () {
    let pending = group;
    group = [];
    frameBytes = 0;
    while (pending.length) {
      const results = yield* host.read({ files: pending, maxBytes: limit, ...(validateOnly && { validateOnly: true }) });
      const deferred = results.map((row, at) => row.state === 'oversized' && row.reason === 'budget' &&
        row.size <= limit ? pending[at] : undefined).filter(Boolean);
      const retry = results.some(row => row.state === 'read' && row.size > 0);
      for (const [at, result] of results.entries()) {
        if (retry && result.state === 'oversized' && result.reason === 'budget' && result.size <= limit) continue;
        yield* use(pending[at].path, result);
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

/**
 * @type {(root: string, requests: readonly { path: string, budget?: number, cached?: any }[],
 * options?: { raw?: boolean, batchBytes?: number }) => Effect.Effect<Map<string, Result.Result<any, Error>>, Error>}
 */
export const readSources = Effect.fnUntraced(function* (root, requests, { raw = false, batchBytes = maxSourceBytes } = {}) {
  const host = yield* sourceHost(root);
  const files = new Map();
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
      const { cached, budget = maxSourceBytes } = wanted.get(path);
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
          files.set(path, Result.succeed({ path, source: raw ? bytes : text(bytes), bytes, sha, size, stamp }));
        } catch (error) {
          files.set(path, Result.fail(error));
        }
      } else {
        files.set(path, Result.fail(readError(result)));
      }
    }), { maxBytes: batchBytes });
  return files;
});

/** @type {(root: string, path: string, options?: { budget?: number, cached?: any, raw?: boolean }) => Effect.Effect<any, Error>} */
export const readSource = Effect.fnUntraced(function* (root, path, { budget, cached, raw = false } = {}) {
  const files = yield* readSources(root, [{ path, budget, cached }], { raw, batchBytes: budget });
  return yield* Effect.fromResult(files.get(path));
});

/** @type {(root: string, files: readonly { path: string, stamp?: string, missing?: boolean }[]) => Effect.Effect<boolean, Error>} */
export const checkSources = Effect.fnUntraced(function* (root, files) {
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

export const sourceSizes = Effect.fnUntraced(function* (root, paths) {
  const host = yield* sourceHost(root);
  if (!host) return yield* Effect.forEach(paths, path =>
    Effect.promise(() => lstat(join(root, path)).then(stat => stat.isFile() ? stat.size : 0, () => 0)), { concurrency: 4 });
  const sizes = new Map();
  yield* hostSourceBatches(host, paths.map(path => ({ path })), (path, row) => Effect.sync(() => {
    sizes.set(path, row.state === 'oversized' ? row.size : 0);
  }), { maxBytes: 0 });
  return paths.map(path => sizes.get(path));
});

export const sourceStamps = Effect.fnUntraced(function* (root, paths) {
  if (yield* sourceHost(root)) return null;
  const stamps = yield* localStamps(root, paths);
  return stamps.includes(null) ? null : stamps;
});
