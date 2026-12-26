export default [
  {
    name: 'a door counts only once its street is on the map',
    file: 'guidedWalk.tla.ts',
    find: '(onMap || read)',
    replace: 'onMap',
    breaks: 'aWalkEndsAtItsDestinationOrWithoutOne',
  },
  {
    name: 'a refresh keeps only walks to an open door',
    file: 'guidedWalk.tla.ts',
    find: 'walking = walking && stands();',
    replace: 'walking = walking && to === \'door\' && (onMap || read);',
    breaks: 'aWalkEndsAtItsDestinationOrWithoutOne',
  },
  {
    name: 'a refresh never ends a walk',
    file: 'guidedWalk.tla.ts',
    find: 'walking = walking && stands();',
    replace: '',
    breaks: 'noWalkLeadsNowhere',
  },
  {
    name: 'new streets keep the old door open',
    file: 'guidedWalk.tla.ts',
    find: `  if (refreshes === 2) return;
  doorStands = false;
  read = false;
  onMap = false;`,
    replace: `  if (refreshes === 2) return;
  doorStands = false;`,
    breaks: 'noWalkLeadsNowhere',
  },
];
