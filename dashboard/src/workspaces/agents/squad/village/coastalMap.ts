import * as T from 'three';
import type { OperatorVisit, VillageViewpoint } from '../model.ts';
import { coastalResidents, stationAt, type Gate } from './coastalResidents.ts';
import { failedCI, type Destination } from './work.ts';
import { neighborhoods, type Resident } from './residents.ts';
import type { Moment } from './playback.ts';
import type { Tag, WorldView } from './world.ts';
import { v, walkableLayer } from './models.ts';
import { requestLandmarkHeight, requestLandmarks } from './requestLandmarks.ts';

export const streetNear = .055;
const streetSpan = 68;
const homeSpan = 40;
const targetLift = .9;
const up = v(0, 1, 0);

type CameraPose = { position: T.Vector3; rotation: T.Quaternion; fov: number };
type Recording = { moment: Moment; selectedRecord?: number; reducedMotion: boolean };
function capture(camera: T.PerspectiveCamera): CameraPose {
  return { position: camera.position.clone(), rotation: camera.quaternion.clone(), fov: camera.fov };
}

// The lens, walker and projected controls all use the mounted roads' transforms.
// The map owns only a camera target. It never stores a second walker pose.
export function coastalMap(canvas: HTMLCanvasElement, show: (view: WorldView) => void,
  select: (id: string) => void, visitWork: (id: string) => void,
  walk: (index: number, district: boolean) => void, wake: () => void) {
  let residents: ReturnType<typeof coastalResidents> | undefined;
  let markRequests: ReturnType<typeof requestLandmarks> | undefined;
  let waiting: ReadonlyMap<string, Gate> = new Map();
  let terrain: T.Scene | undefined;
  let pages: ReturnType<typeof neighborhoods> = [];
  let people: Resident[] = [];
  let chosen: string | null = null, visiting: string | null = null;
  let places: ReadonlyMap<string, Destination> = new Map();
  let paused = false, stale = false, links = false;
  let recording: Recording | undefined;
  let originView: { target: T.Vector3; width: number; full: boolean; chosen: string | null } | undefined;
  let here: OperatorVisit | undefined;
  let affected = new Set<string>();
  let doors = new Map<string, Gate>();
  let gates = new Map<string, Gate>();
  let cast: ReadonlyMap<string, T.Vector3> = new Map(), boats: ReadonlyMap<string, T.Vector3> = new Map();
  let flowers: ReadonlyMap<string, T.Vector3> = new Map();
  const bounds = new T.Box3(), reach = new T.Box3();
  let active: boolean | undefined;
  let pending: 'selection' | 'walker' | 'fit' | { index: number; district: boolean } | undefined = 'fit';
  let lens: T.PerspectiveCamera | undefined;
  let street: CameraPose | undefined, drawn: CameraPose | undefined;
  let transition: { from: CameraPose; start: number } | undefined;
  const target = v(), walker = v();
  const frustum = new T.Frustum(), projection = new T.Matrix4();
  let width = 36, fit = 36, limit = Infinity, last = 0, previousTags = '';
  let full = false, dirty = true;
  const picks: Tag[] = [];
  let level: WorldView['level'] = 'home';
  const pointers = new Map<number, T.Vector2>();
  const origin = new T.Vector2();
  let drag = false;

  function plan(roads: Map<string, Gate & { distant?: boolean }>, homes: ReadonlyMap<string, string>) {
    gates = roads;
    bounds.makeEmpty();
    // Frame the streets at hand. A gate known from afar can still be reached by panning.
    reach.makeEmpty();
    for (const { at, distant } of roads.values()) {
      reach.expandByPoint(at);
      if (!distant) bounds.expandByPoint(at);
    }
    if (bounds.isEmpty()) bounds.copy(reach);
    doors = new Map();
    for (const [id, key] of homes) {
      const gate = gates.get(key);
      if (gate) doors.set(id, gate);
    }
    dirty = true;
  }
  function update(streets: readonly (readonly Resident[])[], id: string | null, connections: boolean,
    freeze: boolean, outdated: boolean, work: ReadonlyMap<string, Destination>, destination: string | null,
    replay?: Recording) {
    const first = !pages.length;
    pages = neighborhoods(streets);
    if (first && !id && !destination && pages.length && pages.length <= 12) {
      pending = { index: Math.max(0, pages.findIndex(page => page.requests > 0)), district: false };
    }
    // Reserve label space for waiting requests when adjacent doors overlap.
    people = streets.flat().sort((a, b) => b.requests - a.requests);
    if (replay && !recording) originView = { target: target.clone(), width, full, chosen };
    if (!replay && originView && id === originView.chosen && !outdated) {
      target.copy(originView.target);
      width = originView.width;
      full = originView.full;
      pending = undefined;
    } else if (chosen !== id || visiting !== destination || replay?.moment !== recording?.moment ||
        replay?.selectedRecord !== recording?.selectedRecord) {
      if (destination || id) pending = 'selection';
      else if (visiting) pending = 'fit';
    }
    if (!replay) originView = undefined;
    chosen = id;
    visiting = destination;
    recording = replay;
    places = work;
    paused = freeze;
    stale = outdated;
    links = connections;
    affected = new Set([...work.values()].flatMap(d => failedCI(d.item) ? d.residents.map(r => r.id) : []));
    dirty = true;
    wake();
  }
  function reset() { pending = 'fit'; wake(); }
  function visit(index: number, district = false) { pending = { index, district }; wake(); }
  function resident(id: string) { return cast.get(id) ?? doors.get(id)?.at; }
  function subject(id: string) {
    const record = recording?.moment.records[recording.selectedRecord ?? 0];
    const gate = doors.get(id);
    if (!gate || !record || record.actor !== id) return resident(id);
    const item = record.kind === 'file' ? record.file : record.tool;
    const row = people.find(person => person.actor.id === id);
    if (!item.checkoutId || row?.actor.checkout?.id !== item.checkoutId || item.kind === 'checkpoint' ||
        !row.recorded?.includes(item.kind)) return gate.at;
    return stationAt(gate, item.kind);
  }
  function onScreen(at: T.Vector3, camera: T.Camera) {
    const p = at.clone();
    p.y += 1;
    p.project(camera);
    const y = (1 - p.y) * canvas.clientHeight / 2;
    return Math.abs(p.z) < 1 && Math.abs(p.x) <= 1 && y >= 52 && y <= canvas.clientHeight - 85;
  }
  function pinPosition(rows: readonly Resident[]) {
    let first: T.Vector3 | undefined;
    for (const row of rows) {
      const at = resident(row.actor.id);
      if (at && row.requests) return at;
      first ??= at;
    }
    return first;
  }
  function workAt(id: string) {
    const place = places.get(id);
    if (!place) return;
    if (place.item.kind === 'pr') return boats.get(id);
    return flowers.get(id);
  }
  // A panel can turn narrow after the visitor chose a span. Show what fits, and
  // keep the choice for when the panel is wide again.
  const shown = () => Math.min(width, limit);
  function frameTarget(aspect: number) {
    const size = bounds.getSize(v());
    // Keep distant pages streamed. Panning or visiting a street can reach any
    // surveyed address without loading the entire registry in a single draw.
    limit = Math.max(52, 74 * aspect);
    fit = Math.min(limit, Math.max(size.x + 14, (size.z + 14) * aspect));
    if (!pending && !full) return;
    const request = pending ?? 'fit';
    pending = undefined;
    full = request === 'fit';
    if (request === 'fit') {
      bounds.getCenter(target);
      width = fit;
      if (size.x > fit) target.x = bounds.min.x + fit * .45;
      if (size.z * aspect > fit) target.z = bounds.min.z + fit / aspect * .45;
    } else if (request === 'walker') {
      target.copy(walker);
      width = Math.min(fit, Math.max(22, 27 * aspect));
    } else if (request === 'selection') {
      const at = visiting ? workAt(visiting) : chosen ? subject(chosen) : undefined;
      if (!at) return;
      target.copy(at);
      width = Math.max(10, 12 * aspect);
      // Leave room for the sheet and the activity label below the subject.
      const narrow = canvas.clientWidth < 700;
      target.z += width / aspect * (narrow ? .22 : .08);
      if (!narrow) target.x -= 175 * width / canvas.clientWidth;
    } else {
      const page = pages[request.index];
      if (!page) return;
      const rows = request.district ? pages.filter(p => p.area === page.area).flatMap(p => p.rows) : page.rows;
      const occupied = new T.Box3();
      for (const row of rows) {
        const at = resident(row.actor.id);
        if (at) occupied.expandByPoint(at);
      }
      if (occupied.isEmpty()) return;
      occupied.getCenter(target);
      const size = occupied.getSize(v());
      const span = request.district ? streetSpan : homeSpan;
      width = Math.max(10 + size.x, (size.z + 9) * aspect);
      if (width > span) {
        const at = pinPosition(rows);
        if (at) target.copy(at);
      }
      width = Math.min(width, span, fit);
    }
    target.y += targetLift;
  }
  function position(camera: T.PerspectiveCamera, at: T.Vector3, overview: boolean) {
    lens = camera;
    walker.copy(at);
    street = capture(camera);
    if (active === overview) return;
    pointers.clear();
    if (active !== undefined) {
      // The map can be opened before the street has drawn its first frame.
      if (drawn) transition = { from: drawn, start: performance.now() };
      if (overview) pending = 'walker';
    }
    active = overview;
    previousTags = '';
  }
  function project(camera: T.Camera, path: string, detailed: number) {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    const compact = w <= 760;
    const tags: Tag[] = [];
    picks.length = 0;
    type LabelBounds = { x: number; y: number; half: number; top: number; bottom: number };
    const rects: LabelBounds[] = [];
    const requestPins = new Map<string, LabelBounds>();
    // Matches the phone styles in Village.css. Two pins fit side by side at 390 px.
    const foldedHalf = w < 500 ? 85 : 100;
    let crowded = false;
    /** Every place a folded pin can stand, nearest first. No two of them overlap. */
    function berths(x: number, y: number, half: number, lower: number, upper: number) {
      const left = half + 3, room = w - 2 * left;
      const columns = Math.floor(room / (2 * half + 6)) + 1, rows = Math.floor((upper - lower) / 58) + 1;
      return Array.from({ length: Math.max(0, columns * rows) }, (_, i): [number, number] => [
        Math.round(columns === 1 ? w / 2 : left + (i % columns) * room / (columns - 1)),
        lower + Math.floor(i / columns) * 58,
      ]).sort((a, b) => Math.hypot(a[0] - x, a[1] - y) - Math.hypot(b[0] - x, b[1] - y));
    }
    function tag(key: string, at: T.Vector3, half: number, height = 1, offsets = [0], folded = false) {
      const p = at.clone();
      p.y += height;
      p.project(camera);
      if (Math.abs(p.z) >= 1) return;
      let x = Math.round((1 + p.x) * w / 2);
      const y = Math.round((1 - p.y) * h / 2);
      const request = key.startsWith('request:');
      const attention = request || folded || waiting.has(key);
      if (!key.startsWith('gate:') && !request) picks.push({ key, x, y });
      // The wider folded pin slides in from an edge instead of losing its request.
      if (folded && x >= 0 && x <= w) x = T.MathUtils.clamp(x, half + 3, w - half - 3);
      if (x < half + 3 || x > w - half - 3) return;
      // On a compact panel the title sits below the host header and the
      // dock can wrap. Keep the request and its resident label clear of both.
      const above = request ? 22 : attention ? 6 : 0;
      const below = request ? 22 : attention ? 48 : 0;
      const lower = attention ? (compact ? 184 : 100) + above : 52;
      const upper = h - (attention ? compact ? 110 : 63 : 85) - below;
      if (attention && (y < 52 || y > h - 85)) return;
      const anchor = attention ? T.MathUtils.clamp(y, lower, upper) : y;
      const gap = 4;
      const marker = requestPins.get(key);
      const positions = folded && crowded ? berths(x, anchor, half, lower, upper)
        : (marker && Math.abs(x - marker.x) < marker.half + half + 5
          ? [anchor, marker.bottom + gap + above, marker.top - gap - below]
          : offsets.map(offset => anchor + offset)).map((pin): [number, number] => [x, pin]);
      for (const [left, pin] of positions) {
        const top = pin - above, bottom = pin + below;
        if (pin < lower || pin > upper ||
          rects.some(r => Math.abs(left - r.x) < r.half + half + 5 &&
            ((r !== marker && Math.abs(pin - r.y) < 44) || top < r.bottom + gap && r.top < bottom + gap))) continue;
        tags.push({ key, x: left, y: pin });
        const bounds = { x: left, y: pin, half, top, bottom };
        rects.push(bounds);
        return bounds;
      }
      if (folded) crowded = true;
    }
    function tagStreets() {
      const requests = (page: typeof pages[number]) => level === 'district' ? page.area.requests : page.requests;
      for (const page of [...pages].sort((a, b) => requests(b) - requests(a))) {
        if (level === 'district' && page.area.first !== page.index) continue;
        const { rows } = level === 'district' ? page.area : page;
        const waiting = stale || recording ? [] : rows.filter(row => row.requestIds?.length);
        const at = waiting.map(row => resident(row.actor.id)).find(door => door && onScreen(door, camera))
          ?? pinPosition(rows);
        if (!at) continue;
        if (waiting.length) tag('street:' + page.index, at, foldedHalf, 1, [0, 56, -76, 130], true);
        else tag('street:' + page.index, at, 47);
      }
    }
    const focused = gates.get(path);
    function tagRequests() {
      if (focused && !visiting && !recording && focused.at.distanceTo(walker) < 1)
        tag('gate:' + path, focused.at, 62, .1);
      for (const [id, gate] of waiting) {
        const marker = tag('request:' + id, gate.at, 22, requestLandmarkHeight, [0, -52, 80]);
        if (marker) requestPins.set(id, marker);
      }
    }
    tagRequests();
    if (visiting) {
      const at = workAt(visiting);
      if (at) tag('work:' + visiting, at, 39);
    } else {
      if (level === 'home' || chosen) {
        for (const row of people) {
          const id = row.actor.id;
          const at = resident(id);
          if (at && (!chosen || chosen === id)) tag(id, at, Math.min(w * .109, 72), 1.6, [0, -44, 44]);
        }
      } else {
        tagStreets();
        if (crowded) {
          // A folded pin opens every request of its street, so it takes the
          // room of single markers when both do not fit.
          for (const list of [tags, rects, picks]) list.length = 0;
          requestPins.clear();
          tagStreets();
          tagRequests();
        }
      }
      if (!chosen && !recording) {
        for (const [id, at] of boats) tag('work:' + id, at, 39);
        for (const [id, at] of flowers) tag('work:' + id, at, 39, .15);
      }
    }
    if (!recording) {
      if (focused && focused.at.distanceTo(walker) >= 1) tag('gate:' + path, focused.at, 62, .1);
      for (const [key, gate] of gates) {
        if (key !== path) tag('gate:' + key, gate.at, 62, .1);
      }
    }
    const view = { tags, level, detailed, residents: people.length };
    const stamp = JSON.stringify(view);
    if (stamp !== previousTags) {
      previousTags = stamp;
      show(view);
    }
  }
  function overview(camera: T.PerspectiveCamera, width: number) {
    // Show the faces of the hills and houses when surveying a street.
    // Keep the steep angle for picking a single door and for wide maps.
    const span = width / camera.aspect;
    const street = T.MathUtils.smoothstep(span, 12, 24) * (1 - T.MathUtils.smoothstep(span, 30, 56));
    const pitch = 1.12 - .28 * street;
    const distance = span / (2 * Math.tan(Math.PI / 9));
    camera.position.set(target.x, target.y + Math.sin(pitch) * distance, target.z + Math.cos(pitch) * distance);
    camera.lookAt(target);
    camera.fov = 40;
    return Math.hypot(width, span) * (.64 + .24 * street);
  }
  function frame(camera: T.PerspectiveCamera, path: string, now: number, reduced: boolean,
    actors: ReadonlyMap<string, T.Vector3>, vessels: ReadonlyMap<string, T.Vector3>) {
    if (!street) return;
    const dt = T.MathUtils.clamp((now - last) / 1000, 0, .1);
    last = now;
    cast = recording ? new Map() : actors;
    boats = vessels;
    if (dirty) {
      const positions = new Map<string, T.Vector3>();
      for (const row of people) {
        const at = resident(row.actor.id);
        if (at) positions.set(row.actor.id, at);
      }
      if (residents) flowers = residents.plant(places, doors, gates.get('cottage'), visiting);
      if (markRequests) waiting = markRequests(stale || recording ? [] : people, doors);
      residents?.update(people, positions, chosen, links, paused || stale,
        recording?.moment, recording?.reducedMotion || paused);
      dirty = false;
    }
    const aspect = camera.aspect;
    let radius = 0;
    if (active) {
      frameTarget(aspect);
      radius = overview(camera, shown());
    } else {
      camera.position.copy(street.position);
      camera.quaternion.copy(street.rotation);
      camera.fov = street.fov;
    }
    if (transition) {
      const u = reduced || paused ? 1 : T.MathUtils.smootherstep(now - transition.start, 0, 560);
      if (u === 1) transition = undefined;
      else {
        const { from } = transition;
        camera.position.lerp(from.position, 1 - u);
        camera.position.y += 3 * Math.sin(u * Math.PI);
        camera.quaternion.slerp(from.rotation, 1 - u);
        camera.fov = T.MathUtils.lerp(from.fov, camera.fov, u);
        wake();
      }
    }
    // A tall panel pulls the lens far enough back that a street-sized near
    // plane can put the beach and the water in the same depth-buffer bin.
    // Keep the first percent of the view distance clear on a settled map.
    camera.near = active && !transition ? Math.max(streetNear, camera.position.distanceTo(target) / 100) : streetNear;
    camera.far = active || transition ? Math.max(145, camera.position.y + 2 * radius + 40) : 145;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    drawn = capture(camera);
    const span = shown();
    level = span > streetSpan && pages.length > 12 ? 'district' : span > homeSpan && people.length > 12 ? 'street' : 'home';
    const center = active ? target : walker;
    const nearby = people.flatMap(row => {
      const gate = doors.get(row.actor.id);
      if (!gate) return [];
      const distance = gate.at.distanceTo(center);
      return distance < Math.max(19, radius) ? [{ row, distance }] : [];
    }).sort((a, b) => a.distance - b.distance).slice(0, 16).map(({ row }) => row);
    // The next move of the camera draws a frame, which asks again.
    frustum.setFromProjectionMatrix(projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    if (residents?.draw(nearby, doors, cast, chosen, affected, dt, paused || stale, frustum)) wake();
    if (active) {
      project(camera, path, nearby.length);
      canvas.dataset.span = span.toFixed(2);
      canvas.dataset.level = level;
      canvas.dataset.detail = String(nearby.length);
    }
    return active ? { center: target, radius } : undefined;
  }

  function cursorAt(x: number, y: number) {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    return new T.Vector2((x - rect.left) * 2 / rect.width - 1, 1 - (y - rect.top) * 2 / rect.height);
  }
  function pointerRay(cursor?: T.Vector2) {
    if (!cursor || !lens) return;
    const ray = new T.Raycaster();
    ray.setFromCamera(cursor, lens);
    return ray;
  }
  function planeAt(ray: T.Raycaster, y: number) {
    return ray.ray.intersectPlane(new T.Plane(up, -y), v());
  }
  function terrainAt(ray: T.Raycaster) {
    if (!terrain) return;
    ray.layers.set(walkableLayer);
    const world = new T.Matrix4(), instance = new T.Matrix4(), normal = new T.Matrix3();
    for (const { face, object, point, instanceId } of ray.intersectObject(terrain)) {
      if (!face) continue;
      world.copy(object.matrixWorld);
      if (instanceId !== undefined && object instanceof T.InstancedMesh) {
        object.getMatrixAt(instanceId, instance);
        world.multiply(instance);
      }
      // A terrace's retaining face and a stair's riser do not carry a walker.
      if (face.normal.clone().applyNormalMatrix(normal.getNormalMatrix(world)).y < Math.SQRT1_2) continue;
      let part: T.Object3D | null = object;
      while (part?.visible) part = part.parent;
      if (!part) return point;
    }
  }
  function lensAt(from: T.PerspectiveCamera, span: number) {
    const camera = new T.PerspectiveCamera().copy(from, false);
    overview(camera, span);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    return camera;
  }
  // A step or a terrace keeps the grade of the map. A hill or a valley carries
  // the target along, or a close lens would end up in the ground or far above it.
  // The target slides along the ray, so whatever is under the cursor stays there.
  function settle(span: number, cursor = new T.Vector2()) {
    const ground = terrainAt(new T.Raycaster(v(target.x, target.y + 200, target.z), v(0, -1, 0)));
    if (!ground || !lens) return;
    const camera = lensAt(lens, span), ray = new T.Raycaster();
    ray.setFromCamera(cursor, camera);
    const slack = (camera.position.y - target.y) / 4;
    const y = T.MathUtils.clamp(target.y, ground.y + targetLift - slack, ground.y + targetLift + slack);
    if (y !== target.y) target.addScaledVector(ray.ray.direction, (y - target.y) / ray.ray.direction.y);
  }
  function zoom(factor: number, cursor?: T.Vector2) {
    if (!active) return;
    const current = shown();
    const next = T.MathUtils.clamp(current / factor, 6, fit);
    if (next >= fit && !cursor) return reset();
    if (next === current) return;
    const ray = pointerRay(cursor);
    if (ray && cursor && lens) {
      const anchor = terrainAt(ray) ?? planeAt(ray, target.y);
      if (anchor) {
        // The pitch changes with the span. Translate the next lens until its
        // ray crosses the anchor's height at the same world point.
        ray.setFromCamera(cursor, lensAt(lens, next));
        const hit = planeAt(ray, anchor.y);
        if (hit) {
          target.x += anchor.x - hit.x;
          target.z += anchor.z - hit.z;
          transition = undefined;
        }
      }
    }
    settle(next, cursor);
    full = false;
    pending = undefined;
    width = next;
    wake();
  }
  canvas.onpointerdown = e => {
    if (!active || e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, new T.Vector2(e.clientX, e.clientY));
    origin.set(e.clientX, e.clientY);
    drag = pointers.size > 1;
  };
  canvas.onpointermove = e => {
    const prev = pointers.get(e.pointerId);
    if (!prev) return;
    const point = new T.Vector2(e.clientX, e.clientY);
    if (origin.distanceTo(point) > 4) drag = true;
    const other = [...pointers.values()].find(p => p !== prev);
    if (other) zoom(point.distanceTo(other) / Math.max(1, prev.distanceTo(other)));
    else if (drag) {
      const from = pointerRay(cursorAt(prev.x, prev.y)), to = pointerRay(cursorAt(point.x, point.y));
      const a = from && planeAt(from, target.y), b = to && planeAt(to, target.y);
      if (a && b) {
        full = false;
        pending = undefined;
        target.x = T.MathUtils.clamp(target.x + a.x - b.x, reach.min.x - 4, reach.max.x + 4);
        target.z = T.MathUtils.clamp(target.z + a.z - b.z, reach.min.z - 4, reach.max.z + 4);
        settle(shown(), cursorAt(point.x, point.y));
        wake();
      }
    }
    prev.copy(point);
  };
  canvas.onpointerup = e => {
    if (!pointers.delete(e.pointerId) || drag || Math.hypot(e.clientX - origin.x, e.clientY - origin.y) > 4) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left, y = e.clientY - rect.top;
    const distance = (p: Tag) => Math.hypot(x - p.x, y - p.y);
    const pin = picks.filter(p => distance(p) < 24).sort((a, b) => distance(a) - distance(b))[0];
    if (pin?.key.startsWith('street:')) walk(Number(pin.key.slice(7)), level === 'district');
    else if (pin?.key.startsWith('work:')) visitWork(pin.key.slice(5));
    else if (pin) select(pin.key);
    else {
      const ray = pointerRay(cursorAt(e.clientX, e.clientY));
      if (!ray) return;
      const ground = terrainAt(ray);
      const at = ground ? ground.addScaledVector(up, targetLift) : planeAt(ray, target.y);
      if (!at) return;
      full = false;
      pending = undefined;
      target.copy(at);
      width = Math.min(width, 15);
      wake();
    }
  };
  canvas.onpointercancel = canvas.onlostpointercapture = e => { pointers.delete(e.pointerId); };
  function wheel(e: WheelEvent) {
    if (!active) return;
    e.preventDefault();
    const cursor = cursorAt(e.clientX, e.clientY);
    if (cursor) zoom(Math.exp(-T.MathUtils.clamp(e.deltaY, -120, 120) * .003), cursor);
  }
  canvas.addEventListener('wheel', wheel, { passive: false });
  return {
    update, reset, visit, zoom, plan, position, frame,
    attach(root: T.Group, ground?: T.Scene) {
      residents = coastalResidents(root);
      markRequests = requestLandmarks(root);
      terrain = ground;
      dirty = true;
    },
    presence(visit?: OperatorVisit) {
      here = visit;
      wake();
    },
    standing: (id: string) => recording ? undefined : residents?.standing(id),
    get operator() { return here; },
    get view() { return transition ? 'moving' : active ? 'map' : 'walk'; },
    get frozen() { return paused || stale; },
    get replay() { return !!recording; },
    viewpoint() { return { x: target.x, y: target.y, z: target.z, width }; },
    restore(view: VillageViewpoint) {
      full = false;
      pending = undefined;
      target.set(view.x, view.y, view.z);
      width = view.width;
      wake();
    },
    close() {
      canvas.removeEventListener('wheel', wheel);
      canvas.onpointerdown = canvas.onpointermove = canvas.onpointerup = canvas.onpointercancel = canvas.onlostpointercapture = null;
    },
  };
}
