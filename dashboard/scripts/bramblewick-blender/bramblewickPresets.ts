import { Group, MeshLambertMaterial, RepeatWrapping, SRGBColorSpace } from 'three';
import { activities, stations, type Activity, type RecordedActivity } from '../../src/workspaces/agents/squad/village/activity.ts';
import { buildHome, type HomeStyle } from '../../src/workspaces/agents/squad/village/architecture.ts';
import { boatDesigns, gardenSpirit, riverboat } from '../../src/workspaces/agents/squad/village/crafts.ts';
import { creature } from '../../src/workspaces/agents/squad/village/creatures.ts';
import { flag } from '../../src/workspaces/agents/squad/village/fileStreet.ts';
import { neighbourhoodGate, waysideGate } from '../../src/workspaces/agents/squad/village/neighbourhoodGate.ts';
import { operationBench, operationNames } from '../../src/workspaces/agents/squad/village/functionRoom.ts';
import { houseNames } from '../../src/workspaces/agents/squad/village/history.ts';
import type { OperatorAction } from '../../src/workspaces/agents/squad/village/operator.ts';
import { weather } from '../../src/workspaces/agents/squad/village/overgrowth.ts';
import { parcel } from '../../src/workspaces/agents/squad/village/parcels.ts';
import { region } from '../../src/workspaces/agents/squad/village/region.ts';
import { distress, traveller } from '../../src/workspaces/agents/squad/village/signals.ts';
import { hangingSign } from '../../src/workspaces/agents/squad/village/springShopDetails.ts';
import { importPlate } from '../../src/workspaces/agents/squad/village/streetPipes.ts';
import { risers, runnels } from '../../src/workspaces/agents/squad/village/streetRunnels.ts';
import { finishSurface } from '../../src/workspaces/agents/squad/village/surfaces.ts';
import { group, v } from '../../src/workspaces/agents/squad/village/models.ts';
import { springTraveller } from '../../src/workspaces/agents/squad/village/springCast.ts';
import { ridges, springGarden } from '../../src/workspaces/agents/squad/village/springGarden.ts';
import { springFalls } from '../../src/workspaces/agents/squad/village/springFalls.ts';
import { springLighthouse } from '../../src/workspaces/agents/squad/village/springLighthouse.ts';
import { springPier } from '../../src/workspaces/agents/squad/village/springPier.ts';
import { springHall } from '../../src/workspaces/agents/squad/village/springHall.ts';
import { springGlasshouse, springObservatory } from '../../src/workspaces/agents/squad/village/springLandmarks.ts';
import { glowPost, promenade, springBridge } from '../../src/workspaces/agents/squad/village/springRiver.ts';
import { springWorkshop } from '../../src/workspaces/agents/squad/village/springWorkshop.ts';
import { foliage, post } from '../../src/workspaces/agents/squad/village/town.ts';
import { yard } from '../../src/workspaces/agents/squad/village/workshops.ts';
import { paintPaving } from '../../src/workspaces/agents/squad/village/coastalTexturePaint.ts';
import { readBuilding } from '../../src/workspaces/agents/squad/village/interiors.ts';
import { streetKit } from '../../src/workspaces/agents/squad/village/streetKit.ts';
import { streetTree } from '../../src/workspaces/agents/squad/village/streetTrees.ts';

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

type Builder = (root: Group, options: Options) => unknown;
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

