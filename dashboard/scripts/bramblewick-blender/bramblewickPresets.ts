import { Group, MeshLambertMaterial } from 'three';
import { activities, stations, type Activity, type RecordedActivity } from '../../src/workspaces/agents/squad/village/activity.ts';
import { buildHome, type HomeStyle } from '../../src/workspaces/agents/squad/village/architecture.ts';
import { boatDesigns, gardenSpirit, riverboat } from '../../src/workspaces/agents/squad/village/crafts.ts';
import { creature } from '../../src/workspaces/agents/squad/village/creatures.ts';
import { folderLandmark } from '../../src/workspaces/agents/squad/village/estateLayout.ts';
import { fileBuilding, flag, folderBuilding } from '../../src/workspaces/agents/squad/village/fileStreet.ts';
import { operationBench, operationNames } from '../../src/workspaces/agents/squad/village/functionRoom.ts';
import { lots } from '../../src/workspaces/agents/squad/village/geography.ts';
import { houseNames } from '../../src/workspaces/agents/squad/village/history.ts';
import { courier, journeys } from '../../src/workspaces/agents/squad/village/journeys.ts';
import { landmark, landscape } from '../../src/workspaces/agents/squad/village/landscape.ts';
import type { OperatorAction } from '../../src/workspaces/agents/squad/village/operator.ts';
import { weather } from '../../src/workspaces/agents/squad/village/overgrowth.ts';
import { parcel } from '../../src/workspaces/agents/squad/village/parcels.ts';
import { region } from '../../src/workspaces/agents/squad/village/region.ts';
import { appleTree, districtHouses, distress, requestLantern, traveller } from '../../src/workspaces/agents/squad/village/signals.ts';
import { hangingSign } from '../../src/workspaces/agents/squad/village/springShopDetails.ts';
import { importPlate, inlay, standpipe } from '../../src/workspaces/agents/squad/village/streetPipes.ts';
import { finishSurface } from '../../src/workspaces/agents/squad/village/surfaces.ts';
import { group, v } from '../../src/workspaces/agents/squad/village/models.ts';
import { springKeeper, springTraveller } from '../../src/workspaces/agents/squad/village/springCast.ts';
import { ridges, springGarden } from '../../src/workspaces/agents/squad/village/springGarden.ts';
import { springFalls } from '../../src/workspaces/agents/squad/village/springFalls.ts';
import { springLighthouse } from '../../src/workspaces/agents/squad/village/springLighthouse.ts';
import { springPier } from '../../src/workspaces/agents/squad/village/springPier.ts';
import { springHall } from '../../src/workspaces/agents/squad/village/springHall.ts';
import { springGlasshouse, springObservatory } from '../../src/workspaces/agents/squad/village/springLandmarks.ts';
import { glowPost, promenade, springBridge } from '../../src/workspaces/agents/squad/village/springRiver.ts';
import { springWorkshop } from '../../src/workspaces/agents/squad/village/springWorkshop.ts';
import { post, roofs } from '../../src/workspaces/agents/squad/village/town.ts';
import { yard } from '../../src/workspaces/agents/squad/village/workshops.ts';
import { house, shingles } from './roundHouse.ts';
import { fileStreet, treeAt } from './streetPreview.ts';

export interface Options {
  model: string;
  seed: number;
  stage: Parameters<typeof buildHome>[3];
  wear: Parameters<typeof weather>[1];
  verified: boolean;
  path: string;
  files: number;
  part?: string;
}

type Builder = (root: Group, options: Options) => void;
export const catalog: { category: string; id: string; title: string; build: Builder }[] = [];
function add(category: string, id: string, title: string, build: Builder) {
  if (!/^[a-z0-9-]+$/.test(id)) throw new Error('Invalid model ID ' + id);
  if (catalog.some(item => item.id === id)) throw new Error('Duplicate model ' + id);
  catalog.push({ category, id, title: title.charAt(0).toUpperCase() + title.slice(1), build });
}

for (const kind of Object.keys(operationNames) as (keyof typeof operationNames)[]) {
  const id = 'operation-' + kind;
  add('Operation benches', id, operationNames[kind], root => {
    operationBench(root, { id, kind, ...(kind === 'call' && { binding: 'resolved' }) });
  });
}

const styles = Object.keys(houseNames) as HomeStyle[];
for (const style of styles) {
  add('Resident buildings', style, houseNames[style], (root, { seed, stage, verified, wear }) => {
    weather(buildHome(root, style, seed, stage, verified), wear, 'home');
  });
}
add('Resident buildings', 'house', 'Round house with dormer', (root, { seed }) => {
  const roof = new MeshLambertMaterial({ map: shingles(roofs[seed % roofs.length]!) });
  house(root, roof, 0, 0, 1, 0, '#ffdfa1');
});
for (const style of styles) {
  const name = style === 'mill' ? 'Windmill' : style === 'cottage' ? 'Round thatched hut' : houseNames[style];
  add('District landmarks', 'landmark-' + style, name + ' at district scale', (root, { seed, wear }) => {
    landmark(root, style, seed);
    weather(root, wear, 'landmark');
  });
}

