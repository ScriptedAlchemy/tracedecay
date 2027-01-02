const state = '../../../dashboard/src/workspaces/agents/squad/agentState.ts';
const step = '../src/omittedStep.ts';
const place = '../../../dashboard/src/workspaces/agents/squad/village/workPlace.ts';
export default [
  {
    name: 'a running call outranks the request that stops it',
    file: state,
    find: "if (requests > 0) return 'needs-you';",
    replace: "if (requests > 0 && !active.length) return 'needs-you';",
    breaks: 'aRequestOutranksEveryActivity',
  },
  {
    name: 'a request that names no agent stops nobody',
    file: state,
    find: '[implicated?.actorId, threadActor(owner.threadId)]',
    replace: '[implicated?.actorId]',
    breaks: 'aRequestOutranksEveryActivity',
  },
  {
    name: 'the newest request comes first',
    file: state,
    find: 'byWait(a.asked, b.asked)',
    replace: 'byWait(b.asked, a.asked)',
    breaks: 'whoeverWaitedLongestComesFirst',
  },
  {
    name: 'a search hides the edit before it',
    file: place,
    find: 'return { running, finished: edits };',
    replace: 'return { running, finished: [] };',
    breaks: 'aFinishedEditPlacesItsAgent',
  },
  {
    name: 'an older edit stands in for a lost one',
    file: place,
    find: 'actor.editsIncomplete ? [] : ',
    replace: '',
    breaks: 'aLostEditPlacesNobody',
  },
  {
    name: 'an edit whose step T3 keeps no node for belongs to nobody',
    file: step,
    find: 'if (item.nodeId === null || ',
    replace: 'if (item.nodeId !== null || ',
    breaks: 'anUnfinishedEditSaysSo',
  },
  {
    name: 'an unfinished edit proves a bench',
    file: place,
    find: 'if (completed(file) && ',
    replace: 'if (',
    breaks: 'onlyAFinishedEditProvesABench',
  },
  {
    name: 'an unfinished edit is not told from a finished one',
    file: place,
    find: "'Editing now'",
    replace: "'Last edit'",
    breaks: 'anUnfinishedEditSaysSo',
  },
];
