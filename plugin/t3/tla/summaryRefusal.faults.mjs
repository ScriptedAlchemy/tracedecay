const model = 'summaryRefusal.tla.ts';
const rule = '../src/lcm/summaryRefusal.ts';
export default [
  {
    file: rule, name: 'a request T3 refused before sending is skipped as possibly sent',
    find: 'task.reserved && !unsent', replace: 'task.reserved',
    breaks: 'onlyASentRequestIsSkipped',
  },
  {
    file: rule, name: 'a refused request keeps its hourly count',
    find: 'const refund = unsent && task.reserved;', replace: 'const refund = false;',
    breaks: 'hourlyCountMatchesMarks',
  },
  {
    file: rule, name: 'every refusal asks for another task',
    find: 'retried: task.again', replace: 'retried: false',
    breaks: 'boundedTasks',
  },
  {
    file: rule, name: 'a refusal before sending waits for the next turn',
    find: "next: retry === 'retry' ? 'again' : 'wait'", replace: "next: 'wait'",
    breaks: 'oneChangeStillPublishes',
  },
  {
    file: model, outside: 'T3 checks the thread again after the mark',
    name: 'T3 sends without its last check of the thread',
    find: "  if (revision !== seen) return unanswered({ state: 'uncertain', code: 'stale', notSent: true });\n", replace: '',
    breaks: 'neverSendsForAChangedThread',
  },
];
