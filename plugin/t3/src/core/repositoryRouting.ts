// Which registered checkout a thread read answers for, and whether a decision may be saved against it. Pure, so the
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

type Answer =
  | { readonly state: 'ready'; readonly worktree: string; readonly digest: string }
  | { readonly state: string };

/**
 * Whether a decision may cite these bytes. The answer comes from the checkout the decision names, so another
 * repository's file at the same path can never vouch for it. An engine that cannot answer refuses the save.
 */
export function citationVerdict(
  answer: Answer, citation: { readonly worktree: string; readonly digest: string },
): 'saved' | 'conflict' | 'unavailable' {
  if (answer.state === 'unavailable' || answer.state === 'unindexed' || answer.state === 'repository-required') return 'unavailable';
  if (answer.state !== 'ready' || !('worktree' in answer)) return 'conflict';
  return answer.worktree === citation.worktree && answer.digest === citation.digest ? 'saved' : 'conflict';
}
