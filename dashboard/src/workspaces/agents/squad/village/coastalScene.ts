import * as T from 'three';
import { walkCharacters } from './walkCharacters.ts';
import { buildHome } from './architecture.ts';
import { coastalHarbor } from './coastalHarbor.ts';
import { batch, dispose, group } from './models.ts';
import { footShadow, lamplight, shopkeeper } from './streetDetails.ts';
import { addresses, coastalRoute, coastalCamera, districtOverlook, type Address } from './coastalRoutes.ts';
import { springTraveller } from './springCast.ts';
import { ridges, springGarden, springSky } from './springGarden.ts';
import { springHall } from './springHall.ts';
import { springGlasshouse, springObservatory } from './springLandmarks.ts';
import { canal, promenade, springBridge, upperSteps } from './springRiver.ts';
import { springPier } from './springPier.ts';
import { springFalls } from './springFalls.ts';
import { bank, river, plunge, terrace, summit, type Look } from './springRoutes.ts';
import { springWorkshop } from './springWorkshop.ts';
import { staticDetails } from './staticDetails.ts';
import { roadPosition } from './threadTravel.ts';
import type { WalkPose } from './walkRoad.ts';
import { avenue, laneBend, frameWalk, departingLane, districtRoute, streetCamera, type DistrictSite } from './coastalDistrict.ts';
import type { StreetKit } from './streetKit.ts';
import { coastalStreets } from './coastalStreets.ts';
import { functionRoom, pickWorkshop } from './functionRoom.ts';
import { interiors, type Loading } from './interiors.ts';
import { fileHouse } from './fileHouse.ts';
import { civicHouse } from './civicHouse.ts';
import type { InteriorView } from './program.ts';
import type { coastalMap } from './coastalMap.ts';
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

function landscape(scene: T.Scene, seed: number) {
  const town = group(scene);
  const paving = promenade(town, seed);
  upperSteps(town, seed, paving);
  springBridge(town, seed);
  springGarden(town, seed);
  ridges(town, seed);
  const flow = springFalls(group(town, plunge.x, river.water, plunge.z), seed);
  springPier(group(town, bank(-5.7), 0, -5.7), seed);
  springObservatory(group(town, 13.84, 0, -13.6));
  springGlasshouse(group(town, 5.7, 0, -15.95));
  const lodge = group(town, 14.8, 5.67, -28);
  lodge.rotation.y = -0.53;
  lodge.scale.setScalar(1.02);
  buildHome(lodge, 'library', seed, 2, false);
  const library = group(town, -5.45, 0, -8.05);
  library.rotation.y = Math.PI / 2;
  buildHome(library, 'library', seed, 1, false);
  const cottage = group(town, 15, 0, -7.7);
  cottage.rotation.y = -Math.PI / 2;
  buildHome(cottage, 'cottage', seed, 0, false);
  lamplight(town, undefined, 1);
  batch(town, 12);
  return { paving, flow, town };
}

function district(town: T.Group, front: Frontage, seed: number) {
  buildHome(group(town, -5.79, summit, -26.7), 'forge', seed, front.growth, false);
  buildHome(group(town, -10.9, summit, -26.7), 'mill', seed, front.growth, false, 1);
  const shop = group(town, -2.97, 0, -1.73);
  shop.rotation.y = 0.31;
  springWorkshop(shop, front.workshop, seed);
  springHall(group(town, 0, terrace, -18.9), front.hall, seed);
  lamplight(town, shop, 1);
  batch(town, 12);
  return shop;
}

type CoastalRoad = ReturnType<typeof coastalRoute> | ReturnType<typeof districtRoute>;

