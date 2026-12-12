import * as T from 'three';
import { journeys } from './journeys.ts';
import type { Destination } from './work.ts';
import { creature } from './creatures.ts';
import { homes, landscape, lots } from './landscape.ts';
import { ball, batch, dispose, group, v } from './models.ts';
import { working, type Resident } from './residents.ts';

type Street = readonly Resident[];
type Citizen = { row: Resident; at: T.Vector3; street: number };

export function mountWorld(
  canvas: HTMLCanvasElement,
  label: (id: string) => HTMLElement | undefined,
  select: (id: string) => void,
  visitWork: (id: string) => void,
) {
  const renderer = new T.WebGLRenderer({ canvas, antialias: true, powerPreference: 'low-power' });
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = T.PCFSoftShadowMap;
  renderer.shadowMap.autoUpdate = false;
  const gl = renderer.getContext() as WebGL2RenderingContext;
  const scene = new T.Scene();
  const harbor = journeys(scene);
  let visiting: string | null = null;
  scene.background = new T.Color('#446954');
  const camera = new T.OrthographicCamera(-20, 20, 15, -15, 0.1, 2000);
  const sun = new T.DirectionalLight(0xffe3ae, 2.13);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.normalBias = 0.04;
  sun.shadow.bias = -0.00024;
  scene.add(sun, sun.target, new T.HemisphereLight(0xfff4e1, 0xffcad7, 1.78));
  let scenery: T.Group | undefined;
  let centers: T.Vector3[] = [];
  let citizens: Citizen[] = [];
  const paths = group(scene);
  const pulse = group(scene);
  const templates = homes.map((_, i) => creature(i, i * 11 + 1));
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
  let work = false;
  let animateUntil = 0;

  // Reuse the four animated rigs across the neighborhood, one instanced draw per part.
  const motion: Array<() => void> = [];
  function population() {
    for (const draw of crowd.children) if (draw instanceof T.InstancedMesh) draw.dispose();
    crowd.clear();
    motion.length = 0;
    for (const [place, rig] of templates.entries()) {
      const rows = citizens.flatMap((c, i) => (c.row.place === place ? [i] : []));
      if (!rows.length) continue;
      rig.pose(0, false, false, false);
      rig.root.updateMatrixWorld();
      rig.root.traverse((part) => {
        if (!(part instanceof T.InstancedMesh)) return;
        const draw = new T.InstancedMesh(part.geometry, part.material, part.count * rows.length);
        draw.frustumCulled = false;
        draw.castShadow = part.castShadow;
        const mat = new T.Matrix4(),
          local = new T.Matrix4(),
          color = new T.Color();
        const offset = rows.map((i) =>
          new T.Matrix4().makeTranslation(citizens[i]!.at.x, 0, citizens[i]!.at.z),
        );
        for (let i = 0; i < draw.count; i++) {
          part.getColorAt(i % part.count, color);
          draw.setColorAt(i, color);
        }
        motion.push(() => {
          let n = 0;
          for (const [i, index] of rows.entries()) {
            const { row } = citizens[index]!;
            const mode = part.parent?.name;
            if (
              (mode === 'task' && !working(row)) ||
              (mode === 'signal' && !row.requests) ||
              (mode === 'selection' && chosen !== row.actor.id)
            )
              continue;
            mat.multiplyMatrices(offset[i]!, part.matrixWorld);
            for (let k = 0; k < part.count; k++) {
              part.getMatrixAt(k, local);
              draw.setMatrixAt(n++, local.premultiply(mat));
            }
          }
          draw.count = n;
          draw.instanceMatrix.needsUpdate = true;
        });
        crowd.add(draw);
      });
    }
  }
  function wake() {
    changed = true;
    schedule();
  }
  function schedule() {
    if (!closed && !frame && w && h && visible && !document.hidden) frame = requestAnimationFrame(draw);
  }
  function view() {
    const ratio = w / h;
    camera.left = -span / 2;
    camera.right = span / 2;
    camera.top = span / ratio / 2;
    camera.bottom = -camera.top;
    const pitch = 0.735 + 0.105 * T.MathUtils.smoothstep(span, 8, 34);
    camera.position.set(aim.x, aim.y + Math.sin(pitch) * 640, aim.z + Math.cos(pitch) * 640);
    camera.lookAt(aim);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    for (const { row, at } of citizens) {
      const el = label(row.actor.id);
      if (!el) continue;
      temp.copy(at);
      temp.z += 0.56;
      temp.project(camera);
      const x = (temp.x + 1) * w * 0.5,
        y = (1 - temp.y) * h * 0.5;
      el.hidden =
        !!visiting ||
        span > 16.5 ||
        (chosen !== null && row.actor.id !== chosen && span < 9) ||
        x < 10 ||
        x > w - 10 ||
        y < 18 ||
        y > h - 42;
      el.style.left = Math.min(w - 36, Math.max(36, x)) + 'px';
      el.style.top = y + 'px';
    }
    for (const [id, { base }] of harbor.places) {
      const el = label('work:' + id);
      if (!el) continue;
      temp.copy(base);
      temp.z += 1.52;
      temp.project(camera);
      const x = (temp.x + 1) * w * 0.5,
        y = (1 - temp.y) * h * 0.5;
      el.hidden = x < 12 || x > w - 12 || y < 0 || y > h - 30 || !!chosen || !!visiting;
      el.style.left = Math.min(w - 45, Math.max(45, x)) + 'px';
      el.style.top = y + 'px';
    }
    canvas.dataset.span = span.toFixed(2);
  }
  function draw(now: number) {
    frame = 0;
    if (!visible || document.hidden || closed || !w || !h) return;
    const dt = Math.min(0.1, (now - last) / 1000);
    if (fence) {
      if (gl.clientWaitSync(fence, 0, 0) === WebGL2RenderingContext.TIMEOUT_EXPIRED) {
        schedule();
        return;
      }
      gl.deleteSync(fence);
      fence = null;
    }
    const moving = aim.distanceTo(target) + Math.abs(span - width) > 0.003;
    if (!changed && !moving && dt < 1 / 14) {
      schedule();
      return;
    }
    last = now;
    const smooth = paused ? 1 : 1 - Math.exp(-dt * 12);
    aim.lerp(target, smooth);
    span += (width - span) * smooth;
    if (changed || moving) view();
    const animate = (work || time < animateUntil) && !paused && !stale;
    if (animate) time += dt;
    if (animate || changed) {
      for (const [i, rig] of templates.entries()) {
        rig.pose(time, animate && citizens.some((c) => c.row.place === i && working(c.row)), false, false);
        rig.root.updateMatrixWorld();
      }
      for (const place of motion) place();
      harbor.tick(time);
      pulse.position.y = 0.09 * Math.sin(3.1 * time);
    }
    renderer.render(scene, camera);
    changed = false;
    if (animate || moving) {
      fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      schedule();
    }
  }
  function resizeFit() {
    const bounds = new T.Box3().setFromPoints([v(3, 0, 3), v(), ...centers]);
    const size = bounds.getSize(v());
    bounds.getCenter(middle);
    middle.y = 1.25;
    fit = Math.max(size.x + 14, (((size.z + 15) * 0.74 + 3) * w) / Math.max(1, h));
    limit = Math.max(size.x, size.z) / 2 + 6;
    if (whole) {
      width = fit;
      target.copy(middle);
    }
  }
  function reset() {
    whole = true;
    target.copy(middle);
    width = fit;
    wake();
  }
  function focus(pos: T.Vector3, scale: number) {
    whole = false;
    target.copy(pos);
    target.y = 0.93;
    width = scale * Math.max(1, w / Math.max(1, h) / 1.75);
    wake();
  }
  function update(
    streets: readonly Street[],
    id: string | null,
    links: boolean,
    freeze: boolean,
    outdated: boolean,
    places: ReadonlyMap<string, Destination>,
    destination: string | null,
  ) {
    const capacity = Math.max(...streets.map((rows, i) => (rows[0]?.lot ?? i) + 1));
    const rebuild = centers.length < capacity;
    if (rebuild) {
      const initial = !scenery;
      if (scenery) dispose(scenery);
      centers = lots(capacity);
      scenery = landscape(centers);
      scene.add(scenery);
      resizeFit();
      if (initial) {
        span = fit;
        aim.copy(middle);
      }
      const bound = limit * 1.58;
      sun.position.copy(middle).add(v(-bound, bound * 1.7, bound * 0.66));
      sun.target.position.copy(middle);
      Object.assign(sun.shadow.camera, {
        left: -bound,
        right: bound,
        top: bound,
        bottom: -bound,
        near: 1,
        far: bound * 5,
      });
      sun.shadow.camera.updateProjectionMatrix();
    }
    const next = streets.flatMap((rows, street) =>
      rows.map((row) => ({
        row,
        street,
        at: centers[row.lot ?? street]!.clone().add(homes[row.place]!),
      })),
    );
    const moved =
      rebuild ||
      citizens.length !== next.length ||
      next.some(({ row, street }, i) => {
        const old = citizens[i]!;
        return (
          row.actor.id !== old.row.actor.id ||
          row.place !== old.row.place ||
          street !== old.street ||
          row.lot !== old.row.lot
        );
      });
    citizens = next;
    paused = freeze;
    stale = outdated;
    work = citizens.some((c) => working(c.row));
    if (moved) population();
    for (const g of [pulse, paths]) {
      for (const part of g.children) if (part instanceof T.InstancedMesh) part.dispose();
      g.clear();
    }
    const positions = new Map(citizens.map((c) => [c.row.actor.id, c.at]));
    for (const { at, row } of citizens) {
      if (row.requests) ball(pulse, '!#ffcc58', at.x + 1.04, 2.99, at.z, 0.16);
      const parent = row.actor.parentId && positions.get(row.actor.parentId);
      if (!links || !parent || (id && row.actor.id !== id && row.actor.parentId !== id)) continue;
      const mid = at.clone().lerp(parent, 0.5);
      mid.y = 6;
      const path = new T.QuadraticBezierCurve3(at, parent.clone().lerp(mid, 0.78), parent);
      for (const p of path.getPoints(21)) ball(paths, '!#fff6ad', p.x, p.y + 1, p.z, 0.084);
    }
    batch(paths);
    batch(pulse);
    for (const key of harbor.places.keys()) {
      const tag = label('work:' + key);
      if (tag) tag.hidden = true;
    }
    const sites = harbor.update(places, destination, id, positions, centers, time, paused || stale);
    if (visiting !== destination || chosen !== id) animateUntil = time + 1.4;
    for (const site of sites.values()) animateUntil = Math.max(animateUntil, site.launch + 3);
    if (destination && destination !== visiting) {
      const site = sites.get(destination);
      if (site) focus(site.base, 8.6);
    } else if (visiting && !destination && !id) reset();
    visiting = destination;
    if (id && (id !== chosen || moved)) {
      const at = positions.get(id);
      if (at) focus(at, 6.8);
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
      target.add(delta);
      target.x = T.MathUtils.clamp(target.x, middle.x - limit, middle.x + limit);
      target.z = T.MathUtils.clamp(target.z, middle.z - limit, middle.z + limit);
      aim.copy(target);
      wake();
    }
    prev.copy(point);
  };
  canvas.onpointerup = (e) => {
    if (!pointers.delete(e.pointerId) || drag) return;
    const point = groundAt(e.clientX, e.clientY);
    if (!point) return;
    let closest: Citizen | undefined;
    let distance = Infinity;
    for (const citizen of citizens) {
      const d = Math.hypot(point.x - citizen.at.x, (point.z - citizen.at.z) * 0.73);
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
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2, 1650 / Math.max(w, h)));
    renderer.setSize(w, h, false);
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
  document.addEventListener('visibilitychange', wake);
  return {
    update,
    zoom,
    reset,
    visit(index: number, district = false) {
      const home = citizens.find((c) => c.street === index);
      if (!home) return;
      if (!district) {
        focus(centers[home.row.lot ?? index]!, 13.5);
        return;
      }
      const key = home.row.district;
      const area = citizens.filter((c) => c.row.district === key).map((c) => centers[c.row.lot ?? c.street]!);
      const bounds = new T.Box3().setFromPoints(area);
      const size = bounds.getSize(v());
      whole = false;
      target.copy(bounds.getCenter(v()));
      target.y = 1.25;
      width = Math.min(fit, Math.max(size.x + 13, (((size.z + 13) * 0.74 + 3) * w) / Math.max(1, h)));
      wake();
    },
    close() {
      closed = true;
      cancelAnimationFrame(frame);
      resize.disconnect();
      visibility.disconnect();
      document.removeEventListener('visibilitychange', wake);
      canvas.removeEventListener('wheel', wheel);
      canvas.onpointerdown = canvas.onpointermove = canvas.onpointerup = canvas.onpointercancel = null;
      if (fence) gl.deleteSync(fence);
      dispose(scene);
      for (const rig of templates) dispose(rig.root);
      renderer.dispose();
      sun.shadow.dispose();
    },
  };
}
