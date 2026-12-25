// Placeholder: one fault in the model itself, until its imported source has faults.
export default [
  {
    name: 'a resumed scan forgets the changes it owes',
    file: 'scanResume.tla.ts',
    find: 'changed: [feed.changed[0], feed.changed[1]], fresh: false };',
    replace: 'changed: [false, false], fresh: false };',
    breaks: 'nothingIsSkipped',
  },
];
