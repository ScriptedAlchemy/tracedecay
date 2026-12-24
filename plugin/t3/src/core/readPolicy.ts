import { constants } from 'node:fs';
import { lstat, open, readdir, readlink } from 'node:fs/promises';
import { isAbsolute, join, sep } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { physicalPath } from './checkoutRoot.ts';
import { git, gitLines } from './git.mjs';
import { isBare, tracksInside, withheldCheckouts } from './memberCheckouts.mjs';
import { codePath } from './path.ts';


export const maxReadBytes = 8 * 1024 * 1024;
const maxPathBytes = 4096;
const maxSymlinkHops = 40;

export const ReadClass = Schema.Literals(['tracked', 'untracked', 'ignored', 'outside', 'git-internal', 'missing']);
export type ReadClass = typeof ReadClass.Type;

export class ReadPolicyError extends Schema.TaggedError<ReadPolicyError>()('FeatureProjectStorageError', {
  reason: Schema.Literals(['invalid-input', 'unavailable', 'conflict']),
  policy: Schema.optional(Schema.Literals([...ReadClass.literals, 'too-large', 'changed', 'timeout'])),
}) {}

type Identity = { dev: bigint; ino: bigint };

// Produced only by `inspect` of the same policy. `read` refuses any other object.
export type Inspection = {
  readonly path: string;
  readonly class: ReadClass;
  // The request itself names a symbolic link in this checkout. The class describes its target.
  readonly link?: true;
};

export type ReadPolicy = {
  readonly checkoutPath: string;
  classify(path: string): Effect.Effect<ReadClass, ReadPolicyError>;
  inspect(path: string): Effect.Effect<Inspection, ReadPolicyError>;
  read(inspection: Inspection): Effect.Effect<Uint8Array, ReadPolicyError>;
  readAllowed(path: string): Effect.Effect<Uint8Array, ReadPolicyError>;
};

const invalidInput = () => new ReadPolicyError({ reason: 'invalid-input' });
const unavailable = () => new ReadPolicyError({ reason: 'unavailable' });
const code = (error: unknown) => (error as { code?: unknown } | null)?.code;
const absent = (error: unknown) => code(error) === 'ENOENT' || code(error) === 'ENOTDIR';
const nofollow = constants.O_NOFOLLOW ?? 0;
const validEditorPath = Schema.is(codePath);

const refusal = (policy: ReadClass | 'too-large' | 'changed' | 'timeout') => new ReadPolicyError({
  reason: policy === 'missing' || policy === 'too-large' || policy === 'timeout' ? 'unavailable' : policy === 'changed' ? 'conflict' : 'invalid-input',
  policy,
});
// A slow Git process says nothing about the file.
const gitFailure = (error: unknown) => error instanceof ReadPolicyError ? error
  : code(error) === 'ETIMEDOUT' ? refusal('timeout') : unavailable();

const components = (value: string) =>
  value.split(sep === '\\' ? /[\\/]/ : '/').filter(part => part !== '' && part !== '.');

const fsTry = <A>(work: () => Promise<A>) => Effect.tryPromise({ try: work, catch: error => error });

// Splits a request into path components. Absolute paths must lie under the
// canonical checkout path; anything else is outside before the filesystem is touched.
function requestComponents(root: string, path: unknown): string[] | 'outside' | null {
  if (typeof path !== 'string' || !path || Buffer.byteLength(path) > maxPathBytes || /[\x00-\x1f]/.test(path)) return null;
  let relative = path;
  if (isAbsolute(path)) {
    if (!path.startsWith(root + sep)) return 'outside';
    relative = path.slice(root.length + 1);
  }
  const parts = components(relative);
  return parts.length ? parts : null;
}

type Resolved =
  | { state: 'refused'; class: 'outside' | 'git-internal' | 'missing'; link?: boolean }
  | { state: 'new-editor-file'; relative: string }
  | { state: 'file'; relative: string; absolute: string; identity: Identity; link: boolean };

