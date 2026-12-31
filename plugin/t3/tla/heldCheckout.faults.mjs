const file = '../src/core/checkoutScope.ts';
export default [
  {
    name: 'a new record of the thread refuses the read',
    file,
    find: '  openWorkspace(after) && after.workspaceRoot',
    replace: '  after.revision === before.revision && openWorkspace(after) && after.workspaceRoot',
    breaks: 'anUnchangedCheckoutIsShown',
  },
  {
    name: 'the repository is not looked up again',
    file,
    find: `after.worktreePath === before.worktreePath &&
  repositoryRoot(after, repository) === repositoryRoot(before, repository);`,
    replace: 'after.worktreePath === before.worktreePath;',
    breaks: 'aChangedCheckoutIsNeverShown',
  },
  {
    name: 'a thread that moved to a worktree still gets the old answer',
    file,
    find: ' && after.worktreePath === before.worktreePath &&',
    replace: ' &&',
    breaks: 'aChangedCheckoutIsNeverShown',
  },
  {
    name: 'an archived thread still gets an answer',
    file,
    find: '!workspace.projectArchived && !workspace.threadArchived &&',
    replace: '!workspace.projectArchived &&',
    breaks: 'aChangedCheckoutIsNeverShown',
  },
];
