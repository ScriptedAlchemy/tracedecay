import * as T from 'three';
import { walkCharacters } from './walkCharacters.ts';
import { buildHome } from './architecture.ts';
import { coastalHarbor } from './coastalHarbor.ts';
import { batch, dispose, group } from './models.ts';
import { footShadow, lamplight, shopkeeper } from './streetDetails.ts';
import { addresses, coastalRoute, coastalCamera, type Address } from './coastalRoutes.ts';
import { springTraveller } from './springCast.ts';
import { ridges, springGarden, springSky } from './springGarden.ts';
import { springHall } from './springHall.ts';
import { springGlasshouse, springObservatory } from './springLandmarks.ts';
import { canal, promenade, springBridge, upperSteps } from './springRiver.ts';
import { springPier } from './springPier.ts';
import { springFalls } from './springFalls.ts';
import { bank, river, plunge, terrace, summit, type Look } from './springRoutes.ts';
import { springWorkshop } from './springWorkshop.ts';
import type { WalkPose } from './walkRoad.ts';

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

function district(scene: T.Scene, front: Frontage, seed: number) {
  const town = group(scene);
  const paving = promenade(town, seed);
  upperSteps(town, seed, paving);
  buildHome(group(town, -5.79, summit, -26.7), 'forge', seed, front.growth, false);
  buildHome(group(town, -10.9, summit, -26.7), 'mill', seed, front.growth, false, 1);
  springBridge(town, seed);
  springGarden(town, seed);
  ridges(town, seed);
  const flow = springFalls(group(town, plunge.x, river.water, plunge.z), seed);
  springPier(group(town, bank(-5.7), 0, -5.7), seed);
  const shop = group(town, -2.97, 0, -1.73);
  shop.rotation.y = 0.31;
  springWorkshop(shop, front.workshop, seed);
  springHall(group(town, 0, terrace, -18.9), front.hall, seed);
  springObservatory(group(town, 13.84, 0, -13.6));
  springGlasshouse(group(town, 5.7, 0, -15.95));
  for (const [x, z, kind] of [
    [21.7, -10.45, 'mill'], [20, -2, 'cottage'], [-12, -7.2, 'forge'], [-9.25, 1.2, 'mill'],
    [18.35, -18.3, 'library'], [-12, -15.4, 'cottage'],
  ] as const) {
    const home = group(town, x, 0, z);
    home.rotation.y = x < 0 ? 1.07 : -0.83;
    home.scale.setScalar(1.44);
    buildHome(home, kind, seed, front.growth, false);
  }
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
  lamplight(town, shop, 1);
  batch(town);
  return { shop, flow };
}

export function coastalScene(renderer: T.WebGLRenderer, seed: number, front: Frontage) {
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera(50, 1, 0.055, 145);
  const light = new T.DirectionalLight(0xffe3b1, 3.35);
  light.target.position.set(2, 0, -7);
  light.position.set(15, 11, 2);
  light.castShadow = true;
  light.shadow.mapSize.set(2048, 2048);
  light.shadow.bias = -0.00019;
  light.shadow.normalBias = 0.008;
  Object.assign(light.shadow.camera, { left: -15, right: 15, top: 15, bottom: -15, far: 40 });
  light.shadow.camera.updateProjectionMatrix();
  scene.add(light, light.target, new T.HemisphereLight(0xc2deff, 0xffc2c7, 1.54));
  scene.fog = new T.Fog(0xd1dfef, 19, 67);
  const sky = springSky();
  scene.background = sky;
  const { shop, flow } = district(scene, front, seed);
  let nearSpring = false;
  const town = group(scene);
  const water = canal();
  scene.add(water);
  const roads = addresses.map(coastalRoute);
  const port = coastalHarbor(town);
  const actors = walkCharacters(scene, () => ({ ...springTraveller(town), height: 1.04 }),
    0.55, kind => shopkeeper(shop, kind, true));
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  renderer.shadowMap.needsUpdate = true;
  return {
    roads,
    sail: port.sail,
    moor(boats: Parameters<typeof port.moor>[0]) {
      const changed = port.moor(boats);
      if (changed) renderer.shadowMap.needsUpdate = true;
      return changed;
    },
    cast(people: Parameters<typeof actors.update>[0]) {
      const previous = actors.traveller;
      const changed = actors.update(people);
      if (actors.traveller && actors.traveller !== previous) footShadow(actors.traveller.actor, 1);
      return changed;
    },
    position(pose: WalkPose, phase: number, look?: Look) {
      const road = roads.find((r) => r.path === pose.path)!;
      const { at, yaw, facing } = road.position(pose);
      nearSpring = !look?.view && pose.path === 'falls' && at.z < -14;
      const player = actors.traveller;
      if (player) {
        player.actor.position.copy(at);
        player.actor.rotation.y = facing + (pose.facing < 0 ? Math.PI : 0);
        player.step?.(reduced.matches ? 0 : phase, road.floor);
      }
      const resident = actors.gate;
      if (resident) {
        const spot = visitors[road.path];
        resident.visible = !!spot;
        if (spot) {
          const [x, y, z, angle] = spot;
          resident.position.set(x, y, z);
          resident.rotation.y = angle;
        }
      }
      const canvas = renderer.domElement;
      camera.aspect = canvas.clientWidth / Math.max(1, canvas.clientHeight);
      const { x, y, z, angle, pitch, fov } = coastalCamera(at, yaw, camera.aspect, look,
        T.MathUtils.smoothstep(pose.distance / road.length, 0.74, 1));
      camera.position.set(x, y, z);
      camera.rotation.set(pitch, -angle, 0, 'YXZ');
      camera.fov = fov;
      camera.updateProjectionMatrix();
      return angle;
    },
    resized() {
      const canvas = renderer.domElement;
      return camera.aspect !== canvas.clientWidth / Math.max(1, canvas.clientHeight);
    },
    get flowing() { return nearSpring && !reduced.matches; },
    render() {
      const canvas = renderer.domElement;
      const now = performance.now();
      if (port.advance(now, reduced.matches)) renderer.shadowMap.needsUpdate = true;
      const time = reduced.matches ? 0 : (now / 1000) % (Math.PI * 2);
      flow(time);
      (water.material as T.ShaderMaterial).uniforms.flow!.value = time;
      renderer.render(scene, camera);
      actors.labels(canvas, camera);
      return port.sailing;
    },
    close() {
      water.removeFromParent();
      water.geometry.dispose();
      water.dispose();
      dispose(scene);
      sky.dispose();
      light.shadow.dispose();
      renderer.shadowMap.needsUpdate = true;
    },
  };
}
