const file = 'walkDeadline.tla.ts';
export default [
  { name: 'a walk without a user is answered', file, find: "phase = empty() ? 'timeout' : 'answered';", replace: "phase = 'answered';",
    breaks: 'noAnswerWithoutLooking' },
  { name: 'the first round stops with the later ones', file, find: '(empty() ? wordSeconds : walkSeconds)', replace: 'walkSeconds',
    breaks: 'onlyALateWalkFails' },
  { name: 'every round may start as late as the first', file, find: '(empty() ? wordSeconds : walkSeconds)', replace: 'wordSeconds',
    breaks: 'aWalkWithAUserEndsEarly' },
  { name: 'a search starts that ends too late', file, find: 'if (clock + took > wordSeconds) { stop(); return; }',
    replace: 'if (clock > wordSeconds) { stop(); return; }', breaks: 'everyReplyIsInTime' },
];
