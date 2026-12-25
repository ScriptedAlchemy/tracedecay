export default [
  {
    name: 'a refresh keeps only walks to an open door',
    file: 'guidedWalk.tla.ts',
    find: 'walking = walking && stands();',
    replace: 'walking = walking && to === \'door\' && opened;',
    breaks: 'aWalkEndsAtItsDestinationOrWithoutOne',
  },
  {
    name: 'a refresh never ends a walk',
    file: 'guidedWalk.tla.ts',
    find: 'walking = walking && stands();',
    replace: '',
    breaks: 'noWalkLeadsNowhere',
  },
];
