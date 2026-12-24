import { createHash } from 'node:crypto';
import { lstat, readFile, readlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { isCheckoutArgument, physicalPath, resolveCheckout } from './checkoutRoot.ts';
import { git, gitLines } from './git.mjs';

// Standalone scope is physical, not a path. A repository recreated at the same
// path, or reached through a symlink alias, must not share another checkout's
// scope. Linked worktrees share the project of their Git common directory and
// keep separate checkout identities.

export class CheckoutIdentityError extends Schema.TaggedError<CheckoutIdentityError>()('FeatureProjectStorageError', {
  reason: Schema.Literals(['unavailable']),
  diagnostic: Schema.Struct({ checkoutPath: Schema.String, recovery: Schema.String }),
}) {}

export type CheckoutIdentity = {
  readonly projectId: string;
  readonly checkoutId: string;
  readonly root: string;
  readonly commonDirectory: string;
};

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const changed = (checkoutPath: string) => new CheckoutIdentityError({
  reason: 'unavailable',
  diagnostic: {
    checkoutPath,
    recovery: `The checkout at ${JSON.stringify(checkoutPath)} was replaced or moved while its identity was read; rerun the command once it is stable.`,
  },
});

type Stamp = { readonly path: string; readonly dev: bigint; readonly ino: bigint; readonly birthtimeNs: bigint };

// A directory's physical identity. Any failure, a non-directory or a path that
// no longer resolves to itself reads as a replacement.
const stamp = (path: string, checkoutPath: string) => Effect.tryPromise({
  try: async (): Promise<Stamp | null> => {
    const physical = await physicalPath(path);
    const stat = await lstat(physical, { bigint: true });
    return stat.isDirectory() ? { path: physical, dev: stat.dev, ino: stat.ino, birthtimeNs: stat.birthtimeNs } : null;
  },
  catch: () => changed(checkoutPath),
}).pipe(Effect.flatMap(value => value ? Effect.succeed(value) : Effect.fail(changed(checkoutPath))));

const same = (a: Stamp, b: Stamp) =>
  a.path === b.path && a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;

function identity(root: Stamp, common: Stamp): CheckoutIdentity {
  // The Git common directory keys saved decision history.
  const projectId = digest([common.path, `${common.dev}:${common.ino}:${common.birthtimeNs}`]);
  // Matches the checkout key of standalone conversation history.
  const checkoutId = digest([projectId, root.path, String(root.dev), String(root.ino), String(root.birthtimeNs)]);
  return { projectId, checkoutId, root: root.path, commonDirectory: common.path };
}

// Aborting `signal` interrupts the read like scope interruption does, killing
// any running Git process.
const abortable = <A, E>(effect: Effect.Effect<A, E>, signal: AbortSignal | undefined) => {
  if (!signal) return effect;
  const aborted = Effect.callback<never>(resume => {
    const abort = () => resume(Effect.interrupt);
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    return Effect.sync(() => signal.removeEventListener('abort', abort));
  });
  return Effect.raceFirst(effect, aborted);
};

const directoryId = (value: Stamp) => `${value.dev}:${value.ino}:${value.birthtimeNs}`;

// Git refuses a gitfile larger than this, so its bytes need not be compared.
const gitfileBytes = 1024 * 1024;

// The checkout's own `.git` entry decides which repository Git reads. A linked
// worktree's gitfile can be rewritten in place, as `git worktree repair` does,
// without changing the root's stamp, so a gitfile or symlink compares its
// change times and content. A `.git` directory compares only its identity,
// because ordinary Git activity inside it changes its times.
const gitEntry = (root: string) => Effect.tryPromise({
  try: async () => {
    const path = join(root, '.git');
    const stat = await lstat(path, { bigint: true }).catch((error: { code?: unknown }) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!stat) return 'absent';
    const id = `${stat.mode}:${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
    if (stat.isDirectory()) return id;
    const content = stat.isSymbolicLink() ? await readlink(path, { encoding: 'buffer' })
      : stat.isFile() && stat.size <= gitfileBytes ? await readFile(path) : Buffer.alloc(0);
    return [id, stat.size, stat.mtimeNs, stat.ctimeNs, createHash('sha256').update(content).digest('hex')].join(':');
  },
  catch: () => changed(root),
});

// Ownership depends only on the physical top level and Git common directory,
// so one Git process reads both. Branch and HEAD changes belong to the
// engine's freshness check and do not change ownership. The root stamp and
// its `.git` entry precede Git and are taken again after it, so a directory
// replaced, moved or retargeted, or a linked worktree repointed, while Git
// runs is refused. `null` means a directory that did not change was not named
// as a top level, or could not be stamped at all, and only the resolver can
// explain why. A Git process that ran out of time says nothing about the
// checkout, so that failure is passed on.
const topology = Effect.fn('TraceDecay.checkoutTopology')(function* (named: string) {
  const stamped = yield* stamp(named, named).pipe(Effect.option);
  if (stamped._tag === 'None') return null;
  const before = stamped.value;
  const pointer = yield* gitEntry(before.path).pipe(Effect.option);
  if (pointer._tag === 'None') return null;
  const refused = Effect.gen(function* () {
    const after = yield* stamp(named, before.path).pipe(Effect.option);
    return after._tag === 'Some' && same(before, after.value) ? null : yield* changed(before.path);
  });
  const paths = yield* git(before.path, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'], { requireUtf8: true })
    .pipe(Effect.catchIf(error => error.code !== 'ETIMEDOUT', () => Effect.succeed(null)));
  if (paths === null) return yield* refused;
  const [top, common, extra] = gitLines(paths);
  if (!top || !common || extra !== undefined) return yield* refused;
  const checkout = yield* stamp(top, before.path);
  if (directoryId(checkout) !== directoryId(before)) return yield* refused;
  const directory = yield* stamp(common, before.path);
  const after = yield* stamp(named, before.path);
  if (!same(before, checkout) || !same(before, after)) return yield* changed(before.path);
  if ((yield* gitEntry(before.path)) !== pointer.value) return yield* changed(before.path);
  return { ...identity(after, directory), rootIdentity: directoryId(after), commonIdentity: directoryId(directory) };
});

const read = Effect.fn('TraceDecay.checkoutIdentity')(function* (argument: string) {
  if (isCheckoutArgument(argument)) {
    const found = yield* topology(resolve(argument)).pipe(
      Effect.catch(error => error instanceof CheckoutIdentityError ? Effect.fail(error) : Effect.succeed(null)));
    if (found) return { projectId: found.projectId, checkoutId: found.checkoutId, root: found.root,
      commonDirectory: found.commonDirectory } satisfies CheckoutIdentity;
  }
  // A refusal carries the resolver's typed diagnostic. A checkout the resolver
  // accepts after the topology read refused it changed between the two reads.
  const checkout = yield* resolveCheckout(argument);
  return yield* changed(checkout.root);
});

export const checkoutIdentity = (root: string, signal?: AbortSignal) => abortable(read(root), signal);

// A running session already admitted its checkout, so a refusal reads as a
// change. A slow Git process fails with its own timeout instead.
export const observeCheckout = Effect.fn('TraceDecay.observeCheckout')(function* (root: string) {
  if (!isCheckoutArgument(root)) return yield* changed(root);
  const named = resolve(root);
  const found = yield* topology(named);
  return found ?? (yield* changed(named));
});

export const queryCheckout = (root: string) => observeCheckout(root).pipe(
  Effect.mapError(error => error instanceof CheckoutIdentityError ? error : changed(resolve(root))));

export const verifyQueryCheckout = Effect.fn('TraceDecay.verifyQueryCheckout')(function* (
  root: string, checkoutId: string,
) {
  if ((yield* queryCheckout(root)).checkoutId !== checkoutId) return yield* changed(resolve(root));
});
