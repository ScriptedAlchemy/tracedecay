import * as T from 'three';
import { squadHash } from '../layout.ts';
import { buildHome } from './architecture.ts';
import { riverboat } from './crafts.ts';
import { creature } from './creatures.ts';
import { batch, dispose, group } from './models.ts';
import { paper } from './paint.ts';
import type { Plot } from './Repository.tsx';
import { springKeeper, springTraveller } from './springCast.ts';
import { ridges, springGarden, springSky } from './springGarden.ts';
import { springHall } from './springHall.ts';
import { springGlasshouse, springObservatory } from './springLandmarks.ts';
import { canal, promenade, springBridge } from './springRiver.ts';
import { river, springRoute, streetCamera, terrace, type Look } from './springRoutes.ts';
import { springWorkshop } from './springWorkshop.ts';
import type { WalkPose } from './walkRoad.ts';

function lamplight(town: T.Group, shop: T.Group) {
  const { c, finish } = paper(96, 96, 4);
  const halo = c.createRadialGradient(48, 48, 0, 48, 48, 48);
  halo.addColorStop(0, '#fff4bfef');
  halo.addColorStop(0.23, '#ffb432a0');
  halo.addColorStop(0.5, '#ff651336');
  halo.addColorStop(1, '#ff5c0600');
  c.fillStyle = halo;
  c.fillRect(0, 0, 96, 96);
  const material = new T.SpriteMaterial({ map: finish(0), blending: T.AdditiveBlending, depthWrite: false, opacity: 0.76 });
  const fixtures: T.Object3D[] = [];
  town.traverse((node) => {
    if (node.name === 'lantern' || node.name === 'lantern-post') fixtures.push(node);
  });
  for (const fixture of fixtures) {
    const glow = new T.Sprite(material);
    const post = fixture.name === 'lantern-post';
    glow.position.set(0, post ? 0.78 : 0, post ? 0 : 0.26);
    glow.scale.setScalar(post ? 1.1 : 0.86);
    fixture.add(glow);
  }
  const warm = new T.PointLight(0xffb34c, 1.36, 2.5);
  warm.position.set(-0.32, 1.26, 0.86);
  shop.add(warm);
}

function district(scene: T.Scene, plots: readonly Plot[], slots: ReadonlyMap<string, number>, seed: number) {
  const town = group(scene);
  const address = (site: number) => plots.find((p) => slots.get(p.key) === site);
  promenade(town, seed);
  springBridge(town, seed);
  springGarden(town, seed);
  ridges(town, seed);
  const shop = group(town, -2.97, 0, -1.73);
  shop.rotation.y = 0.31;
  springWorkshop(shop, address(1)?.label ?? 'Workshop', seed);
  const fox = springKeeper(shop, 'fox');
  fox.position.set(-0.36, 0, 0.17);
  fox.scale.setScalar(1.15);
  const rabbit = springKeeper(shop, 'rabbit');
  rabbit.position.set(1.26, 0.14, 0.42);
  rabbit.scale.setScalar(0.93);
  rabbit.rotation.y = 0.45;
  springHall(group(town, 0, terrace, -16.2), address(0)?.key ?? 'Bramblewick', seed);
  springObservatory(group(town, 12.15, 0, -13.6));
  springGlasshouse(group(town, 5.7, 0, -15.95));
  for (const [x,z,kind] of [
    [18.5, -10.45, 'mill'], [20, -5, 'cottage'], [-8.25, -4.5, 'forge'], [-9.25, 1.2, 'mill'],
    [15.7, -17.5, 'library'], [-7, -13, 'cottage'],
  ] as const) {
    const home = group(town, x, 0, z);
    home.rotation.y = x < 0 ? 1.07 : -0.83;
    home.scale.setScalar(1.44);
    buildHome(home, kind, seed, 1, false);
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
  const boat = riverboat(town, 'unknown', seed);
  boat.position.set(9.05, river.water, -16.6);
  boat.rotation.y = -1.2;
  boat.scale.setScalar(0.95);
  lamplight(town, shop);
  batch(town);
}

export function springScene(renderer: T.WebGLRenderer, plots: readonly Plot[], seed: number,
  slots: ReadonlyMap<string, number>) {
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera(50, 1, 0.055, 100);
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
  scene.fog = new T.Fog(0xafd4f6, 13, 50);
  const sky = springSky();
  scene.background = sky;
  district(scene, plots, slots, seed);
  const water = canal();
  scene.add(water);
  const roads = plots.map(({ key }) => springRoute(key, slots.get(key)!));
  const player = springTraveller(group(scene));
  player.actor.traverse((o) => (o.castShadow = false));
  const { c, finish } = paper(64, 64, 3);
  const fade = c.createRadialGradient(32, 32, 1, 32, 32, 32);
  fade.addColorStop(0, '#25142798');
  fade.addColorStop(1, '#32172800');
  c.fillStyle = fade;
  c.fillRect(0, 0, 64, 64);
  const shadow = new T.Mesh(new T.PlaneGeometry(0.94, 0.84),
    new T.MeshBasicMaterial({ map: finish(0), transparent: true, depthWrite: false }));
  shadow.rotation.x = -Math.PI / 2;
  shadow.scale.y = 0.7;
  shadow.position.y = 0.009;
  player.actor.add(shadow);
  let resident: ReturnType<typeof creature> | undefined;
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  renderer.shadowMap.needsUpdate = true;
  return {
    roads,
    resident(id: string | undefined, active: boolean, waiting: boolean) {
      if (resident) dispose(resident.root);
      resident = undefined;
      if (id === undefined) return;
      const stamp = squadHash(id);
      resident = creature(stamp % 4, stamp);
      resident.pose(0, active, false, waiting);
      resident.root.scale.setScalar(0.55);
      resident.root.traverse((o) => (o.castShadow = false));
      scene.add(resident.root);
    },
    draw(pose: WalkPose, phase: number, look?: Look) {
      const road = roads.find((r) => r.path === pose.path)!;
      const { at, yaw, facing } = road.position(pose);
      player.actor.position.copy(at);
      player.actor.rotation.y = facing + (pose.facing < 0 ? Math.PI : 0);
      player.step(reduced.matches ? 0 : phase);
      if (resident) {
        const gate = road.position({ ...pose, distance: road.length, side: -0.046 });
        resident.root.position.copy(gate.at);
        resident.root.rotation.y = gate.facing + Math.PI + 0.45;
      }
      const canvas = renderer.domElement;
      camera.aspect = canvas.clientWidth / Math.max(1, canvas.clientHeight);
      const { x, y, z, angle, pitch, fov } = streetCamera(at, yaw, camera.aspect, look);
      camera.position.set(x, y, z);
      camera.rotation.set(pitch, -angle, 0, 'YXZ');
      camera.fov = fov;
      camera.updateProjectionMatrix();
      renderer.render(scene, camera);
      return angle;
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