export function frameRoute(camera: T.PerspectiveCamera, road: CoastalRoad, pose: WalkPose, look?: Look) {
  const { at, yaw, facing } = road.position(pose);
  let ground;
  if ('site' in road && !look?.view) {
    ground = streetCamera(road.site, at, yaw, camera.aspect, look);
  } else if ('site' in road && look?.view === 'overlook' && pose.distance > 0) {
    const offset = at.x < avenue - .8 ? at.z - road.site.lane - laneBend(at.x) : 0;
    const bend = (laneBend(at.x + 4) - laneBend(at.x)) / 4;
    ground = districtOverlook(at, offset, camera.aspect, { ...look, pitch: look.pitch - Math.abs(bend) * .72 });
  } else {
    ground = coastalCamera(at, yaw, camera.aspect, look, T.MathUtils.smoothstep(pose.distance / road.length, 0.74, 1));
  }
  frameWalk(camera, ground, at, look?.lift ?? 0);
  return { at, facing, angle: ground.angle };
}

// Only public geometry and the anonymous player survive an in-page scope change.
// No project labels, readers, callbacks or survey data belong to this layer.
function publicCoast(seed: number, singlePass: boolean) {
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera(50, 1, 0.055, 145);
  const light = new T.DirectionalLight(0xffe3b1, 3.35);
  light.target.position.set(2, 0, -7);
  light.position.set(15, 11, 2);
  light.castShadow = !singlePass;
  light.shadow.mapSize.set(2048, 2048);
  light.shadow.bias = -0.00019;
  light.shadow.normalBias = 0.008;
  Object.assign(light.shadow.camera, { left: -15, right: 15, top: 15, bottom: -15, far: 40 });
  light.shadow.camera.updateProjectionMatrix();
  scene.add(light, light.target, new T.HemisphereLight(0xc2deff, 0xffc2c7, 1.54));
  const haze = new T.Fog(0xd1dfef, 19, 67);
  scene.fog = haze;
  const sky = springSky();
  scene.background = sky;
  const water = canal(!singlePass);
  scene.add(water);
  const { flow, paving, town } = landscape(scene, seed);
  const details = singlePass ? staticDetails(town) : undefined;
  const player = springTraveller(group(scene));
  player.actor.traverse(part => (part.castShadow = false));
  footShadow(player.actor, 1);
  return {
    scene, camera, light, haze, sky, water, flow, paving, player, details,
    origin: undefined as ReturnType<typeof roadPosition> | undefined,
    dispose() {
      water.removeFromParent();
      water.geometry.dispose();
      water.dispose();
      dispose(scene);
      sky.dispose();
      light.shadow.dispose();
    },
  };
}
export type PublicCoast = ReturnType<typeof publicCoast>;

