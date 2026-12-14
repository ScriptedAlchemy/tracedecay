import { Group, Vector3 } from 'three';
import { buildHome, type HomeStyle } from '../../src/workspaces/agents/squad/village/architecture.ts';
import { atlas } from '../../src/workspaces/agents/squad/village/atlas.ts';
import { gardenSpirit, riverboat } from '../../src/workspaces/agents/squad/village/crafts.ts';
import { creature } from '../../src/workspaces/agents/squad/village/creatures.ts';
import { folderLandmark } from '../../src/workspaces/agents/squad/village/estateLayout.ts';
import { fileBuilding, folderBuilding } from '../../src/workspaces/agents/squad/village/fileStreet.ts';
import { lots } from '../../src/workspaces/agents/squad/village/geography.ts';
import { houseNames } from '../../src/workspaces/agents/squad/village/history.ts';
import { landmark, landscape } from '../../src/workspaces/agents/squad/village/landscape.ts';
import { appleTree } from '../../src/workspaces/agents/squad/village/signals.ts';

export interface Options {
  model: string;
  seed: number;
  stage: Parameters<typeof buildHome>[3];
  verified: boolean;
  path: string;
  files: number;
  part?: string;
  size: number;
}

export default function build(root: Group, { model, seed, stage, verified, path, files }: Options) {
  if (Object.hasOwn(houseNames, model)) {
    buildHome(root, model as HomeStyle, seed, stage, verified);
    return;
  }
  const extension = path.match(/\.[^./]+$/)?.[0] ?? '';
  switch (model) {
    case 'folder': {
      const entry = { path, extension, folder: true, files, changed: 0 };
      const design = folderLandmark(entry);
      root.scale.setScalar(design.scale);
      folderBuilding(root, design, seed);
      break;
    }
    case 'file':
      fileBuilding(root, { path, extension, folder: false, files: 1, changed: 0 }, seed);
      break;
    case 'resident': {
      const actor = creature(seed % 4, seed);
      actor.pose(0, true, false, false);
      root.add(actor.root);
      break;
    }
    case 'boat':
      riverboat(root, 'open', seed);
      break;
    case 'spirit':
      gardenSpirit(root, seed);
      break;
    case 'tree':
      appleTree(root, 0, 0);
      break;
    case 'landscape':
      root.add(landscape(lots(6), seed));
      break;
    case 'atlas': {
      const chart = atlas(6, seed, new Vector3(), 36, 28);
      root.add(chart.surface);
      chart.positions.forEach((position, i) => {
        const lot = new Group();
        lot.position.copy(position);
        lot.scale.setScalar(chart.scale);
        landmark(lot, (Object.keys(houseNames) as HomeStyle[])[i]!, seed + i);
        root.add(lot);
      });
      break;
    }
    default:
      throw new Error('Unknown model "' + model + '". Run with --list for available models.');
  }
}
