export default [
  {
    name: 'every citation is checked in the default checkout',
    file: '../src/core/citedCheckout.ts',
    find: 'return worktree === own ? undefined : repositories.find(row => row.worktree === worktree)?.repository;',
    replace: 'return undefined;',
    breaks: 'aReadableCheckoutIsChecked',
  },
  {
    name: 'a citation is checked in the first repository',
    file: '../src/core/citedCheckout.ts',
    find: 'repositories.find(row => row.worktree === worktree)?.repository',
    replace: 'repositories[0]?.repository',
    breaks: 'aReadableCheckoutIsChecked',
  },
  {
    name: 'the checkout that answered is not compared',
    file: '../src/core/citedCheckout.ts',
    find: "if (item.worktree !== current.worktree) return 'other-worktree';",
    replace: '',
    breaks: 'aMatchIsTheCitedFile',
  },
  {
    name: 'a repository that T3 withdrew is still asked',
    file: 'citedCheckout.tla.ts',
    outside: 'T3 lists the repositories that the thread may read',
    find: '.filter(id => registered[id])',
    replace: '',
    breaks: 'aMatchIsTheCitedFile',
  },
  {
    name: 'the bytes are not compared',
    file: '../src/core/citedCheckout.ts',
    find: "item.digest === current.digest ? 'matching' : 'changed'",
    replace: "'matching'",
    breaks: 'aMatchIsTheCitedFile',
  },
];
