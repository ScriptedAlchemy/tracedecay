import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { resolveCheckout } from './checkoutRoot.ts';
import { git } from './git.mjs';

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
    const physical = await realpath(path);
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

const read = Effect.fn('TraceDecay.checkoutIdentity')(function* (argument: string) {
  // The root stamp precedes Git so a directory replaced while Git runs is refused.
  // A path that cannot be stamped yet gets its typed refusal from resolveCheckout.
  const named = typeof argument === 'string' && argument !== '' && !argument.includes('\0') ? resolve(argument) : null;
  const before = named === null ? null : yield* stamp(named, named).pipe(Effect.option);
  const checkout = yield* resolveCheckout(argument);
  if (named === null || before === null || before._tag === 'None' || before.value.path !== checkout.root)
    return yield* changed(checkout.root);
  const common = yield* stamp(checkout.commonDirectory, checkout.root);
  const after = yield* stamp(named, checkout.root);
  if (!same(before.value, after) || common.path !== checkout.commonDirectory) return yield* changed(checkout.root);
  return identity(after, common);
});

export const checkoutIdentity = (root: string, signal?: AbortSignal) => abortable(read(root), signal);

// A running session already admitted its checkout. Only the physical root
// and Git common directory must still match. Branch and HEAD changes belong
// to the engine's freshness check and do not change ownership.
export const queryCheckout = Effect.fn('TraceDecay.queryCheckout')(function* (root: string) {
  const named = resolve(root);
  const before = yield* stamp(named, named);
  const paths = yield* git(before.path, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'])
    .pipe(Effect.mapError(() => changed(named)));
  const [top, common, extra] = paths.replace(/\r?\n$/, '').split(/\r?\n/);
  if (!top || !common || extra !== undefined) return yield* changed(named);
  const checkout = yield* stamp(top, named);
  const directory = yield* stamp(common, named);
  const after = yield* stamp(named, named);
  if (!same(before, checkout) || !same(before, after)) return yield* changed(named);
  const directoryId = (value: Stamp) => `${value.dev}:${value.ino}:${value.birthtimeNs}`;
  return { ...identity(after, directory), rootIdentity: directoryId(after), commonIdentity: directoryId(directory) };
});

export const verifyQueryCheckout = Effect.fn('TraceDecay.verifyQueryCheckout')(function* (
  root: string, checkoutId: string,
) {
  if ((yield* queryCheckout(root)).checkoutId !== checkoutId) return yield* changed(resolve(root));
});