function entry(path: string, folder: boolean, files = 1) {
  return { path, folder, files, changed: 0, extension: path.match(/\.[^./]+$/)?.[0] ?? '' };
}

function folder(root: Group, { path, files, seed }: Options) {
  const design = folderLandmark(entry(path, true, files));
  root.scale.setScalar(design.scale);
  folderBuilding(root, design, seed);
}

add('File buildings', 'file', 'File workshop by path', (root, { path, seed }) => {
  fileBuilding(root, entry(path, false), seed);
});
add('Directory buildings', 'folder', 'Folder by path and file count', folder);
for (const path of ['src', 'tests', 'docs', 'config', 'assets', 'generated']) {
  add('Directory buildings', 'folder-' + path, 'Directory building: ' + path, (root, options) => folder(root, { ...options, path }));
}
add('Town scenes', 'street', 'File and directory block with signs and gardens', (root, { seed, files }) => {
  fileStreet(root, [
    entry('src', true, files), entry('tests', true, files), entry('lib.rs', false), entry('README.md', false),
  ], seed, 24, 32);
});

function resident(index: number | undefined, pose = 'active'): Builder {
  return (root, { seed }) => {
    const actor = creature(index ?? seed % 4, seed);
    actor.pose(0, pose === 'active', pose === 'selected', pose === 'waiting', pose === 'asleep');
    root.add(actor.root);
  };
}
for (const [index, species] of ['fox', 'sprout', 'rabbit', 'owl'].entries()) {
  add('Residents', species, species + ' resident', resident(index));
}
add('Residents', 'resident', 'Resident by seed', resident(undefined));
for (const pose of ['waiting', 'selected', 'asleep']) {
  add('Residents', 'resident-' + pose, pose + ' resident', resident(undefined, pose));
}

const operatorActions = {
  focused: 'Operator at rest',
  composing: 'Operator writing with quill and slate',
  sent: 'Operator with a sealed letter',
  subagent: 'Operator with dispatch pennants',
  pr: 'Operator inspecting a branch diagram',
  issue: 'Operator holding an issue flower',
  file: 'Operator inspecting a file with a magnifier',
  diff: 'Operator comparing documents',
  terminal: 'Operator with a brass terminal',
  preview: 'Operator with a spyglass',
  history: 'Operator consulting a chronicle and hourglass',
  request: 'Operator raising a request lantern',
  approved: 'Operator holding an approval stamp',
  repository: 'Operator reading a foldout map',
  plan: 'Operator holding a blueprint',
  device: 'Operator viewing a field device',
} satisfies Record<OperatorAction, string>;
for (const [action, title] of Object.entries(operatorActions)) {
  add('Operator actions', 'operator-' + action, title, root => {
    traveller(root).action(action as OperatorAction);
  });
}
for (const writing of [false, true]) {
  add('Operator actions', writing ? 'traveller-writing' : 'traveller', writing ? 'Operator with slate' : 'Operator', root => {
    traveller(root).pose(writing);
  });
}
add('Operator actions', 'operator-walking', 'Operator walking with a map', root => {
  const operator = traveller(root);
  operator.action('repository');
  operator.step(1);
});

const files = ['src/index.ts', 'lib.rs', 'styles.css', 'README.md'];
const yardTitles: Partial<Record<Activity, string>> = {
  waiting: 'Books on a bench with flower fence',
  settled: 'Crescent moon above a flower fence',
};
for (const task of Object.keys(activities) as Activity[]) {
  add('Work yards', 'yard-' + task.replaceAll('_', '-'), yardTitles[task] ?? activities[task], (root, { seed }) => {
    yard(root, seed, task, files, 1);
  });
}
add('Work yards', 'stations', 'Recorded workstations and outcome marks', (root, { seed }) => {
  yard(root, seed, 'command', files, 1, Object.keys(stations) as RecordedActivity[],
    { command: 'completed', test: 'failed', message: 'stopped' });
});

for (const state of ['open', 'draft', 'approved', 'repair', 'merged', 'closed', 'unknown'] as const) {
  add('Boats', state === 'open' ? 'boat' : 'boat-' + state, state + ' pull request boat', (root, { seed, wear }) => {
    weather(riverboat(root, state, seed), wear, 'boat');
  });
}
add('Signals and deliveries', 'spirit', 'Issue garden spirit', (root, { seed }) => gardenSpirit(root, seed));
add('Signals and deliveries', 'parcel', 'Winged parcel', root => parcel(root));
add('Signals and deliveries', 'courier', 'Mail courier', root => courier(root, '!#fff9a4'));
add('Signals and deliveries', 'distress', 'Failed check pennant', root => distress(root, 0, 0, 0, 1));
add('Signals and deliveries', 'flag', 'Changed file flag', (root, { files }) => flag(root, files));
add('Lamps', 'post', 'Lantern post', root => post(root, 0, 0, 1.24));

