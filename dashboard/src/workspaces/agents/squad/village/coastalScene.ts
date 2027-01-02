import * as T from 'three';
import { streetNear } from './coastalMap.ts';
import { frameOnFoot, streetWalking } from './streetWalking.ts';
import type { WalkPose as FootPosition } from './walking.ts';
import { walkCharacters } from './walkCharacters.ts';
import { searchPosts, type SearchSign } from './searchSigns.ts';
import type { Attendance } from './useSymbolBench.ts';
import { buildHome } from './architecture.ts';
import { coastalHarbor } from './coastalHarbor.ts';
import { batch, dispose, group } from './models.ts';
import { footShadow, lamplight } from './streetDetails.ts';
import { addresses, coastalRoute, coastalCamera, districtOverlook, type Address } from './coastalRoutes.ts';
import { springTraveller } from './springCast.ts';
import { ridges, springGarden } from './springGarden.ts';
import { coastalPaint } from './coastalPaint.ts';
import { springHall } from './springHall.ts';
import { springGlasshouse, springObservatory } from './springLandmarks.ts';
import { canal, promenade, springBridge, upperSteps } from './springRiver.ts';
import { water as seaWater } from './streetCreeks.ts';
import { springPier } from './springPier.ts';
import { springFalls } from './springFalls.ts';
import { bank, river, plunge, terrace, summit, type Look } from './springRoutes.ts';
import { springWorkshop } from './springWorkshop.ts';
import { staticDetails } from './staticDetails.ts';
import { roadPosition, type Stance, type Stride } from './threadTravel.ts';
import { walkZone, type WalkPose } from './walkRoad.ts';
import { laneBend, frameWalk, departingLane, districtRoute, onLane, onTerrace, streetCamera, type DistrictSite } from './coastalDistrict.ts';
import type { mountWorld } from './world.ts';
import { coastalStreets } from './coastalStreets.ts';
import { functionRoom, pickWorkshop } from './functionRoom.ts';
import { gateBoard } from './townGate.ts';
import { interiors, type Loading } from './interiors.ts';
import { benchSpots, fitRoom, frameRoom, indoors, pace, takeSpots } from './streetRooms.ts';
import { changeBoard } from './changeBoard.ts';
import { fileHouse } from './fileHouse.ts';
import { civicBuilding } from './civicInterior.ts';
import { civicHouse } from './civicHouse.ts';
import type { LandShape } from './worldPlan.ts';
import type { InteriorView } from './program.ts';
import type { WorldRoute } from './worldmap.ts';

// Standing room beside each doorway, independent of the traveller's sidestep.
const visitors: Partial<Record<Address, [number, number, number, number]>> = {
  glasshouse: [3.81, 0, -14.2, 0.95],
  cottage: [12.67, 0, -9.27, -1.12],
  hall: [-1.34, terrace, -17.66, 0.95],
  observatory: [14.93, 0, -10.25, -0.98],
  library: [-3.14, 0, -9.36, 0.6],
  forge: [-7.8, summit, -24.85, 0.94],
  mill: [-12.26, summit, -24.45, 0.94],
};

export interface Frontage {
  workshop: string;
  hall: string;
  growth: 0 | 1 | 2 | 3;
}

// Keep a mounting point on the original landmark. Its door may be set
// forward of the foundation, or off-center like the workshop's porch.
function landmark(parent: T.Group, key: Address, depth: number, offset = 0) {
  const anchor = group(parent, offset, 0, depth - 1.3);
  anchor.name = 'landmark-' + key;
  return parent;
}

function* landscape(scene: T.Scene, seed: number, paving: T.Material) {
  const town = group(scene);
  promenade(town, seed, paving);
  yield;
  upperSteps(town, seed, paving);
  yield;
  springBridge(town, seed);
  springGarden(town, seed);
  yield;
  ridges(town, seed);
  yield;
  const flow = springFalls(group(town, plunge.x, river.water, plunge.z), seed);
  yield;
  springPier(group(town, bank(-5.7), 0, -5.7), seed);
  yield;
  springObservatory(landmark(group(town, 13.84, 0, -13.6), 'observatory', 2.13));
  yield;
  springGlasshouse(landmark(group(town, 5.7, 0, -15.95), 'glasshouse', 1.65));
  yield;
  const library = group(town, -5.45, 0, -8.05);
  library.rotation.y = Math.PI / 2;
  buildHome(landmark(library, 'library', 1.51), 'library', seed, 1, false);
  yield;
  const cottage = group(town, 15, 0, -7.7);
  cottage.rotation.y = -Math.PI / 2;
  buildHome(landmark(cottage, 'cottage', 1.51), 'cottage', seed, 0, false);
  yield;
  lamplight(town, undefined, 1);
  yield;
  batch(town, 12);
  return { flow, town };
}

