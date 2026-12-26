export default [
  {
    name: 'an emptied room stays in the file total',
    file: 'textBudget.tla.ts',
    find: '    text = spent;\n',
    replace: '',
    breaks: 'theTotalCountsOnlyWhatIsKept',
  },
  {
    name: 'an emptied room keeps its steps',
    file: 'textBudget.tla.ts',
    find: 'kept[room] = 0;',
    replace: '',
    breaks: 'theTotalCountsOnlyWhatIsKept',
  },
  {
    name: 'the limit is checked one unit late',
    file: 'textBudget.tla.ts',
    find: 'if (text + 1 > limit) {',
    replace: 'if (text > limit) {',
    breaks: 'memoryStaysWithinTheLimit',
  },
  {
    name: 'an emptied room gives no reason',
    file: 'textBudget.tla.ts',
    find: 'reasons[room] = true;',
    replace: '',
    breaks: 'anEmptiedRoomSaysWhy',
  },
  {
    name: 'a drawn room is rolled back with the next one',
    file: 'textBudget.tla.ts',
    find: 'states[room] = \'drawn\';\n  spent = text;',
    replace: 'states[room] = \'drawn\';',
    breaks: 'theTotalCountsOnlyWhatIsKept',
  },
];
