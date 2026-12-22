import { lstat } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import * as Effect from 'effect/Effect';
import { git } from './git.mjs';
import { digest } from './workerSources.mjs';

/**
 * The key a checkout's map is saved under: where it stands in its project. The
 * project's own folder is ''. A checkout inside it is known by its path from
 * that folder, so moving the project keeps every key. A checkout elsewhere is
 * known by its full path. Both roots must be canonical.
 */
export function memberKey(project, root) {
  const path = relative(project, root);
  if (!path) return '';
  const outside = path === '..' || path.startsWith('..' + sep) || isAbsolute(path);
  return digest(JSON.stringify(outside ? ['outside', root] : ['inside', path.split(sep).join('/')]));
}

/** The physical Git folder. It outlives a move on the same disk, and its worktrees share it. */
export const folderMark = Effect.fn('TraceDecay.folderMark')(function* (commonDirectory) {
  // The device number is left out. It can change when a drive is mounted again.
  const { ino, birthtimeNs } = yield* Effect.tryPromise(() => lstat(commonDirectory, { bigint: true }));
  return digest(JSON.stringify(['checkout', String(ino), String(birthtimeNs)]));
});

/** Whether a repository holds a commit. Only a clear answer counts: a slow or failed read is an error. */
export const holdsCommit = (root, commit) => git(root, ['rev-parse', '--quiet', '--verify', '--end-of-options', commit + '^{commit}']).pipe(
  Effect.as(true), Effect.catchIf(error => error.code === 1, () => Effect.succeed(false)));
