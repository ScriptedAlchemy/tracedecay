import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { checkoutIdentity, verifyQueryCheckout, type CheckoutIdentity } from './standaloneIdentity.ts';

const state = Schema.Literals(['active', 'archived']);
const registry = Schema.fromJsonString(Schema.Array(Schema.Struct({
  root: Schema.NonEmptyString.check(Schema.isMaxLength(4096), Schema.makeFilter(isAbsolute)),
  state,
})).check(Schema.isMaxLength(16)));
const decode = Schema.decodeUnknownEffect(registry, { onExcessProperty: 'error' });

export class DashboardProjectError extends Schema.TaggedError<DashboardProjectError>()('DashboardProjectError', {
  reason: Schema.Literals(['denied', 'invalid-record', 'stale', 'timeout', 'unavailable']),
}) {}

export type DashboardCheckout = Pick<CheckoutIdentity, 'projectId' | 'checkoutId'>;

const registryBytes = 65_536;

// A checkout's identity includes its device number, which can change when the
// computer restarts or a drive is mounted again. The saved map must outlast that.
// Worktrees share the lots of their Git folder. Each has a place of its own.
const placeIdentity = (root: string) => Effect.tryPromise({
  try: async () => {
    const { ino, birthtimeNs } = await lstat(root, { bigint: true });
    return createHash('sha256').update(JSON.stringify(['place', root, String(ino), String(birthtimeNs)])).digest('hex');
  },
  catch: () => new DashboardProjectError({ reason: 'unavailable' }),
});

export const openDashboardProjects = Effect.fn('TraceDecay.openDashboardProjects')(function* (primary: string, file?: string) {
  const invalid = () => new DashboardProjectError({ reason: 'invalid-record' });
  const readRegistry = file === undefined ? Effect.succeed([]) : Effect.tryPromise({
    try: async signal => {
      const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > registryBytes) throw invalid();
        const buffer = Buffer.alloc(registryBytes + 1);
        let size = 0;
        while (size < buffer.length) {
          signal.throwIfAborted();
          const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
          if (!bytesRead) break;
          size += bytesRead;
        }
        if (size > registryBytes) throw invalid();
        return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size));
      } finally {
        await handle.close();
      }
    }, catch: invalid,
  }).pipe(Effect.flatMap(body => decode(body).pipe(Effect.mapError(invalid))), Effect.flatMap(rows =>
    new Set(rows.map(row => row.root)).size === rows.length ? Effect.succeed(rows) : Effect.fail(invalid())));
  const original = yield* readRegistry;
  const main = yield* checkoutIdentity(primary);
  const entries = new Map([[main.checkoutId, { identity: main, grant: null as string | null }]]);
  for (const row of original) {
    if (row.state === 'archived') continue;
    const identity = yield* checkoutIdentity(row.root);
    if (entries.has(identity.checkoutId)) return yield* invalid();
    entries.set(identity.checkoutId, { identity, grant: row.root });
  }

  // The file may withdraw a grant from this listener. A newly added path or a
  // replacement checkout can gain access only on an explicit new launch.
  const active = readRegistry.pipe(Effect.map(rows => new Set(rows.filter(row => row.state === 'active').map(row => row.root))));

  const authorize = Effect.fn('TraceDecay.authorizeDashboardCheckout')(function* (selection: DashboardCheckout) {
    const denied = () => new DashboardProjectError({ reason: 'denied' });
    const entry = entries.get(selection.checkoutId);
    if (!entry || entry.identity.projectId !== selection.projectId) return yield* denied();
    const { identity, grant } = entry;
    yield* verifyQueryCheckout(grant ?? identity.root, identity.checkoutId).pipe(Effect.mapError(denied));
    if (grant !== null && !(yield* active.pipe(Effect.mapError(denied))).has(grant)) return yield* denied();
    return identity;
  });

  const list = Effect.fn('TraceDecay.listDashboardCheckouts')(function* () {
    const grants = yield* active.pipe(Effect.catch(() => Effect.succeed(new Set<string>())));
    const checkouts = yield* Effect.forEach(entries.values(), ({ identity, grant }) => {
      if (grant !== null && !grants.has(grant)) return Effect.succeed([]);
      const { root, projectId, checkoutId } = identity;
      return verifyQueryCheckout(grant ?? root, checkoutId).pipe(
        Effect.as([{ projectId, checkoutId, label: basename(root), primary: grant === null }]),
        Effect.catch(() => Effect.succeed([])),
      );
    }, { concurrency: 4 });
    return checkouts.flat();
  });
  const checkouts = yield* Effect.forEach(entries.values(), ({ identity: { root, checkoutId, commonDirectory } }) =>
    Effect.map(Effect.all([placeIdentity(root), placeIdentity(commonDirectory)]),
      ([placeId, mapId]) => ({ root, checkoutId, placeId, mapId })));
  return { main, authorize, list, checkouts };
});
