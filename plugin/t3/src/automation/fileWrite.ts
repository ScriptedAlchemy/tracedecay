import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import { join, posix } from 'node:path';
import type * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Result from 'effect/Result';
import { physicalPath } from '../core/checkoutRoot.ts';
import { FileSink, FileWriteFailure } from './contracts.ts';
import { sha256 } from './receipt.ts';
import { FenceFilePublication } from './runLedger.ts';

const notStarted = (code: string) => new FileWriteFailure({ code, phase: 'not-started' });

/** A normalized relative path with plain segments only. */
export function confinedSegments(relative: string): readonly string[] | null {
  if (!relative || relative.includes('\0') || relative.includes('\\') || posix.isAbsolute(relative) ||
      posix.normalize(relative) !== relative) return null;
  const segments = relative.split('/');
  return segments.every(segment => segment !== '' && segment !== '.' && segment !== '..') ? segments : null;
}

const io = <A>(code: string, work: () => Promise<A>) => Effect.tryPromise({ try: work, catch: () => notStarted(code) });

const missing = (error: unknown) => (error as { code?: string } | null)?.code === 'ENOENT';

/**
 * Writes beneath `root` without following symbolic links. Content lands in a
 * private sibling file and replaces the target with one rename, so a reader
 * sees the old or the new content, never a prefix. Interruption or failure
 * before the rename removes the sibling and leaves the target untouched.
 */
export function makeFileSink(root: string): Context.Service.Shape<typeof FileSink> {
  const write = Effect.fn('TraceDecay.writeJobOutput')(function* (relative: string, text: string) {
    const segments = confinedSegments(relative);
    if (!segments) return yield* notStarted('unsafe-path');
    const base = yield* io('root-unavailable', async () => {
      await mkdir(root, { recursive: true, mode: 0o700 });
      return physicalPath(root);
    });
    let directory = base;
    for (const segment of segments.slice(0, -1)) {
      directory = join(directory, segment);
      const parent = directory;
      const kind = yield* io('unsafe-path', () => lstat(parent).then(
        stat => stat.isDirectory() && !stat.isSymbolicLink() ? 'directory' : 'other',
        error => missing(error) ? 'missing' : Promise.reject(error),
      ));
      if (kind === 'other') return yield* notStarted('unsafe-path');
      if (kind === 'missing') yield* io('unsafe-path', () => mkdir(parent, { mode: 0o700 }));
    }
    const name = segments.at(-1)!;
    const target = join(directory, name);
    const existing = yield* io('unsafe-target', () => lstat(target).then(
      stat => stat.isFile() ? 'file' : 'other', error => missing(error) ? 'missing' : Promise.reject(error),
    ));
    if (existing === 'other') return yield* notStarted('unsafe-target');

    const temporary = join(directory, `.${name}.${randomUUID()}.tmp`);
    let replaced = false;
    const replace = Effect.gen(function* () {
      yield* io('write-failed', async () => {
        const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try {
          await handle.writeFile(text);
          await handle.sync();
        } finally {
          await handle.close();
        }
      });
      const fence = yield* FenceFilePublication;
      // Keep takeover behind the rename and reuse the outcome if SQLite retries COMMIT.
      let outcome: Result.Result<void, FileWriteFailure> | undefined;
      yield* Effect.uninterruptible(fence(Effect.gen(function* () {
        outcome ??= yield* io('rename-failed', () => rename(temporary, target)).pipe(Effect.result);
        replaced = Result.isSuccess(outcome);
        return outcome;
      })).pipe(
        Effect.mapError(error => new FileWriteFailure({ code: error.reason, phase: replaced ? 'unknown' : 'not-started' })),
        Effect.flatMap(Effect.fromResult),
      ));
      yield* Effect.tryPromise({
        try: async () => {
          const handle = await open(directory, constants.O_RDONLY);
          try { await handle.sync(); } finally { await handle.close(); }
        },
        catch: () => new FileWriteFailure({ code: 'durability-unknown', phase: 'unknown' }),
      });
    });
    yield* replace.pipe(Effect.ensuring(Effect.suspend(() => replaced
      ? Effect.void
      : Effect.promise(() => rm(temporary, { force: true }).catch(() => undefined)))));
    return { targetDigest: sha256(target), contentDigest: sha256(text) };
  });
  return { write };
}

export const fileSinkLayer = (root: string) => Layer.succeed(FileSink, makeFileSink(root));
