import { Group, MeshLambertMaterial, Vector3 } from 'three';
import { activities, stations, type Activity, type RecordedActivity } from '../../src/workspaces/agents/squad/village/activity.ts';
import { buildHome, type HomeStyle } from '../../src/workspaces/agents/squad/village/architecture.ts';
import { atlas } from '../../src/workspaces/agents/squad/village/atlas.ts';
import { boatDesigns, gardenSpirit, riverboat } from '../../src/workspaces/agents/squad/village/crafts.ts';
import { creature } from '../../src/workspaces/agents/squad/village/creatures.ts';
import { folderLandmark } from '../../src/workspaces/agents/squad/village/estateLayout.ts';
import { fileBuilding, flag, folderBuilding } from '../../src/workspaces/agents/squad/village/fileStreet.ts';
import { lots } from '../../src/workspaces/agents/squad/village/geography.ts';
import { houseNames } from '../../src/workspaces/agents/squad/village/history.ts';
import { courier, journeys } from '../../src/workspaces/agents/squad/village/journeys.ts';
import { landmark, landscape } from '../../src/workspaces/agents/squad/village/landscape.ts';
import type { OperatorAction } from '../../src/workspaces/agents/squad/village/operator.ts';
import { weather } from '../../src/workspaces/agents/squad/village/overgrowth.ts';
import { parcel } from '../../src/workspaces/agents/squad/village/parcels.ts';
import { region } from '../../src/workspaces/agents/squad/village/region.ts';
import * as signals from '../../src/workspaces/agents/squad/village/signals.ts';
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
  size: number;
  parts: boolean;
}

type Builder = (root: Group, options: Options) => void;
export const catalog: { category: string; id: string; title: string; build: Builder }[] = [];
function add(category: string, id: string, title: string, build: Builder) {
  if (!/^[a-z0-9-]+$/.test(id)) throw new Error('Invalid model ID ' + id);
  if (catalog.some(item => item.id === id)) throw new Error('Duplicate model ' + id);
  catalog.push({ category, id, title, build });
}