// Resolves the request one component at a time from the checkout root, so a
// symlink or `..` that leaves the checkout is refused without reading the
// target. Each name must appear exactly in its directory listing, which refuses
// case or normalization variants on case-insensitive filesystems. A directory
// with its own `.git` entry is another repository (a submodule or nested
// checkout): its contents are outside this checkout.
const resolveRequest = (root: string, request: string[], editor = false) => Effect.gen(function* () {
  const pending = [...request];
  const current: string[] = [];
  let hops = 0, link = false;
  while (pending.length) {
    const name = pending.shift()!;
    if (name === '..') {
      if (!current.length) return { state: 'refused', class: 'outside', link } as Resolved;
      current.pop();
      continue;
    }
    if (name.toLowerCase() === '.git') return { state: 'refused', class: 'git-internal', link } as Resolved;
    const directory = join(root, ...current);
    if (current.length) {
      const nested = yield* fsTry(() => lstat(join(directory, '.git'))).pipe(Effect.as(true), Effect.catch(error =>
        absent(error) ? Effect.succeed(false) : Effect.fail(error)));
      if (nested) return { state: 'refused', class: 'outside', link } as Resolved;
    }
    const entries = yield* fsTry(() => readdir(directory)).pipe(Effect.catch(error =>
      absent(error) ? Effect.succeed([] as string[]) : Effect.fail(error)));
    const entry = join(directory, name);
    if (!entries.includes(name)) {
      if (editor) {
        // Refuse alternate spellings even on case-insensitive filesystems.
        const missing = yield* fsTry(() => lstat(entry)).pipe(Effect.as(false), Effect.catch(error =>
          absent(error) ? Effect.succeed(true) : Effect.fail(error)));
        if (missing) return { state: 'new-editor-file', relative: request.join('/') } as Resolved;
      }
      return { state: 'refused', class: 'missing', link } as Resolved;
    }
    const stat = yield* fsTry(() => lstat(entry, { bigint: true })).pipe(Effect.catch(error =>
      absent(error) ? Effect.succeed(null) : Effect.fail(error)));
    if (!stat) return { state: 'refused', class: 'missing', link } as Resolved;
    if (stat.isSymbolicLink()) {
      if (editor) return { state: 'refused', class: 'outside', link } as Resolved;
      if (!hops && !pending.length) link = true;
      if (++hops > maxSymlinkHops) return yield* invalidInput();
      // A relative target continues from the link's directory; an absolute one
      // must name a path under the canonical checkout root.
      const target = yield* fsTry(() => readlink(entry));
      if (isAbsolute(target)) {
        if (!target.startsWith(root + sep)) return { state: 'refused', class: 'outside', link } as Resolved;
        current.length = 0;
        pending.unshift(...components(target.slice(root.length + 1)));
      } else {
        pending.unshift(...components(target));
      }
      continue;
    }
    current.push(name);
    if (pending.length) {
      if (!stat.isDirectory()) return { state: 'refused', class: 'missing', link } as Resolved;
      continue;
    }
    if (!stat.isFile()) return yield* invalidInput();
    return {
      state: 'file', relative: current.join('/'), absolute: entry, identity: { dev: stat.dev, ino: stat.ino }, link,
    } as Resolved;
  }
  return yield* invalidInput();
});

// Tracked includes force-added files that an ignore rule matches. A file Git
// neither lists nor reports as ignored is refused as unavailable rather than guessed.
const gitClass = (root: string, relative: string, newEditorFile = false) => Effect.gen(function* () {
  const listed = yield* git(root, [
    '--literal-pathspecs', 'ls-files', '-z', '-t', '--cached', '--others', '--exclude-standard', '--', relative,
  ]);
  for (const entry of listed.split('\0')) {
    if (entry.slice(2) === relative) return entry[0] === '?' ? 'untracked' as const : 'tracked' as const;
  }
  // check-ignore takes no pathspec magic, so a leading `:` is shielded with `./`.
  const ignored = yield* git(root, ['check-ignore', '-q', '--', relative.startsWith(':') ? `./${relative}` : relative])
    .pipe(Effect.as(true), Effect.catch(error => code(error) === 1 ? Effect.succeed(false) : Effect.fail(error)));
  if (ignored) return 'ignored' as const;
  if (newEditorFile) return 'untracked' as const;
  return yield* unavailable();
});

const readable = (value: ReadClass) => value === 'tracked' || value === 'untracked';

// Git lists the files of a bare repository as untracked ones, but they are that
// repository's own. One that this checkout tracks, as a test fixture, is a folder like any other
// unless the project's `t3.json` ignores it.
const inBareRepository = (root: string, project: string, relative: string) => Effect.gen(function* () {
  for (let end = relative.lastIndexOf('/'); end > 0; end = relative.lastIndexOf('/', end - 1)) {
    const folder = relative.slice(0, end);
    if ((yield* isBare(join(root, folder))) && ((yield* withheldCheckouts(project))(join(root, folder)) || !(yield* tracksInside(root, folder)))) return true;
  }
  return false;
});
const classOf = (root: string, project: string, relative: string, newEditorFile = false) => Effect.gen(function* () {
  const value = yield* gitClass(root, relative, newEditorFile);
  return readable(value) && (yield* inBareRepository(root, project, relative)) ? 'outside' as const : value;
}).pipe(Effect.mapError(gitFailure));

