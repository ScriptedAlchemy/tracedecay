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
    name: 'a file with too many facts loses all of them',
    file: 'fileIsolation.tla.ts',
    find: "result[i] === 'indexed' || result[i] === 'indexed in part'",
    replace: "result[i] === 'indexed'",
    breaks: 'oneFailureCannotLoseAnotherFile',
  },
  {
    name: 'left out facts are not mentioned',
    file: 'fileIsolation.tla.ts',
    find: "result[i] = input === 'facts limit' ? 'indexed in part' : 'indexed';",
    replace: "result[i] = 'indexed';",
    breaks: 'eachOmissionHasAReason',
  },
  {
    name: 'publication does not wait for the other files',
    file: 'fileIsolation.tla.ts',
    find: ' || result[1] === \'pending\' || result[2] === \'pending\') return;',
    replace: ') return;',
    breaks: 'oneFailureCannotLoseAnotherFile',
  },
];
