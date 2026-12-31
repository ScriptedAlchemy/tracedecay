/** What T3 says about the calling thread and its folders. `revision` also moves with every message and tool call. */
export interface ThreadWorkspace {
  readonly cwd: string; readonly workspaceRoot: string; readonly worktreePath: string | null; readonly revision?: string;
  readonly projectArchived?: boolean; readonly threadArchived?: boolean; readonly projectDeleted?: boolean; readonly threadDeleted?: boolean;
  readonly repositories?: readonly { readonly id: string; readonly root: string }[] | undefined;
}

export const openWorkspace = (workspace: ThreadWorkspace) => workspace.cwd === (workspace.worktreePath ?? workspace.workspaceRoot) &&
  !workspace.projectArchived && !workspace.threadArchived && !workspace.projectDeleted && !workspace.threadDeleted;

export function repositoryRoot(workspace: ThreadWorkspace, repository?: string) {
  if (repository === undefined) return workspace.cwd;
  const matches = workspace.repositories?.filter(folder => folder.id === repository);
  return matches?.length === 1 ? matches[0]?.root : undefined;
}

/**
 * Whether a finished read still answers for the checkout where it began. The thread's revision says nothing about that:
 * an agent that makes two calls at once moves it during both.
 */
export const sameCheckout = (before: ThreadWorkspace, after: ThreadWorkspace, repository?: string) =>
  openWorkspace(after) && after.workspaceRoot === before.workspaceRoot && after.worktreePath === before.worktreePath &&
  repositoryRoot(after, repository) === repositoryRoot(before, repository);