function district(town: T.Group, front: Frontage, seed: number) {
  buildHome(landmark(group(town, -5.79, summit, -26.7), 'forge', 1.51), 'forge', seed, front.growth, false);
  buildHome(landmark(group(town, -10.9, summit, -26.7), 'mill', 1.51), 'mill', seed, front.growth, false, 1);
  const shop = group(town, -2.97, 0, -1.73);
  shop.rotation.y = 0.31;
  springWorkshop(landmark(shop, 'workshop', .8, 1.32), front.workshop, seed);
  springHall(landmark(group(town, 0, terrace, -18.9), 'hall', .63), front.hall, seed);
  lamplight(town, shop, 1);
  batch(town, 12);
  return shop;
}

export type CoastalRoad = ReturnType<typeof coastalRoute> | ReturnType<typeof districtRoute>;

export function frameRoute(camera: T.PerspectiveCamera, road: CoastalRoad, pose: WalkPose, look?: Look) {
  const { at, yaw, facing } = road.position(pose);
  let ground;
  if ('site' in road && !look?.view) {
    ground = streetCamera(road.site, at, yaw, camera.aspect, look);
  } else if ('site' in road && look?.view === 'overlook' && pose.distance > 0) {
    const offset = onTerrace(road.site, at) ? at.z - road.site.lane - laneBend(at.x, road.site.lane) : 0;
    const bend = (laneBend(at.x + 4, road.site.lane) - laneBend(at.x, road.site.lane)) / 4;
    ground = districtOverlook(at, offset, camera.aspect, { ...look, pitch: look.pitch - Math.abs(bend) * .72 });
  } else {
    ground = coastalCamera(at, yaw, camera.aspect, look, T.MathUtils.smoothstep(pose.distance / road.length, 0.74, 1));
  }
  frameWalk(camera, ground, at, look?.lift ?? 0);
  return { at, facing, angle: ground.angle };
}

// Only public geometry and the anonymous player survive an in-page scope change.
// No project labels, readers, callbacks or survey data belong to this layer.
// Building it takes seconds on a slow device. Each step leaves room for a click.
export function* raiseCoast(seed: number, software: boolean, wake: () => void) {
  const paint = coastalPaint(seed, wake);
  const { sky, paving } = paint;
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera(50, 1, streetNear, 145);
  const light = new T.DirectionalLight(0xffe3b1, 3.35);
  light.castShadow = !software;
  light.shadow.mapSize.set(2048, 2048);
  // The sun lights a box around what it is aimed at: 15 units each way on a street, and the whole lens of a map.
  // A map wider than a street's box would otherwise cut every shadow where that box ends.
  const streetReach = 15;
  let sunReach = 0;
  function aimSun(x: number, y: number, z: number, reach = streetReach) {
    const target = light.target.position;
    if (reach === sunReach && target.x === x && target.z === z) return false;
    const scale = reach / streetReach;
    sunReach = reach;
    target.set(x, y, z);
    light.position.set(x + 13 * scale, y + 11 * scale, z + 9 * scale);
    Object.assign(light.shadow.camera, { left: -reach, right: reach, top: reach, bottom: -reach, far: 40 * scale });
    // A wider box spreads the same map over more ground, so each texel needs more slack.
    light.shadow.bias = -0.00019 * scale;
    light.shadow.normalBias = 0.008 * scale;
    light.shadow.camera.updateProjectionMatrix();
    return true;
  }
  aimSun(2, 0, -7);
  scene.add(light, light.target, new T.HemisphereLight(0xc2deff, 0xffc2c7, 1.54));
  const haze = new T.Fog(0xd1dfef, 19, 67);
  scene.fog = haze;
  scene.background = sky;
  const water = canal(!software);
  scene.add(water);
  // The sea has no edge. Each street draws its own strip of it. Under them one sheet runs past anything a map
  // can show, half a unit lower so the two never share a depth.
  const openSea = new T.Mesh(new T.PlaneGeometry(40_000, 40_000), seaWater(true));
  openSea.rotation.x = -Math.PI / 2;
  openSea.position.y = river.water - .5;
  openSea.name = 'open-sea';
  scene.add(openSea);
  function retire() {
    paint.stop();
    water.removeFromParent();
    water.geometry.dispose();
    water.dispose();
    dispose(scene);
    sky.dispose();
    light.shadow.dispose();
  }
  let raised = false;
  try {
    yield;
    const { flow, town } = yield* landscape(scene, seed, paving);
    yield;
    const details = software ? staticDetails(town) : undefined;
    const player = springTraveller(group(scene));
    player.actor.traverse(part => (part.castShadow = false));
    footShadow(player.actor, 1);
    raised = true;
    return {
      scene, camera, light, haze, water, flow, paving, player, details, openSea,
      /** Aims the sun and sizes the box it lights. `street` is the box of a street. */
      sun: { aim: aimSun, street: streetReach },
      get painted() { return paint.ready; },
      origin: undefined as Stance | undefined,
      dispose: retire,
    };
  } finally {
    // The walk can close between two steps.
    if (!raised) retire();
  }
}
export type PublicCoast = Extract<ReturnType<ReturnType<typeof raiseCoast>['next']>, { done: true }>['value'];

