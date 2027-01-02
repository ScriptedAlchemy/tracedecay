const stamps = '../src/core/heldStamps.ts';
export default [
  {
    name: 'the stamp is taken after T3 searched',
    file: 'heldSearch.tla.ts',
    provenBy: '../test/model/heldAnswers.test.ts',
    find: 'answer = { stamp: before, content: said };',
    replace: 'answer = { stamp: disk, content: said };',
    breaks: 'whatT3SaidHoldsForTheSameStamp',
  },
  {
    name: 'two files without a stamp count as unchanged',
    file: stamps,
    find: 'Boolean(now) && ',
    replace: '',
    breaks: 'aQuestionWithoutSearchUsesWhatHolds',
  },
  {
    name: 'any stamp keeps the answer',
    file: stamps,
    find: ' && now === kept',
    replace: '',
    breaks: 'aQuestionWithoutSearchUsesWhatHolds',
  },
];
