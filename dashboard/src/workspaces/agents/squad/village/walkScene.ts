import * as T from 'three';
import { walkCharacters } from './walkCharacters.ts';
import { squadHash } from '../layout.ts';
import { sea } from './atlas.ts';
import { horizon } from './atmosphere.ts';
import { crossing, island, shoreline, terrain } from './atlasTerrain.ts';
import { folderLandmark } from './estateLayout.ts';
import { fileBuilding, flag, folderBuilding } from './fileStreet.ts';
import { ball, batch, box, disc, dispose, group, point, tau, v } from './models.ts';
import { brush, skyline } from './paint.ts';
import { region } from './region.ts';
import type { Plot } from './Repository.tsx';
import { walkRoad, type WalkPose } from './walkRoad.ts';
import { canopyTree } from './vegetation.ts';
import type { RoadGrade, WorldMap } from './worldmap.ts';

function traveler(parent: T.Object3D) {
  const actor = group(parent);
  const body = group(actor);
  const boots = [-1, 1].map((side) => {
    const leg = group(actor, side * 0.005, 0.012, 0);
    box(leg, '#362839', 0, -0.006, 0.001, 0.007, 0.012, 0.011);
    box(leg, '#88452d', 0, -0.009, 0.001, 0.008, 0.005, 0.012);
    batch(leg);
    return leg;
  });
  ball(body, '#1a3e50', 0, 0.021, 0, 0.012, 0.014, 0.01);
  ball(body, '#ff9933', 0, 0.034, 0, 0.013, 0.013, 0.013);
  ball(body, '#452832', 0, 0.035, 0.007, 0.011, 0.01, 0.008);
  for (const side of [-1, 1]) {
    ball(body, '!#fff2b9', side * 0.004, 0.035, 0.014, 0.0013, 0.002, 0.0013);
    ball(body, '#13506b', side * 0.011, 0.021, 0, 0.004, 0.008, 0.005);
    ball(body, '#ce8137', side * 0.011, 0.017, 0.002, 0.004);
  }
  disc(body, '#bd3f18', 0, 0.041, 0, 0.018, 0.003);
  point(body, '#eb5620', 0, 0.048, 0, 0.015, 0.018);
  point(body, '#fa9321', -0.002, 0.053, 0, 0.009, 0.015).rotation.z = 0.33;
  ball(body, '#ffe07b', -0.005, 0.06, 0, 0.0027);
  disc(body, '#ffae20', 0, 0.028, 0, 0.013, 0.004);
  box(body, '#743621', 0, 0.019, -0.011, 0.017, 0.016, 0.009);
  box(body, '#ce7136', 0, 0.023, -0.016, 0.017, 0.006, 0.002);
  box(body, '#ffdb72', 0, 0.02, -0.017, 0.004, 0.004, 0.002);
  disc(body, '#eed5a6', 0, 0.028, -0.012, 0.003, 0.022).rotation.z = Math.PI / 2;
  batch(body);
  const shadow = new T.Mesh(
    new T.CircleGeometry(0.018, 24),
    new T.MeshBasicMaterial({ color: 0x331b23, transparent: true, opacity: 0.42, depthWrite: false }),
  );
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = 0.001;
  actor.add(shadow);
  actor.traverse((o) => (o.castShadow = false));
  return {
    actor,
    step(phase: number) {
      boots.forEach((b, i) => (b.rotation.x = (i ? 1 : -1) * 0.6 * Math.sin(phase)));
      body.position.y = 0.0016 * Math.abs(Math.sin(phase));
    },
  };
}

const radius = 1.14;
const slots = 6;

function paving(parent: T.Group, x: number, y: number, z: number, angle: number, length: number, grade: RoadGrade) {
  const path = group(parent, x, y, z);
  path.rotation.y = angle;
  const count = Math.ceil(length / 0.027);
  const size = length / count;
  box(path, '#a56843', 0, 0.002, length / 2, 0.088, 0.007, length);
  if (grade === 'rural' || grade === 'track') {
    box(path, grade === 'rural' ? '#ad9870' : '#b49669', 0, 0.007, length / 2, 0.088, 0.004, length);
    return;
  }
  for (let i = 0; i < count; i++) {
    const split = i % 2 ? 0.013 : -0.013;
    for (const side of [-1, 1]) {
      const edge = side * 0.036;
      const at = size * (i + 0.5);
      box(
        path,
        i % 3 ? '#ffda9e' : '#edbe85',
        (edge + split) / 2,
        0.007,
        at,
        Math.abs(edge - split) - 0.001,
        0.004,
        size - 0.001,
      );
      box(path, '#ffe6b2', side * 0.04, 0.007, at, 0.006, 0.005, size - 0.001);
    }
  }
}

