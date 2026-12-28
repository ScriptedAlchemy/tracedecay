export default [
  {
    name: 'the stamp is taken after T3 read the file',
    file: 'heldWords.tla.ts',
    find: '  stamps[target] = noted;\n',
    replace: '  stamps[target] = disk[target];\n',
    breaks: 'aFileWithItsStampHasItsWords',
  },
  {
    name: 'the reader keeps the stamp of a file that the addon forgot',
    file: 'heldWords.tla.ts',
    find: "  stamps[file] = 'none';\n",
    replace: '',
    breaks: 'aFileWithItsStampHasItsWords',
  },
  {
    name: 'each question starts over',
    file: 'heldWords.tla.ts',
    find: '  stamps[target] = noted;\n',
    replace: "  stamps = ['none', 'none'];\n  stamps[target] = noted;\n",
    breaks: 'everyQuestionBringsTheAnswerCloser',
  },
];