// Reads the inspected file through a descriptor that refuses a final symlink,
// then confirms the descriptor still names the inspected inode. A file swapped
// for a symlink, or replaced by another file, is refused as changed.
const readPinned = (absolute: string, identity: Identity) => Effect.acquireUseRelease(
  fsTry(() => open(absolute, constants.O_RDONLY | nofollow)).pipe(Effect.mapError(error =>
    absent(error) ? refusal('missing') : code(error) === 'ELOOP' || code(error) === 'EMLINK' ? refusal('changed') : unavailable())),
  handle => Effect.gen(function* () {
    const stat = yield* fsTry(() => handle.stat({ bigint: true })).pipe(Effect.mapError(unavailable));
    if (!stat.isFile() || stat.dev !== identity.dev || stat.ino !== identity.ino) return yield* refusal('changed');
    if (stat.size > BigInt(maxReadBytes)) return yield* refusal('too-large');
    // Read one byte past the limit so a file that grew after the stat is still refused.
    const buffer = new Uint8Array(maxReadBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = yield* fsTry(() => handle.read(buffer, length, buffer.length - length, length))
        .pipe(Effect.mapError(unavailable));
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > maxReadBytes) return yield* refusal('too-large');
    return buffer.slice(0, length);
  }),
  handle => Effect.promise(() => handle.close()),
);

/** `projectFolder` holds the `t3.json` that applies, when the checkout is one of several in a project. */
export const makeReadPolicy = Effect.fn('TraceDecay.makeReadPolicy')(function* (checkoutPath: string, projectFolder?: string) {
  if (typeof checkoutPath !== 'string' || !checkoutPath || checkoutPath.includes('\0')
    || Buffer.byteLength(checkoutPath) > maxPathBytes) return yield* invalidInput();
  const root = yield* fsTry(() => physicalPath(checkoutPath)).pipe(Effect.mapError(error =>
    absent(error) ? invalidInput() : unavailable()));
  const top = yield* git(root, ['rev-parse', '--path-format=absolute', '--show-toplevel'], { requireUtf8: true }).pipe(Effect.mapError(error =>
    code(error) === 128 ? invalidInput() : gitFailure(error)));
  const canonicalTop = yield* fsTry(() => physicalPath(gitLines(top)[0] ?? '')).pipe(Effect.mapError(unavailable));
  if (canonicalTop !== root) return yield* invalidInput();

  const issued = new WeakMap<Inspection, { absolute: string; identity: Identity }>();

  const inspect = Effect.fn('TraceDecay.readPolicy.inspect')(function* (path: string) {
    const request = requestComponents(root, path);
    if (request === null) return yield* invalidInput();
    const resolved = request === 'outside'
      ? { state: 'refused', class: 'outside' } as Resolved
      : yield* resolveRequest(root, request).pipe(Effect.mapError(error =>
        error instanceof ReadPolicyError ? error : unavailable()));
    const link = 'link' in resolved && resolved.link ? { link: true as const } : {};
    if (resolved.state === 'refused') return Object.freeze({ path, class: resolved.class, ...link }) as Inspection;
    if (resolved.state === 'new-editor-file') return yield* invalidInput();
    const value = yield* classOf(root, projectFolder ?? root, resolved.relative);
    const inspection: Inspection = Object.freeze({ path, class: value, ...link });
    if (readable(value)) issued.set(inspection, { absolute: resolved.absolute, identity: resolved.identity });
    return inspection;
  });

  const read = (inspection: Inspection) => Effect.suspend(() => {
    if (!readable(inspection?.class)) return Effect.fail(inspection?.class ? refusal(inspection.class) : invalidInput());
    const pinned = issued.get(inspection);
    if (!pinned) return Effect.fail(invalidInput());
    return readPinned(pinned.absolute, pinned.identity);
  });

  const admitEditor = Effect.fn('TraceDecay.readPolicy.admitEditor')(function* (path: string) {
    if (!validEditorPath(path)) return yield* invalidInput();
    const resolved = yield* resolveRequest(root, path.split('/'), true).pipe(Effect.mapError(error =>
      error instanceof ReadPolicyError ? error : unavailable()));
    if (resolved.state === 'refused') return yield* refusal(resolved.class);
    const value = yield* classOf(root, projectFolder ?? root, resolved.relative, resolved.state === 'new-editor-file');
    if (!readable(value)) return yield* refusal(value);
  });

  return {
    checkoutPath: root,
    classify: path => Effect.map(inspect(path), inspection => inspection.class),
    inspect,
    read,
    readAllowed: path => Effect.flatMap(inspect(path), read),
    admitEditor,
  } satisfies ReadPolicy & { admitEditor(path: string): Effect.Effect<void, ReadPolicyError> };
});
