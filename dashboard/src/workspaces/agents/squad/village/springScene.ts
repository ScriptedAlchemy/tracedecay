import * as T from 'three';
import { squadHash } from '../layout.ts';
import type { RepositoryEntry } from '../model.ts';
import { walkCharacters } from './walkCharacters.ts';
import { buildHome } from './architecture.ts';
import { horizon } from './atmosphere.ts';
import { folderLandmark } from './estateLayout.ts';
import { harbor, harborPlaces } from './harbor.ts';
import { batch, dispose, group } from './models.ts';
import { footShadow, lamplight, shopkeeper } from './streetDetails.ts';
import { daylight } from './lighting.ts';
import type { Plot } from './Repository.tsx';
import { repositoryScene } from './repositoryScene.ts';
import { springTraveller } from './springCast.ts';
import { springGarden, springSky } from './springGarden.ts';
import { springHall } from './springHall.ts';
import { springGlasshouse, springObservatory } from './springLandmarks.ts';
import { springFalls } from './springFalls.ts';
import { springPier } from './springPier.ts';
import { springRoads, streetCamera, type Look } from './springRoutes.ts';
import { springWorkshop } from './springWorkshop.ts';
import type { WalkPose } from './walkRoad.ts';
import { walkingObstacles, walkSurface } from './walking.ts';
import type { WorldMap } from './worldmap.ts';

// Model choice repeats the same code-role mapping used by the overview. The
// measured file count controls a bounded footprint; slot number means nothing.
function springBuilding(lot: T.Group, entry: RepositoryEntry, seed: number) {
  const model = group(lot), landmark = folderLandmark(entry);
  const label = entry.path.split('/').at(-1) ?? entry.path;
  switch (landmark.role) {
    case 'docs': springHall(model, label, seed); break;
    case 'tests': springObservatory(model); break;
    case 'assets': springGlasshouse(model); break;
    case 'config': buildHome(model, 'cottage', seed, landmark.stage, false); break;
    case 'generated': buildHome(model, 'forge', seed, landmark.stage, false); break;
    default: springWorkshop(model, label, seed);
  }
  // The rich preview assets have different authored origins and widths. Fit
  // their actual geometry inside the shared cap without moving the code plot.
  lot.updateWorldMatrix(true, true);
  const bounds = new T.Box3().setFromObject(model, true).applyMatrix4(lot.matrixWorld.clone().invert());
  const center = bounds.getCenter(new T.Vector3());
  const extent = Math.max(bounds.max.x - bounds.min.x, bounds.max.z - bounds.min.z) / 2;
  const footprint = 2.45 + Math.min(0.75, Math.log2(1 + Math.max(0, entry.files)) / 13 * 0.75);
  const scale = footprint / Math.max(0.01, extent);
  model.scale.setScalar(scale);
  model.position.set(-center.x * scale, -bounds.min.y * scale, -center.z * scale);
}

