const time = '../src/core/walkTime.ts';
export default [
  { name: 'a walk without a user is answered', file: time, find: "empty ? 'timeout' as const : 'answered' as const", replace: "'answered' as const",
    breaks: 'noAnswerWithoutLooking' },
  { name: 'the first round stops with the later ones', file: time, find: '(empty ? wordMs : walkMs)', replace: 'walkMs',
    breaks: 'onlyALateWalkFails' },
  { name: 'every round may start as late as the first', file: time, find: '(empty ? wordMs : walkMs)', replace: 'wordMs',
    breaks: 'aWalkWithAUserEndsEarly' },
  { name: 'a search starts that ends too late', file: time, find: 'began - asked + took <= budget',
    replace: 'began - asked <= budget', breaks: 'everyReplyIsInTime' },
];