export function coastalScene(
  surface: { map: ReturnType<typeof coastalMap>; renderer: T.WebGLRenderer; seed: number; kit: StreetKit; singlePass: boolean; readonly neutralFrame: boolean; coast?: PublicCoast | undefined },
  front: Frontage, wake: () => void, streetReady: (available: boolean) => void,
) {
  const { renderer, seed, kit, singlePass, map } = surface;
  const coast = surface.coast ?? publicCoast(seed, singlePass);
  const { scene, camera, light, haze, sky, water, paving, flow } = coast;
  const town = group(scene);
  let frontage = group(town);
  let shop = district(frontage, front, seed);
  let details = singlePass ? staticDetails(frontage) : undefined;
  const residents = group(town);
  map.attach(residents);
  let outdoors: { at: T.Vector3; path: string; retreat: number } | undefined;
  function redraw() {
    renderer.shadowMap.needsUpdate = true;
    wake();
  }
  const streets = coastalStreets(scene, seed, paving, available => {
    streetReady(available);
    redraw();
  }, kit);
  const channel = new T.Box3(
    new T.Vector3(river.left, river.water, plunge.z),
    new T.Vector3(river.right, river.water, 7),
  );
  const frustum = new T.Frustum();
  const projection = new T.Matrix4();
  const civic = addresses.map(coastalRoute);
  let roads: CoastalRoad[] = civic;
  let districtSites: readonly DistrictSite[] | undefined;
  let connections: readonly WorldRoute[] | undefined;
  let addressesByResident: ReadonlyMap<string, string> | undefined;
  let gateVisible = false;
  const port = coastalHarbor(town);
  const { player } = coast;
  const actors = walkCharacters(scene, player, 0.55, kind => shopkeeper(shop, kind, true));
  const presence = new T.Mesh(new T.RingGeometry(.48, .61, 48), new T.MeshBasicMaterial({ color: 0xffe28d }));
  presence.rotation.x = -Math.PI / 2;
  presence.visible = false;
  residents.add(presence);
  let interior: { view: InteriorView; group: T.Group } | undefined;
  const roomLevel = 180;
  let drawn: InteriorView | undefined;
  function pointerRay(x: number, y: number, active: T.Camera) {
    const rect = renderer.domElement.getBoundingClientRect();
    if (!rect.width || !rect.height || x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom) return;
    const ray = new T.Raycaster();
    ray.setFromCamera(new T.Vector2((x - rect.left) / rect.width * 2 - 1,
      1 - (y - rect.top) / rect.height * 2), active);
    return ray;
  }
  const buildings = interiors(scene, roomLevel, redraw);
  const daylight = new T.Color(0x91cdeb);
  const frontCamera = new T.OrthographicCamera(-4, 4, 2.65, -2.65, 0.1, 90);
  frontCamera.position.set(0, roomLevel + 3.8, 12);
  frontCamera.lookAt(0, roomLevel + 2.32, 0);
  frontCamera.updateMatrixWorld();
  function frameHouse(width: number, height: number) {
    const stacked = width <= 750;
    const viewWidth = stacked ? width : width - Math.min(width * .34, 400) - width * .015;
    const viewHeight = stacked ? height * .46 : height * .9;
    const scale = Math.min(viewWidth / (stacked ? 8.56 : 9.32), viewHeight / 6.3);
    const centerY = stacked ? height * 0.31 : height * 0.52;
    frontCamera.left = -viewWidth * 0.5 / scale;
    frontCamera.right = frontCamera.left + width / scale;
    frontCamera.top = centerY / scale;
    frontCamera.bottom = frontCamera.top - height / scale;
    frontCamera.updateProjectionMatrix();
  }
  function furnish(view?: InteriorView) {
    const before = interior?.view;
    if (before === view) return;
    if (interior && view && 'definition' in view && before && 'definition' in before &&
      before.definition === view.definition && before.block === view.block &&
      before.operation === view.operation && before.observed === view.observed && before.probes === view.probes) {
      interior.view = view;
      return;
    }
    if (interior) dispose(interior.group);
    interior = undefined;
    // File and civic buildings share the house cutaway shell and front camera.
    const house = view && !('definition' in view);
    scene.background = house ? daylight : sky;
    if (house) {
      light.position.set(5, roomLevel + 7, 7);
      light.target.position.set(0, roomLevel + 2, 0);
    } else {
      light.position.set(15, 11, 2);
      light.target.position.set(2, 0, -7);
    }
    const radius = house ? 6 : 15;
    Object.assign(light.shadow.camera, { left: -radius, right: radius, top: radius, bottom: -radius });
    light.shadow.camera.updateProjectionMatrix();
    renderer.shadowMap.needsUpdate = true;
    if (!view) return;
    const workshop = group(scene, 0, roomLevel, 0);
    if ('file' in view) {
      fileHouse(workshop, view.file, view.definitions);
    } else if ('civic' in view) {
      civicHouse(workshop, view);
    } else {
      functionRoom(workshop, view.definition, view.block, view.observed, view.operation, view.probes);
    }
    interior = { view, group: workshop };
  }
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  reduced.addEventListener('change', wake);
  renderer.shadowMap.needsUpdate = true;
  return {
    updateDistrict(sites: readonly DistrictSite[], links: readonly WorldRoute[], next: Frontage,
      doors: ReadonlyMap<string, string>) {
      if (next.workshop !== front.workshop || next.hall !== front.hall || next.growth !== front.growth) {
        const previous = frontage;
        front = next;
        frontage = group(town);
        shop = district(frontage, front, seed);
        details = singlePass ? staticDetails(frontage) : undefined;
        actors.moveKeepers(shop);
        dispose(previous);
      }
      if (districtSites === sites && connections === links && addressesByResident === doors) return roads;
      districtSites = sites;
      connections = links;
      addressesByResident = doors;
      streets.update(sites, links);
      roads = [...civic, ...sites.map(districtRoute)];
      map.plan(new Map(roads.filter(road => road.path !== 'departure').map(road => [
        road.path, road.position({ path: road.path, distance: road.length, side: 0, facing: 1 }),
      ])), doors);
      renderer.shadowMap.needsUpdate = true;
      return roads;
    },
    room(view?: InteriorView, status?: (value: Loading) => void) {
      if (!view) {
        buildings.hide();
        furnish();
        return;
      }
      buildings.show('definition' in view ? ['workshop'] : ['garden', 'house'], state => {
        if (state === 'ready') furnish(view);
        else if (state === 'unavailable') furnish();
        status?.(state);
      });
    },
    pickDefinition(clientX: number, clientY: number): string | undefined {
      if (!interior || drawn !== interior.view || !('file' in interior.view)) return;
      const ray = pointerRay(clientX, clientY, frontCamera);
      if (!ray) return;
      for (const { object } of ray.intersectObject(interior.group)) {
        for (let node: T.Object3D | null = object; node && node !== interior.group; node = node.parent) {
          if (typeof node.userData.definitionId === 'string') return node.userData.definitionId;
        }
      }
    },
    pickCivic(clientX: number, clientY: number): string | undefined {
      if (!interior || drawn !== interior.view || !('civic' in interior.view)) return;
      const ray = pointerRay(clientX, clientY, frontCamera);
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
      const ray = pointerRay(x, y, camera);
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
    position(pose: WalkPose, phase: number, look?: Look, overview = false, departing = false) {
      const canvas = renderer.domElement;
      camera.aspect = canvas.clientWidth / Math.max(1, canvas.clientHeight);
      if (interior) {
        if (!('definition' in interior.view)) {
          player.actor.position.y = 0;
          frameHouse(Math.max(1, canvas.clientWidth), Math.max(1, canvas.clientHeight));
          return;
        }
        const distance = interior.view.distance;
        const z = 3 - distance;
        player.actor.position.set(-0.42, roomLevel, z);
        player.actor.rotation.y = Math.PI;
        player.step(reduced.matches ? 0 : distance * 5, () => roomLevel);
        camera.position.set(0, roomLevel + 1.76, z + 2.55);
        camera.lookAt(0, roomLevel + 1.05, -1.5);
        const width = Math.max(1, canvas.clientWidth), height = Math.max(1, canvas.clientHeight);
        const stacked = width <= 750;
        camera.fov = camera.aspect < 0.8 ? 78 : 54;
        camera.setViewOffset(width, height, stacked ? 0 : Math.min(width * 0.16, 204),
          stacked ? height * 0.18 : 0, width, height);
        return;
      }
      if (camera.view?.enabled) camera.clearViewOffset();
      const road = roads.find(r => r.path === pose.path);
      if (!road) return;
      const { at, facing, angle } = frameRoute(camera, road, pose, look);
      if (departing) {
        streets.focus(at, 'departure');
        outdoors = undefined;
      } else map.position(camera, at, overview);
      // Move the shadow frustum in street-sized steps, keeping the sun direction
      // fixed and the waterfront lit whenever Harbor is selected.
      const inland = 'site' in road && at.z > 6 && look?.view !== 'harbor';
      const x = inland ? Math.round(at.x / 10) * 10 : 2;
      const z = inland ? Math.round(at.z / 10) * 10 : -7;
      if (light.target.position.x !== x || light.target.position.z !== z) {
        const y = inland ? at.y : 0;
        light.target.position.set(x, y, z);
        light.position.set(x + 13, y + 11, z + 9);
        renderer.shadowMap.needsUpdate = true;
      }
      // Overlook pulls the camera back past the near fog boundary.
      // Keep the upper terraces as legible as they are from the square.
      const lift = look?.lift ?? 0;
      const retreat = look?.view === 'overlook' ? 19 : 16 * lift;
      if (!departing) outdoors = { at, path: road.path, retreat };
      haze.near = 19 + retreat;
      haze.far = 67 + retreat;
      player.actor.position.copy(at);
      player.actor.rotation.y = facing + (pose.facing < 0 ? Math.PI : 0);
      player.step(reduced.matches ? 0 : phase, road.floor);
      const resident = actors.gate;
      if (resident) {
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
    depart(pose: WalkPose) {
      this.room();
      this.cast([]);
      player.actor.visible = true;
      player.action('focused');
      this.moor([]);
      const road = roads.find(r => r.path === pose.path);
      if (!road) return false;
      coast.origin = roadPosition(pose, 'site' in road ? road.site : undefined);
      // The previous departure already painted this canvas without scoped
      // content. Keep it until the incoming street actually submits a frame.
      if (surface.neutralFrame) return true;
      streets.update('site' in road ? [departingLane(road.site)] : [], []);
      scene.traverse(part => {
        if (part instanceof T.Mesh && part.material.userData?.scopeLabel) part.visible = false;
      });
      residents.visible = false;
      this.position(pose, 0, undefined, false, true);
      this.render();
      return true;
    },
    resized() {
      const canvas = renderer.domElement;
      return camera.aspect !== canvas.clientWidth / Math.max(1, canvas.clientHeight);
    },
    get flowing() {
      if (interior || reduced.matches || map.frozen) return false;
      // Read the matrices updated by the last render, including a dragged camera.
      frustum.setFromProjectionMatrix(projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
      return map.operator?.state === 'composing' || frustum.intersectsBox(channel);
    },
    render() {
      const canvas = renderer.domElement;
      const now = performance.now();
      if (port.advance(now, reduced.matches)) renderer.shadowMap.needsUpdate = true;
      if (outdoors && !interior) {
        const { at, path, retreat } = outdoors;
        actors.showLive(!map.replay);
        if (actors.gate) actors.gate.visible = gateVisible && !map.replay;
        const action = map.operator?.state ?? 'focused';
        player.action(action, reduced.matches || map.frozen ? 0 : now / 1000);
        presence.visible = !!map.operator;
        presence.position.copy(at);
        presence.position.y += .04;
        presence.material.color.setHex(action === 'composing' ? 0x8cf6ff : 0xffe28d);
        const overview = map.frame(camera, path, now, reduced.matches, actors.positions, port.positions);
        presence.scale.setScalar(overview ? Math.max(1, overview.radius / 18) : 1);
        if (streets.focus(at, path, overview)) renderer.shadowMap.needsUpdate = true;
        const distance = camera.position.distanceTo(at);
        haze.near = overview ? camera.position.y + overview.radius * .55 : Math.max(19 + retreat, distance);
        haze.far = haze.near + 48;
      }
      const time = reduced.matches || map.frozen ? 0 : (now / 1000) % (Math.PI * 2);
      flow(time);
      (water.material as T.ShaderMaterial).uniforms.flow!.value = time;
      const active = interior && !('definition' in interior.view) ? frontCamera : camera;
      if (details && active === camera) {
        camera.updateMatrixWorld();
        frustum.setFromProjectionMatrix(projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
        coast.details?.(frustum, camera, canvas.height);
        details(frustum, camera, canvas.height);
      }
      renderer.render(scene, active);
      drawn = interior?.view;
      // Decoding the model can precede the first draw by several frames.
      const view = interior ? ('file' in interior.view ? 'file' : 'civic' in interior.view ? 'civic' : 'function') : 'street';
      if (canvas.dataset.scene !== view) canvas.dataset.scene = view;
      actors.labels(canvas, active);
      return port.sailing;
    },
    close(keepCoast = false) {
      reduced.removeEventListener('change', wake);
      delete renderer.domElement.dataset.scene;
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
