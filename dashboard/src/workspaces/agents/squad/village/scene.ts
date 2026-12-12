import * as T from 'three';
import { buildTown } from './town.ts';
import { creature } from './creatures.ts';
import { batch, ball, dispose, group, v } from './models.ts';
import { skyline } from './paint.ts';
import type { Resident } from './residents.ts';

const homes = [v(-3.79, 0, -0.827), v(3.841, 0, -0.918), v(-2.27, 0, 3.684), v(2.263, 0, 3.873)];
const defaultPitch = 0.552;
type Population = ReadonlyArray<Resident>;
type Anchor = (id: string) => HTMLElement | undefined;

export function mountVillage(canvas: HTMLCanvasElement, label: Anchor, select: (id: string) => void) {
  const renderer = new T.WebGLRenderer({ canvas, antialias: true, powerPreference: 'low-power' });
  const scene = new T.Scene();
  const camera = new T.OrthographicCamera(-9, 9, 6, -6, 0.1, 80);
  const sun = new T.DirectionalLight(0xffe5af, 2.04);
  sun.position.set(-8, 13, 4);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024);
  Object.assign(sun.shadow.camera, { left: -12, right: 12, top: 11, bottom: -11, near: 1, far: 40 });
  sun.shadow.normalBias = 0.032;
  sun.shadow.bias = -0.00026;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = T.PCFSoftShadowMap;
  renderer.shadowMap.autoUpdate = false;
  const sky = skyline();
  sky.repeat.y = 2.97;
  sky.offset.y = 1 - sky.repeat.y;
  scene.background = sky;
  scene.add(sun, new T.HemisphereLight(0xfff4e1, 0xffcad7, 1.72));
  const windmill = buildTown(scene);
  const animals = homes.map((home, i) => {
    const animal = creature(i, i * 11 + 1);
    animal.root.position.copy(home);
    animal.root.rotation.y = home.x < 0 ? 0.235 : -0.227;
    scene.add(animal.root);
    return animal;
  });
  const links = group(scene);
  const rays = new T.Raycaster();
  const gl = renderer.getContext() as WebGL2RenderingContext;
  let pending: WebGLSync | null = null;
  const target = v(0, 1.79, 0),
    aim = target.clone();
  let people: Population = [],
    chosen: string | null = null,
    paused = false,
    stale = false;
  let w = 0,
    h = 0,
    yaw = 0,
    pitch = defaultPitch,
    zoom = 1,
    toYaw = yaw,
    toPitch = pitch,
    toZoom = zoom;
  let visible = true,
    frame = 0,
    previous = 0,
    time = 0,
    still = false,
    disposed = false;
  const px = v();
  function markers() {
    for (const a of people) {
      const el = label(a.actor.id);
      if (!el) continue;
      const home = homes[a.place]!;
      px.copy(home);
      if (a.actor.id === chosen && w < 500) {
        px.y = 1.41;
        px.x += Math.sign(home.x) * 1.78;
      } else if (a.place < 2 && chosen === null) {
        px.y = 1.51;
        px.x += Math.sign(home.x) * 2.458;
      } else px.z += 0.47;
      px.project(camera);
      const x = ((px.x + 1) * w) / 2,
        y = ((1 - px.y) * h) / 2;
      el.hidden =
        (chosen !== null && chosen !== a.actor.id && zoom > 1.26) ||
        x < 12 ||
        x > w - 12 ||
        y < 24 ||
        y > h - 38;
      const pad = Math.max(28, Math.min(0.095 * w, 78));
      el.style.left = Math.max(pad, Math.min(x, w - pad)) + 'px';
      el.style.top = y + 'px';
    }
  }
  function layout() {
    const aspect = w / h,
      span = Math.max(15.54, 12.98 * aspect) / zoom;
    Object.assign(camera, {
      left: -span / 2,
      right: span / 2,
      top: span / aspect / 2,
      bottom: -span / aspect / 2,
    });
    camera.position
      .set(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch))
      .multiplyScalar(32)
      .add(aim);
    camera.lookAt(aim);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    markers();
  }
  function schedule() {
    if (!frame && w && h && visible && !document.hidden && !disposed) frame = requestAnimationFrame(draw);
  }
  function wake() {
    still = false;
    schedule();
  }
  function draw(now: number) {
    frame = 0;
    if (!visible || document.hidden || disposed || !w || !h) return;
    const dt = Math.min(0.08, (now - previous) / 1000);
    if (still && dt < 1 / 18) {
      schedule();
      return;
    }
    // Don't queue another animation frame behind a busy GPU or software rasterizer.
    if (pending) {
      if (gl.clientWaitSync(pending, 0, 0) === gl.TIMEOUT_EXPIRED) {
        schedule();
        return;
      }
      gl.deleteSync(pending);
      pending = null;
    }
    previous = now;
    const step = paused ? 1 : 1 - Math.exp(-14 * dt);
    const busy = !stale && people.some((a) => a.active.length > 0);
    if (!paused) time += dt;
    zoom += (toZoom - zoom) * step;
    yaw += (toYaw - yaw) * step;
    pitch += (toPitch - pitch) * step;
    aim.lerp(target, step);
    const moving =
      Math.abs(toZoom - zoom) + Math.abs(toPitch - pitch) + Math.abs(toYaw - yaw) + aim.distanceTo(target) >
      0.001;
    if (!still || moving) layout();
    windmill.rotation.z = 0.703 + time * 0.33;
    for (const a of people)
      animals[a.place]!.pose(time, a.active.length > 0, a.actor.id === chosen, a.requests > 0);
    renderer.render(scene, camera);
    if (moving || (!paused && busy)) pending = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    still = !moving;
    if (moving || (!paused && busy)) schedule();
  }
  function frameActor(id: string | null) {
    const a = people.find((row) => row.actor.id === id);
    chosen = a?.actor.id ?? null;
    const home = a ? homes[a.place]! : null;
    if (home) target.set(home.x, 1.229, home.z);
    else target.set(0, 1.79, 0);
    toZoom = home ? 2.27 : 1;
    toYaw = home ? (home.x < 0 ? -0.231 : 0.225) : 0;
    toPitch = home ? 0.49 : defaultPitch;
    wake();
  }
  function update(
    next: Population,
    id: string | null,
    showLinks: boolean,
    freeze: boolean,
    isStale: boolean,
  ) {
    const changed =
      next.length !== people.length ||
      next.some(
        (a, i) =>
          a.actor.id !== people[i]?.actor.id ||
          a.actor.parentId !== people[i]?.actor.parentId ||
          a.actor.link !== people[i]?.actor.link ||
          a.place !== people[i]?.place,
      );
    people = next;
    paused = freeze;
    stale = isStale;
    if (changed) {
      for (const [i, a] of animals.entries()) a.root.visible = next.some((b) => b.place === i);
      for (const part of links.children) if (part instanceof T.InstancedMesh) part.dispose();
      links.clear();
      for (const child of people) {
        const parent =
          child.actor.link === 'linked' ? people.find((a) => a.actor.id === child.actor.parentId) : undefined;
        if (!parent) continue;
        const start = homes[parent.place]!,
          end = homes[child.place]!;
        const center = start.clone().lerp(end, 0.5);
        center.y = 3.68;
        const path = new T.QuadraticBezierCurve3(start, center, end);
        for (let j = 3; j < 18; j++) {
          const dot = path.getPoint(j / 20);
          ball(links, '!#fff9a5', dot.x, dot.y, dot.z, 0.055);
        }
      }
      batch(links);
    }
    if (changed) renderer.shadowMap.needsUpdate = true;
    links.visible = showLinks;
    if (id !== chosen || (changed && id !== null)) frameActor(id);
    wake();
  }
  let drag: { x: number; y: number; yaw: number; pitch: number } | null = null;
  canvas.onpointerdown = (e) => {
    if (e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId);
    drag = { x: e.clientX, y: e.clientY, yaw, pitch };
  };
  canvas.onpointermove = (e) => {
    if (!drag) return;
    toYaw = yaw = T.MathUtils.clamp(drag.yaw - ((e.clientX - drag.x) / w) * 2, -0.96, 0.96);
    toPitch = pitch = T.MathUtils.clamp(drag.pitch + (e.clientY - drag.y) / h, 0.34, 1.09);
    wake();
  };
  canvas.onpointercancel = () => {
    drag = null;
  };
  canvas.onpointerup = (e) => {
    if (drag && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 5) {
      const r = canvas.getBoundingClientRect();
      rays.setFromCamera(
        new T.Vector2(((e.clientX - r.left) / w) * 2 - 1, 1 - ((e.clientY - r.top) / h) * 2),
        camera,
      );
      const roots = people.map((a) => animals[a.place]!.root);
      const hit = rays.intersectObjects(roots, true).find(({ object }) => {
        for (let p: T.Object3D | null = object; p; p = p.parent) if (!p.visible) return false;
        return true;
      });
      if (hit) {
        let obj = hit.object;
        while (obj.parent && obj.parent !== scene) obj = obj.parent;
        const row = people.find((a) => animals[a.place]!.root === obj);
        if (row) select(row.actor.id);
      }
    }
    drag = null;
  };
  const resize = new ResizeObserver(() => {
    w = canvas.clientWidth;
    h = canvas.clientHeight;
    if (!w || !h) return;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2, 1800 / Math.max(w, h)));
    renderer.setSize(w, h, false);
    wake();
  });
  resize.observe(canvas);
  const visibility = new IntersectionObserver(([entry]) => {
    visible = Boolean(entry?.isIntersecting);
    wake();
  });
  visibility.observe(canvas);

  document.addEventListener('visibilitychange', wake);
  return {
    update,
    zoom(factor: number) {
      toZoom = T.MathUtils.clamp(toZoom * factor, 0.9, 3.25);
      wake();
    },
    reset() {
      frameActor(null);
    },
    close() {
      disposed = true;
      resize.disconnect();
      visibility.disconnect();
      cancelAnimationFrame(frame);
      if (pending) gl.deleteSync(pending);
      document.removeEventListener('visibilitychange', wake);
      canvas.onpointerdown = canvas.onpointermove = canvas.onpointerup = canvas.onpointercancel = null;
      dispose(scene);
      sky.dispose();
      sun.shadow.dispose();
      renderer.dispose();
    },
  };
}
