import * as T from 'three';
import { squadHash } from '../layout.ts';
import type { Vessel } from './harbor.ts';
import type { Look } from './springRoutes.ts';
import { springScene } from './springScene.ts';
import type { WalkCharacter } from './walkPeople.ts';
import { walkScene } from './walkScene.ts';
import type { Road, WalkPose as GuidedPose } from './walkRoad.ts';
import { atlas } from './atlas.ts';
import { buildHome } from './architecture.ts';
import { estateSlots, folderLandmark } from './estateLayout.ts';
import { fileStreet, flag, folderBuilding } from './fileStreet.ts';
import { batch, dispose, group, v } from './models.ts';
import { weather } from './overgrowth.ts';
import { rectangularGround, walkingObstacles, walkStep, walkSurface, WALK_EYE_HEIGHT, type WalkControl, type WalkPose as FreeRoamPose } from './walking.ts';
import type { Plot } from './Repository.tsx';

// A viewport change reframes this land; it never moves a workshop or bridge.
const LAND_WIDTH = 28, LAND_DEPTH = 40;

export function estate(canvas: HTMLCanvasElement, seed: number,
  onRoads?: (roads: readonly (readonly [string, string])[]) => void) {
  const renderer = new T.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'low-power' });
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
  const eyes = new T.PerspectiveCamera(64, 1, 0.03, 250);
  let pitch = 0.68;
  let plots: readonly Plot[] = [];
  let overview = false;
  let address = '';
  let prior: T.Group | undefined;
  let districts: ReadonlyMap<string, number> = new Map();
  let street: ReadonlyMap<string, number> = new Map();
  const anchors = new Map<string, { origin: T.Vector3; sign: T.Vector3; center: T.Vector3; size: number; top: number; front: number }>();
  let surface = walkSurface([], [], 1);
  let guided: ReturnType<typeof walkScene | typeof springScene> | undefined;
  let guidedPose: GuidedPose | undefined;
  let look: Look | undefined;
  let stride = 0;
  let closed = false;
  function leaveGuided() {
    guided?.close();
    guided = undefined;
    guidedPose = undefined;
    look = undefined;
    stride = 0;
  }
  let roaming = false;
  let visited = false;
  let pose: FreeRoamPose | null = null;
  let visible = true;
  const controls = new Set<WalkControl>();
  let frame = 0;
  let focus: string | null = null;
  let bearing = 0;
  let view = { center: v(), pitch, bearing, zoom: 1 };
  let width = 0, height = 0;
  let signs: NodeListOf<HTMLButtonElement> | undefined;
  const projected = v();
  const ray = new T.Raycaster();
  const direction = v();
  const hits: T.Intersection[] = [];

  function frameBuilding(key: string, building: T.Object3D, size: number) {
    const origin = building.getWorldPosition(v());
    const bounds = new T.Box3().setFromObject(building);
    const top = bounds.max.y - origin.y;
    const center = origin.clone().add(v(0, top * 0.32, 0));
    const sign = building.getObjectByName('plaque')?.getWorldPosition(v()) ?? origin.clone().add(v(0, size * 1.4, size * 2));
    sign.y += size * 0.45;
    anchors.set(key, { origin, sign, center, size, top, front: bounds.max.z - origin.z });
  }
  function render() {
    if (closed || guided || !width || !height || document.hidden || !visible) return;
    const active = roaming ? eyes : camera;
    if (roaming && pose) {
      eyes.position.set(pose.x, pose.y + surface.unit * WALK_EYE_HEIGHT, pose.z);
      eyes.lookAt(pose.x + Math.sin(pose.bearing), eyes.position.y + Math.tan(pose.tilt), pose.z - Math.cos(pose.bearing));
    }
    renderer.render(scene, active);
    const nearby: { button: HTMLButtonElement; at: T.Vector3; distance: number }[] = [];
    for (const [index, plot] of plots.entries()) {
      const sign = signs?.[index], anchor = anchors.get(plot.key);
      if (!sign || !anchor) continue;
      projected.copy(roaming ? anchor.sign : anchor.origin).project(active);
      sign.style.setProperty('--plot-x', (0.5 + projected.x / 2) * 100 + '%');
      sign.style.setProperty('--plot-y', (0.5 - projected.y / 2) * 100 + '%');
      sign.dataset.positioned = 'true';
      sign.dataset.offscreen = String(roaming);
      if (roaming && projected.z >= -1 && projected.z <= 1 && Math.abs(projected.x) < 0.94 && Math.abs(projected.y) < 0.94) {
        const distance = eyes.position.distanceTo(anchor.sign);
        if (distance < surface.unit * 9) nearby.push({ button: sign, at: anchor.sign, distance });
      }
    }
    // A name belongs to a visible nearby gate, not to a building behind it.
    // Limit both the HTML labels and the ray work while moving through the world.
    let shown = 0;
    for (const { button, at, distance } of nearby.sort((a, b) => a.distance - b.distance).slice(0, 4)) {
      if (shown === 3) break;
      ray.set(eyes.position, direction.copy(at).sub(eyes.position).normalize());
      ray.near = surface.unit * 0.05;
      ray.far = distance - surface.unit * 0.15;
      hits.length = 0;
      if (prior) ray.intersectObject(prior, true, hits);
      if (hits.length) continue;
      button.dataset.offscreen = 'false';
      shown++;
    }
    canvas.dataset.rendered = 'true';
  }
  function stop() {
    controls.clear();
    cancelAnimationFrame(frame);
    frame = 0;
  }
  function arrive(key: string | null = focus) {
    const anchor = (key && anchors.get(key)) || anchors.values().next().value;
    if (!anchor) return null;
    // The gate is on the front face. Test the actual cap and obstacles before
    // choosing a landing, including after a survey changes the building's size.
    const clear = Math.max(surface.unit * 4.4, anchor.front + anchor.size * 1.4);
    for (const distance of [clear, clear - surface.unit * 0.4, surface.unit * 4.2, surface.unit * 3.8, surface.unit * 3.4]) {
      for (const angle of [0, 0.25, -0.25, 0.6, -0.6, 1, -1, Math.PI]) {
        const x = anchor.origin.x + Math.sin(angle) * distance;
        const z = anchor.origin.z + Math.cos(angle) * distance;
        const y = surface.grounded(x, z);
        if (y !== undefined) return { x, y, z, bearing: -angle, tilt: 0.05 };
      }
    }
    return null;
  }
  function validatePose() {
    const y = pose && surface.grounded(pose.x, pose.z);
    pose = y !== null && y !== undefined && pose ? { ...pose, y } : arrive();
  }
  function settle(animate: boolean) {
    if (closed || guided) return;
    cancelAnimationFrame(frame);
    frame = 0;
    if (roaming) { render(); return; }
    const anchor = focus && anchors.get(focus);
    const target = anchor
      ? {
          center: anchor.center, pitch: 0.41, bearing,
          zoom: Math.max(1, Math.min(width / (7.7 * anchor.size), height / (anchor.top * 1.5 + anchor.size))),
        }
      : { center: v(), pitch, bearing: 0, zoom: 1 };
    const origin = view;
    const turn = target.bearing - origin.bearing;
    const arc = Math.atan2(Math.sin(turn), Math.cos(turn));
    const center = v();
    const start = performance.now();
    const moving = animate && !document.hidden && visible && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    function step(now: number) {
      const t = moving && !document.hidden && visible ? Math.min(1, Math.max(0, (now - start) / 310)) : 1;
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
      render();
      frame = t < 1 ? requestAnimationFrame(step) : 0;
    }
    step(start);
  }
  function fit() {
    stop();
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2, 1600 / Math.max(w, h)));
    renderer.setSize(w, h, false);
    if (guided) {
      if (guidedPose) guided.draw(guidedPose, stride, look);
      return;
    }
    width = Math.max(LAND_WIDTH, LAND_DEPTH * Math.sin(pitch) * w / h);
    height = width * h / w;
    eyes.aspect = w / h;
    eyes.near = surface.unit * 0.035;
    eyes.updateProjectionMatrix();
    settle(false);
  }
  function build() {
    if (closed || guided) return;
    stop();
    pitch = !overview && plots[0]?.entry ? 0.91 : 0.68;
    const extent = Math.hypot(LAND_WIDTH, LAND_DEPTH) * 0.6;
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
    signs = canvas.parentElement?.querySelectorAll<HTMLButtonElement>('button[data-plot]');
    if (overview) {
      const capacity = Math.max(6, plots.length);
      districts = estateSlots(plots.map((plot) => plot.key), capacity, districts);
      const population = Array<number>(capacity).fill(0);
      for (const plot of plots) population[districts.get(plot.key)!] = plot.entry!.files;
      const chart = atlas(capacity, seed, v(0, 0, LAND_DEPTH * 0.07), LAND_WIDTH, LAND_DEPTH, population);
      const paths = new Map([...districts].map(([path, slot]) => [slot, path]));
      onRoads?.(chart.roads.map(([a, b]) => [paths.get(a)!, paths.get(b)!]));
      town.add(chart.surface);
      const buildings = group(town);
      for (const plot of plots) {
        const position = chart.positions[districts.get(plot.key)!]!;
        const marker = group(buildings, position.x, position.y, position.z);
        marker.name = plot.key;
        const entry = plot.entry!;
        const stamp = squadHash(plot.key) ^ seed;
        const landmark = folderLandmark(entry);
        const size = chart.scale * landmark.scale;
        marker.scale.setScalar(size);
        folderBuilding(marker, landmark, stamp);
        frameBuilding(plot.key, marker, size);
        if (entry.changed) flag(marker, entry.changed);
      }
      surface = walkSurface(chart.ground, [...chart.obstacles, ...walkingObstacles(buildings)], chart.scale);
      batch(buildings);
    } else if (plots[0]?.entry) {
      onRoads?.([]);
      const sites = fileStreet(town, plots.map((plot) => plot.entry!), seed, LAND_WIDTH, LAND_DEPTH, street);
      street = new Map(sites.map(({ entry, slot }) => [entry.path, slot]));
      for (const { entry, size } of sites) frameBuilding(entry.path, town.getObjectByName(entry.path)!, size);
      surface = walkSurface(rectangularGround(0, 0, LAND_WIDTH * 1.6, LAND_DEPTH * 1.6), walkingObstacles(town),
        Math.min(LAND_WIDTH / 2 / 9.4, LAND_DEPTH / 2 / 21));
      batch(town);
    } else {
      const chart = atlas(plots.length, seed, v(0, 0, LAND_DEPTH * 0.055), LAND_WIDTH, LAND_DEPTH);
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
      }
      surface = walkSurface(chart.ground, [...chart.obstacles, ...walkingObstacles(buildings)], chart.scale);
      batch(buildings);
    }
    validatePose();
    fit();
  }
  function move() {
    if (frame || !roaming || !pose || !controls.size || document.hidden || !visible) return;
    let last = performance.now();
    function step(now: number) {
      frame = 0;
      if (!roaming || !pose || document.hidden || !visible || !controls.size) return;
      pose = walkStep(pose, controls, (now - last) / 1000, surface);
      last = now;
      render();
      frame = requestAnimationFrame(step);
    }
    frame = requestAnimationFrame(step);
  }
  function visibility() {
    stop();
    if (!document.hidden) settle(false);
  }
  const resize = new ResizeObserver(fit);
  resize.observe(canvas);
  const intersection = new IntersectionObserver(([entry]) => {
    visible = entry?.isIntersecting ?? false;
    if (!visible) stop();
    else settle(false);
  });
  intersection.observe(canvas);
  window.addEventListener('blur', stop);
  document.addEventListener('visibilitychange', visibility);
  return {
    walk(next: readonly Plot[], slots: ReadonlyMap<string, number>, islands = false): Road[] {
      stop();
      roaming = false;
      leaveGuided();
      guided = (islands ? walkScene : springScene)(renderer, next, seed, slots);
      return guided.roads;
    },
    step(next: GuidedPose, phase: number, view?: Look) {
      guidedPose = next;
      look = view;
      stride = phase;
      return guided?.draw(next, phase, look);
    },
    cast(people: readonly WalkCharacter[], boats: readonly Vessel[] = []) {
      if (!guided || !guidedPose) return;
      const changed = 'moor' in guided && guided.moor(boats);
      if (guided.cast(people) || changed) guided.draw(guidedPose, stride, look);
    },
    overview() {
      if (closed || !guided) return;
      leaveGuided();
      build();
    },
    paint(next: readonly Plot[], showOverview: boolean, place = '', restore?: FreeRoamPose | null) {
      if (place !== address) { pose = null; visited = false; districts = new Map(); street = new Map(); }
      address = place;
      if (restore) { pose = { ...restore }; visited = true; }
      plots = next;
      overview = showOverview;
      build();
    },
    focus(key: string | null) {
      if (key === focus) return;
      focus = key;
      bearing = 0;
      if (roaming) render();
      else settle(true);
    },
    turn(direction: -1 | 1) {
      if (!focus || !anchors.has(focus)) return;
      bearing += direction * Math.PI / 4;
      settle(true);
    },
    roam(enabled: boolean) {
      // A parent's passive update must not repaint over the guided child's
      // layout effect. Only an actual mode transition changes scene ownership.
      if (closed || enabled === roaming) return roaming;
      stop();
      if (enabled && guided) { leaveGuided(); build(); }
      if (enabled && !roaming) {
        if (!visited) pose = arrive();
        validatePose();
        visited = true;
      }
      roaming = enabled && !!pose;
      settle(false);
      return roaming;
    },
    save: () => roaming && pose ? { ...pose } : null,
    reset() { stop(); pose = arrive(); render(); },
    control(key: WalkControl, pressed: boolean) {
      if (pressed && roaming && visible && !document.hidden) controls.add(key);
      else controls.delete(key);
      if (controls.size) move();
      else stop();
    },
    nudge(key: WalkControl) {
      if (!roaming || !pose || document.hidden || !visible) return;
      const pressed = new Set([key]);
      for (let i = 0; i < 4; i++) pose = walkStep(pose, pressed, 0.05, surface);
      render();
    },
    look(dx: number, dy: number) {
      if (!roaming || !pose || document.hidden || !visible) return;
      pose.bearing += dx * 0.004;
      pose.tilt = T.MathUtils.clamp(pose.tilt - dy * 0.003, -0.8, 0.85);
      render();
    },
    stop,
    close() {
      closed = true;
      leaveGuided();
      stop();
      resize.disconnect();
      intersection.disconnect();
      window.removeEventListener('blur', stop);
      document.removeEventListener('visibilitychange', visibility);
      dispose(scene);
      light.shadow.dispose();
      renderer.dispose();
      delete canvas.dataset.rendered;
    },
  };
}
