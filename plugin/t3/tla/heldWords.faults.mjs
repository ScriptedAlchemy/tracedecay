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
    replace: "  if (replacement !== 'none') stamps[file] = 'none';\n",
    breaks: 'aFileWithItsStampHasItsWords',
  },
  {
    name: 'an editor replaces the words but the reader still claims the hosted version',
    file: 'heldWords.tla.ts',
    find: "  stamps[file] = 'none';\n",
    replace: "  if (replacement !== 'editor') stamps[file] = 'none';\n",
    breaks: 'aFileWithItsStampHasItsWords',
  },
  {
    name: 'each question starts over',
    file: 'heldWords.tla.ts',
    find: '  stamps[target] = noted;\n',
    replace: "  stamps = ['none', 'none'];\n  stamps[target] = noted;\n",
    breaks: 'everyQuestionBringsTheAnswerCloser',
  },
  {
    name: 'any kept stamp counts as current',
    file: '../src/core/heldStamps.mjs',
    find: ' && now === kept',
    replace: '',
    breaks: 'reusedWordsMatchTheFiles',
  },
];
