const file = 'walkDeadline.tla.ts';
const time = '../src/core/walkTime.mjs';
export default [
  { name: 'a walk without a user is answered', file, find: "phase = empty() ? 'timeout' : 'answered';", replace: "phase = 'answered';",
    breaks: 'noAnswerWithoutLooking' },
  { name: 'the first round stops with the later ones', file: time, find: '(empty ? wordMs : walkMs)', replace: 'walkMs',
    breaks: 'onlyALateWalkFails' },
  { name: 'every round may start as late as the first', file: time, find: '(empty ? wordMs : walkMs)', replace: 'wordMs',
    breaks: 'aWalkWithAUserEndsEarly' },
  { name: 'a search starts that ends too late', file: time, find: 'began - asked + took <= budget',
    replace: 'began - asked <= budget', breaks: 'everyReplyIsInTime' },
];
