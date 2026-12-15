import * as T from 'three';
import { daylight } from './lighting.ts';
import type { OperatorVisit, VillageViewpoint } from '../model.ts';
import { weather } from './overgrowth.ts';
import { branchWear } from './wear.ts';
import { region } from './region.ts';
import { parcels } from './parcels.ts';
import { journeys } from './journeys.ts';
import { districtHouses, distress, requestLantern, traveller } from './signals.ts';
import { failedCI, type Destination } from './work.ts';
import { creature } from './creatures.ts';
import { landscape, landmark } from './landscape.ts';
import { addressOf, lots, orchardCenter, type Street } from './geography.ts';
import { ball, batch, dispose, group, v } from './models.ts';
import { working, neighborhoods, type Resident } from './residents.ts';
import { buildHome } from './architecture.ts';
import { streetKit } from './streetKit.ts';
import { doorstep, yard } from './workshops.ts';
import { homeFor } from './history.ts';
import { occupations, outcomesAt, setback, stationApproach, stations, walkCycle, type Activity, type RecordedActivity } from './activity.ts';
import { replayMotion, turnToward } from './replayMotion.ts';
import type { Moment } from './playback.ts';

type Citizen = ReturnType<typeof addressOf> & {
  row: Resident;
  street: number;
  home: ReturnType<typeof homeFor>;
  tasks: ReturnType<typeof occupations>;
  benches: readonly RecordedActivity[] | undefined;
};
export interface Tag {
  key: string;
  x: number;
  y: number;
}
export interface WorldView {
  tags: Tag[];
  level: 'district' | 'street' | 'home';
  detailed: number;
  residents: number;
}
export function mountWorld(
  canvas: HTMLCanvasElement,
  show: (snapshot: WorldView) => void,
  select: (id: string) => void,
  visitWork: (id: string) => void,
  walk: (street: number, district: boolean) => void,
  seed: number,
  bridge?: import('./threadTravel.ts').Journey['bridge'],
) {
  const doc = canvas.ownerDocument;
  const transfer = bridge?.take(canvas);
  const renderer = transfer?.renderer ?? new T.WebGLRenderer({ canvas, antialias: true, powerPreference: 'low-power' });
  // Only a cleared frame can cross owners. A new street may be replaced
  // during layout before its first draw, especially under React StrictMode.
  let neutral = !!transfer;
  let coast = transfer?.coast;
  let departure = coast?.origin;
  renderer.toneMapping = T.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.12;
  const gl = renderer.getContext() as WebGL2RenderingContext;
  // On software WebGL, the shadow and reflection passes can block input for
  // seconds. Keep the same geometry and camera, and draw the town once.
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  const singlePass = !!info && /swiftshader|llvmpipe|softpipe|software rasterizer/i.test(
    gl.getParameter(info.UNMASKED_RENDERER_WEBGL),
  );
  renderer.shadowMap.enabled = !singlePass;
  renderer.shadowMap.type = T.PCFSoftShadowMap;
  renderer.shadowMap.autoUpdate = false;
  const scene = new T.Scene();
  const kit = transfer?.kit ?? streetKit();
  kit.onReady(wake);
  const visitor = traveller(scene);
  let here: OperatorVisit | undefined;
  let actionStart = 0;
  const harbor = journeys(scene);
  const post = parcels(scene);
  let visiting: string | null = null;
  scene.background = new T.Color(region(seed).grass[0]!);
  const camera = new T.OrthographicCamera(-20, 20, 15, -15, 0.1, 2000);
  const sun = daylight(scene);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.normalBias = 0.04;
  sun.shadow.bias = -0.00024;
  let scenery: T.Group | undefined;
  let centers: T.Vector3[] = [];
  let citizens: Citizen[] = [];
  const paths = group(scene);
  let affected = new Set<string>();
  const distant = group(scene);
  let pages: ReturnType<typeof neighborhoods> = [];
  let level: WorldView['level'] = 'home';
  const detailed = new Map<
    string,
    { rig: ReturnType<typeof creature> | undefined; building: T.Group; key: string; location: T.Vector3 }
  >();
  let lastTags = '';
  let markerKey = '';
  let districtCount = 0;
  let linksVisible = false;

  let closeUp: T.Vector3 | null = null;
  let scale = 10;
  let minSpan = 0;
  let frameVisit = false;

  const crowd = group(scene);
  const aim = v(),
    target = v(),
    middle = v(),
    temp = v();
  let w = 0,
    h = 0,
    span = 36,
    width = 36,
    fit = 36,
    limit = 36;
  let paused = false,
    stale = false,
    visible = true,
    whole = true,
    closed = false;
  let frame = 0,
    last = 0,
    time = 0,
    changed = true,
    chosen: string | null = null;
  let fence: WebGLSync | null = null;
  const overviewInterval = 1000 / 14;
  let yieldUntil = 0;
  let work = false;
  let animateUntil = 0;
  let replayMoment: Moment | undefined;
  let replayOutcomes: ReadonlyMap<string, ReturnType<typeof outcomesAt>> = new Map();
  const residentsInReplay = replayMotion();
  let replayReduced = false;
  type Stance = { x: number; z: number; turn: number; step: number };
  const liveMotion = new Map<
    string,
    { rig: ReturnType<typeof creature>; place: string; still: boolean; from: Stance; drawn: Stance; start: number; duration: number }
  >();
  let liveWalking = false;
  const keepCurrentStation = (tasks: Activity[], shown?: Activity) =>
    shown && tasks.length > 1 && tasks.includes(shown) ? [shown, ...tasks.filter((t) => t !== shown)] : tasks;

  const markerScale = 1.59;
  const pins = new Map<number, T.Vector3>();
  const centerAt = (i: number) => centers[pages[i]!.rows[0]!.lot ?? i]!;
  function clearGroup(g: T.Group) {
    for (const part of g.children) if (part instanceof T.InstancedMesh) part.dispose();
    g.clear();
  }
  const wearOf = (row: Resident) => (row.tip && !stale ? branchWear(row.tip.value, row.tip.observed) : 0);
  function lod() {
    const tall = (span * h) / w;
    level =
      districtCount > 1 && (span > 145 || tall > 150) && span >= fit * 0.69
        ? 'district'
        : span > 56 || tall > 48
          ? 'street'
          : 'home';
    const key = level + ':' + (chosen ?? '');
    if (key !== markerKey) {
      const hazards = new Set(
        pages
          .filter((p) => p.rows.some((r) => affected.has(r.actor.id)))
          .map((p) => (level === 'district' ? p.area.first : p.index)),
      );
      markerKey = key;
      clearGroup(distant);
      pins.clear();
      for (const page of pages) {
        if (level === 'home' || (level === 'district' && page.area.first !== page.index)) continue;
        // A district's first street stays its anchor even when its other lots straddle the river.
        const base = centerAt(page.index);
        pins.set(page.index, base);
        const marker = group(distant, base.x, base.y, base.z);
        const summary = level === 'district' ? page.area : page;
        const home = page.rows[0]!.home ?? homeFor(page.rows[0]!.actor);
        marker.scale.setScalar(markerScale);
        if (level === 'district') {
          districtHouses(marker, page.area.size, home.seed);
          const hall = group(marker, 0, 0, 0.64);
          hall.scale.setScalar(page.area.size > 4 ? 0.84 : 1);
          landmark(hall, home.style, home.seed);
        } else landmark(marker, home.style, home.seed);
        weather(marker, wearOf(page.rows[0]!), 'landmark');
        if (hazards.has(page.index)) distress(marker, 2.3, 5.56, 0.48, 2.16);
        if (summary.active > 0) ball(marker, '!#95f9c1', -1, 5.42, 0, 0.43);
        if (summary.requests > 0) requestLantern(marker);
      }
      batch(distant);
    }
    const visible =
      level === 'home'
        ? citizens
            .filter(
              (c) =>
                Math.abs(c.house.x - aim.x) < span * 0.5 + 4 && Math.abs(c.house.z - aim.z) < tall * 0.79 + 7,
            )
            .sort((a, b) => a.at.distanceToSquared(aim) - b.at.distanceToSquared(aim))
            .slice(0, 16)
        : [];
    if (visible.length) void kit.load();
    const facades = kit.current;
    const ids = new Set(visible.map((c) => c.row.actor.id));
    for (const [id, d] of detailed)
      if (!ids.has(id)) {
        if (d.rig) dispose(d.rig.root);
        dispose(d.building);
        detailed.delete(id);
        liveMotion.delete(id);
      }
    for (const c of visible) {
      const { row, house, home, tasks } = c;
      const id = row.actor.id;
      const current = detailed.get(id);
      const outcomes = replayOutcomes.get(id) ?? {};
      const key = JSON.stringify([
        row.actor.threadId,
        house.x,
        house.z,
        row.place,
        affected.has(id),
        wearOf(row),
        home.style,
        home.stage,
        !!facades,
        [...home.paths].slice(0, 4),
        c.benches ?? tasks[0],
        ...(row.recorded ? [outcomes] : []),
      ]);
      if (current?.key === key) continue;
      if (current) dispose(current.building);
      const building = group(scene, house.x, 0, house.z);
      const model = facades ? group(building) : buildHome(building, home.style, home.seed, home.stage, false);
      if (facades) {
        const facade = facades(home.style);
        facade.scale.multiplyScalar(0.91 + home.stage * 0.03);
        model.add(facade);
      }
      weather(model, wearOf(row), 'home');
      model.rotation.y = c.angle;
      doorstep(building, home.seed, c.angle);
      yard(
        building,
        home.seed,
        tasks[0]!,
        [...home.paths],
        -Math.sign(c.angle),
        c.benches,
        outcomes,
      );
      if (affected.has(id)) distress(building, Math.sign(c.angle) * 1.86, 2.67, 1.71, 1.19);
      batch(building);
      const rig = row.actor.threadId ? current?.rig ?? creature(home.seed % 4, home.seed) : undefined;
      if (rig) {
        rig.root.userData = { actorId: id, threadId: row.actor.threadId };
        crowd.add(rig.root);
      } else if (current?.rig) dispose(current.rig.root);
      const location = replayMoment && current ? current.location : c.at.clone();
      detailed.set(id, { key, building, rig, location });
      renderer.shadowMap.needsUpdate = true;
    }
    const owner = here && !stale && !replayMoment && citizens.find(c => c.row.actor.id === here?.actorId);
    visitor.root.visible = false;
    visitor.root.userData = {};
    if (owner && owner.row.actor.threadId) {
      const operator = citizens.find(c => c.row.actor.id === here?.targetActorId && c.row.actor.threadId) ?? owner;
      visitor.root.userData = { actorId: owner.row.actor.id, threadId: owner.row.actor.threadId };
      const index = level === 'district' ? pages[operator.street]!.area.first : operator.street;
      const at = level === 'home' ? operator.at : pins.get(index);
      if (at && (level !== 'home' || detailed.has(operator.row.actor.id))) {
        const ratio = level === 'home' ? 1 : 2.65;
        visitor.root.position.copy(at);
        visitor.root.position.x += (level === 'home' ? Math.sign(operator.angle) * 1.63 : 1.49) * ratio;
        visitor.root.position.z += (level === 'home' ? 0.16 : 1.19) * ratio;
        visitor.root.rotation.y = -0.24 * Math.sign(operator.angle);
        visitor.root.scale.setScalar(ratio);
        visitor.root.visible = true;
      }
    }
    work = visible.some((c) => working(c.row) || c.row.recorded?.length);
    canvas.dataset.detail = String(detailed.size);
    paths.visible = linksVisible && level === 'home';

    const tags: Tag[] = [];
    const rects: { x: number; y: number; half: number }[] = [];
    function tag(key: string, at: T.Vector3, offset: number, half: number) {
      temp.copy(at);
      temp.z += offset;
      temp.project(camera);
      const x = Math.round(((1 + temp.x) * w) / 2),
        y = Math.round(((1 - temp.y) * h) / 2);
      if (
        x < half + 3 ||
        x > w - half - 3 ||
        y < 53 ||
        y > h - 85 ||
        rects.some((r) => Math.abs(x - r.x) < r.half + half + 6 && Math.abs(y - r.y) < 41)
      )
        return;
      tags.push({ key, x, y });
      rects.push({ x, y, half });
    }
    if (!visiting) {
      for (const c of visible)
        if (!chosen || chosen === c.row.actor.id) {
          const pin = c.at.clone();
          pin.x -= Math.sign(c.angle) * 0.7;
          tag(c.row.actor.id, pin, 1.4, Math.min(w * 0.109, 72));
        }
      if (!chosen)
        for (const [id, pier] of harbor.places)
          if (level !== 'district') tag('work:' + id, pier.base, 1.95, 39);
      // Reserve projected label space for places with waiting requests first.
      const pending = (i: number) => level === 'district' ? pages[i]!.area.requests : pages[i]!.requests;
      for (const [index, base] of [...pins].sort(([a], [b]) => pending(b) - pending(a)))
        tag(
          'street:' + index,
          base,
          level === 'district' ? markerScale * 2.5 : 4.7,
          level === 'district' ? 20 : 47,
        );
    }
    const stamp = JSON.stringify([level, detailed.size, citizens.length, tags]);
    if (lastTags !== stamp) {
      lastTags = stamp;
      show({ tags, level, detailed: detailed.size, residents: citizens.length });
    }
    sun.position.copy(aim).add(v(-21, 36, 16));
    sun.target.position.copy(aim);
    const bound = Math.max(13, span, tall);
    Object.assign(sun.shadow.camera, {
      left: -bound,
      right: bound,
      top: bound,
      bottom: -bound,
      near: 0.1,
      far: bound + 80,
    });
    sun.shadow.camera.updateProjectionMatrix();
    renderer.shadowMap.enabled = !singlePass && (!!streetView || level === 'home');
    renderer.shadowMap.needsUpdate = true;
  }
  function liveGoal(c: Citizen, travel: boolean): Stance {
    const inward = -Math.sign(c.angle);
    const station = c.benches?.[0];
    if (station) return { ...stationApproach(station, inward, c.house), step: 0 };
    const state = walkCycle(c.tasks[0]!, paused || stale ? 0 : time, c.home.seed);
    let x = c.at.x + state.x * inward;
    let z = c.at.z + state.z;
    if (travel) {
      const u = (state.x + 1.84) / 3.03;
      const green = centerAt(c.street);
      const lane = green.x - inward * 1.86;
      x = lane + (c.at.x - lane) * u * u;
      z = c.at.z + (green.z - c.at.z - (c.row.place < 2 ? 1.99 : -1.99)) * (1 - u) ** 2;
      z += Math.sin(u * Math.PI) * 0.67;
    }
    return { x, z, turn: state.turn * inward, step: state.step };
  }
  function pose() {
    liveWalking = false;
    for (const c of citizens) {
      const d = detailed.get(c.row.actor.id);
      if (!d?.rig) continue;
      const { rig, location } = d;
      const focused = c.row.actor.id === chosen;
      const task = c.tasks[0]!;
      const recorded = c.row.recorded?.[0];
      let step: number;
      if (replayMoment) {
        const state = residentsInReplay.pose(c.row.actor.id, time);
        const outcome = recorded && replayOutcomes.get(c.row.actor.id)?.[recorded];
        location.x = state.x;
        location.z = state.z;
        rig.root.rotation.y = state.turn;
        rig.pose(replayReduced ? 0 : time, state.busy && !setback(outcome), focused, false, false, false);
        step = state.step;
      } else {
        const still = paused || stale;
        const travel = !c.benches && task === 'subagent' && !focused;
        const goal = liveGoal(c, travel);
        const place = [c.benches?.[0] ?? task, travel, c.at.x, c.at.z].join();
        let motion = liveMotion.get(c.row.actor.id);
        if (motion?.rig !== rig) {
          motion = { rig, place, still, from: goal, drawn: goal, start: time, duration: 0 };
          liveMotion.set(c.row.actor.id, motion);
        } else if (motion.place !== place || motion.still !== still) {
          const changedWhilePaused = still && motion.place !== place;
          const distance = Math.hypot(goal.x - motion.drawn.x, goal.z - motion.drawn.z);
          Object.assign(motion, {
            place,
            still,
            from: changedWhilePaused ? goal : motion.drawn,
            start: time,
            duration: changedWhilePaused || !distance ? 0 : T.MathUtils.clamp(distance / 1.6, 0.4, 2.5),
          });
        }
        const u = motion.duration ? T.MathUtils.clamp((time - motion.start) / motion.duration, 0, 1) : 1;
        if (!still && u < 1) liveWalking = true;
        const { from } = motion;
        const eased = T.MathUtils.smoothstep(u, 0, 1);
        location.x = from.x + (goal.x - from.x) * eased;
        location.z = from.z + (goal.z - from.z) * eased;
        const heading = Math.atan2(goal.x - from.x, goal.z - from.z);
        const stride = T.MathUtils.lerp(from.step, Math.sin(u * Math.PI) * Math.sin(time * 10), T.MathUtils.smoothstep(u, 0, 0.18));
        step = u < 1 ? T.MathUtils.lerp(stride, goal.step, T.MathUtils.smoothstep(u, 0.8, 1)) : goal.step;
        const turn = u < 1
          ? turnToward(turnToward(from.turn, heading, T.MathUtils.smoothstep(u, 0, 0.2)), goal.turn, T.MathUtils.smoothstep(u, 0.75, 1))
          : goal.turn;
        motion.drawn = { x: location.x, z: location.z, turn, step };
        rig.root.rotation.y = turn;
        rig.pose(time, working(c.row), focused, !!c.row.requests, task === 'settled');
      }
      location.y = 0.105 * Math.abs(step);
      rig.root.position.copy(location);
      rig.root.scale.setScalar(task === 'settled' ? 0.74 : 1);
      for (const part of rig.root.children) {
        if (part.name === 'left-foot' || part.name === 'right-foot') {
          const phase = (part.name === 'left-foot' ? 1 : -1) * step;
          part.position.z = 0.103 + 0.21 * phase;
          part.position.y = 0.167 + 0.16 * Math.max(0, phase);
        }
      }
    }
  }
  function wake() {
    changed = true;
    schedule();
  }
  let streetView: (() => void) | undefined;
  // Let the controls mount and paint before submitting a software frame.
  const initialPaints = singlePass ? 2 : 0;
  let warmup = initialPaints;
  function yieldForInput(now: number, elapsedMs: number) {
    // On software renderers a draw can occupy several seconds. Reserve a
    // quarter of that time for input, bounded so the view still advances.
    // The frame timestamp predates layout and asset work in this same paint.
    yieldUntil = singlePass
      ? performance.now() + T.MathUtils.clamp(elapsedMs / 4, overviewInterval, 600)
      : now + overviewInterval;
  }
  function schedule() {
    if (!closed && !frame && w && h && visible && !doc.hidden) frame = requestAnimationFrame(draw);
  }
  const pitchAt = (span: number) => 0.59 + 0.31 * T.MathUtils.smoothstep(span, 9, 34);
  function view() {
    const ratio = w / h;
    camera.left = -span / 2;
    camera.right = span / 2;
    camera.top = span / ratio / 2;
    camera.bottom = -camera.top;
    const pitch = pitchAt(span);
    camera.position.set(aim.x, aim.y + Math.sin(pitch) * 640, aim.z + Math.cos(pitch) * 640);
    camera.lookAt(aim);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    lod();
    canvas.dataset.span = span.toFixed(2);
  }
  function draw(now: number) {
    frame = 0;
    // React detaches the canvas before passive cleanup. A queued overview
    // frame must not overwrite the cleared crossing with the old roster.
    if (neutral && !canvas.isConnected) return;
    if (!visible || doc.hidden || closed || !w || !h) return;
    const elapsedMs = now - last;
    const dt = T.MathUtils.clamp(elapsedMs / 1000, 0, 0.1);
    if (fence) {
      if (gl.clientWaitSync(fence, 0, 0) === WebGL2RenderingContext.TIMEOUT_EXPIRED) {
        schedule();
        return;
      }
      gl.deleteSync(fence);
      fence = null;
      // An overloaded GPU can consume every paint with back-to-back draws.
      // Keep the controls responsive while walking as well as on the map.
      if (elapsedMs > 2 * overviewInterval) yieldForInput(now, elapsedMs);
    }
    if (streetView && !changed) return;
    if (warmup) {
      warmup--;
      // Project the resident controls on their own paint. Terrain construction
      // and the first software draw can otherwise block input for seconds.
      if (!warmup && !streetView && centers.length) view();
      yieldForInput(now, elapsedMs);
    }
    if (now < yieldUntil) {
      schedule();
      return;
    }
    if (streetView) {
      neutral = false;
      last = now;
      changed = false;
      streetView();
      fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      // Check completion promptly so time spent idle isn't counted as GPU work.
      if (fence) schedule();
      return;
    }
    const moving = aim.distanceTo(target) + Math.abs(span - width) > 0.003;
    const replayWalking =
      replayMoment && !paused && !stale && [...detailed.keys()].some(residentsInReplay.walking);
    if (!changed && !moving && !replayWalking && !liveWalking && elapsedMs < overviewInterval) {
      schedule();
      return;
    }
    last = now;
    // A street may own the canvas for the entire visit. Only a visible
    // overview needs the landscape for the latest set of lots.
    if (!scenery && centers.length) {
      scenery = landscape(centers, seed, 'agent-hub');
      scene.add(scenery);
    }
    const smooth = paused ? 1 : 1 - Math.exp(-dt * 12);
    aim.lerp(target, smooth);
    span += (width - span) * smooth;
    if (changed || moving) view();
    const animate = (replayWalking || liveWalking || work || time < animateUntil) && !paused && !stale;
    if (animate) time += dt;
    if (animate || changed || moving) {
      pose();
      harbor.tick(time);
      post.tick(time);
    }
    const pier = here?.destinationId && harbor.places.get(here.destinationId);
    if (pier && !stale && !replayMoment && visitor.root.userData.actorId === here?.actorId) {
      visitor.root.visible = true;
      const garden = pier.state === 'garden';
      if (garden) {
        visitor.root.position.copy(pier.base);
        visitor.root.position.x += 1.18;
        visitor.root.position.z += 0.55;
      } else {
        const feet = visitor.root.position;
        if (pier.state === 'draft') feet.set(-0.18, 0.36, 0.41);
        else feet.set(0.22, 0.405, 0.74);
        pier.root.localToWorld(feet);
      }
      visitor.root.rotation.y = garden ? -0.62 : pier.root.rotation.y - 0.28;
      visitor.root.scale.setScalar(garden ? 0.86 : 0.47 * pier.root.scale.x);
    }
    const elapsed = paused ? 0 : Math.max(0, (now - actionStart) / 1000);
    const acting = visitor.root.visible && !paused && here?.state === 'composing';
    if (visitor.root.visible && here) visitor.action(here.state, elapsed);
    neutral = false;
    renderer.render(scene, camera);
    canvas.dataset.level = level;
    changed = false;
    if (animate || liveWalking || moving || acting) {
      fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      schedule();
    }
  }
  function resizeFit() {
    const bounds = new T.Box3().setFromPoints([
      ...citizens.flatMap((c) => [c.at, c.house]),
      ...[...harbor.places.values()].map((p) => p.base),
    ]);
    if (bounds.isEmpty()) {
      if (!centers.length) return;
      bounds.expandByPoint(orchardCenter(centers));
    }
    // An edge lot can have all its occupied homes on one side of its marker.
    if (pages.length > 1) for (const page of pages) bounds.expandByPoint(centerAt(page.index));
    const size = bounds.getSize(v());
    bounds.getCenter(middle);
    middle.y = 1.2;
    fit = Math.max(12, size.x + 11, ((size.z * 0.79 + 11.6) * w) / Math.max(1, h));
    limit = Math.max(size.x, size.z) / 2 + 10;
    if (whole) {
      width = fit;
      target.copy(middle);
    } else if (closeUp) focus(closeUp, scale, frameVisit, minSpan);
  }
  function reset() {
    whole = true;
    closeUp = null;
    target.copy(middle);
    width = fit;
    wake();
  }
  function focus(pos: T.Vector3, amount: number, visit = false, across = 0) {
    frameVisit = visit;
    whole = false;
    closeUp = pos;
    scale = amount;
    minSpan = across;
    target.copy(pos);
    target.y = 1.16;
    const narrow = visit && w < 700;
    const ratio = (narrow ? 1.9 : 1) * w / Math.max(1, h);
    width = Math.min(fit, Math.max(across, amount * Math.max(0.86, ratio)));
    // The resident sheet sits below the subject on small screens and on the left elsewhere.
    // Pan the camera itself so picking, projected labels and the visible house agree.
    if (visit && w && h) {
      if (narrow) target.z += (0.24 * h * width) / (w * Math.sin(pitchAt(width)));
      else target.x -= (175 * width) / w;
    }
    wake();
  }
  function visit(index: number, district = false): void {
    if (!pages[index]) return;

    if (!district) {
      // Frame occupied homes and workstations, not all four potential lots.
      const plots = citizens.filter(c => c.street === index);
      if (!plots.length) return;
      const occupied = new T.Box3().setFromPoints(plots.flatMap(c => [c.at, c.house]));
      const size = occupied.getSize(v());
      focus(occupied.getCenter(v()), size.z * 0.8 + 8.6, false, size.x + 8.4);
      return;
    }
    const group = pages.filter(p => p.area === pages[index]!.area);
    const box = new T.Box3().setFromPoints(group.map((p) => centerAt(p.index)));
    const size = box.getSize(v());
    const center = box.getCenter(v());
    center.z -= 0.5;
    const amount = Math.max(size.x + 19.5, size.z * 0.8 + 25.5);
    if (amount * Math.max(0.86, w / Math.max(h, 1)) >= fit * 0.69) return visit(index, false);
    focus(center, amount);
  }
  function update(
    streets: readonly Street[],
    id: string | null,
    links: boolean,
    freeze: boolean,
    outdated: boolean,
    places: ReadonlyMap<string, Destination>,
    destination: string | null,
    replay?: { moment: Moment; reducedMotion: boolean },
  ) {
    const newMoment = replay?.moment !== replayMoment;
    if (replay && paused && !freeze) last = performance.now();
    replayMoment = replay?.moment;
    replayReduced = replay?.reducedMotion ?? false;
    const initial = centers.length === 0;
    const capacity = Math.max(1, ...streets.map((rows, i) => (rows[0]?.lot ?? i) + 1));
    if (centers.length < capacity) {
      if (scenery) dispose(scenery);
      scenery = undefined;
      centers = lots(capacity);
    }
    canvas.dataset.lots = String(centers.length);
    pages = neighborhoods(streets);
    districtCount = pages.filter((p) => p.area.first === p.index).length;
    markerKey = '';
    const shown = new Map(
      citizens.filter((c) => !c.row.recorded).map((c) => [c.row.actor.id, c.benches?.[0] ?? c.tasks[0]]),
    );
    citizens = streets.flatMap((rows, street) =>
      rows.map((row) => {
        const tasks = keepCurrentStation(occupations(row), row.recorded ? undefined : shown.get(row.actor.id));
        const benches = row.recorded ?? tasks.filter((task): task is RecordedActivity => Object.hasOwn(stations, task));
        return {
          row,
          street,
          home: row.home ?? homeFor(row.actor),
          tasks,
          benches: benches.length || row.recorded ? benches : undefined,
          ...addressOf(row, centers[row.lot ?? street]!),
        };
      }),
    );
    if (newMoment) {
      const records = replay?.moment.records ?? [];
      replayOutcomes = new Map(
        [...new Set(records.map(({ actor }) => actor))].map((actor) => [actor, outcomesAt(actor, records)]),
      );
      liveMotion.clear();
      if (!replay) residentsInReplay.clear();
    }
    if (replay) {
      residentsInReplay.frame(citizens.map((c) => ({
        id: c.row.actor.id,
        at: c.at,
        house: c.house,
        direction: -Math.sign(c.angle),
        ...(c.row.recorded && { tasks: c.row.recorded }),
      })), replayReduced || (newMoment && freeze));
    }
    paused = freeze;
    stale = outdated;
    linksVisible = links;
    clearGroup(paths);
    affected = new Set(
      [...places.values()].flatMap((d) => (failedCI(d.item) ? d.residents.map((r) => r.id) : [])),
    );
    const positions = new Map(citizens.map((c) => [c.row.actor.id, c.at]));
    for (const { at, row } of citizens) {
      const parent = row.actor.parentId && positions.get(row.actor.parentId);
      if (!links || !parent || (id && row.actor.id !== id && row.actor.parentId !== id)) continue;
      const mid = at.clone().lerp(parent, 0.5);
      mid.y = 6;
      const path = new T.QuadraticBezierCurve3(at, parent.clone().lerp(mid, 0.78), parent);
      for (const p of path.getPoints(21)) ball(paths, '!#fff6ad', p.x, p.y + 1, p.z, 0.084);
    }
    batch(paths);

    if (
      post.update(
        citizens.map((c) => c.row),
        positions,
        time,
        paused || stale,
      )
    )
      animateUntil = Math.max(animateUntil, time + 2.5);
    const sites = harbor.update(places, destination, id, positions, centers, time, paused || stale, here?.destinationId);
    resizeFit();
    if (visiting !== destination || chosen !== id) animateUntil = Math.max(animateUntil, time + 1.4);
    for (const site of sites.values()) animateUntil = Math.max(animateUntil, site.launch + 3);
    const site = destination ? sites.get(destination) : undefined;
    if (site && (destination !== visiting || (closeUp && !closeUp.equals(site.base)))) {
      focus(site.base, 8.6, true);
    } else if (visiting && !destination && !id) reset();
    visiting = destination;
    if (!site && id && (id !== chosen || closeUp)) {
      const c = citizens.find((x) => x.row.actor.id === id);
      if (c) {
        const center = c.house.clone().lerp(c.at, 0.41);
        if (id !== chosen || !closeUp?.equals(center)) focus(center, 10.8, true);
      }
    } else if (initial && !destination && streets.length > 1 && streets.length <= 12) {
      const startStreet = Math.max(
        0,
        streets.findIndex((rows) => rows.some((r) => r.requests > 0)),
      );
      visit(startStreet);
    }
    if (initial) {
      aim.copy(target);
      span = width;
    }
    chosen = id;
    renderer.shadowMap.needsUpdate = true;
    wake();
  }
  function zoom(factor: number, x = 0, y = 0) {
    const next = T.MathUtils.clamp(width / factor, 5.4, fit);
    if (next >= fit) {
      reset();
      return;
    }
    whole = false;
    closeUp = null;
    target.x += (width - next) * x;
    target.z += (width - next) * y;
    width = next;
    wake();
  }
  function groundAt(x: number, y: number) {
    const rect = canvas.getBoundingClientRect();
    const ray = new T.Raycaster();
    ray.setFromCamera(new T.Vector2(((x - rect.left) * 2) / w - 1, 1 - ((y - rect.top) * 2) / h), camera);
    return ray.ray.intersectPlane(new T.Plane(v(0, 1, 0), -1.2), v());
  }
  const pointers = new Map<number, T.Vector2>();
  let drag = false,
    origin = new T.Vector2();
  canvas.onpointerdown = (e) => {
    if (e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, new T.Vector2(e.clientX, e.clientY));
    origin.set(e.clientX, e.clientY);
    drag = pointers.size > 1;
  };
  canvas.onpointermove = (e) => {
    const prev = pointers.get(e.pointerId);
    if (!prev) return;
    const point = new T.Vector2(e.clientX, e.clientY);
    if (origin.distanceTo(point) > 4) drag = true;
    const other = [...pointers.values()].find((p) => p !== prev);
    if (other) zoom(point.distanceTo(other) / Math.max(1, prev.distanceTo(other)));
    else if (drag) {
      const delta = groundAt(prev.x, prev.y)!.sub(groundAt(point.x, point.y)!);
      whole = false;
      closeUp = null;
      target.add(delta);
      target.x = T.MathUtils.clamp(target.x, middle.x - limit, middle.x + limit);
      target.z = T.MathUtils.clamp(target.z, middle.z - limit, middle.z + limit);
      aim.copy(target);
      wake();
    }
    prev.copy(point);
  };
  canvas.onpointerup = (e) => {
    if (!pointers.delete(e.pointerId) || drag || Math.hypot(e.clientX - origin.x, e.clientY - origin.y) > 4) return;
    const point = groundAt(e.clientX, e.clientY);
    if (!point) return;
    let closest: Citizen | undefined;
    let distance = Infinity;
    for (const citizen of citizens) {
      const d0 = detailed.get(citizen.row.actor.id);
      if (!d0) continue;
      const actor = d0.location;
      const d = Math.min(
        Math.hypot(point.x - actor.x, (point.z - actor.z) * 0.73),
        Math.hypot((point.x - citizen.house.x) * 0.49, (point.z - citizen.house.z + 1) * 0.39),
      );
      if (d < distance) {
        distance = d;
        closest = citizen;
      }
    }
    for (const [id, { base }] of harbor.places) {
      const d = Math.hypot(point.x - base.x, (point.z - base.z) * 0.73);
      if (d < distance && d < Math.max(1.35, (span * 8) / w)) {
        visitWork(id);
        return;
      }
    }
    if (level !== 'home') {
      // Terrain heights displace roofs from the ground plane. Pick in the same
      // screen space as the landmark and its tag, including the lantern at its side.
      const rect = canvas.getBoundingClientRect();
      const radius = Math.max(22, (4.5 * markerScale * w) / span);
      let nearest: number | undefined;
      let best = radius;
      for (const [index, base] of pins) {
        temp.copy(base);
        temp.y += 2.1 * markerScale;
        temp.project(camera);
        const dx = e.clientX - rect.left - ((1 + temp.x) * w) / 2;
        const dy = e.clientY - rect.top - ((1 - temp.y) * h) / 2;
        const d = Math.hypot(dx, dy);
        if (d < best) {
          nearest = index;
          best = d;
        }
      }
      if (nearest !== undefined) {
        walk(nearest, level === 'district');
        return;
      }
    }
    if (closest && distance < Math.max(1.05, (span * 8) / w)) select(closest.row.actor.id);
    else focus(point, Math.min(span, 13));
  };
  canvas.onpointercancel = (e) => {
    pointers.delete(e.pointerId);
  };
  function wheel(e: WheelEvent) {
    e.preventDefault();
    const point = groundAt(e.clientX, e.clientY);
    if (point)
      zoom(
        Math.exp(-T.MathUtils.clamp(e.deltaY, -120, 120) * 0.003),
        (point.x - aim.x) / span,
        (point.z - aim.z) / span,
      );
  }
  canvas.addEventListener('wheel', wheel, { passive: false });
  const resize = new ResizeObserver(() => {
    w = canvas.clientWidth;
    h = canvas.clientHeight;
    if (!w || !h) return;
    const ratio = singlePass
      ? Math.min(window.devicePixelRatio, 1, 720 / Math.max(w, h))
      : Math.min(window.devicePixelRatio, 2, 1650 / Math.max(w, h));
    // Even assigning the same canvas dimensions discards the last WebGL frame.
    if (!transfer || canvas.width !== Math.floor(w * ratio) || canvas.height !== Math.floor(h * ratio) ||
        renderer.getPixelRatio() !== ratio) {
      renderer.setPixelRatio(ratio);
      renderer.setSize(w, h, false);
    }
    resizeFit();
    if (!last) {
      span = width;
      aim.copy(target);
    }
    wake();
  });
  resize.observe(canvas);
  const visibility = new IntersectionObserver(([entry]) => {
    visible = !!entry?.isIntersecting;
    wake();
  });
  visibility.observe(canvas);
  doc.addEventListener('visibilitychange', wake);
  return {
    update,
    get departure() { return departure; },
    // Keep one WebGL context and the map camera while the street owns the canvas.
    streets(redraw: () => void) {
      departure = undefined;
      const resume = coast;
      coast = undefined;
      streetView = redraw;
      warmup = initialPaints;
      renderer.shadowMap.enabled = !singlePass;
      return {
        renderer, seed, wake, kit, singlePass, coast: resume,
        get neutralFrame() { return neutral; },
        release(outdoors = false, retained?: import('./coastalScene.ts').PublicCoast) {
          coast = retained;
          neutral = outdoors;
          streetView = undefined;
          warmup = 0;
          yieldUntil = 0;
          renderer.shadowMap.enabled = !singlePass && level === 'home';
          renderer.shadowMap.needsUpdate = true;
          wake();
        },
      };
    },
    presence(visit?: OperatorVisit) {
      if (here?.actorId === visit?.actorId && here?.state === visit?.state &&
          here?.targetActorId === visit?.targetActorId && here?.destinationId === visit?.destinationId) return;
      here = visit;
      actionStart = performance.now();
      wake();
    },
    viewpoint() {
      return { x: target.x, y: target.y, z: target.z, width };
    },
    restore(view: VillageViewpoint) {
      whole = false;
      closeUp = null;
      target.set(view.x, view.y, view.z);
      aim.copy(target);
      width = span = T.MathUtils.clamp(view.width, 5.4, fit);
      wake();
    },
    zoom,
    reset,
    visit,
    close() {
      closed = true;
      cancelAnimationFrame(frame);
      resize.disconnect();
      visibility.disconnect();
      doc.removeEventListener('visibilitychange', wake);
      canvas.removeEventListener('wheel', wheel);
      canvas.onpointerdown = canvas.onpointermove = canvas.onpointerup = canvas.onpointercancel = null;
      if (fence) gl.deleteSync(fence);
      dispose(scene);
      sun.shadow.dispose();
      if (bridge && neutral && !gl.isContextLost()) bridge.park(renderer, kit, coast);
      else {
        coast?.dispose();
        kit.close();
        renderer.dispose();
        renderer.forceContextLoss();
      }
    },
  };
}
