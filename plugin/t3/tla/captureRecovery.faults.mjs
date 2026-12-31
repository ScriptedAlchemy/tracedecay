const rule = '../src/captureSettled.ts';
export default [
  {
    name: 'a text delivery no longer fills a saved gap',
    file: rule,
    find: "saved === 'gap' && hasText",
    replace: 'false',
    breaks: 'theSenderStopsOnlyWhenItsTextIsSettled',
  },
  {
    name: 'a gap fills a saved gap',
    file: rule,
    find: "saved === 'gap' && hasText",
    replace: "saved === 'gap'",
    breaks: 'resendsWriteNothing',
  },
  {
    name: 'a resend overwrites a redacted row',
    file: 'captureRecovery.tla.ts',
    find: "if (row === 'none' || fills)",
    replace: "if (row !== 'text' || fills)",
    breaks: 'aRedactionIsFinal',
  },
  {
    name: 'commit skips the second ownership check',
    file: 'captureRecovery.tla.ts',
    find: 'if (moved[who]) {',
    replace: 'if (false) {',
    breaks: 'onlyTheCheckedOwnerIsWritten',
  },
  {
    name: 'admission ignores the writer lock',
    file: 'captureRecovery.tla.ts',
    find: "if (phase[who] !== 'checked' || locked()) return;",
    replace: "if (phase[who] !== 'checked') return;",
    breaks: 'oneWriter',
  },
  {
    name: 'a timed out sender with text is told a gap settles it',
    file: 'captureRecovery.tla.ts',
    find: "const settled = row !== 'none' && !fillsGap(row, input[who] === 'text');",
    replace: "const settled = row !== 'none';",
    breaks: 'theSenderStopsOnlyWhenItsTextIsSettled',
  },
  {
    name: 'a timed out damaged delivery stops with nothing saved',
    file: 'captureRecovery.tla.ts',
    find: "const settled = row !== 'none' && !fillsGap(row, input[who] === 'text');",
    replace: "const settled = input[who] === 'damaged' || row === 'text' || row === 'redacted';",
    breaks: 'aDamagedDeliveryStopsOnlyWhenItsGapIsSettled',
  },
];
