export default [
  {
    name: 'a file left out is not named',
    file: 'factsTransfer.tla.ts',
    find: 'states[i] = \'left out\';\n    named[i] = true;',
    replace: 'states[i] = \'left out\';',
    breaks: 'everyFileIsKeptOrNamed',
  },
  {
    name: 'an unread file is not named',
    file: 'factsTransfer.tla.ts',
    find: 'if (sizes[0] === 0) named[0] = true;',
    replace: '',
    breaks: 'everyFileIsKeptOrNamed',
  },
  {
    name: 'the limit ignores the size being admitted',
    file: 'factsTransfer.tla.ts',
    find: 'if (used + sizes[i] <= limit) {',
    replace: 'if (used <= limit) {',
    breaks: 'transferStaysBounded',
  },
  {
    name: 'files are admitted in any order, not smallest first',
    file: 'factsTransfer.tla.ts',
    find: 'if (done || !smallest(i)) return;',
    replace: 'if (done || !open(i)) return;',
    breaks: 'aLargeFileCannotEvictASmallerOne',
  },
];