function raiseNow(steps: ReturnType<typeof raiseCoast>) {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

export function coastalScene(
  surface: ReturnType<ReturnType<typeof mountWorld>['streets']>,
  front: Frontage, wake: () => void, streetReady: (available: boolean) => void, raised?: PublicCoast,
  presented?: () => void,
) {
  const { renderer, kit, software, map } = surface;
  const coast = surface.coast ?? raised ?? raiseNow(raiseCoast(surface.seed, software, surface.wake));
  const seed = coast.origin?.seed ?? surface.seed;
  if (!coast.painted) surface.waitForPaint(() => coast.painted);
  const { scene, camera, haze, water, paving, flow, openSea, sun } = coast;
  const presentedCamera = software ? camera.clone() : camera;
  const stagedCamera = software ? camera.clone() : camera;
  surface.prepare(scene, camera);
  const town = group(scene);
  let frontage = group(town);
  let shop = district(frontage, front, seed);
  let details = software ? staticDetails(frontage) : undefined;
  const residents = group(town);
  map.attach(residents, scene);
  const foot = streetWalking(scene);
  let outdoors: { at: T.Vector3; path: string; retreat: number; firstPerson: boolean } | undefined;
  function redraw() {
    renderer.shadowMap.needsUpdate = true;
    wake();
  }
  let waiting: (() => void) | undefined;
  let missing = false;
  const streets = coastalStreets(scene, seed, paving, available => {
    foot.invalidate();
    missing = !available;
    if (available) surface.rebuilt();
    streetReady(available);
    redraw();
  }, kit);
  const channel = new T.Box3(
    new T.Vector3(river.left, river.water, plunge.z),
    new T.Vector3(river.right, river.water, 7),
  );
  const frustum = new T.Frustum();
  const projection = new T.Matrix4();
  // A hidden panel has no drawing area. Keep the last aspect so cameras that
  // divide by it, and the terrain they frame, stay finite.
  function canvasAspect() {
    const { clientWidth: width, clientHeight: height } = renderer.domElement;
    return width && height ? width / height : camera.aspect;
  }
  const civic = addresses.map(coastalRoute);
  let roads: CoastalRoad[] = civic;
  let gates = new Map<string, ReturnType<CoastalRoad['position']> & { door: WalkPose; passage: boolean; distant: boolean }>();
  let routes: ReadonlyMap<string, CoastalRoad> = new Map();
  let districtSites: readonly DistrictSite[] | undefined;
  let connections: readonly WorldRoute[] | undefined;
  let shape: LandShape | undefined;
  let addressesByResident: ReadonlyMap<string, string> | undefined;
  let gateVisible = false;
  const port = coastalHarbor(town);
  const { player } = coast;
  const actors = walkCharacters(scene, player, .32, shop);
  const matches = searchPosts(town);
  const presence = new T.Mesh(new T.RingGeometry(.48, .61, 48), new T.MeshBasicMaterial({ color: 0xffe28d }));
  presence.rotation.x = -Math.PI / 2;
  presence.visible = false;
  residents.add(presence);
  let interior: { view: InteriorView; group: T.Group } | undefined;
  let inspection: ReturnType<typeof functionRoom>;
  let gate: string | undefined;
  let restorePlayer: (() => void) | undefined;
  let attending: readonly Attendance[] = [];
  // Inside a declaration's room, its bench has guests only by proof that each thread edited that declaration.
  // A file's own room names nobody, so it admits the guest at the gate.
  function atBench(view: InteriorView) {
    if ('file' in view) return;
    if (!('definition' in view)) return [];
    // The building and the proof share a digest, so the lines identify the declaration.
    return attending.filter(({ path, digest, line, endLine }) => path === view.path && digest === view.digest &&
      line === view.definition.line && endLine === view.definition.endLine).map(bench => bench.actorId);
  }
  /** The editors' spots in the workshop that was last open. They outlast a new reading of its file. */
  let spots: { room: string; held: (string | undefined)[] } = { room: '', held: [] };
  /** Places the guests of the open room. Returns its building, or nothing when the walker no longer stands there. */
  function receive() {
    if (!interior) return;
    const { view, group: root } = interior;
    const anchor = gate && fittings(gate, view);
    if (!anchor || anchor !== root.parent || !anchor.parent?.parent) return;
    const { rotation } = anchor.parent;
    const guests = actors.enter(map.replay ? undefined : gate, atBench(view));
    if (!indoors(view)) {
      // Do not cover the right side of the open studies with the guest.
      for (const guest of guests) {
        guest.position.copy(anchor.localToWorld(new T.Vector3(1.36, 0, 2.53)));
        guest.rotation.y = rotation.y - .5;
      }
    } else if ('definition' in view) {
      const { owner, name } = view.definition, room = JSON.stringify([gate, view.path, owner, name]);
      if (spots.room !== room) spots = { room, held: [] };
      const places = benchSpots(view);
      takeSpots(spots.held, guests.map(guest => guest.userData.actorId as string), places.length);
      for (const guest of guests) {
        const place = places[spots.held.indexOf(guest.userData.actorId)];
        guest.visible = !!place;
        if (!place) continue;
        guest.scale.setScalar(.32 * root.scale.x);
        guest.position.copy(root.localToWorld(new T.Vector3(place.x, 0, place.z)));
        guest.rotation.y = rotation.y + place.turn;
      }
    }
    return anchor.parent;
  }
  let drawn: InteriorView | undefined;
  function pointerRay(x: number, y: number, active: T.Camera) {
    const rect = renderer.domElement.getBoundingClientRect();
    if (!rect.width || !rect.height || x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom) return;
    const ray = new T.Raycaster();
    ray.setFromCamera(new T.Vector2((x - rect.left) / rect.width * 2 - 1,
      1 - (y - rect.top) / rect.height * 2), active);
    return ray;
  }
  const buildings = interiors(scene, redraw);
  function fittings(key: string, view: InteriorView) {
    if ('civic' in view) {
      if (view.civic.key !== key) return;
      if (!civicBuilding(key)) return streets.civic(key);
      const mount = scene.getObjectByName('landmark-' + key);
      return mount instanceof T.Group ? mount : undefined;
    }
    const path = 'file' in view ? view.file.path : view.path;
    return path ? streets.fittings(key, path) : undefined;
  }
  function furnish(view?: InteriorView, anchor?: T.Group) {
    const before = interior?.view;
    if (before === view && interior?.group.parent === anchor) return;
    if (interior && interior.group.parent === anchor && view && 'definition' in view && before && 'definition' in before &&
      before.definition === view.definition && before.block === view.block &&
      before.operation === view.operation && before.observed === view.observed && before.probes === view.probes) {
      interior.view = view;
      return;
    }
    if (interior) dispose(interior.group);
    surface.furnished(!!view && !!anchor);
    inspection = undefined;
    interior = undefined;
    restorePlayer?.();
    restorePlayer = undefined;
    renderer.shadowMap.needsUpdate = true;
    // The planar canal reflector extends beneath the terraces. Cull it indoors.
    water.visible = !view || !anchor || !indoors(view);
    // A room stands below the waterline.
    openSea.visible = water.visible;
    // The far wall is within three world units. Skip distant street geometry
    // when the camera is entirely underground.
    camera.far = water.visible ? 145 : 3;
    if (!view || !anchor) return;
    const workshop = group(anchor);
    fitRoom(workshop, !indoors(view));
    if ('file' in view) {
      if (view.board) {
        anchor.add(buildings.stage);
        fitRoom(buildings.stage, false);
        changeBoard(workshop, view.board);
      }
      else fileHouse(workshop, view.file, view.definitions);
    } else if ('civic' in view) {
      const { theme } = view.civic;
      if (theme === 'gatehouse') gateBoard(workshop, view);
      else civicHouse(workshop, view, theme);
    } else {
      anchor.add(buildings.stage);
      fitRoom(buildings.stage, false);
      const open = functionRoom(workshop, view.definition, view.block, view.observed, view.operation, view.probes);
      if (!before || !('definition' in before) || before.definition.id !== view.definition.id ||
          before.block !== view.block || before.operation !== view.operation) inspection = open;
    }
    workshop.traverse(part => {
      if (part instanceof T.PointLight) {
        part.intensity *= workshop.scale.x ** part.decay;
        part.distance *= workshop.scale.x;
      }
    });
    interior = { view, group: workshop };
  }
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  reduced.addEventListener('change', wake);
  renderer.shadowMap.needsUpdate = true;
  return {
    updateDistrict(sites: readonly DistrictSite[], links: readonly WorldRoute[], next: Frontage,
      doors: ReadonlyMap<string, string>, land?: LandShape) {
      if (next.workshop !== front.workshop || next.hall !== front.hall || next.growth !== front.growth) {
        const previous = frontage;
        front = next;
        frontage = group(town);
        shop = district(frontage, front, seed);
        details = software ? staticDetails(frontage) : undefined;
        actors.moveKeepers(shop);
        foot.invalidate();
        dispose(previous);
      }
      if (districtSites === sites && connections === links && addressesByResident === doors && shape === land) return roads;
      shape = land;
      districtSites = sites;
      connections = links;
      addressesByResident = doors;
      foot.invalidate();
      streets.update(sites, links, land);
      const local = sites.map(districtRoute);
      roads = [...civic, ...local];
      routes = new Map(roads.map(road => [road.path, road]));
      gates = new Map(roads.filter(road => road.path !== 'departure').map(road => {
        const door = { path: road.path, distance: road.length, side: 0, facing: 1 as const };
        const site = 'site' in road ? road.site : undefined;
        return [road.path, { ...road.position(door), door, passage: !!site && onLane(site), distant: !!site?.gateway?.glimpse }];
      }));
      matches.place(routes);
      map.plan(gates, doors);
      renderer.shadowMap.needsUpdate = true;
      return roads;
    },
    room(view?: InteriorView, status?: (value: Loading) => void) {
      waiting = undefined;
      if (!view) {
        buildings.hide();
        furnish();
        return;
      }
      // A directory search can point elsewhere. Never dress this building
      // with a different file, or attach a late reply to another checkout.
      const key = gate;
      const mount = () => key && key === gate ? fittings(key, view) : undefined;
      // The route can reach the door before the first street draw. Wait for
      // the shared shell, and cancel on close, departure or another selection.
      if (key && !civicBuilding(key) && !missing && !streets.building(key)) {
        buildings.hide();
        furnish();
        status?.('loading');
        waiting = () => {
          if (key !== gate) { waiting = undefined; return; }
          if (missing || streets.building(key)) {
            this.room(view, status);
            wake();
          }
        };
        return;
      }
      if (!indoors(view) || !mount()) {
        buildings.hide();
        const anchor = mount();
        furnish(view, anchor);
        status?.(anchor ? 'ready' : 'unavailable');
        return;
      }
      buildings.show(state => {
        const anchor = mount();
        if (state === 'ready' && anchor) furnish(view, anchor);
        else if (state === 'unavailable' || !anchor) {
          buildings.hide();
          furnish();
          state = 'unavailable';
        }
        status?.(state);
      });
    },
    pickDefinition(clientX: number, clientY: number) {
      if (!interior || drawn !== interior.view || !('file' in interior.view)) return;
      const ray = pointerRay(clientX, clientY, presentedCamera);
      if (!ray) return;
      for (const { object } of ray.intersectObject(interior.group)) {
        for (let node: T.Object3D | null = object; node && node !== interior.group; node = node.parent) {
          const station = node.userData.station;
          if (station) return station as { id: string; block: number; index: number; operationId: string };
          if (typeof node.userData.definitionId === 'string') return node.userData.definitionId;
        }
      }
    },
    pickCivic(clientX: number, clientY: number): string | undefined {
      if (!interior || drawn !== interior.view || !('civic' in interior.view)) return;
      const ray = pointerRay(clientX, clientY, presentedCamera);
      if (!ray) return;
      for (const { object } of ray.intersectObject(interior.group)) {
        for (let node: T.Object3D | null = object; node && node !== interior.group; node = node.parent) {
          if (typeof node.userData.civicRoom === 'string') return node.userData.civicRoom;
        }
      }
    },
    pickStation(x: number, y: number) {
      // Do not interpret a click on a previous frame against newly loaded benches.
      if (!interior || drawn !== interior.view || !('definition' in interior.view)) return;
      const ray = pointerRay(x, y, presentedCamera);
      if (!ray) return;
      // The avatar and the Blender shell live outside the generated overlay.
      return pickWorkshop(interior.group, ray, buildings.stage, player.actor);
    },
    sail: port.sail,
    moor(boats: Parameters<typeof port.moor>[0]) {
      const changed = port.moor(boats);
      if (changed) renderer.shadowMap.needsUpdate = true;
      return changed;
    },
    cast: actors.update,
    attend(next: readonly Attendance[]) {
      if (attending === next) return false;
      attending = next;
      return true;
    },
    signs: (next: readonly SearchSign[]) => matches.show(next, routes),
    explore(pose: WalkPose, from?: FootPosition, forward = 0, turn = 0, seconds = 0) {
      if (map.replay || interior) return;
      if (!from) {
        const road = roads.find(road => road.path === pose.path);
        if (!road) return;
        const { at, yaw } = road.position(pose);
        const point = foot.start(at, yaw + (pose.facing < 0 ? Math.PI : 0));
        return point && { point };
      }
      const point = foot.step(from, forward, turn, seconds);
      if (!point) return;
      if (forward) {
        for (const { at, door, passage } of gates.values()) {
          // A free walker goes on through a neighbourhood's gate.
          if (!passage && at.distanceToSquared(point) <= .09 && at.distanceToSquared(from) > .09) return { point, door };
        }
      }
      return { point };
    },
    position(pose: WalkPose, phase: number, look?: Look, overview = false, departing = false, free?: FootPosition) {
      const canvas = renderer.domElement;
      camera.aspect = canvasAspect();
      camera.near = streetNear;
      const road = roads.find(r => r.path === pose.path);
      gate = !departing && !free && road && walkZone(road, pose.distance) === 'Gate' ? road.path : undefined;
      if (!road) return;
      if (interior) {
        const { view, group: root } = interior;
        const building = receive();
        if (building) {
          const actor = player.actor;
          actor.rotation.y = building.rotation.y + Math.PI;
          if (!indoors(view)) {
            // Leave the selectable bays clear but keep the traveller in shot.
            actor.position.copy(root.parent!.localToWorld(new T.Vector3(-1.36, 0, 2.53)));
          } else {
            if (!restorePlayer) {
              const scale = actor.scale.clone();
              restorePlayer = () => actor.scale.copy(scale);
              actor.scale.multiplyScalar(root.scale.x);
            }
            actor.position.copy(root.localToWorld(new T.Vector3(-.67, 0, 3 - pace(view))));
            player.step(reduced.matches ? 0 : pace(view) * 5, () => actor.position.y);
          }
          frameRoom(camera, view, root, Math.max(1, canvas.clientWidth), Math.max(1, canvas.clientHeight));
          return;
        }
        buildings.hide();
        furnish();
      }
      if (camera.view?.enabled) camera.clearViewOffset();
      const { at, facing, angle } = free ? frameOnFoot(camera, free) : frameRoute(camera, road, pose, look);
      if (departing) {
        streets.focus(at, 'departure');
        outdoors = undefined;
      } else map.position(camera, at, overview);
      // Move the shadow frustum in street-sized steps, keeping the sun direction
      // fixed and the waterfront lit whenever Harbor is selected.
      const inland = (free || 'site' in road) && at.z > 6 && look?.view !== 'harbor';
      const x = inland ? Math.round(at.x / 10) * 10 : 2;
      const z = inland ? Math.round(at.z / 10) * 10 : -7;
      // The map aims the sun itself, at all it shows.
      if (!overview && sun.aim(x, inland ? at.y : 0, z)) renderer.shadowMap.needsUpdate = true;
      // Overlook pulls the camera back past the near fog boundary.
      // Keep the upper terraces as legible as they are from the square.
      const lift = look?.lift ?? 0;
      const retreat = look?.view === 'overlook' ? 19 : 16 * lift;
      if (!departing) outdoors = { at, path: free ? '' : road.path, retreat, firstPerson: !!free && !overview };
      haze.near = 19 + retreat;
      haze.far = 67 + retreat;
      player.actor.position.copy(at);
      player.actor.rotation.y = facing + (!free && pose.facing < 0 ? Math.PI : 0);
      player.step(reduced.matches ? 0 : phase, free ? () => at.y : road.floor);
      const resident = actors.gate;
      if (resident && !resident.userData.visit) {
        const spot = 'site' in road
          ? [road.site.x - road.site.side * 0.84, road.site.y, road.site.z, road.site.side > 0 ? 2.1 : -0.9] as const
          : visitors[road.path];
        gateVisible = !!spot;
        if (spot) {
          const [x, y, z, angle] = spot;
          resident.position.set(x, y, z);
          resident.rotation.y = angle;
        }
      }
      return angle;
    },
    // Only public scenery and the anonymous operator remain during admission.
    // With a stride the next surface resumes this exact view, so the camera holds still.
    depart(pose: WalkPose, stride?: Stride) {
      if (!coast.painted) return false;
      const steady = stride && !interior;
      this.room();
      this.cast([]);
      this.signs([]);
      player.actor.visible = true;
      player.action('focused');
      this.moor([]);
      const road = roads.find(r => r.path === pose.path);
      if (!road) return false;
      coast.origin = { ...roadPosition(pose, 'site' in road ? road.site : undefined), ...stride, ...(stride && { seed }) };
      if (software) {
        surface.clearSoftwareFrame();
        return true;
      }
      // An untouched or already cleared canvas has no scoped pixels. A
      // departure during startup must not force a synchronous first draw.
      if (surface.neutralFrame) return true;
      streets.update('site' in road ? [departingLane(road.site)] : [], [], shape);
      scene.traverse(part => {
        if (part instanceof T.Mesh && part.material.userData?.scopeLabel) part.visible = false;
      });
      residents.visible = false;
      if (steady) {
        player.actor.visible = !stride.free;
        streets.focus(player.actor.position, 'departure');
        gate = outdoors = undefined;
      } else this.position(pose, 0, undefined, false, true);
      this.render();
      return true;
    },
    /** Move the names on the frame now shown, without drawing another. */
    relabel() {
      const canvas = renderer.domElement;
      if (canvas.dataset.scene) actors.labels(canvas, presentedCamera, !!drawn);
    },
    resized() {
      return camera.aspect !== canvasAspect();
    },
    get flowing() {
      if (interior || reduced.matches || map.frozen) return false;
      // Read the matrices updated by the last render, including a dragged camera.
      frustum.setFromProjectionMatrix(projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
      return map.operator?.state === 'composing' || (!map.replay && actors.busy(frustum)) || frustum.intersectsBox(channel);
    },
    render() {
      const canvas = renderer.domElement;
      const now = performance.now();
      if (port.advance(now, reduced.matches)) renderer.shadowMap.needsUpdate = true;
      if (inspection) {
        if (!inspection(now, reduced.matches || map.frozen)) inspection = undefined;
        renderer.shadowMap.needsUpdate = true;
      }
      let travelling = false;
      if (outdoors && !interior) {
        const { at, path, retreat } = outdoors;
        actors.showLive(!map.replay);
        matches.visible = !map.replay;
        if (outdoors.firstPerson) player.actor.visible = false;
        if (actors.gate && !actors.gate.userData.visit) actors.gate.visible = gateVisible && !map.replay;
        if (!map.replay) travelling = actors.advance(routes, now, reduced.matches || map.frozen, map.standing, camera.position);
        const action = map.operator?.state ?? 'focused';
        player.action(action, reduced.matches || map.frozen ? 0 : now / 1000);
        presence.visible = !!map.operator;
        presence.position.copy(at);
        presence.position.y += .04;
        presence.material.color.setHex(action === 'composing' ? 0x8cf6ff : 0xffe28d);
        const overview = map.frame(camera, path, now, reduced.matches, actors.positions, port.positions);
        presence.scale.setScalar(overview ? Math.max(1, overview.radius / 18) : 1);
        if (overview) {
          // In steps of ten, so that panning the map does not draw the shadows again on every frame.
          const { center, radius } = overview;
          const reach = Math.max(sun.street, Math.ceil(radius / 10) * 10 + 10);
          if (sun.aim(Math.round(center.x / 10) * 10, center.y, Math.round(center.z / 10) * 10, reach)) renderer.shadowMap.needsUpdate = true;
        }
        if (streets.focus(at, path, overview)) {
          foot.invalidate();
          renderer.shadowMap.needsUpdate = true;
        }
        travelling = streets.trace(now, reduced.matches || map.frozen) || travelling;
        const distance = camera.position.distanceTo(at);
        haze.near = overview ? camera.position.y + overview.radius * .55 : Math.max(19 + retreat, distance);
        haze.far = haze.near + 48;
      }
      if (interior && !map.replay) {
        // Threads go on walking while a room is open. Only one that belongs in it needs the next frame at once.
        actors.advance(routes, now, reduced.matches || map.frozen, map.standing, camera.position, gate);
        receive();
        travelling = actors.expects(gate, atBench(interior.view));
      }
      const time = reduced.matches || map.frozen ? 0 : (now / 1000) % (Math.PI * 2);
      flow(time);
      (water.material as T.ShaderMaterial).uniforms.flow!.value = time;
      if (details) {
        camera.updateMatrixWorld();
        frustum.setFromProjectionMatrix(projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
        coast.details?.(frustum, camera, canvas.height);
        details(frustum, camera, canvas.height);
      }
      const room = interior?.view;
      const address = gate;
      const mounted = address && (civicBuilding(address) ? scene.getObjectByName('landmark-' + address)?.parent : streets.building(address));
      const operator = outdoors && !interior ? map.operator?.state : undefined;
      // Software rendering can present this frame after the next camera change.
      const cameraView = outdoors && !interior ? map.view : undefined;
      surface.submit(scene, camera, () => {
        if (software) presentedCamera.copy(stagedCamera);
        drawn = room;
        if (cameraView) canvas.dataset.view = cameraView;
        else delete canvas.dataset.view;
        if (address && mounted) {
          canvas.dataset.gate = address;
          canvas.dataset.building = mounted.uuid;
        } else {
          delete canvas.dataset.gate;
          delete canvas.dataset.building;
        }
        if (operator) canvas.dataset.operator = operator;
        else delete canvas.dataset.operator;
        const view = room ? ('file' in room ? 'file' : 'civic' in room ? 'civic' : 'function') : 'street';
        if (canvas.dataset.scene !== view) canvas.dataset.scene = view;
        actors.labels(canvas, presentedCamera, !!room);
        presented?.();
      });
      if (software) stagedCamera.copy(camera);
      waiting?.();
      return port.sailing || travelling || !!inspection;
    },
    close(keepCoast = false) {
      if (software) surface.clearSoftwareFrame();
      waiting = undefined;
      reduced.removeEventListener('change', wake);
      delete renderer.domElement.dataset.scene;
      delete renderer.domElement.dataset.view;
      delete renderer.domElement.dataset.gate;
      delete renderer.domElement.dataset.building;
      delete renderer.domElement.dataset.operator;
      furnish();
      buildings.close();
      streets.release();
      renderer.shadowMap.needsUpdate = true;
      if (keepCoast) {
        dispose(town);
        return coast;
      }
      coast.dispose();
    },
  };
}