export function springScene(renderer: T.WebGLRenderer, plots: readonly Plot[], seed: number,
  slots: ReadonlyMap<string, number>, world: WorldMap) {
  const scene = new T.Scene();
  const chart = repositoryScene(plots, seed, slots, world, springBuilding);
  const unit = chart.scale;
  scene.add(chart.root);
  const extent = Math.max(12 * unit, ...[...chart.sites.values()].map(site =>
    Math.hypot(site.lot.position.x, site.lot.position.z) + 8 * unit));
  const camera = new T.PerspectiveCamera(58, 1, 0.045 * unit, extent * 5);
  const light = daylight(scene);
  light.position.set(extent * -0.7, extent * 1.2, extent * 0.65);
  light.castShadow = true;
  light.shadow.mapSize.set(2048, 2048);
  light.shadow.bias = -0.00019;
  light.shadow.normalBias = 0.008 * unit;
  Object.assign(light.shadow.camera, { left: -extent, right: extent, top: extent, bottom: -extent, far: extent * 4 });
  light.shadow.camera.updateProjectionMatrix();
  scene.fog = new T.Fog(0xd1dfef, extent * 0.9, extent * 3);
  const sky = springSky();
  scene.background = sky;
  horizon(chart.root, seed, extent * 1.3, [...world.land.values()]);

  const places = harborPlaces([...chart.caps.values()].map(cap => cap.outline), chart.ground, chart.water, unit);
  const waterfront = group(chart.root), shore = places.shores[0];
  if (shore && shore.y > chart.water.height) {
    const pier = group(waterfront, shore.x, 0, shore.z);
    // The authored pier's coping and waterline are 0.13 and -0.65. Fit
    // those two levels to this actual shore; its deck adds no walking route.
    const rise = (shore.y - chart.water.height) / 0.78;
    pier.position.y = shore.y - 0.13 * rise;
    pier.scale.set(unit, rise, unit);
    pier.rotation.y = -Math.PI / 2;
    springPier(pier, seed);
    const cliff = places.shores.filter(p => Math.hypot(p.x - shore.x, p.z - shore.z) > 6 * unit)
      .sort((a, b) => b.y - a.y || b.z - a.z)[0];
    if (cliff && cliff.y > chart.water.height) {
      const falls = group(waterfront, cliff.x, chart.water.height, cliff.z);
      falls.scale.set(unit, (cliff.y - chart.water.height) / 5.4, unit);
      springFalls(falls, seed);
    }
  }
  batch(waterfront);

  const garden = group(chart.root), planted: { x: number; z: number; radius: number }[] = [];
  const segmentDistance = (x: number, z: number, a: T.Vector3, b: T.Vector3) => {
    const dx = b.x - a.x, dz = b.z - a.z, length = dx * dx + dz * dz;
    const t = length ? T.MathUtils.clamp(((x - a.x) * dx + (z - a.z) * dz) / length, 0, 1) : 0;
    return Math.hypot(x - a.x - dx * t, z - a.z - dz * t);
  };
  springGarden(garden, seed, {
    unit,
    sites: [...chart.sites].map(([key, site]) => ({ center: site.lot.position, seed: squadHash(key) })),
    clear(x, z, radius) {
      const y = chart.surface.grounded(x, z);
      if (y === undefined) return;
      for (let i = 0; i < 8; i++) {
        const a = i * Math.PI / 4;
        const floor = chart.surface.grounded(x + Math.cos(a) * radius, z + Math.sin(a) * radius);
        if (floor === undefined || Math.abs(floor - y) > unit * 0.05) return;
      }
      for (const { bounds } of chart.obstacles) {
        if (bounds.max.y < y + unit * 0.3) continue;
        if (bounds.min.x < x + radius && bounds.max.x > x - radius &&
          bounds.min.z < z + radius && bounds.max.z > z - radius) return;
      }
      for (const route of chart.routes) for (let i = 1; i < route.points.length; i++) {
        if (segmentDistance(x, z, route.points[i - 1]!, route.points[i]!) < radius + unit * 1.4) return;
      }
      if (planted.some(p => Math.hypot(p.x - x, p.z - z) < radius + p.radius)) return;
      planted.push({ x, z, radius });
      return y;
    },
  });
  const obstacles = [...chart.obstacles, ...walkingObstacles(garden)];
  const surface = walkSurface(chart.ground, obstacles, unit);
  const origin = world.order.find(key => chart.sites.has(key) && (world.land.get(key)?.degree ?? 0) > 0);
  const originSite = origin ? chart.sites.get(origin) : undefined;
  const shop = originSite ? group(chart.root, originSite.gate.x, originSite.gate.y, originSite.gate.z) : undefined;
  shop?.scale.setScalar(unit);
  lamplight(chart.buildings, shop, unit);
  // Once the walker crosses a bridge, the entire previous lot can leave the view.
  for (const { lot } of chart.sites.values()) batch(lot);
  batch(garden);

  // Only actual graph neighbours with a fully grounded physical route can be
  // selected from this origin. Reversing a road also reverses its bridge limits.
  const roads = springRoads(origin, chart.routes, surface);
  const town = group(scene);
  const moor = harbor(town, places.berths);
  const actors = walkCharacters(scene, () => {
    const player = springTraveller(town);
    player.actor.scale.setScalar(unit);
    return { ...player, height: 1.04 };
  }, 0.55 * unit, shop ? kind => shopkeeper(shop, kind) : undefined);
  const landBounds = new T.Box3();
  for (const face of chart.ground) for (const point of face) landBounds.expandByPoint(new T.Vector3(point.x, point.y, point.z));
  const overview = landBounds.getCenter(new T.Vector3());
  overview.y = Math.max(0, ...chart.obstacles.map(obstacle => obstacle.bounds.max.y)) + unit;
  const harborTarget = places.berths.length
    ? places.berths.reduce((sum, berth) => sum.add(berth.position), new T.Vector3()).divideScalar(places.berths.length)
    : shore?.clone();
  if (harborTarget) harborTarget.y += 1.3 * unit;
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  renderer.shadowMap.needsUpdate = true;
  const gl = renderer.getContext() as WebGL2RenderingContext;
  let fence: WebGLSync | null = null;
  let pending: number | undefined;
  // A held key or camera drag can produce poses faster than the GPU can
  // paint. Keep the latest pose, including the final one after input stops.
  function render() {
    pending = undefined;
    if (fence) {
      if (gl.clientWaitSync(fence, 0, 0) === gl.TIMEOUT_EXPIRED) {
        pending = requestAnimationFrame(render);
        return;
      }
      gl.deleteSync(fence);
    }
    renderer.render(scene, camera);
    actors.labels(renderer.domElement, camera);
    fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  }
  return {
    roads,
    moor(boats: Parameters<typeof moor>[0]) {
      const changed = moor(boats);
      if (changed) renderer.shadowMap.needsUpdate = true;
      return changed;
    },
    cast(people: Parameters<typeof actors.update>[0]) {
      const previous = actors.traveller;
      const changed = actors.update(people);
      if (actors.traveller && actors.traveller !== previous) footShadow(actors.traveller.actor, unit);
      return changed;
    },
    draw(pose: WalkPose, phase: number, look?: Look) {
      const road = roads.find((r) => r.path === pose.path);
      const position = road?.position(pose);
      const viewpoint = look?.view === 'overlook'
        ? { target: overview, distance: extent * 1.2, elevation: extent * 0.7, yaw: -0.07 }
        : look?.view === 'harbor' && harborTarget
          ? { target: harborTarget, distance: 11 * unit, elevation: 4 * unit, yaw: 0.46 }
          : undefined;
      if (!position && !viewpoint) return;
      const player = actors.traveller;
      if (player) player.actor.visible = !!position;
      if (player && position) {
        player.actor.position.copy(position.at);
        player.actor.rotation.y = position.facing + (pose.facing < 0 ? Math.PI : 0);
        player.step?.(reduced.matches ? 0 : phase);
      }
      const resident = actors.gate;
      if (resident) resident.visible = !!position;
      if (resident && road) {
        const gate = road.position({ ...pose, distance: road.length, side: -0.046 });
        if (gate) {
          resident.position.copy(gate.at);
          resident.rotation.y = gate.facing + Math.PI + 0.45;
        }
      }
      const canvas = renderer.domElement;
      camera.aspect = canvas.clientWidth / Math.max(1, canvas.clientHeight);
      const { x, y, z, angle, pitch, fov } = streetCamera(position?.at ?? viewpoint!.target,
        position?.yaw ?? 0, camera.aspect, look, surface, obstacles, viewpoint);
      camera.position.set(x, y, z);
      camera.rotation.set(pitch, -angle, 0, 'YXZ');
      camera.fov = fov;
      camera.updateProjectionMatrix();
      if (pending === undefined) render();
      return angle;
    },
    close() {
      if (pending !== undefined) cancelAnimationFrame(pending);
      if (fence) gl.deleteSync(fence);
      dispose(scene);
      sky.dispose();
      light.shadow.dispose();
      renderer.shadowMap.needsUpdate = true;
    },
  };
}