function orchard(parent: T.Group, stamp: number) {
  const random = brush(stamp);
  for (const side of [-1, 1]) {
    const tree = canopyTree(parent, stamp + side * 397, side < 0 ? 'blossom' : 'green');
    tree.position.set(side * 0.23, 0, -0.065);
    tree.scale.setScalar(0.19 + 0.05 * random());
    const path = group(parent, side * 0.146, 0, 0.137);
    path.rotation.y = side * 0.56;
    for (let j = -3; j <= 3; j++) {
      const x = 0.023 * j;
      const z = random() * 0.011;
      const size = 0.013 + random() * 0.014;
      ball(path, '#54713b', x, 0.001, z, 0.025, 0.004, 0.025);
      ball(path, j % 2 ? '#58813e' : '#679044', x, 0.012, z, 0.017, size, 0.018);
      ball(path, j % 3 ? '#ff9362' : '#ffe196', x, 0.012 + size, z, 0.005);
      ball(path, j % 2 ? '#978264' : '#cbae83', x, 0.002, z + 0.022, 0.012, 0.007, 0.008);
    }
  }
}

function verge(parent: T.Group, site: ReturnType<typeof island>, stamp: number) {
  const random = brush(stamp ^ 0x17ab);
  const { outline, center, height } = site;
  const landing = site.landings[0]!.clone().sub(center).setY(0).normalize();
  const edge = group(parent, center.x, height, center.z);
  for (const [i, a] of outline.entries()) {
    const b = outline[(i + 1) % outline.length]!;
    const mid = a.clone().lerp(b, 0.5);
    if (mid.dot(landing) < 0.04) continue;
    const width = a.distanceTo(b);
    const bed = group(edge, mid.x * 0.9, 0, mid.z * 0.9);
    bed.rotation.y = Math.atan2(a.z - b.z, b.x - a.x);
    for (let k = -1; k <= 1; k++) {
      const x = k * width * 0.27;
      const at = a.clone().lerp(b, 0.5 + k * 0.3);
      if (Math.abs(at.x * landing.z - at.z * landing.x) < 0.102) continue;
      const h = 0.009 + random() * 0.016;
      ball(bed, '#778f3f', x, 0, 0, width * 0.24, 0.005, 0.022);
      const stone = box(bed, k ? '#beb197' : '#a0977e', x, h * 0.21, -0.008,
        width * 0.268, h * 0.85, 0.017);
      stone.rotation.z = (random() - 0.5) * 0.19;
      const leaf = random() < 0.5 ? '#457347' : '#80a642';
      for (const side of [-1, 1]) {
        point(bed, leaf, x + side * 0.005, h * 0.5, 0.006, 0.006, h * 1.48).rotation.z = -side * 0.47;
      }
      if (random() < 0.69) {
        const color = i % 3 ? '#fff3bc' : '#ff9454';
        ball(bed, color, x, h, 0.006, 0.0045);
        ball(bed, '#ffc740', x + 0.007, h * 0.8, 0.01, 0.003);
      }
    }
  }
}

