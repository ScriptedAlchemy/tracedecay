// The project determines climate and tree form independently of roster order.
// Districts and their workshops are free to change within this landscape.
const lands = [
  {
    name: 'Meadow',
    grass: ['#315954', '#649556', '#a4b953', '#70964c', '#2a6058'],
    water: ['#4dbfb6', '#309cad', '#298694'],
    road: '#f4cb8c',
    crowns: [0, 1, 2, 3],
  },
  {
    name: 'Highlands',
    grass: ['#213f50', '#387267', '#69a17c', '#598c74', '#234b5e'],
    water: ['#57b5ca', '#3b82b8', '#345893'],
    road: '#e3bb93',
    crowns: [1, 1, 0, 2],
  },
  {
    name: 'Amberwood',
    grass: ['#60443c', '#9d6134', '#c6a349', '#a47c42', '#575845'],
    water: ['#77c7ad', '#4e9e96', '#357686'],
    road: '#ffdc9c',
    crowns: [2, 0, 2, 3],
  },
  {
    name: 'Rosewood',
    grass: ['#4b4463', '#797586', '#a7a672', '#837185', '#544363'],
    water: ['#88c4d2', '#589bba', '#4e749f'],
    road: '#ffd6ad',
    crowns: [3, 1, 3, 0],
  },
  {
    name: 'Saltmarsh',
    grass: ['#163c48', '#247362', '#82b690', '#35816c', '#194352'],
    water: ['#51c6ba', '#2388a4', '#225d87'],
    road: '#e6ce9c',
    crowns: [1, 0, 1, 3],
  },
];
export function region(seed: number) {
  const first = Math.imul(seed ^ (seed >>> 16), 0x45d9f3b);
  const next = Math.imul(first ^ (first >>> 16), 0x45d9f3b);
  const mixed = (next ^ (next >>> 16)) >>> 0;
  const land = lands[mixed % lands.length]!;
  const tree = (mixed >>> 5) % 3;
  return { ...land, tree, title: land.name + ' · ' + ['Oak', 'Fir', 'Willow'][tree] + ' valley' };
}
