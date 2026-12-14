import * as T from 'three';
import { squadHash } from '../layout.ts';
import type { Vessel } from './harbor.ts';
import type { Look } from './springRoutes.ts';
import { springScene } from './springScene.ts';
import type { WalkCharacter } from './walkPeople.ts';
import { walkScene } from './walkScene.ts';
import type { Road, WalkPose } from './walkRoad.ts';
import { atlas } from './atlas.ts';
import { buildHome } from './architecture.ts';
import { estateSlots, folderLandmark } from './estateLayout.ts';
import { fileStreet, flag, folderBuilding } from './fileStreet.ts';
import { batch, dispose, group, v } from './models.ts';
import { weather } from './overgrowth.ts';
import type { Plot } from './Repository.tsx';

export function estate(canvas: HTMLCanvasElement, seed: number,
  onRoads?: (roads: readonly (readonly [string, string])[]) => void) {
  const renderer = new T.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: true,
    powerPreference: 'low-power',
  });
  // Only a survey or layout change moves the sun or the scenery. A camera
  // flight can reuse the same shadow map for the entire transition.
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = T.PCFSoftShadowMap;
  renderer.shadowMap.autoUpdate = false;
  const light = new T.DirectionalLight(0xffe6c0, 2.35);
  light.castShadow = true;
  light.shadow.mapSize.set(1536, 1536);
  light.shadow.normalBias = 0.028;
  light.shadow.bias = -0.0002;
  light.position.set(-18, 27, 14);
  const scene = new T.Scene();
  scene.add(light, new T.HemisphereLight(0xfff1e3, 0xc1bdd9, 1.65));
  const camera = new T.OrthographicCamera(-15, 15, 15, -15, 0.1, 200);
  let pitch = 0.68;
  let plots: readonly Plot[] = [];
  let overview = false;
  let prior: T.Group | undefined;
  let districts: ReadonlyMap<string, number> = new Map();
  let street: ReadonlyMap<string, number> = new Map();
  const anchors = new Map<string, { center: T.Vector3; size: number; top: number }>();
  function frameBuilding(key: string, building: T.Object3D, size: number) {
    const center = building.getWorldPosition(v());
    const top = new T.Box3().setFromObject(building).max.y - center.y;
    center.y += top * 0.32;
    anchors.set(key, { center, size, top });
  }
  let walking: ReturnType<typeof walkScene | typeof springScene> | undefined;
  let look: Look | undefined;
  let position: WalkPose | undefined;
  let stride = 0;
  let closed = false;
  function leave() {
    walking?.close();
    walking = undefined;
    position = undefined;
  }
  let frame = 0;
  let focus: string | null = null;
  let bearing = 0;
  let view = { center: v(), pitch, bearing, zoom: 1 };
  let width = 0,
    height = 0;
  function settle(animate: boolean) {
    if (walking) return;
    cancelAnimationFrame(frame);
    const anchor = focus && anchors.get(focus);
    // Frame the actual roofline. Lowering the camera reveals the facade while
    // keeping the selected building on the same axis throughout a turn.
    const target = anchor
      ? {
          center: anchor.center,
          pitch: 0.41,
          bearing,
          zoom: Math.max(1, Math.min(width / (7.7 * anchor.size), height / (anchor.top * 1.5 + anchor.size))),
        }
      : { center: v(), pitch, bearing: 0, zoom: 1 };
    const origin = view;
    const turn = target.bearing - origin.bearing;
    const arc = Math.atan2(Math.sin(turn), Math.cos(turn));
    const center = v();
    const start = performance.now();
    const moving =
      animate && !document.hidden && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    function step(now: number) {
      const t = moving && !document.hidden ? Math.min(1, Math.max(0, (now - start) / 310)) : 1;
      const k = t * t * (3 - 2 * t);
      const elevation = T.MathUtils.lerp(origin.pitch, target.pitch, k);
      const angle = origin.bearing + arc * k;
      const zoom = T.MathUtils.lerp(origin.zoom, target.zoom, k);
      center.lerpVectors(origin.center, target.center, k);
      view = { center, pitch: elevation, bearing: angle, zoom };
      camera.position.setFromSphericalCoords(60, Math.PI / 2 - elevation, angle).add(center);
      camera.lookAt(center);
      camera.left = -width / (2 * zoom);
      camera.right = -camera.left;
      camera.top = height / (2 * zoom);
      camera.bottom = -camera.top;
      camera.updateProjectionMatrix();
      renderer.render(scene, camera);
      if (t < 1) frame = requestAnimationFrame(step);
    }
    step(start);
  }
  function draw() {
    const w = canvas.clientWidth,
      h = canvas.clientHeight;
    if (!w || !h) return;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2, 1600 / Math.max(w, h)));
    renderer.setSize(w, h, false);
    if (walking && position) {
      walking.draw(position, stride, look);
      return;
    }
    pitch = !overview && plots[0]?.entry ? 0.91 : 0.68;
    width = Math.max(21.5, (24 * w) / h);
    height = (width * h) / w;
    const extent = Math.hypot(width, height / Math.sin(pitch)) * 0.53;
    const shadow = light.shadow.camera;
    shadow.left = shadow.bottom = -extent;
    shadow.right = shadow.top = extent;
    shadow.far = light.position.length() + extent;
    shadow.updateProjectionMatrix();
    renderer.shadowMap.needsUpdate = true;
    anchors.clear();
    if (prior) dispose(prior);
    const town = group(scene);
    prior = town;
    const signs = canvas.parentElement?.querySelectorAll<HTMLButtonElement>('button[data-plot]');
    // Both the HTML target and the camera use the projection of the building's foundation.
    function screenY(z: number, elevation = 0) {
      return elevation * Math.cos(pitch) - z * Math.sin(pitch);
    }
    function placeSign(index: number, x: number, y: number) {
      const sign = signs?.[index];
      if (!sign) return;
      sign.style.setProperty('--plot-x', (0.5 + x / width) * 100 + '%');
      sign.style.setProperty('--plot-y', (0.5 - y / height) * 100 + '%');
      sign.dataset.positioned = 'true';
    }
    if (overview) {
      const capacity = Math.max(6, plots.length);
      districts = estateSlots(plots.map((plot) => plot.key), capacity, districts);
      const population = Array<number>(capacity).fill(0);
      for (const plot of plots) population[districts.get(plot.key)!] = plot.entry!.files;
      const depth = height / Math.sin(pitch);
      const chart = atlas(capacity, seed, v(0, 0, depth * (w < h ? 0.05 : 0.088)), width, depth, population);
      const paths = new Map([...districts].map(([path, slot]) => [slot, path]));
      onRoads?.(chart.roads.map(([a, b]) => [paths.get(a)!, paths.get(b)!]));
      town.add(chart.surface);
      const buildings = group(town);
      for (const [index, plot] of plots.entries()) {
        const position = chart.positions[districts.get(plot.key)!]!;
        const marker = group(buildings, position.x, position.y, position.z);
        const y = screenY(position.z, position.y);
        marker.name = plot.key;
        const entry = plot.entry!;
        const stamp = squadHash(plot.key) ^ seed;
        const landmark = folderLandmark(entry);
        const size = chart.scale * landmark.scale;
        marker.scale.setScalar(size);
        folderBuilding(marker, landmark, stamp);
        frameBuilding(plot.key, marker, size);
        if (entry.changed) flag(marker, entry.changed);
        placeSign(index, position.x, y);
      }
      batch(buildings);
      settle(false);
      return;
    }
    if (plots[0]?.entry) {
      onRoads?.([]);
      const sites = fileStreet(
        town,
        plots.map((plot) => plot.entry!),
        seed,
        width,
        height / Math.sin(pitch),
        street,
      );
      street = new Map(sites.map(({ entry, slot }) => [entry.path, slot]));
      for (const [index, { entry, x, z, size }] of sites.entries()) {
        frameBuilding(entry.path, town.getObjectByName(entry.path)!, size);
        placeSign(index, x, screenY(z));
      }
      batch(town);
      settle(false);
      return;
    }
    // The same travel network serves local Git sites. Its roads describe
    // physical access only. Parentage comes from explicit host evidence.
    const depth = height / Math.sin(pitch);
    const chart = atlas(plots.length, seed, v(0, 0, depth * 0.055), width, depth);
    onRoads?.(chart.roads.map(([a, b]) => [plots[a]!.key, plots[b]!.key]));
    town.add(chart.surface);
    const buildings = group(town);
    for (const [index, plot] of plots.entries()) {
      const position = chart.positions[index]!;
      const marker = group(buildings, position.x, position.y, position.z);
      marker.name = plot.key;
      const tip = plot.tip!;
      const size = chart.scale * (tip.current ? 1.25 : tip.worktree ? 1.1 : 0.94);
      marker.scale.setScalar(size);
      const style = tip.current ? 'observatory' : tip.worktree ? 'mill' : 'cottage';
      const home = buildHome(marker, style, squadHash(plot.key) ^ seed, tip.current ? 3 : tip.worktree ? 2 : 0, false);
      weather(home, plot.level, 'home');
      if (tip.current) flag(marker);
      frameBuilding(plot.key, marker, size);
      placeSign(index, position.x, screenY(position.z, position.y));
    }
    batch(buildings);
    settle(false);
  }
  const resize = new ResizeObserver(draw);
  resize.observe(canvas);
  return {
    walk(next: readonly Plot[], slots: ReadonlyMap<string, number>, islands = false): Road[] {
      cancelAnimationFrame(frame);
      leave();
      walking = (islands ? walkScene : springScene)(renderer, next, seed, slots);
      return walking.roads;
    },
    step(pose: WalkPose, phase: number, view?: Look) {
      look = view;
      position = pose;
      stride = phase;
      return walking?.draw(pose, phase, look);
    },
    cast(people: readonly WalkCharacter[], boats: readonly Vessel[] = []) {
      if (!walking || !position) return;
      const changed = 'moor' in walking && walking.moor(boats);
      if (walking.cast(people) || changed) walking.draw(position, stride, look);
    },
    overview() {
      if (closed) return;
      leave();
      draw();
    },
    paint(next: readonly Plot[], showOverview: boolean) {
      plots = next;
      overview = showOverview;
      draw();
    },
    focus(key: string | null) {
      if (key === focus) return;
      focus = key;
      bearing = 0;
      settle(true);
    },
    turn(direction: -1 | 1) {
      if (!focus || !anchors.has(focus)) return;
      bearing += direction * Math.PI / 4;
      settle(true);
    },
    close() {
      closed = true;
      leave();
      cancelAnimationFrame(frame);
      resize.disconnect();
      dispose(scene);
      light.shadow.dispose();
      renderer.dispose();
    },
  };
}