export function walkScene(
  renderer: T.WebGLRenderer,
  plots: readonly Plot[],
  seed: number,
  addresses: ReadonlyMap<string, number>,
  world: WorldMap,
) {
  const scene = new T.Scene();
  const land = region(seed);
  const sky = skyline(false);
  scene.background = sky;
  scene.fog = new T.Fog(0xcbdad9, 1.9, 6.8);
  horizon(scene, seed, 2.15, [...world.land.values()]);
  const light = new T.DirectionalLight(0xffe4b7, 2.65);
  light.position.set(-1.4, 2.1, 1.1);
  light.shadow.mapSize.set(2048, 2048);
  Object.assign(light.shadow.camera, { left: -1.65, right: 1.65, bottom: -1.65, top: 1.65, near: 0.1, far: 5 });
  light.shadow.camera.updateProjectionMatrix();
  light.shadow.normalBias = 0.001;
  light.shadow.bias = -0.0001;
  light.castShadow = true;
  scene.add(light, new T.HemisphereLight(0xe0efff, 0x72785d, 1.16));
  const camera = new T.PerspectiveCamera(60, 1, 0.005, 10);
  const village = group(scene);
  const origin = world.order.find(key => (world.land.get(key)?.degree ?? 0) > 0);
  const originFact = origin ? world.land.get(origin) : undefined;
  const neighbours = plots.flatMap(plot => {
    const edge = world.routes.find(route => (route.from === origin && route.to === plot.key) ||
      (route.to === origin && route.from === plot.key));
    const slot = addresses.get(plot.key);
    if (!edge || slot === undefined || !plot.entry) return [];
    const angle = Math.PI - (slot * tau) / slots;
    return [{ plot, edge, angle, center: v(radius * Math.sin(angle), 0, radius * Math.cos(angle)) }];
  });
  const town = island(v(), originFact?.mass ?? 0, brush(seed), originFact?.elevation,
    neighbours.map(({ center }) => Math.atan2(center.z, center.x)));
  const sites = [town];
  const stone = group(village);
  const roads: ReturnType<typeof walkRoad>[] = [];
  for (const { plot, edge, angle, center } of neighbours) {
    const entry = plot.entry!;
    const stamp = squadHash(plot.key) ^ seed;
    const fact = world.land.get(plot.key);
    const site = island(center, fact?.mass ?? 0, brush(stamp), fact?.elevation,
      [Math.atan2(-center.z, -center.x)]);
    sites.push(site);
    const siblings = origin?.split('/').slice(0, -1).join('/') === plot.key.split('/').slice(0, -1).join('/');
    const bridge = crossing(stone, town, site, siblings ? land.grass[2] : undefined, edge.grade);
    const road = walkRoad(plot.key, bridge, radius - (entry.folder ? 0.218 : 0.182));
    roads.push(road);
    paving(stone, 0, town.height, 0, angle, road.near, edge.grade);
    paving(stone, center.x, site.height, center.z, angle + Math.PI, radius - road.far, edge.grade);
    const grounds = group(stone, center.x, site.height, center.z);
    grounds.rotation.y = angle + Math.PI;
    orchard(grounds, stamp);
    verge(stone, site, stamp);
    const lot = group(village, center.x, site.height, center.z);
    lot.rotation.y = angle + Math.PI;
    const landmark = entry.folder ? folderLandmark(entry) : null;
    lot.scale.setScalar((landmark?.scale ?? 1) / 14.4);
    if (landmark) folderBuilding(lot, landmark, stamp);
    else fileBuilding(lot, entry, stamp);
    if (entry.changed) flag(lot, entry.changed);
    shoreline(stone, site, brush(stamp ^ 391), land, true);
  }
  sea(group(scene), seed, 10, sites, land);
  scene.add(terrain(sites, land, seed));
  disc(stone, '#b47348', 0, town.height + 0.003, 0, 0.123, 0.013);
  disc(stone, '#ffdda2', 0, town.height + 0.009, 0, 0.116, 0.003);
  for (let i = 0; i < slots; i++) {
    const marker = group(stone, 0, town.height, 0);
    marker.rotation.y = (i * tau) / slots;
    box(marker, '#c08e57', 0, 0.011, 0.084, 0.032, 0.001, 0.032).rotation.y = Math.PI / 4;
    box(marker, '#fff0c9', 0, 0.012, 0.084, 0.021, 0.001, 0.021).rotation.y = Math.PI / 4;
    const angle = ((i + 0.5) * tau) / slots;
    const verge = group(stone, 0, town.height, 0);
    verge.rotation.y = angle;
    for (const side of [-1, 1]) {
      const post = group(verge, side * 0.074, 0, 0.176);
      disc(post, '#47333a', 0, 0.039, 0, 0.003, 0.078);
      disc(post, '#926347', 0, 0.009, 0, 0.007, 0.018);
      box(post, '!#ffde89', 0, 0.081, 0, 0.011, 0.014, 0.011);
      point(post, '#195a57', 0, 0.094, 0, 0.012, 0.015);
      ball(post, '#efaf43', 0, 0.102, 0, 0.003);
      box(verge, '#5a843f', side * 0.056, 0.013, 0.167, 0.036, 0.027, 0.027);
      for (let j = 0; j < 3; j++)
        ball(verge, j === 1 ? '#ff9270' : '#ffe487', side * 0.056 + (j - 1) * 0.011, 0.028, 0.166, 0.005);
    }
  }
  batch(village);
  const actors = walkCharacters(scene, () => ({ ...traveler(scene), height: 0.065 }), 0.031);
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  renderer.shadowMap.needsUpdate = true;
  return {
    cast: actors.update,
    draw(pose: WalkPose, phase: number) {
      const road = roads.find((road) => road.path === pose.path);
      if (!road) return;
      const { dx, dz } = road;
      const x = dx * pose.distance - dz * pose.side;
      const z = dz * pose.distance + dx * pose.side;
      const y = road.floor(pose.distance) + (pose.distance < 0.124 ? 0.0015 : 0);
      const player = actors.traveller;
      if (player) {
        player.actor.position.set(x, y, z);
        player.actor.rotation.y = road.heading + (pose.facing < 0 ? Math.PI : 0);
        player.step?.(reduced.matches ? 0 : phase);
      }
      const resident = actors.gate;
      if (resident) {
        const at = road.length + 0.033;
        resident.position.set(dx * at - dz * 0.079, road.floor(at) - 0.009, dz * at + dx * 0.079);
        resident.rotation.y = road.heading + Math.PI - 0.52;
      }
      camera.aspect = renderer.domElement.clientWidth / Math.max(1, renderer.domElement.clientHeight);
      const portrait = Math.max(0, 1 - camera.aspect);
      const arrival = Math.max(0, 1 - (road.length - pose.distance) / 0.42);
      const back = 0.35 + 0.04 * portrait - arrival * 0.05;
      camera.position.set(x - dx * back, y + 0.19 + 0.03 * portrait, z - dz * back);
      const rise = Math.sin(Math.PI * pose.distance / road.length) * 0.022;
      camera.lookAt(x + dx * 0.25, y + 0.081 + rise - 0.031 * arrival, z + dz * 0.25);
      camera.fov = 65 + portrait * 14;
      camera.updateProjectionMatrix();
      renderer.render(scene, camera);
      actors.labels(renderer.domElement, camera);
    },
    roads,
    close() {
      dispose(scene);
      sky.dispose();
      light.shadow.dispose();
      renderer.shadowMap.needsUpdate = true;
    },
  };
}
