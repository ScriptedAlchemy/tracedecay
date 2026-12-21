import * as T from 'three';
import { batch, group, shape } from './models.ts';
import { brush } from './paint.ts';
import { region } from './region.ts';
import { creekWater, creeksBetween } from './streetCreeks.ts';
import { streetTree } from './streetTrees.ts';
import { surface } from './surfaces.ts';
import { foliage } from './town.ts';
import { meadowClump } from './vegetation.ts';

type GroundVertex = (row: number, column: number) => T.Vector3;

const stone = new T.IcosahedronGeometry(1, 0);
stone.userData.shared = true;
const copper = ['#59452e', '#815b32', '#a07c3f', '#bb974d', '#dbc176'];
const silver = ['#28483b', '#3b624f', '#55926b', '#80ad7e', '#aec89a'];
const groves = [
  { name: 'copper-oaks', kind: 0, colors: copper, trees: 4, rocks: 3 },
  { name: 'fir-copse', kind: 1, colors: foliage[0]!, trees: 5, rocks: 2 },
  { name: 'exposed-ledge', kind: 0, colors: foliage[2]!, trees: 1, rocks: 8 },
  { name: 'silver-willows', kind: 2, colors: silver, trees: 3, rocks: 2 },
] as const;

export function streetPlanting(parent: T.Group, seed: number, start: number, span: number, at: GroundVertex) {
  const garden = group(parent);
  garden.name = 'street-meadow';
  const land = region(seed);

  function rock(root: T.Group, position: T.Vector3, size: number, turn: number, wet = false) {
    const ledge = shape(root, stone, surface('stone'), position.x, position.y - size * .18, position.z,
      size * 1.36, size * (wet ? .38 : .68), size * .9);
    ledge.userData.tint = wet ? '#717e76' : turn < 2 ? '#887968' : '#ac9780';
    ledge.rotation.y = turn;
  }

  function grove(lane: number, side: number, edge: number, occupied: boolean) {
    const stamp = seed ^ Math.imul(lane * side, 0x92d783);
    const random = brush(stamp);
    const style = groves[Math.floor(random() * groves.length)]!;
    const root = group(garden);
    root.name = style.name;
    // Give whole crowns room beyond the last foundation or avenue. Offset
    // the stand as a unit and stagger its trunks instead of lining the lane.
    const center = lane - start + Math.floor((random() - .5) * 6);
    const first = side < 0 && occupied ? 4 : 6;
    const spread = Math.floor(random() * 3);
    for (let i = 0; i < style.trees; i++) {
      const row = center + [0, 3, -2, -4, 2][i]!;
      const col = edge + side * (first + spread + (i * 2) % 3);
      const tree = streetTree(root, style.name === 'exposed-ledge' ? land.tree : style.kind, stamp ^ i, style.colors);
      tree.position.copy(at(row, col));
      tree.position.y -= .09;
      tree.scale.setScalar((i === 0 ? 1.28 : .78) + random() * .38);
    }
    const rise = edge + side * (first - 2);
    for (let i = 0; i < style.rocks; i++) {
      const row = center + (i % 2 ? -1 : 1) * Math.floor((i + 1) / 2);
      rock(root, at(row, rise + side * (i % 3)), .65 + random() * .64, random() * Math.PI);
    }
    for (let i = 0; i < 4; i++) {
      const flower = meadowClump(root, stamp ^ i, i % 3 === 0);
      flower.position.copy(at(center + 2 - i, rise + side * (i % 2)));
      flower.position.y -= .04;
    }
  }

  function banks() {
    for (const creek of creeksBetween(start - 4, start + span + 4)) {
      for (const side of [-1, 1]) {
        const row = creek - start + side * 3;
        if (row < 0 || row >= span) continue;
        const stamp = seed ^ Math.imul(creek * side, 0x3b1ef7);
        const random = brush(stamp);
        const root = group(garden);
        root.name = 'creek-edge-planting';
        // Keep the bridge and spring pool open. These pockets sit on the
        // sampled banks, well to either side of the avenue's parapets.
        for (const column of [-10, -8, -7, -5, 4, 5, 7]) {
          const shore = at(row, column);
          if (shore.y < creekWater(creek)) continue;
          rock(root, shore, .3 + random() * .36, random() * Math.PI, true);
          const reeds = meadowClump(root, stamp ^ column, column % 2 === 0);
          reeds.position.copy(at(row + side, column));
          reeds.scale.set(.9, 1.35, .95);
        }
      }
    }
  }

  function upstream(edge: number) {
    const random = brush(seed ^ 0x7ae2);
    const root = group(garden);
    root.name = 'quay-willow-grove';
    for (const [i, [row, col]] of ([[-7, 5], [-11, 7], [-13, 10], [-9, 11]] as const).entries()) {
      const tree = streetTree(root, 2, seed ^ i, silver);
      tree.position.copy(at(row, edge - col));
      tree.position.y -= .09;
      tree.scale.setScalar(.78 + random() * .48);
    }
  }

  return { grove, banks, upstream, finish: () => batch(garden) };
}
