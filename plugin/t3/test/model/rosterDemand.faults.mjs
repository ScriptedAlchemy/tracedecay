const file = '../../src/core/scanRules.ts';

export default [
  { name: 'a read that began before the question answers it', file,
    find: 'want.at <= readAt && current(want.threadId)', replace: 'current(want.threadId)',
    breaks: 'anAnswerIsAsNewAsItsQuestion' },
  { name: 'a thread that could not be read answers', file,
    find: 'threadId === null ? unread.size === 0 : !unread.has(threadId);', replace: 'true;',
    breaks: 'anUnreadThreadAnswersNobody' },
  { name: 'the window answers for a thread that it names', file,
    find: '!members.has(threadId) && ', replace: '', breaks: 'anAnswerIsAsNewAsItsQuestion' },
  { name: 'every waiting reader is answered', file,
    find: '.filter(want => answers(want, readAt, current))', replace: '', breaks: 'anAnswerIsAsNewAsItsQuestion' },
  { name: 'the roster stays ready while paused', file,
    find: "woke === 'asked' || woke === 'due' ?", replace: "woke !== 'changed' ?", breaks: 'aPausedRosterIsNeverReady' },
  { name: 'a lease never runs out', file,
    find: 'until <= now;', replace: 'until < now;', breaks: 'nothingIsReadUnasked' },
];
