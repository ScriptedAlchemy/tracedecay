const fault = (name, find, replace, breaks) => ({ name, file: '../src/captureSettled.ts', find, replace, breaks });
const settles = 'saved !== undefined && !(replaceable(saved) && hasText)';
export default [
  fault('a text delivery no longer fills a saved gap', "=> saved === 'gap'", '=> false', 'theSenderStopsOnlyWhenItsTextIsSettled'),
  fault('a resend overwrites a saved text', "=> saved === 'gap'", "=> saved !== 'redacted'", 'resendsWriteNothing'),
  fault('a resend overwrites a redacted row', "=> saved === 'gap'", "=> saved !== 'text'", 'aRedactionIsFinal'),
  fault('the last ownership check passes another checkout', 'now.project === admitted.project', 'now.project !== undefined',
    'onlyTheCheckedOwnerIsWritten'),
  fault('a timed out sender with text is told a gap settles it', settles, 'saved !== undefined', 'theSenderStopsOnlyWhenItsTextIsSettled'),
  fault('a timed out damaged delivery stops with nothing saved', settles, `!hasText || (${settles})`, 'aDamagedDeliveryStopsOnlyWhenItsGapIsSettled'),
  {
    name: 'admission ignores the writer lock',
    file: 'captureRecovery.tla.ts',
    outside: 'SQLite gives the writer lock to one connection',
    find: "if (phase[who] !== 'checked' || locked()) return;",
    replace: "if (phase[who] !== 'checked') return;",
    breaks: 'oneWriter',
  },
];
