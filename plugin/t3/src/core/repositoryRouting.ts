// Which registered checkout a thread read answers for, and what a saved citation says about it. Pure, so the
// TLA model in plugin/t3/tla/repositoryRouting.tla.ts checks this exact code.

export type RegisteredCheckout = { readonly id: string; readonly root: string; readonly physical: string };
export type ThreadFolder = { readonly path: string; readonly physical: string; readonly git: boolean };

export type RepositorySelection =
  | {
    readonly state: 'selected'; readonly repository: string | undefined; readonly root: string;
    /** `own` and `thread` answer for the thread's checkout. `only` is the single repository in a plain folder. */
    readonly reason: 'explicit' | 'own' | 'only' | 'thread';
  }
  | { readonly state: 'unknown' | 'ambiguous' };

/**
 * An explicit ID must name one registered repository. Without one, the registered repository at the thread's folder
 * answers; T3 reports Git's resolved root, so a symlinked folder is compared by its physical path. An unregistered Git
 * folder answers for itself. A plain folder holding one repository answers for it, and one holding several needs an ID.
 */
export function chooseRepository(
  folder: ThreadFolder, rows: readonly RegisteredCheckout[], repository?: string,
): RepositorySelection {
  if (repository !== undefined) {
    const named = rows.filter(row => row.id === repository);
    return named.length === 1 ? { state: 'selected', repository, root: named[0]!.root, reason: 'explicit' } : { state: 'unknown' };
  }
  const own = rows.filter(row => row.root === folder.path || row.physical === folder.physical);
  if (own.length === 1) return { state: 'selected', repository: own[0]!.id, root: own[0]!.root, reason: 'own' };
  if (own.length > 1) return { state: 'ambiguous' };
  if (!rows.length || folder.git) return { state: 'selected', repository: undefined, root: folder.path, reason: 'thread' };
  if (rows.length === 1) return { state: 'selected', repository: rows[0]!.id, root: rows[0]!.root, reason: 'only' };
  return { state: 'ambiguous' };
}

export type CitationState = 'matching' | 'changed' | 'other-worktree' | 'unavailable';
type Cited = { readonly worktree: string; readonly digest: string };
/** A checkout's current file. A generated file can also hold the digest of the manifest impact named. */
export type HeldFile = Cited & { readonly path: string; readonly manifest?: string };

// A saved decision cites one checkout's bytes. It matches only that checkout's current file.
export function citationSource(item: Cited, current: Cited | null): CitationState {
  if (!current) return 'unavailable';
  if (item.worktree !== current.worktree) return 'other-worktree';
  return item.digest === current.digest ? 'matching' : 'changed';
}

export const heldSource = (citation: Cited, held: HeldFile | undefined) => citationSource(citation,
  held ? { worktree: held.worktree, digest: citation.digest === held.manifest ? held.manifest : held.digest } : null);

/**
 * A citation compared with the files several checkouts hold now. It names its checkout by worktree, so only that
 * checkout's file can match. A file that only other checkouts hold is `other-worktree`, as impact reports it there.
 */
export function citedState(citation: Cited & { readonly path: string }, files: readonly HeldFile[]): CitationState {
  const same = files.find(file => file.path === citation.path && file.worktree === citation.worktree);
  if (same) return heldSource(citation, same);
  return files.some(file => file.path === citation.path) ? 'other-worktree' : 'unavailable';
}
