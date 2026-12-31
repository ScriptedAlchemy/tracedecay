/** A checkout this thread may read. The default one has no `repository`. */
export interface ReadableCheckout { readonly worktree: string; readonly repository?: string }

/**
 * Where to check a citation: the readable checkout that it names. The default one answers for every other citation,
 * and its own worktree then shows that the citation belongs elsewhere.
 */
export function citedRepository(worktree: string, own: string, repositories: readonly Required<ReadableCheckout>[]): string | undefined {
  return worktree === own ? undefined : repositories.find(row => row.worktree === worktree)?.repository;
}

interface Held { readonly worktree: string; readonly digest: string }

/** A saved decision cites one checkout's bytes. It matches only that checkout's current file. */
export function citationSource(item: Held, current: Held | null): 'matching' | 'changed' | 'other-worktree' | 'unavailable' {
  if (!current) return 'unavailable';
  if (item.worktree !== current.worktree) return 'other-worktree';
  return item.digest === current.digest ? 'matching' : 'changed';
}