const styles = Object.keys(houseNames) as HomeStyle[];
for (const style of styles) {
  add('Homes', style, houseNames[style], (root, { seed, stage, verified, wear }) => {
    weather(buildHome(root, style, seed, stage, verified), wear, 'home');
  });
}
add('Homes', 'house', 'Round house with dormer', (root, { seed }) => {
  const roof = new MeshLambertMaterial({ map: shingles(roofs[seed % roofs.length]!) });
  house(root, roof, 0, 0, 1, 0, '#ffdfa1');
});
for (const style of styles) {
  add('Landmarks', 'landmark-' + style, houseNames[style] + ' at district scale', (root, { seed, wear }) => {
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

add('Repository', 'file', 'File workshop by path', (root, { path, seed }) => {
  fileBuilding(root, entry(path, false), seed);
});
add('Repository', 'folder', 'Folder by path and file count', folder);
for (const path of ['src', 'tests', 'docs', 'config', 'assets', 'generated']) {
  add('Repository', 'folder-' + path, path + ' district', (root, options) => folder(root, { ...options, path }));
}
add('Repository', 'street', 'File street, signs, gardens and fences', (root, { seed, files }) => {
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
add('Residents', 'resident', 'Resident by seed', resident(undefined));
for (const [index, species] of ['fox', 'sprout', 'rabbit', 'owl'].entries()) {
  add('Residents', species, species + ' resident', resident(index));
}
for (const pose of ['waiting', 'selected', 'asleep']) {
  add('Residents', 'resident-' + pose, pose + ' resident', resident(undefined, pose));
}

// Walking branches add these builders to the same signals module.
const { requestLantern, districtHouses }: typeof signals & {
  requestLantern?: (parent: Group) => void;
  districtHouses?: (parent: Group, population: number, seed: number) => void;
} = { ...signals };
for (const writing of [false, true]) {
  add('Residents', writing ? 'traveller-writing' : 'traveller', writing ? 'Operator with slate' : 'Operator', root => {
    signals.traveller(root).pose(writing);
  });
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
    signals.traveller(root).action(action as OperatorAction);
  });
}
add('Operator actions', 'operator-walking', 'Operator walking with a map', root => {
  const operator = signals.traveller(root);
  operator.action('repository');
  operator.step(1);
});

const files = ['src/index.ts', 'lib.rs', 'styles.css', 'README.md'];
for (const task of Object.keys(activities) as Activity[]) {
  add('Work yards', 'yard-' + task.replaceAll('_', '-'), activities[task], (root, { seed }) => {
    yard(root, seed, task, files, 1);
  });
}
add('Work yards', 'stations', 'Recorded workstations and outcome marks', (root, { seed }) => {
  yard(root, seed, 'command', files, 1, Object.keys(stations) as RecordedActivity[],
    { command: 'completed', test: 'failed', message: 'stopped' });
});

for (const state of ['open', 'draft', 'approved', 'repair', 'merged', 'closed', 'unknown'] as const) {
  add('Harbor', state === 'open' ? 'boat' : 'boat-' + state, state + ' pull request boat', (root, { seed, wear }) => {
    weather(riverboat(root, state, seed), wear, 'boat');
  });
}
add('Signals and deliveries', 'spirit', 'Issue garden spirit', (root, { seed }) => gardenSpirit(root, seed));
add('Signals and deliveries', 'parcel', 'Winged parcel', root => parcel(root));
add('Signals and deliveries', 'courier', 'Mail courier', root => courier(root, '!#fff9a4'));
add('Signals and deliveries', 'distress', 'Failed check pennant', root => signals.distress(root, 0, 0, 0, 1));
add('Signals and deliveries', 'flag', 'Changed file flag', (root, { files }) => flag(root, files));
add('Signals and deliveries', 'post', 'Lantern post', root => post(root, 0, 0, 1.24));

if (requestLantern) add('Signals and deliveries', 'request-lantern', 'Pending request lantern', requestLantern);

if (districtHouses) add('Landscape', 'district', 'District houses', (root, { seed }) => districtHouses(root, 24, seed));
add('Landscape', 'tree', 'Apple tree', root => signals.appleTree(root, 0, 0));
for (const [tree, id] of ['oak', 'fir', 'willow'].entries()) {
  add('Landscape', id, id + ' street tree', (root, { seed }) => {
    treeAt(root, { ...region(seed), tree }, 0, 0, seed, 1);
  });
}
add('Landscape', 'orchard', 'Orchard grove and path', root => {
  journeys(root).update(new Map(), null, null, new Map(), lots(2), 0, true);
});
add('Landscape', 'bridge', 'Timber river crossing', (root, { seed }) => {
  const bridge = landscape(lots(2), seed, 'preview').getObjectByName('bridge');
  if (!bridge) throw new Error('Landscape has no bridge');
  root.add(bridge);
});
add('Landscape', 'landscape', 'River valley and bridges', (root, { seed }) => root.add(landscape(lots(6), seed, 'preview')));
add('Landscape', 'atlas', 'Islands and landmarks', (root, { seed }) => {
  const chart = atlas(styles.length, seed, new Vector3(), 36, 28);
  root.add(chart.surface);
  chart.positions.forEach((position, i) => {
    const lot = new Group();
    lot.name = styles[i]!;
    lot.position.copy(position);
    lot.scale.setScalar(chart.scale);
    landmark(lot, styles[i]!, seed + i);
    root.add(lot);
  });
});

const street = 'Spring street';
const vessels = {
  sloop: 'River sloop', steamer: 'Paddle steamer', junk: 'Red sail junk', schooner: 'Topsail schooner',
  barge: 'Floating market barge', trawler: 'Fishing trawler', houseboat: 'Canal houseboat',
  dhow: 'Lateen dhow', ferry: 'Evening passenger ferry', cog: 'Square-rigged cog',
};
for (const [i, design] of boatDesigns.entries()) {
  add('Fleet', 'boat-' + design, vessels[design], (root, { seed }) => {
    riverboat(root, 'open', seed, 'PR #' + (303 + i), design).rotation.y = -1.1;
  });
}
add(street, 'spring-falls', 'Cliff waterfall', (root, { seed }) => springFalls(root, seed));
add(street, 'spring-lighthouse', 'Cliff lighthouse', springLighthouse);
add(street, 'spring-pier', 'Timber landing pier', (root, { seed }) => springPier(root, seed));
add(street, 'spring-workshop', 'Open workshop and hanging sign', (root, { path, seed }) => springWorkshop(root, path, seed));
add(street, 'spring-hall', 'Guild hall and banner', (root, { path, seed }) => springHall(root, path, seed));
add(street, 'spring-observatory', 'Observatory with telescope', springObservatory);
add(street, 'spring-glasshouse', 'Glasshouse and plant beds', springGlasshouse);
add(street, 'spring-traveller', 'Traveller with satchel', root => springTraveller(root));
add(street, 'spring-fox', 'Fox apprentice', root => springKeeper(root, 'fox'));
add(street, 'spring-rabbit', 'Rabbit clerk', root => springKeeper(root, 'rabbit'));
add(street, 'spring-bridge', 'Arched stone bridge', (root, { seed }) => springBridge(root, seed));
add(street, 'spring-lantern', 'Quayside lantern post', root => glowPost(root, 0, 0, 0));
add(street, 'spring-promenade', 'Cobbles, banks and stairs', (root, { seed }) => promenade(root, seed));
add(street, 'spring-garden', 'Cherry trees, flowers and riverbank', (root, { seed }) => springGarden(root, seed));
add(street, 'spring-ridges', 'Hills and lighthouses', (root, { seed }) => ridges(root, seed));

export default function build(root: Group, options: Options) {
  const preset = catalog.find(item => item.id === options.model);
  if (!preset) throw new Error('Unknown model "' + options.model + '". Run with --list for available models.');
  preset.build(root, options);
}