add('Signs', 'hanging-sign', 'Workshop sign on chains', (root, { path, seed }) => hangingSign(root, path, seed, 0, 0, 0));

// Use the same fittings as the mounted doors. These isolated samples have
// no checkout, graph, inspection sweep or attached house.
add('Pipes', 'standpipe', 'Copper standpipe with valve and dial', root => {
  const rail = group(new Group(), 1.74, 1.45, 1.94);
  standpipe(root, { key: 'standpipe' }, rail);
  finishSurface(root, 'metal');
});
add('Pipes', 'conduit', 'Glazed paving conduit with brass collar', root => {
  inlay(root, v(-.7, 0, 0), v(.7, 0, 0), '!#317f85', true);
  finishSurface(root, 'metal');
});
for (const [id, title, incoming, outgoing] of [
  ['import-in', 'Incoming import arrow', true, false],
  ['import-out', 'Outgoing import arrow', false, true],
  ['import-both', 'Two-way import arrows', true, true],
] as const) {
  add('Arrows', id, title, root => {
    importPlate(root, { x: 0, y: 0, z: 1.08, side: 1 }, incoming, outgoing);
    finishSurface(root, 'metal');
  });
}

add('Signs', 'request-lantern', 'Pending request sign with lantern', requestLantern);

add('Town scenes', 'district', 'District houses', (root, { seed }) => districtHouses(root, 24, seed));
add('Trees and gardens', 'tree', 'Apple tree', root => appleTree(root, 0, 0));
for (const [tree, id] of ['oak', 'fir', 'willow'].entries()) {
  add('Trees and gardens', id, id + ' street tree', (root, { seed }) => {
    treeAt(root, { ...region(seed), tree }, 0, 0, seed, 1);
  });
}
add('Trees and gardens', 'orchard', 'Orchard grove and path', root => {
  journeys(root).update(new Map(), null, null, new Map(), lots(2), 0, true);
});
add('Bridges', 'bridge', 'Timber river crossing', (root, { seed }) => {
  const bridge = landscape(lots(2), seed, 'preview').getObjectByName('bridge');
  if (!bridge) throw new Error('Landscape has no bridge');
  root.add(bridge);
});
add('Landscapes', 'landscape', 'River valley and bridges', (root, { seed }) => root.add(landscape(lots(6), seed, 'preview')));
const vessels = {
  sloop: 'River sloop', steamer: 'Paddle steamer', junk: 'Red sail junk', schooner: 'Topsail schooner',
  barge: 'Floating market barge', trawler: 'Fishing trawler', houseboat: 'Canal houseboat',
  dhow: 'Lateen dhow', ferry: 'Evening passenger ferry', cog: 'Square-rigged cog',
};
for (const [i, design] of boatDesigns.entries()) {
  add('Boats', 'boat-' + design, vessels[design] + ' with sample PR flag', (root, { seed }) => {
    riverboat(root, 'open', seed, 'PR #' + (303 + i), design).rotation.y = -1.1;
  });
}
add('Landscapes', 'spring-falls', 'Cliff waterfall', (root, { seed }) => springFalls(root, seed));
add('Landmarks', 'spring-lighthouse', 'Lighthouse', springLighthouse);
add('Docks', 'spring-pier', 'Timber landing pier', (root, { seed }) => springPier(root, seed));
add('Landmarks', 'spring-workshop', 'Open workshop and hanging sign', (root, { path, seed }) => springWorkshop(root, path, seed));
add('Landmarks', 'spring-hall', 'Guild hall and banner', (root, { path, seed }) => springHall(root, path, seed));
add('Landmarks', 'spring-observatory', 'Observatory with telescope', springObservatory);
add('Landmarks', 'spring-glasshouse', 'Glasshouse and plant beds', springGlasshouse);
add('Operator actions', 'spring-traveller', 'Operator with satchel at reduced scale', root => springTraveller(root));
add('Residents', 'spring-fox', 'Fox apprentice', root => springKeeper(root, 'fox'));
add('Residents', 'spring-rabbit', 'Rabbit clerk', root => springKeeper(root, 'rabbit'));
add('Bridges', 'spring-bridge', 'Arched stone bridge', (root, { seed }) => springBridge(root, seed));
add('Lamps', 'spring-lantern', 'Quayside lantern post', root => glowPost(root, 0, 0, 0));
add('Roads and paving', 'spring-promenade', 'Cobbles, banks and stairs', (root, { seed }) => promenade(root, seed));
add('Trees and gardens', 'spring-garden', 'Cherry trees, flowers and riverbank', (root, { seed }) => springGarden(root, seed));
add('Landscapes', 'spring-ridges', 'Coastal ridge ring with a lighthouse', (root, { seed }) => ridges(root, seed));

export default function build(root: Group, options: Options) {
  const preset = catalog.find(item => item.id === options.model);
  if (!preset) throw new Error('Unknown model "' + options.model + '". Run catalog.cjs list for available models.');
  preset.build(root, options);
}