// The other two styles reach the street only as Blender façades and landmarks.
const homes = ['library', 'cottage', 'forge', 'mill'] as const satisfies readonly HomeStyle[];
for (const style of homes) {
  add('Resident buildings', style, houseNames[style], (root, { seed, stage, verified, wear }) => {
    weather(buildHome(root, style, seed, stage, verified), wear, 'home');
  });
}
add('Building facades', 'building-facades', 'Six shipped building façades', async root => {
  root.add(await readBuilding('streets', new AbortController().signal));
});
add('Interiors', 'function-workshop', 'Shipped function workshop', async root => {
  root.add(await readBuilding('workshop', new AbortController().signal));
});
/** A gate as a street mounts it, for a folder with two subfolders further inland. */
function gate(kind: 'gate' | 'wayside', civic = false): Builder {
  return (root, { path, files, seed }) => {
    const way = (name: string, z: number) => ({ path: path + '/' + name, key: name, entrance: { path: path + '/' + name, row: 1 }, x: 0, z });
    const site = { key: path, label: path, x: 0, y: 0, z: 0, lane: 0, side: 1, quarter: { folder: path, district: civic ? path : '' },
      entry: { path, folder: true, files, changed: 0, extension: '' },
      gateway: { kind, begins: [path], civic, ways: kind === 'gate' ? [way('api', 20), way('web', 40)] : [], further: 0, beside: [] } };
    if (kind === 'gate') neighbourhoodGate(root, site, path.split('/').at(-1)!, seed);
    else waysideGate(root, site, path.split('/').at(-1)!);
  };
}
add('Neighbourhood gates', 'gate', 'Neighbourhood gate by path and file count', gate('gate'));
add('Neighbourhood gates', 'gate-package', 'Package gate with banners', gate('gate', true));
add('Neighbourhood gates', 'gate-wayside', 'Gate of a folder without surveyed streets', gate('wayside'));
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
add('Signals and deliveries', 'issue-flower', 'Issue flower', (root, { seed }) => gardenSpirit(root, seed, false));
add('Signals and deliveries', 'parcel', 'Winged parcel', root => parcel(root));
add('Signals and deliveries', 'distress', 'Failed check pennant', root => distress(root, 0, 0, 0, 1));
add('Signals and deliveries', 'flag', 'Changed file flag', (root, { files }) => flag(root, files));
add('Lamps', 'post', 'Lantern post', root => post(root, 0, 0, 1.24));

add('Signs', 'hanging-sign', 'Workshop sign on chains', (root, { path, seed }) => hangingSign(root, path, seed, 0, 0, 0));

// Use the same fittings as the mounted doors. These isolated samples have
// no checkout, graph, inspection sweep or attached house.
add('Pipes', 'standpipe', 'Clay riser in a stone basin', root => {
  const rail = group(new Group(), 1.74, 1.45, 1.94);
  risers(root, { key: 'standpipe' }, rail, 1);
});
add('Pipes', 'conduit', 'Tiled runnel with stone kerbs', root => {
  runnels(root, [{ points: [v(-.7, 0, 0), v(.7, 0, 0)], selected: false }], []);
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

for (const [tree, id] of ['oak', 'fir', 'willow'].entries()) {
  add('Trees and gardens', id, id + ' street tree', (root, { seed }) => {
    const land = region(seed);
    streetTree(root, tree, seed, foliage[land.crowns[(seed >>> 8) % 4]!]!);
  });
}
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
add('Bridges', 'spring-bridge', 'Arched stone bridge', (root, { seed }) => springBridge(root, seed));
add('Lamps', 'spring-lantern', 'Quayside lantern post', root => glowPost(root, 0, 0, 0));
add('Roads and paving', 'spring-promenade', 'Cobbles, banks and stairs', (root, { seed }) => {
  const map = paintPaving(seed);
  map.colorSpace = SRGBColorSpace;
  map.wrapS = map.wrapT = RepeatWrapping;
  map.repeat.set(5, 8);
  promenade(root, seed, new MeshLambertMaterial({ map }));
});
add('Trees and gardens', 'spring-garden', 'Cherry trees, flowers and riverbank', (root, { seed }) => springGarden(root, seed));
add('Landscapes', 'spring-ridges', 'Coastal ridge ring with a lighthouse', (root, { seed }) => ridges(root, seed));

export default async function build(root: Group, options: Options) {
  const preset = catalog.find(item => item.id === options.model);
  if (!preset) throw new Error('Unknown model "' + options.model + '". Run catalog.cjs list for available models.');
  await preset.build(root, options);
}
