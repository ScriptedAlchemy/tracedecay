const file = '../src/lcm/personPage.ts';
export default [
  {
    name: 'skip the rest of a host page on a full result', file,
    find: 'if (offset < size) return { cursor, offset };', replace: '', breaks: 'everyPersonExactlyOnce',
  },
  {
    name: 'resume an old cursor after a phone steer', file,
    find: 'cursorRevision === undefined || cursorRevision === revision', replace: 'true', breaks: 'stalePageMustRestart',
  },
];
