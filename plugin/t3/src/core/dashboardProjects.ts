import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { checkoutMembers, folderCensus, proveMember, submodulePaths, withheldCheckouts, type MemberRow } from './memberCheckouts.mjs';
import { checkoutIdentity, queryCheckout, type CheckoutIdentity } from './standaloneIdentity.ts';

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
type Place = DashboardCheckout & {
  readonly root: string;
  /** Without Git there is no revision, so only names and sizes can be read. */
  readonly git: boolean;
  /** The Git folder, whose worktrees share one map. */
  readonly commonDirectory?: string;
};
/** `within` names the checkout or folder whose own files hold this one. */
type Entry = { readonly place: Place; readonly grant: string | null; readonly within?: Entry; readonly path?: string;
  readonly submodule?: boolean };

/** The granted folder a member was found through. Its `t3.json` says what stays closed. */
const projectOf = (entry: Entry): string => entry.within ? projectOf(entry.within) : entry.place.root;

/** As many member checkouts as one hosted project can have. */
const maxListed = 128;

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

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
// A folder without Git is known by its physical directory, as a checkout is.
const folderPlace = (named: string) => Effect.tryPromise({
  try: async (): Promise<Place | null> => {
    const root = await realpath(resolve(named));
    const { dev, ino, birthtimeNs } = await lstat(root, { bigint: true });
    if (await lstat(join(root, '.git')).catch((error: { code?: unknown }) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    })) return null;
    const projectId = digest(['folder', root, String(dev), String(ino), String(birthtimeNs)]);
    return { root, projectId, checkoutId: digest([projectId, root]), git: false };
  },
  catch: () => new DashboardProjectError({ reason: 'unavailable' }),
});
/** A checkout, or a folder that lies in none. A path inside a checkout is still refused with that checkout's root. */
const openPlace = (named: string) => checkoutIdentity(named).pipe(
  Effect.map(({ root, projectId, checkoutId, commonDirectory }): Place => ({ root, projectId, checkoutId, commonDirectory, git: true })),
  Effect.catchIf(error => 'problem' in error.diagnostic && error.diagnostic.problem === 'not-git',
    refusal => Effect.flatMap(folderPlace(named), place => place ? Effect.succeed(place) : Effect.fail(refusal))));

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
  // An explicit registration takes precedence over discovery inside another
  // grant. Keep its address reserved even when the row is later removed.
  // Archived paths need not exist. Reserve their normalized spelling too
  // when there is no physical directory to resolve.
  const archivedRoots = (rows: readonly { readonly root: string; readonly state: string }[]) => Effect.forEach(
    rows.filter(row => row.state === 'archived'),
    row => Effect.promise(() => realpath(row.root).catch(() => resolve(row.root)))).pipe(Effect.map(roots => new Set(roots)));
  const original = yield* readRegistry;
  const reserved = yield* archivedRoots(original);
  const main = yield* openPlace(primary);
  const entries = new Map<string, Entry>([[main.checkoutId, { place: main, grant: null }]]);
  for (const row of original) {
    if (row.state === 'archived') continue;
    const place = yield* openPlace(row.root);
    if (entries.has(place.checkoutId)) return yield* invalid();
    reserved.add(place.root);
    entries.set(place.checkoutId, { place, grant: row.root });
  }
  const granted = [...entries.values()];

  // The file may withdraw a grant from this listener. A newly added path or a
  // replacement checkout can gain access only on an explicit new launch.
  const active = readRegistry.pipe(Effect.map(rows => new Set(rows.filter(row => row.state === 'active').map(row => row.root))));

  const denied = () => new DashboardProjectError({ reason: 'denied' });
  // A member has no grant of its own. It is read through the folder that holds
  // it, so withdrawing that folder, or moving the member out, withdraws both.
  const verify = (entry: Entry): Effect.Effect<void, DashboardProjectError> => Effect.gen(function* () {
    const { place, grant, within, path } = entry;
    if (within && path !== undefined) {
      yield* verify(within);
      if ((yield* readRegistry.pipe(Effect.flatMap(archivedRoots), Effect.mapError(denied))).has(place.root)) return yield* denied();
      if ((yield* withheldCheckouts(projectOf(within)).pipe(Effect.mapError(denied)))(place.root)) return yield* denied();
      if (entry.submodule && !(yield* submodulePaths(within.place.root).pipe(Effect.mapError(denied))).has(path)) return yield* denied();
      const { checkout } = yield* proveMember(within.place.root, path).pipe(Effect.mapError(denied));
      if (checkout?.checkoutId !== place.checkoutId) return yield* denied();
      return;
    }
    const named = grant ?? place.root;
    const current = place.git ? yield* queryCheckout(named).pipe(Effect.mapError(denied)) : yield* folderPlace(named).pipe(Effect.mapError(denied));
    if (current?.checkoutId !== place.checkoutId) return yield* denied();
    if (grant !== null && !(yield* active.pipe(Effect.mapError(denied))).has(grant)) return yield* denied();
  });
  const authorize = Effect.fn('TraceDecay.authorizeDashboardCheckout')(function* (selection: DashboardCheckout) {
    const entry = entries.get(selection.checkoutId);
    if (!entry || entry.place.projectId !== selection.projectId) return yield* denied();
    yield* verify(entry);
    return entry.place;
  });

  // Every checkout this listener has admitted, for the saved map.
  const checkouts: { root: string; checkoutId: string; placeId: string; mapId: string; git: boolean; projectFolder: string; inner: boolean }[] = [];
  const remember = Effect.fn('TraceDecay.rememberDashboardPlace')(function* ({ root, checkoutId, git, commonDirectory }: Place, projectFolder: string, inner: boolean) {
    if (checkouts.some(row => row.checkoutId === checkoutId)) return;
    const placeId = yield* placeIdentity(root), mapId = yield* placeIdentity(commonDirectory ?? root);
    if (!checkouts.some(row => row.checkoutId === checkoutId)) checkouts.push({ root, checkoutId, placeId, mapId, git, projectFolder, inner });
  });
  yield* Effect.forEach(granted, ({ place }) => remember(place, place.root, false), { discard: true });

  // Repositories come and go inside a folder that is already granted, so they
  // are looked for on each listing. A new grant still needs a new launch.
  const list = Effect.fn('TraceDecay.listDashboardCheckouts')(function* () {
    const listed: (DashboardCheckout & { label: string; primary: boolean; git: boolean; within?: string; path?: string })[] = [];
    const seen = new Set<string>();
    const queue: Entry[] = [];
    const admit = (entry: Entry) => {
      if (seen.has(entry.place.checkoutId)) return;
      seen.add(entry.place.checkoutId);
      queue.push(entry);
    };
    const present = yield* Effect.forEach(granted, entry => verify(entry).pipe(Effect.as(true), Effect.orElseSucceed(() => false)), { concurrency: 4 });
    granted.forEach((entry, i) => { if (present[i]) admit(entry); });
    const excluded = yield* readRegistry.pipe(Effect.flatMap(archivedRoots), Effect.orElseSucceed(() => null));
    let room = maxListed;
    for (const within of queue) {
      if (!excluded) break;
      const { root, git } = within.place;
      const rows = yield* withheldCheckouts(projectOf(within)).pipe(
        Effect.flatMap((withheld): Effect.Effect<{ readonly rows: readonly MemberRow[] }, Error> =>
          git ? checkoutMembers(root, withheld) : folderCensus(root, withheld)),
        Effect.map(found => found.rows),
        Effect.orElseSucceed(() => []));
      for (const { path, kind, checkout } of rows) {
        if (!checkout || reserved.has(checkout.root) || excluded.has(checkout.root) || seen.has(checkout.checkoutId) || room-- <= 0) continue;
        const place = { root: checkout.root, projectId: checkout.projectId, checkoutId: checkout.checkoutId, commonDirectory: checkout.commonDirectory, git: true };
        const entry = { place, grant: null, within, path, submodule: kind === 'submodule' };
        const recorded = yield* remember(place, projectOf(within), true).pipe(Effect.as(true), Effect.orElseSucceed(() => false));
        if (!recorded) continue;
        entries.set(place.checkoutId, entry);
        admit(entry);
      }
    }
    // Discovery can take several Git calls. Apply one final registry snapshot
    // to each grant and its descendants before returning any labels or paths.
    const rows = yield* readRegistry.pipe(Effect.orElseSucceed(() => null));
    const archived = rows && (yield* archivedRoots(rows));
    const visible = new Set<string>();
    for (const { place: { root, projectId, checkoutId, git }, grant, within, path } of queue) {
      if (within && (!visible.has(within.place.checkoutId) || !archived || archived.has(root))) continue;
      if (grant !== null && !rows?.some(record => record.root === grant && record.state === 'active')) continue;
      visible.add(checkoutId);
      listed.push({ projectId, checkoutId, label: basename(root), primary: grant === null && !within, git,
        ...(within && path !== undefined && { within: within.place.checkoutId, path }) });
    }
    return listed;
  });
  return { main, authorize, list, checkouts: checkouts as readonly (typeof checkouts)[number][] };
});
