const rule = '../../../dashboard/src/workspaces/agents/squad/village/walkDestination.ts';
export default [
  {
    name: 'a door counts only once its street is on the map',
    file: rule,
    find: ' || focused(to)',
    replace: '',
    breaks: 'aWalkEndsAtItsDestinationOrWithoutOne',
  },
  {
    name: 'a gate stands without its project',
    file: rule,
    find: 'gates.includes(to)',
    replace: "to.startsWith('gate:')",
    breaks: 'noWalkLeadsNowhere',
  },
  {
    name: 'the square loses its landmarks',
    file: rule,
    find: 'civic.has(to) || ',
    replace: '',
    breaks: 'aWalkEndsAtItsDestinationOrWithoutOne',
  },
  {
    name: 'a refresh never ends a walk',
    file: rule,
    find: '(destinationStands(to, reachable) || waiting)',
    replace: 'true',
    breaks: 'noWalkLeadsNowhere',
  },
];
