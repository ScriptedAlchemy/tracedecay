export default [
  {
    name: 'a failed middle file discards its healthy neighbors',
    file: 'fileIsolation.tla.ts',
    find: 'sealed = true;',
    replace: 'if (result[1] !== \'indexed\') saved = [false, false, false];\n  sealed = true;',
    breaks: 'oneFailureCannotLoseAnotherFile',
  },
  {
    name: 'the work limit is checked one unit late',
    file: 'fileIsolation.tla.ts',
    find: 'if (spent[i] === limit)',
    replace: 'if (spent[i] > limit)',
    breaks: 'workStaysBounded',
  },
  {
    name: 'a facts limit is published as indexed',
    file: 'fileIsolation.tla.ts',
    find: 'if (input === \'parse failed\' || input === \'facts limit\') result[i] = input;',
    replace: 'if (input === \'parse failed\') result[i] = input;',
    breaks: 'oneFailureCannotLoseAnotherFile',
  },
  {
    name: 'publication does not wait for the other files',
    file: 'fileIsolation.tla.ts',
    find: ' || result[1] === \'pending\' || result[2] === \'pending\') return;',
    replace: ') return;',
    breaks: 'oneFailureCannotLoseAnotherFile',
  },
];
