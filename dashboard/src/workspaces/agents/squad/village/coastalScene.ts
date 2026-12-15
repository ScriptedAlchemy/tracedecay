import * as T from 'three';
import { walkCharacters } from './walkCharacters.ts';
import { buildHome } from './architecture.ts';
import { coastalHarbor } from './coastalHarbor.ts';
import { batch, box, dispose, group, panel } from './models.ts';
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
import { districtAddresses, type CoastalDistrict, type DistrictAddress } from './coastalDistrict.ts';
import { folderLandmark } from './estateLayout.ts';
import { fileWorkshop } from './history.ts';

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

const districtSites = {
  forge: { home: [-12, -7.2, 'forge'], sign: [-6.32, summit + 1.93, -24.94, 0] },
  mill: { home: [-12, -15.4, 'cottage'], sign: [-10.9, summit + 1.96, -24.98, 0] },
  library: { home: [-9.25, 1.2, 'mill'], sign: [-3.89, 1.88, -8.05, Math.PI / 2] },
  cottage: { home: [20, -2, 'cottage'], sign: [13.36, 1.91, -7.7, -Math.PI / 2] },
  observatory: { home: [18.35, -18.3, 'library'], sign: [13.84, 1.91, -11.57, 0] },
  glasshouse: { home: [21.7, -10.45, 'mill'], sign: [5.7, 1.75, -14.71, 0] },
} as const;

function parcelSign(parent: T.Group, site: DistrictAddress, label: string, warning: boolean) {
  const [x, y, z, yaw] = districtSites[site].sign;
  const plaque = group(parent, x, y, z);
  plaque.rotation.y = yaw;
  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = 144;
  const ink = canvas.getContext('2d');
  if (!ink) return;
  ink.fillStyle = '#402923';
  ink.fillRect(0, 0, canvas.width, canvas.height);
  ink.strokeStyle = warning ? '#ffc156' : '#d6aa6e';
  ink.lineWidth = 6;
  ink.strokeRect(12, 12, 616, 120);
  ink.fillStyle = '#ffedc8';
  ink.textAlign = 'center';
  ink.textBaseline = 'middle';
  const letters = Array.from(label);
  const name = letters.length > 30 ? letters.slice(0, 29).join('') + '…' : label;
  ink.font = 'bold 76px Georgia, serif';
  if (warning) {
    ink.fillStyle = '#ffc156';
    ink.beginPath();
    ink.moveTo(78, 24);
    ink.lineTo(130, 115);
    ink.lineTo(26, 115);
    ink.fill();
    ink.fillStyle = '#402923';
    ink.fillText('!', 78, 85);
    ink.fillStyle = '#ffedc8';
  }
  ink.fillText(name, warning ? 376 : 320, 75, warning ? 464 : 580);
  const paint = new T.CanvasTexture(canvas);
  paint.colorSpace = T.SRGBColorSpace;
  plaque.name = 'directory-sign-' + site;
  // The board projects beyond the lintel and proof lamp. Anchor it
  // back into the facade on either side of the doorway.
  for (const side of [-1, 1]) box(plaque, '#70412b', side * 0.73, 0.1, -0.32, 0.075, 0.08, 0.68);
  box(plaque, '#6f4935', 0, 0, 0, 1.72, 0.40, 0.055);
  panel(plaque, new T.MeshBasicMaterial({ map: paint }), 0, 0, 0.03, 1.68, 0.378);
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
  const plots = new Map<DistrictAddress, { key: string; model: T.Group }>();
  function updateDistrict(entries: CoastalDistrict, warnings?: ReadonlyMap<string, unknown>) {
    let changed = false;
    for (const site of districtAddresses) {
      const entry = entries[site];
      const [x, z, original] = districtSites[site].home;
      const folder = entry?.folder ? folderLandmark(entry) : undefined;
      const style = folder?.style ?? (entry ? fileWorkshop(entry.path) : original);
      const growth = folder?.stage ?? (entry ? 0 : front.growth);
      const label = entry?.path.split('/').at(-1);
      const warning = !!entry && !!warnings?.has(entry.path);
      const key = JSON.stringify([style, growth, label, warning]);
      const previous = plots.get(site);
      if (previous?.key === key) continue;
      if (previous) dispose(previous.model);
      const model = group(scene);
      const home = group(model, x, 0, z);
      home.rotation.y = x < 0 ? 1.07 : -0.83;
      home.scale.setScalar(1.44);
      buildHome(home, style, seed, growth, false);
      if (label) parcelSign(model, site, label, warning);
      batch(model);
      plots.set(site, { key, model });
      changed = true;
    }
    return changed;
  }
  return { shop, flow, updateDistrict };
}

export function coastalScene(renderer: T.WebGLRenderer, seed: number, front: Frontage, wake?: () => void) {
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
  const haze = new T.Fog(0xd1dfef, 19, 67);
  scene.fog = haze;
  const sky = springSky();
  scene.background = sky;
  const { shop, flow, updateDistrict } = district(scene, front, seed);
  const channel = new T.Box3(
    new T.Vector3(river.left, river.water, plunge.z),
    new T.Vector3(river.right, river.water, 7),
  );
  const frustum = new T.Frustum();
  const projection = new T.Matrix4();
  const town = group(scene);
  const water = canal();
  scene.add(water);
  const roads = addresses.map(coastalRoute);
  const port = coastalHarbor(town);
  const actors = walkCharacters(scene, () => ({ ...springTraveller(town), height: 1.04 }),
    0.55, kind => shopkeeper(shop, kind, true));
  // An unstaffed checkout still has a player, without assigning an actor
  // identity, activity, request count or clickable name to the visitor.
  let visitor: ReturnType<typeof springTraveller> | undefined;
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  if (wake) reduced.addEventListener('change', wake);
  renderer.shadowMap.needsUpdate = true;
  return {
    roads,
    updateDistrict(entries: CoastalDistrict, warnings?: ReadonlyMap<string, unknown>) {
      if (!updateDistrict(entries, warnings)) return false;
      renderer.shadowMap.needsUpdate = true;
      return true;
    },
    sail: port.sail,
    moor(boats: Parameters<typeof port.moor>[0]) {
      const changed = port.moor(boats);
      if (changed) renderer.shadowMap.needsUpdate = true;
      return changed;
    },
    cast(people: Parameters<typeof actors.update>[0]) {
      const previous = actors.traveller ?? visitor;
      const changed = actors.update(people);
      if (!actors.traveller && !visitor) {
        visitor = springTraveller(town);
        visitor.actor.traverse(part => (part.castShadow = false));
        footShadow(visitor.actor, 1);
      }
      if (actors.traveller && visitor) {
        dispose(visitor.actor);
        visitor = undefined;
      }
      if (actors.traveller && actors.traveller !== previous) footShadow(actors.traveller.actor, 1);
      return changed || previous !== (actors.traveller ?? visitor);
    },
    position(pose: WalkPose, phase: number, look?: Look) {
      const road = roads.find((r) => r.path === pose.path)!;
      const { at, yaw, facing } = road.position(pose);
      // Overlook pulls the camera back past the near fog boundary.
      // Keep the upper terraces as legible as they are from the square.
      const retreat = look?.view === 'overlook' ? 19 : 0;
      haze.near = 19 + retreat;
      haze.far = 67 + retreat;
      const player = actors.traveller ?? visitor;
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
    get flowing() {
      if (reduced.matches) return false;
      // Read the matrices updated by the last render, including a dragged camera.
      frustum.setFromProjectionMatrix(projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
      return frustum.intersectsBox(channel);
    },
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
      if (wake) reduced.removeEventListener('change', wake);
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
