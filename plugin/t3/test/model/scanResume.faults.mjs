const file = '../../src/core/scanRules.ts';

export default [
  { name: 'a resume takes a new boundary', file,
    find: 'cursor: scan.cursor, watermark: scan.watermark', replace: "cursor: owed['cursor'], watermark: scan.watermark",
    breaks: 'nothingIsSkipped' },
  { name: 'progress is saved one thread ahead', file,
    find: 'present[ordered - 1]!', replace: 'present[ordered]!', breaks: 'savedProgressIsTrue' },
  { name: 'progress is saved before the departed threads are done', file,
    find: 'if (!pass.departed.every(id => done.has(id))) return { ordered };', replace: '', breaks: 'savedProgressIsTrue' },
  { name: 'events that T3 deleted are ignored', file,
    find: "if (!owed || owed.completeness === 'resync-required') return;", replace: 'if (!owed) return;',
    breaks: 'aScanIsResumedOnlyWithItsEvents' },
  { name: 'a resume forgets the saved progress', file,
    find: "after: scan.after ?? '',", replace: "after: '',", breaks: 'aSavedThreadIsNotReadAgain' },
  { name: 'rows of an old format are followed', file,
    find: 'saved.rowFormat === rowFormat ? saved.cursor : null', replace: 'saved.cursor',
    breaks: 'aFollowedRosterHasNoOldRows' },
  { name: 'a scan of an old format is resumed', file,
    find: 'saved?.scan?.rowFormat === rowFormat ? saved.scan : undefined', replace: 'saved?.scan',
    breaks: 'nothingIsSkipped' },
];
