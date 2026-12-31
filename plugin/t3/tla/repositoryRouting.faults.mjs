const fault = (name, find, replace, breaks) => ({ name, file: '../src/core/repositoryRouting.ts', find, replace, breaks });
export default [
  fault('a symlinked folder is compared by its literal path',
    'row.root === folder.path || row.physical === folder.physical', 'row.root === folder.path', 'theThreadsOwnRepositoryAnswers'),
  fault('a plain folder is read as the checkout, as before routing',
    'if (!rows.length || folder.git)', 'if (rows.length >= 0)', 'aLoneRepositoryAnswers'),
  fault('the first of several repositories is guessed',
    'if (rows.length === 1)', 'if (rows.length >= 1)', 'severalRepositoriesAreNeverGuessed'),
  fault('an unregistered checkout yields to a listed repository',
    'if (!rows.length || folder.git)', 'if (!rows.length)', 'anUnregisteredCheckoutAnswersForItself'),
  fault('a withdrawn ID falls back to the thread checkout',
    'if (repository !== undefined) {', 'if (repository !== undefined && rows.some(row => row.id === repository)) {', 'anExplicitIdIsExact'),
];
