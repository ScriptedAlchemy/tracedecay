import { lstat, readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import * as Effect from 'effect/Effect';
import { physicalPath } from './checkoutRoot.ts';
import { drain } from './codeEngines.ts';
import { jsonDigest } from './digest.ts';
import { git } from './git.ts';
import { readHead } from './workerSources.ts';

/**
 * The key of a checkout: where it stands in its project. The
 * project's own folder is ''. A checkout inside it is known by its path from
 * that folder, so moving the project keeps every key. A checkout elsewhere is
 * known by its full path. Both roots must be canonical.
 */
export function memberKey(project: string, root: string) {
  const path = relative(project, root);
  if (!path) return '';
  const outside = path === '..' || path.startsWith('..' + sep) || isAbsolute(path);
  return jsonDigest(outside ? ['outside', root] : ['inside', path.split(sep).join('/')]);
}

/** The physical Git folder. It outlives a move on the same disk, and its worktrees share it. */
export const folderMark = Effect.fn('TraceDecay.folderMark')(function* (commonDirectory: string) {
  // The device number is left out. It can change when a drive is mounted again.
  const { ino, birthtimeNs } = yield* drain(() => lstat(commonDirectory, { bigint: true }));
  return jsonDigest(['checkout', String(ino), String(birthtimeNs)]);
});

/** Whether a repository holds a commit. Only a clear answer counts: a slow or failed read is an error. */
export const holdsCommit = (root: string, commit: string) => git(root, ['rev-parse', '--quiet', '--verify', '--end-of-options', commit + '^{commit}']).pipe(
  Effect.as(true), Effect.catchIf(error => error.code === 1, () => Effect.succeed(false)));

/** Where a remote or a local repository keeps the work that stays, likeliest first. */
const mainlines = ['refs/remotes/origin/HEAD', 'refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/heads/main', 'refs/heads/master'];
/** Commits to recognise a repository by: one of its default branch, which outlives a squashed one, and the one checked out. */
export const markCommits = Effect.fn('TraceDecay.markCommits')(function* (root: string) {
  const listed = yield* git(root, ['for-each-ref', '--format=%(refname) %(objectname)', ...mainlines]);
  const refs = new Map(listed.split('\n').filter(Boolean).map(line => line.split(' ') as [ref: string, commit: string]));
  const mainline = mainlines.find(ref => refs.has(ref));
  return [...new Set([mainline && refs.get(mainline), yield* readHead(root)])].filter((commit): commit is string => !!commit);
});
/** A shallow clone lacks most commits of its own history. */
export const isShallow = (root: string) => git(root, ['rev-parse', '--is-shallow-repository']).pipe(Effect.map(answer => answer.trim() !== 'false'));

/** Whether a checkout is a linked worktree, whose repository has its main folder elsewhere. */
export const isLinked = (root: string, commonDirectory: string) => drain(async signal => {
  const pointer = join(root, '.git');
  if ((await lstat(pointer)).isDirectory()) return false;
  signal.throwIfAborted();
  const [, named] = /^gitdir: ([^]+?)[\r\n]*$/.exec(await readFile(pointer, { encoding: 'utf8', signal })) ?? [];
  return !named || await physicalPath(resolve(root, named)) !== commonDirectory;
});
