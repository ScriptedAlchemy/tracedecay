import { type DOMAttributes, type ReactNode, type RefObject, useId, useLayoutEffect, useRef, useState } from 'react';
import type { FileGate, ProjectWork, TravelPlace } from '../model.ts';
import type { WalkPose as FootPosition } from './walking.ts';
import type { WorldMap } from './worldmap.ts';
import { working, type Resident } from './residents.ts';
import { warningLabel, type Review } from './CandidateReview.tsx';
import type { OperatorAction } from './operator.ts';
import { operatorLabels } from './operatorVisit.ts';
import type { Plot } from './useSurvey.ts';
import type { Vessel } from './harbor.ts';
import type { Look } from './springRoutes.ts';
import { streetDoors, walkCourse, type Journey, type Street } from './threadTravel.ts';
import type { useRegionWalk } from './RegionWalk.tsx';
import { openable } from './coastalDistrict.ts';
import { quayPlace } from './neighborhood.ts';
import { placeAt } from './worldPlan.ts';
import { routeFailures, type useThreadTravel } from './useThreadTravel.ts';
import type { ResidentPost } from './residentTravel.ts';
import type { SearchSign } from './searchSigns.ts';
import type { Attendance } from './useSymbolBench.ts';
import { doorGuests, walkPeople, type WalkCharacter } from './walkPeople.ts';
import { advance, restorePose, runPace, square, walkZone, type RoadBounds, type WalkPose } from './walkRoad.ts';
import { chosenAgent, walkToGroups } from './walkTo.ts';

export type WalkBookmark = {
  pose?: WalkPose;
  route?: RoadBounds;
  look?: Look;
  manual?: boolean;
  free?: FootPosition;
};

type GuidedProps = {
  plots: readonly Plot[];
  overview?: boolean;
  unavailable?: boolean;
  /** The coast is still being built. Movement and doors wait for it, and nothing pressed meanwhile is kept. */
  opening?: boolean;
  graphics: {
    step(pose: WalkPose, phase: number, look: Look | undefined, overview: boolean, free?: FootPosition): number | undefined;
    explore?(pose: WalkPose, from?: FootPosition, forward?: number, turn?: number, seconds?: number):
      { point: FootPosition; door?: WalkPose } | undefined;
    cast(people: readonly WalkCharacter[], boats: readonly Vessel[]): void;
    release(): void;
    /** Place the names again around the cards now on screen. */
    relabel?(): void;
  };
  start: () => Street[];
  bookmark: WalkBookmark;
  /** Movement keys now down. The walk around this one reads them when its project changes. */
  held?: RefObject<Map<string, Set<string | number>>>;
  /** Keys that were down when the last surface closed. */
  carried?: readonly string[] | undefined;
  exit: () => void;
  visit: (plot: Plot) => void;
  operator?: OperatorAction | undefined;
  traveller?: Resident | undefined;
  boats: readonly Vessel[];
  residents: (plot: Plot) => readonly Resident[];
  visitResident: (id: string) => void;
  inspectable: boolean;
  hasRooms?: boolean | undefined;
  review: Review;
  village: {
    posts?: readonly ResidentPost[];
    /** Doors that a latest search matched. */
    matched?: readonly SearchSign[];
    /** The declarations that the threads at this door last edited. */
    benches?: readonly Attendance[] | undefined;
    /** Those proven for the building that is open. */
    attending?: readonly Attendance[] | undefined;
    /** The door the walker stands at, or nothing on the way. */
    stand?: (key: string | undefined) => void;
    workspace: boolean;
    projects: boolean;
    /** The one control for what waits on a person. It stays in view at every width. */
    requests?: ReactNode;
    /** Opens the list of agents. It lives in the menu. */
    agents?: ReactNode;
    journey?: Journey | undefined;
    rememberGate?: ((gate: Pick<FileGate, 'path' | 'pose' | 'route' | 'look'>) => void) | undefined;
    region?: ReturnType<typeof useRegionWalk>;
    enterRegion?: (key: string) => { project: TravelPlace; directory: string } | undefined;
    follow?: ReturnType<typeof useThreadTravel>;
    /** The name of the repository that can be entered at a site. */
    inner?: (site: Plot) => string | undefined;
    graph: WorldMap;
    /** The walker stopped at this door. */
    settle?: (key: string) => void;
    symbols: (path?: string, road?: string, atGate?: boolean) => ReactNode;
    guide: (from: string, to: string) => { path: string; fork: number } | undefined;
    gate: (key: string, resident: Resident | undefined, guide: (path: string) => void) => ReactNode;
    arrive: (id: string) => void;
    harbor: ReactNode;
    navigation?: ReactNode;
    /** A followed link that is no longer verified, and the way back to where it was followed. */
    landing?: ReactNode;
    directoryStatus?: ReactNode;
    directoryRead?: { reader: NonNullable<ProjectWork['readMap']>; address: string; verified: boolean } | undefined;
    search?: ReactNode;
    /** Files like the one that was asked for and is not there. */
    nearest?: ReactNode;
    shop: readonly Resident[];
  };
};

const arrows = [
  ['ArrowLeft', '←', 'Previous road or step left'],
  ['ArrowUp', '↑', 'Walk forward'],
  ['ArrowDown', '↓', 'Walk back'],
  ['ArrowRight', '→', 'Next road or step right'],
] as const;

const editing = 'input, textarea, select, [contenteditable]';
const menuKey = 'tracedecay.walk.menu';
function menuKept() {
  try {
    return window.localStorage.getItem(menuKey) === 'open';
  } catch {
    return false;
  }
}
/** A finger that moves farther than this is dragging, not tapping. */
const tapSlop = 10;

export function GuidedWalk({
  start, village, plots, graphics, bookmark, exit, visit, inspectable, hasRooms, review, overview = false,
  traveller, operator, boats, residents, visitResident, unavailable = false, opening = false, held, carried,
}: GuidedProps) {
  const root = useRef<HTMLDivElement>(null);
  // What is not needed at every step waits in one menu. A narrow panel shows it only on request, and remembers
  // the answer: whoever wants everything in reach opens it once.
  const [more, setOpen] = useState(menuKept);
  function setMore(open: boolean) {
    setOpen(open);
    try {
      if (open) window.localStorage.setItem(menuKey, 'open');
      else window.localStorage.removeItem(menuKey);
    } catch {
      // Without storage the choice lasts as long as the walk.
    }
  }
  const [placeFilter, setPlaceFilter] = useState('');
  const menuId = useId();
  const wasOverview = useRef(overview);
  const toggleWalk = useRef<() => void>(() => {});
  const [blocked, setBlocked] = useState(false);
  const move = useRef<(key: string, down: boolean, source?: string | number) => void>(() => {});
  const switchView = useRef<(view: Look['view']) => void>(() => {});
  const chooseRoad = useRef<(path: string) => void>(() => {});
  const jump = useRef<(gate: boolean, path?: string) => void>(() => {});
  const [guide, setGuide] = useState<{ from: string; to: string; generation: string | null }>();
  const destination = guide && !village.region?.course && guide.generation === village.graph.generation &&
    village.graph.routes.some(r => (r.from === guide.from && r.to === guide.to) || (r.to === guide.from && r.from === guide.to))
    ? village.guide(guide.from, guide.to) : undefined;
  const turnAt = useRef<typeof destination>(undefined);
  useLayoutEffect(() => {
    turnAt.current = destination;
    if (guide && !destination) setGuide(undefined);
  }, [guide, destination]);
  const { follow, journey } = village;
  const { reader: directoryReader, address: directoryAddress, verified: directoryVerified } = village.directoryRead ?? {};
  const interruptedWalk = useRef<{
    bookmark: WalkBookmark;
    reader: typeof directoryReader;
    address: string;
    stance: { pose: WalkPose; route: RoadBounds | undefined; look: Look | undefined };
  }>(undefined);
  const warning = review.plots.size ? plots.find(plot => plot.entry && review.plots.has(plot.entry.path)) : undefined;
  const region = village.region;
  const driver = region?.course ? region : follow;
  const course = driver?.course;
  const waiting = region?.waiting;
  const rememberGate = useRef(village.rememberGate);
  useLayoutEffect(() => { rememberGate.current = village.rememberGate; });
  const tracking = useRef(driver);
  const passage = useRef(village.enterRegion);
  useLayoutEffect(() => { passage.current = village.enterRegion; });
  const walking = useRef(region);
  useLayoutEffect(() => { tracking.current = driver; walking.current = region; });
  const motion = useRef<{ course: NonNullable<typeof course>; sample: NonNullable<ReturnType<typeof walkCourse>>;
    elapsed: number } | undefined>(undefined);
  const interrupt = useRef<() => void>(() => {});
  // Interrupting a course replaces the frame effect while the pointer is still captured.
  // A press on a name is only a drag once it moves. Until then `name` is set and the press can still open the agent.
  const drag = useRef<{ id: number; x: number; y: number; name?: boolean } | undefined>(undefined);
  const draggedName = useRef(false);
  const ownKeys = useRef(new Map<string, Set<string | number>>());
  const keys = held ?? ownKeys;
  // Only the keyboard's own repeat proves that a key is still down after the page around it was replaced.
  const resumable = useRef(new Set(carried));
  // Streets that load ahead restart the frame effect. The held stride goes on.
  const stride = useRef(0);
  // Counts the releases that let a waiting journey begin.
  const [released, letGo] = useState(0);
  const visible = useRef(true);
  const blurred = useRef(false);
  const buttonTap = useRef<{ id: number; x: number; y: number; button: HTMLButtonElement }>(undefined);
  const releasedTaps = useRef(new Set<number>());
  const lastRelease = useRef<{ id: number; x: number; y: number }>(undefined);

  const suspendWalk = useRef<() => void>(() => {});
  const syncTravel = useRef<(() => void) | undefined>(undefined);
  const compass = useRef<HTMLDivElement>(null);

  const [paused, pause] = useState(false);
  const [view, update] = useState({ path: '', zone: '', camera: bookmark.look?.view, express: false });
  const [{ count: routeCount, doors }, setRoutes] = useState(() => ({ count: 0, doors: streetDoors([]) }));
  const roaming = view.zone === 'Free walk';
  const selected = !roaming ? plots.find(p => p.key === view.path) : undefined;
  const departureGate = !course && !view.camera && view.zone === 'Gate' && view.path === 'departure';
  const atDoor = !overview && region && !course && !view.camera && view.zone === 'Gate' && selected;
  const neighbors = atDoor ? doors.get(view.path) : undefined;
  const destinations = atDoor ? plots.filter(p => p.key !== view.path &&
    (village.projects || (neighbors && doors.has(p.key)))) : [];
  function walkToDoor(path: string) {
    if (opening) return;
    interrupt.current();
    turnAt.current = undefined;
    setGuide(undefined);
    root.current?.focus({ preventScroll: true });
    walking.current?.go(path);
  }
  const changed = selected?.entry?.changed;
  function sign(plot: Plot) {
    const rows = plot.entry && review.plots.get(plot.entry.path);
    return rows ? `⚠ ${plot.label} · ${warningLabel(rows)}` : plot.label;
  }
  const linked = selected ? residents(selected).filter(row => row.actor.threadId) : [];
  const characters = walkPeople(traveller, village.shop, selected?.key === 'workshop' ? [] : linked, operator,
    village.posts, village.attending?.map(bench => bench.actorId));
  const guest = characters.find(person => person.role === 'gate');
  const present = linked.find(r => r.actor.id === guest?.actorId) ?? linked.find((r) => r.requests) ?? linked.find(working) ?? linked[0];
  const arrival = !overview && !follow && !view.camera && view.zone === 'Gate' ? present?.actor.id : undefined;
  const arrive = useRef(village.arrive);
  useLayoutEffect(() => { arrive.current = village.arrive; });
  useLayoutEffect(() => {
    if (arrival) arrive.current(arrival);
  }, [arrival]);
  const settled = !overview && !course && view.zone === 'Gate' ? view.path : undefined;
  const settle = useRef(village.settle);
  useLayoutEffect(() => { settle.current = village.settle; });
  useLayoutEffect(() => { if (settled) settle.current?.(settled); }, [settled]);
  const stand = useRef(village.stand);
  useLayoutEffect(() => { stand.current = village.stand; });
  useLayoutEffect(() => { stand.current?.(settled); }, [settled]);
  const matchedHere = settled === undefined ? undefined : village.matched?.find(sign => sign.key === settled);
  const nameOf = (id: string) => characters.find(person => person.actorId === id)?.name ??
    village.posts?.find(({ row }) => row.actor.id === id)?.row.actor.name;
  // Agents whose place is known can be walked to from anywhere. Doors are offered as before, from a gate.
  const walkTo = overview ? [] : walkToGroups(
    (village.posts ?? []).map(({ row }) => ({ row, name: nameOf(row.actor.id) ?? row.actor.name })), destinations, sign, placeFilter);
  const walkToCount = (village.posts?.length ?? 0) + destinations.length;
  const inner = selected && village.inner?.(selected);
  const canVisit = !course && !view.camera && view.zone === 'Gate' && selected?.entry &&
    (selected.gateway ? inner !== undefined || openable(selected) : (inspectable && selected.entry.path.trim() === selected.entry.path));
  useLayoutEffect(() => {
    const returning = wasOverview.current;
    wasOverview.current = overview;
    if (overview) return;
    const target = root.current!;
    const doc = target.ownerDocument;
    if ((returning || !journey?.switched) && doc.activeElement === doc.body)
      target.focus({ preventScroll: true });
  }, [journey?.switched, overview]);
  useLayoutEffect(() => {
    const target = root.current!;
    const doc = target.ownerDocument;
    const win = doc.defaultView!;
    const pressed = keys.current;
    function releaseKey(key: string, source: string | number) {
      const sources = pressed.get(key);
      if (!sources?.delete(source) || sources.size) return false;
      return pressed.delete(key);
    }
    suspendWalk.current = () => {
      keys.current.clear();
      pause(true);
    };
    const roads = start();
    const interrupted = interruptedWalk.current;
    if (interrupted && (interrupted.bookmark !== bookmark || interrupted.reader !== directoryReader ||
      interrupted.address !== directoryAddress || course)) interruptedWalk.current = undefined;
    if (directoryVerified && interruptedWalk.current) {
      const { stance } = interruptedWalk.current;
      if (roads.some(road => road.path === stance.pose.path)) Object.assign(bookmark, stance);
      interruptedWalk.current = undefined;
    }
    const bookmarkedRoad = roads.find(road => road.path === bookmark.pose?.path);
    // A retry may prove the missing door again. Leave its stance available while
    // the walker uses the remaining streets.
    if (directoryAddress && !directoryVerified && !interruptedWalk.current && !course &&
      !bookmarkedRoad && bookmark.pose && !bookmark.free) {
      const { pose, route, look } = bookmark;
      interruptedWalk.current = { bookmark, reader: directoryReader, address: directoryAddress, stance: { pose, route, look } };
    }
    setBlocked(false);
    const choices = roads.filter(r => r.path !== 'departure');
    const laneDoors = streetDoors(choices);
    setRoutes({ count: choices.length, doors: laneDoors });
    if (!roads.length) {
      pressed.clear();
      delete bookmark.free;
      delete bookmark.pose;
      delete bookmark.route;
      delete bookmark.look;
      toggleWalk.current = () => {};
      move.current = () => {};
      switchView.current = () => {};
      update({ path: '', zone: 'Nowhere to walk yet', camera: undefined, express: false });
      return;
    }
    let road = bookmarkedRoad ?? roads[0]!;
    function remember({ path, near, far, length }: Street) {
      bookmark.route = { path, near, far, length };
    }
    const previous = bookmark.route;
    remember(road);
    const sameRoute = previous?.path === road.path;
    if (!sameRoute || !target.contains(doc.activeElement) || doc.hidden) pressed.clear();
    // A journey that begins while a key is down waits for its release. Only a new press interrupts it.
    const yields = !!course && !waiting && driver !== region && pressed.size > 0;
    const led = yields ? undefined : course;
    if (!sameRoute || previous?.length !== road.length || led || unavailable) {
      if (bookmark.free) pressed.clear();
      delete bookmark.free;
    }
    if (!sameRoute && bookmark.pose) delete bookmark.look;
    let pose: WalkPose = sameRoute && bookmark.pose ? restorePose(bookmark.pose, previous, road)
      : !previous && bookmark.pose?.path === road.path ? bookmark.pose
      : { path: road.path, distance: 0, side: 0, facing: 1 };
    let last = 0,
      frame: number | undefined,
      phase = 0,
      shown = '';
    function paint(lift = 0, express = false) {
      bookmark.pose = pose;
      if (journey && !overview && !bookmark.free) {
        target.dataset.distance = pose.distance.toFixed(4);
      }
      const angle = bookmark.free ? graphics.step(pose, phase, undefined, overview, bookmark.free)
        : graphics.step(pose, phase, lift ? { yaw: 0, pitch: 0, lift } : bookmark.look, overview);
      if (compass.current && typeof angle === 'number') {
        const bearing = Math.atan2(Math.sin(angle), Math.cos(angle));
        compass.current.style.transform = 'translateX(' + (-bearing * 200 / Math.PI) + '%)';
      }
      // The quay needs no streets. Read them once the player sets out.
      if (!overview && !unavailable) {
        const at = bookmark.free ?? (pose.distance ? road.ground?.(pose.distance) : undefined);
        const place = at ? placeAt(at.x, at.z) : pose.distance ? quayPlace : undefined;
        walking.current?.approach(place && place.index < 0 ? quayPlace : place, pose.path);
      }
      const zone = bookmark.free ? 'Free walk' : walkZone(road, pose.distance);
      const entry = road.site?.entry;
      if (!overview && !motion.current && zone === 'Gate' && entry && !entry.folder && bookmark.route)
        rememberGate.current?.({ path: entry.path, pose, route: bookmark.route, ...(bookmark.look && { look: bookmark.look }) });
      const camera = bookmark.look?.view;
      const key = (express ? 'express' : camera ?? 'street') + ':' + zone + ':' + pose.path;
      if (shown !== key) {
        update({ path: pose.path, zone, camera, express });
        shown = key;
      }
    }
    if (overview) {
      pressed.clear();
      drag.current = undefined;
      paint();
      return;
    }
    function grab(event: PointerEvent) {
      // Names hang over the middle of the street and follow the people in it, so a drag can start on one.
      const name = event.target !== target && !!(event.target as Element).closest('[data-character]');
      if (opening || (event.target !== target && !name) || event.button !== 0 || (drag.current && !drag.current.name)) return;
      const panel = target.querySelector<HTMLElement>('.td-symbols');
      if (panel) {
        panel.focus({ preventScroll: true });
        return;
      }
      drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, name };
      if (!name) capture(event.pointerId);
    }
    function capture(pointerId: number) {
      interrupt.current();
      target.setPointerCapture(pointerId);
    }
    function turn(event: PointerEvent) {
      const pointer = drag.current;
      if (!pointer || event.pointerId !== pointer.id) return;
      if (pointer.name) {
        if (!event.buttons) return release(event);
        if (Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) <= tapSlop) return;
        pointer.name = false;
        draggedName.current = true;
        target.focus({ preventScroll: true });
        capture(pointer.id);
      }
      if (bookmark.free) {
        const { bearing, tilt } = bookmark.free;
        bookmark.free = { ...bookmark.free, bearing: bearing - (event.clientX - pointer.x) * .004,
          tilt: Math.max(-1.2, Math.min(1.2, tilt + (event.clientY - pointer.y) * .002)) };
        pointer.x = event.clientX;
        pointer.y = event.clientY;
        paint();
        return;
      }
      const prior = bookmark.look ?? { yaw: 0, pitch: 0 };
      const yaw = prior.yaw - (event.clientX - pointer.x) * 0.004;
      const pitch = prior.pitch + (event.clientY - pointer.y) * 0.002;
      pointer.x = event.clientX;
      pointer.y = event.clientY;
      bookmark.look = {
        ...prior,
        yaw: Math.max(-0.63, Math.min(0.63, yaw)),
        pitch: Math.max(-0.25, Math.min(0.25, pitch)),
      };
      paint();
    }
    function release(event: PointerEvent) {
      // A touch belongs to the name it began on until the walk takes it over. Losing that hold does not end the drag.
      if (event.type === 'lostpointercapture' && event.target !== target && !drag.current?.name) return;
      if (event.pointerId === drag.current?.id) drag.current = undefined;
    }
    // A brief stop leaves time to read the sign or release forward at the gate.
    // Continuing on foot may survey a street, but never changes the host workspace.
    let hold: number | undefined;
    function cancelHold() {
      win.clearTimeout(hold);
      hold = undefined;
    }
    function continueThroughGate(steps = 13) {
      cancelHold();
      if (!passage.current?.(road.path)) return;
      hold = win.setTimeout(() => {
        hold = undefined;
        // A slow draw holds back the release as well as this timer. It may use up one step only.
        if (steps > 1) return continueThroughGate(steps - 1);
        if (pressed.size !== 1 || !pressed.has('ArrowUp') || doc.hidden ||
            !visible.current || !target.contains(doc.activeElement)) return;
        const door = passage.current?.(road.path);
        if (!door || !walking.current) return;
        if (yields) interrupt.current();
        stop();
        void walking.current.enter(door.project, door.directory);
      }, 50);
    }
    function cancelFrame() {
      cancelHold();
      if (frame !== undefined) win.cancelAnimationFrame(frame);
      frame = undefined;
    }
    function stop() {
      cancelFrame();
      stride.current = 0;
      pressed.clear();
      phase = 0;
      if (yields) letGo(count => count + 1);
      if (target.isConnected) paint();
    }
    function suspend() {
      drag.current = undefined;
      buttonTap.current = undefined;
      if (motion.current) return;
      stop();
      pause(true);
    }
    function tick(now: number) {
      if (frame === undefined) return;
      frame = undefined;
      step(now);
    }
    function step(now: number) {
      if (doc.hidden || !visible.current || !target.contains(doc.activeElement)) return suspend();
      if (now <= last) {
        frame = win.requestAnimationFrame(tick);
        return;
      }
      const forward = Number(pressed.has('ArrowUp')) - Number(pressed.has('ArrowDown'));
      const right = Number(pressed.has('ArrowRight')) - Number(pressed.has('ArrowLeft'));
      if (bookmark.free) {
        const next = graphics.explore?.(pose, bookmark.free, forward, right, (now - last) / 1000);
        last = now;
        if (!next) {
          setBlocked(true);
          return stop();
        }
        setBlocked(false);
        const { point, door } = next;
        const arrival = door && roads.find(candidate => candidate.path === door.path);
        if (door && arrival) {
          road = arrival;
          remember(road);
          pose = door;
          delete bookmark.free;
          delete bookmark.look;
          return stop();
        }
        if (point.x === bookmark.free.x && point.z === bookmark.free.z && point.bearing === bookmark.free.bearing) return;
        bookmark.free = point;
        paint();
        frame = win.requestAnimationFrame(tick);
        return;
      }
      // Walk a slow frame in short steps so each one observes the railings.
      // Drop older time after a stall and paint only the resulting pose.
      let next = pose;
      const elapsed = Math.min(320, now - last);
      stride.current = forward && !right && !turnAt.current ? stride.current + elapsed : 0;
      const pace = runPace(stride.current, forward > 0 ? road.length - pose.distance : pose.distance);
      for (let ms = elapsed * pace; ms > 0; ms -= 80) {
        next = advance(road, next, forward, right, ms / 1000);
      }
      last = now;
      if (forward > 0 && !right && next.distance === road.length) continueThroughGate();
      if (next === pose) return;
      phase += Math.hypot(next.distance - pose.distance, next.side - pose.side) * 135;
      const turn = turnAt.current;
      if (turn && forward < 0 && next.distance <= turn.fork) {
        const onward = roads.find(r => r.path === turn.path);
        turnAt.current = undefined;
        setGuide(undefined);
        if (onward) {
          road = onward;
          remember(road);
          delete bookmark.look;
          pose = { path: road.path, distance: turn.fork, facing: 1, side: 0 };
          stop();
          return;
        }
      }
      pose = next;
      paint();
      if (!right && (forward < 0 ? pose.distance === 0 : pose.distance === road.length)) return;
      frame = win.requestAnimationFrame(tick);
    }
    let travelFrame: number | undefined;
    function cancelTravel() {
      if (travelFrame !== undefined) win.cancelAnimationFrame(travelFrame);
      travelFrame = undefined;
    }
    interrupt.current = () => {
      setBlocked(false);
      cancelHold();
      interruptedWalk.current = undefined;
      bookmark.manual = true;
      cancelTravel();
      motion.current = undefined;
      walking.current?.cancel();
      if (tracking.current !== walking.current) tracking.current?.cancel();
    };
    toggleWalk.current = () => {
      if (unavailable || target.querySelector('.td-symbols')) return;
      interrupt.current();
      target.focus({ preventScroll: true });
      setGuide(undefined);
      if (bookmark.free) delete bookmark.free;
      else {
        const start = graphics.explore?.(pose);
        if (start) bookmark.free = start.point;
        setBlocked(!start);
      }
      stop();
    };
    switchView.current = (view) => {
      interrupt.current();
      target.focus({ preventScroll: true });
      if (view && view !== bookmark.look?.view) bookmark.look = { view, yaw: 0, pitch: 0 };
      else delete bookmark.look;
      stop();
    };
    jump.current = (gate, path) => {
      interrupt.current();
      if (path) {
        const next = roads.find(candidate => candidate.path === path);
        if (!next) return;
        road = next;
        remember(road);
      }
      target.focus({ preventScroll: true });
      setGuide(undefined);
      delete bookmark.look;
      pose = { path: road.path, distance: gate ? road.length : 0, side: 0, facing: 1 };
      stop();
    };
    chooseRoad.current = (path) => {
      const selected = roads.find(r => r.path === path);
      if (opening || !selected || pose.distance) return;
      interrupt.current();
      target.focus({ preventScroll: true });
      road = selected;
      remember(road);
      delete bookmark.look;
      pose = { path: road.path, distance: 0, side: 0, facing: 1 };
      stop();
    };
    // Nothing pressed before the coast stands is kept for later.
    move.current = (key, down, source = -1) => {
      if (!down) {
        if (!releaseKey(key, source)) return;
        if (key === 'ArrowUp') cancelHold();
        if (!pressed.size) stop();
        else if (frame === undefined) {
          last = win.performance.now();
          frame = win.requestAnimationFrame(tick);
        }
        return;
      }
      if (opening || doc.hidden || !visible.current || !target.contains(doc.activeElement) || target.querySelector('.td-symbols')) return;
      if (blurred.current) {
        if (!doc.hasFocus()) return;
        blurred.current = false;
      }
      // A fresh tap at a surveyed gate follows the shared road to a real
      // neighbor. Keep a held diagonal or a step along the approach lateral.
      if (!bookmark.free && !pressed.size && !course && !bookmark.look?.view && walking.current && walkZone(road, pose.distance) === 'Gate') {
        const pair = laneDoors.get(road.path);
        const to = key === 'ArrowLeft' ? pair?.previous : key === 'ArrowRight' ? pair?.next : undefined;
        if (to) {
          // Take the first sidestep immediately. Interrupting the turn before
          // the next frame must leave the walker where that step landed.
          pose = advance(road, pose, 0, key === 'ArrowRight' ? 1 : -1, .016);
          paint();
          return walkToDoor(to);
        }
      }
      interrupt.current();
      const sources = pressed.get(key);
      if (sources) {
        sources.add(source);
        return;
      }
      pause(false);
      if (bookmark.look?.view) {
        delete bookmark.look;
        paint();
      }
      if (!bookmark.free && !pose.distance && (key === 'ArrowRight' || key === 'ArrowLeft')) {
        if (!choices.length) return;
        const index = choices.indexOf(road);
        const next = key === 'ArrowRight' ? index + 1 : Math.max(0, index) - 1;
        chooseRoad.current(choices[(next + choices.length) % choices.length]!.path);
        return;
      }
      pressed.set(key, new Set([source]));
      if (frame === undefined) {
        const now = win.performance.now();
        const tap = typeof source === 'number' || source === 'click';
        last = now - (tap ? 80 : 16);
        step(now);
      }
    };
    // This animation never needs focus. While the user types in T3 only
    // the automatic route can advance. Manual keys remain local to play.
    if (led && !waiting) {
      pressed.clear();
      pause(false);
      if (motion.current?.course !== led) {
        const sample = walkCourse(pose, roads, led);
        motion.current = sample ? { course: led, sample, elapsed: 0 } : undefined;
      }
      const trip = motion.current;
      const reduced = win.matchMedia('(prefers-reduced-motion: reduce)');
      let previousTime = 0;
      function sync() {
        if (opening || !visible.current || blurred.current || doc.hidden) {
          cancelTravel();
          previousTime = 0;
        } else if (travelFrame === undefined && trip && motion.current === trip) {
          travelFrame = win.requestAnimationFrame(travel);
        }
      }
      function travel(now: number) {
        if (travelFrame === undefined || !trip || motion.current !== trip || tracking.current?.course !== trip.course) return;
        travelFrame = undefined;
        if (!visible.current || blurred.current || doc.hidden) return sync();
        if (previousTime) trip.elapsed += Math.max(0, Math.min(100, now - previousTime));
        previousTime = now;
        const step = trip.sample(reduced.matches ? Infinity : trip.elapsed);
        const next = roads.find(r => r.path === step.pose.path);
        if (!next) {
          motion.current = undefined;
          return tracking.current.finish(false);
        }
        road = next;
        remember(next);
        phase = step.done || step.lift > 1 ? 0 : step.at * 135;
        pose = step.pose;
        if (step.done) {
          motion.current = undefined;
          const arrival = trip.course.arrival;
          if (arrival && arrival !== 'square' && arrival.look) bookmark.look = arrival.look;
        }
        paint(step.lift, step.express);
        if (step.done) tracking.current.finish(true);
        else sync();
      }
      delete bookmark.look;
      if (!trip) tracking.current?.finish(false);
      else {
        syncTravel.current = sync;
        sync();
      }
      // A roster or road refresh can restart this effect without changing
      // the trip. Keep its lens aloft until the next animation frame.
      const current = trip && trip.elapsed > 0 && !reduced.matches ? trip.sample(trip.elapsed) : undefined;
      paint(current?.lift, current?.express);
    } else {
      motion.current = undefined;
      paint();
    }
    if (pressed.size) {
      last = win.performance.now();
      frame = win.requestAnimationFrame(tick);
    }
    target.addEventListener('pointerdown', grab);
    target.addEventListener('pointermove', turn);
    target.addEventListener('pointerup', release);
    target.addEventListener('pointercancel', release);
    target.addEventListener('lostpointercapture', release);
    suspendWalk.current = suspend;
    return () => {
      cancelFrame();
      cancelTravel();
      syncTravel.current = undefined;
      target.removeEventListener('pointerdown', grab);
      target.removeEventListener('pointermove', turn);
      target.removeEventListener('pointerup', release);
      target.removeEventListener('pointercancel', release);
      target.removeEventListener('lostpointercapture', release);
    };
  }, [start, graphics, bookmark, course, waiting, released, journey, overview, unavailable, opening,
    directoryAddress, directoryReader, directoryVerified]);
  useLayoutEffect(() => {
    if (overview) return;
    blurred.current = false;
    visible.current = true;
    const target = root.current!;
    const doc = target.ownerDocument;
    const win = doc.defaultView!;
    const suspend = () => suspendWalk.current();
    const visibility = () => {
      if (syncTravel.current) syncTravel.current();
      else if (!visible.current || blurred.current || doc.hidden) suspend();
    };
    const leaveWalk = (event: FocusEvent) => {
      if (!target.contains(event.relatedTarget as Node | null)) suspend();
    };
    const windowFocus = (event: Event) => {
      blurred.current = event.type === 'blur';
      visibility();
    };
    win.addEventListener('blur', windowFocus);
    win.addEventListener('focus', windowFocus);
    doc.addEventListener('visibilitychange', visibility);
    target.addEventListener('focusout', leaveWalk);
    const observer =
      typeof IntersectionObserver === 'function'
        ? new IntersectionObserver(entries => {
            visible.current = !!entries.at(-1)?.isIntersecting;
            visibility();
          })
        : null;
    observer?.observe(target);
    syncTravel.current?.();
    return () => {
      win.removeEventListener('blur', windowFocus);
      win.removeEventListener('focus', windowFocus);
      doc.removeEventListener('visibilitychange', visibility);
      target.removeEventListener('focusout', leaveWalk);
      observer?.disconnect();
    };
  }, [overview]);
  useLayoutEffect(() => () => graphics.release(), [graphics]);
  // A card can open or grow while the street stands still. Move the names before the browser paints it over them.
  useLayoutEffect(() => {
    if (overview || typeof ResizeObserver !== 'function') return;
    const target = root.current!;
    const sizes = new ResizeObserver(() => graphics.relabel?.());
    const watch = () => {
      sizes.disconnect();
      for (const card of target.querySelectorAll(':scope > .td-coast-card')) sizes.observe(card);
    };
    const cards = new MutationObserver(watch);
    cards.observe(target, { childList: true });
    watch();
    return () => {
      cards.disconnect();
      sizes.disconnect();
    };
  }, [graphics, overview]);
  useLayoutEffect(() => {
    graphics.cast(characters, boats);
  }, [graphics, characters, boats]);
  // Chromium can omit the click after a touch drag. Activate the button on
  // release and consume only the matching click if Chromium also sends it.
  const touchButton: DOMAttributes<HTMLButtonElement> = {
    onPointerDown(e) {
      if (e.pointerType !== 'touch' || !e.isPrimary || e.button !== 0) return;
      // A compatibility mousedown must not take focus back from the walk.
      e.preventDefault();
      buttonTap.current = { button: e.currentTarget, id: e.pointerId, x: e.clientX, y: e.clientY };
    },
    onPointerMove(e) {
      const tap = buttonTap.current;
      if (tap && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) > tapSlop) buttonTap.current = undefined;
    },
    onPointerCancel() { buttonTap.current = undefined; },
    onPointerUp(e) {
      if (e.pointerType !== 'touch') return;
      const tap = buttonTap.current;
      buttonTap.current = undefined;
      const recent = releasedTaps.current;
      if (recent.size >= 8) recent.delete(recent.keys().next().value!);
      recent.add(e.pointerId);
      lastRelease.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
      if (tap?.id === e.pointerId && tap.button === e.currentTarget && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) <= tapSlop)
        tap.button.click();
    },
  };
  // Back to road can put Harbor under the same finger before the native
  // click. Match the release across the walk, even if the button changed.
  function consumeRelease(event: MouseEvent) {
    const native = event as PointerEvent & { sourceCapabilities?: { firesTouchEvents: boolean } };
    const last = lastRelease.current;
    let id = native.pointerId;
    if (native.pointerType !== 'touch') {
      // A compatibility mouse click has no pointer ID. Only match the last
      // release position until another pointer goes down.
      if (!native.sourceCapabilities?.firesTouchEvents || !last ||
        Math.hypot(event.clientX - last.x, event.clientY - last.y) > tapSlop) return false;
      id = last.id;
    }
    if (last?.id === id) lastRelease.current = undefined;
    return releasedTaps.current.delete(id);
  }
  if (overview) return <div hidden ref={root} />;
  return (
    <div
      ref={root}
      className="td-walk"
      role="group"
      aria-label="Walk Bramblewick"
      tabIndex={0}
      data-zone={view.zone}
      data-follow={region?.course ? 'walking' : follow?.phase} data-route-failure={follow?.failure}
      data-road={view.path}
      data-more={more ? 'open' : undefined}
      aria-disabled={opening || undefined}
      onPointerDownCapture={e => {
        buttonTap.current = undefined;
        lastRelease.current = undefined;
        releasedTaps.current.delete(e.pointerId);
        draggedName.current = false;
      }}
      onClickCapture={e => {
        const dragged = !!e.detail && draggedName.current && !!(e.target as Element).closest('[data-character]');
        if (dragged || (e.detail && consumeRelease(e.nativeEvent)) || (opening && (e.target as Element).closest('[aria-disabled]')!.getAttribute('aria-disabled') === 'true')) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        if ((e.target as Element).closest('.td-symbol-open, .td-walk-enter, [data-character]'))
          interrupt.current();
      }}
      onFocus={e => {
        if (keys.current.size && e.target.closest('.td-symbols, ' + editing)) suspendWalk.current();
        pause(false);
      }}
      onKeyDown={(event) => {
        // macOS reports no release of another key while Command is down, so the walk would never stop.
        if (event.key === 'Meta') for (const [key, sources] of [...keys.current])
          for (const source of [...sources]) if (typeof source === 'string') move.current(key, false, source);
        if ((event.target as Element).closest(editing) || root.current?.querySelector('.td-symbols')) return;
        if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
        if (arrows.some(([key]) => key === event.key)) {
          event.preventDefault();
          // Doorstep controls unmount on the first step away. Keep held
          // movement and its keyup on the walk after a source return.
          // A key carried from the last surface waits for the coast. A new press of it does not.
          const resumed = (!opening || !event.repeat) && resumable.current.delete(event.key) && !keys.current.has(event.key);
          if (!event.repeat || resumed) {
            event.currentTarget.focus({ preventScroll: true });
            move.current(event.key, true, event.code || event.key);
          }
        } else if (event.key === 'Escape' && more) {
          // The menu is what is open. Escape closes that first.
          event.preventDefault();
          event.stopPropagation();
          setMore(false);
        } else if (event.key === 'Escape' || event.key === 'm' || event.key === 'M') {
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat) exit();
        } else if (event.key === 'Enter' && !event.repeat && !opening && event.target === event.currentTarget) {
          // Use the currently mounted checkout's door. File inspection remains
          // a separate action and a fallback for hosts without an interior.
          const door = !course && !view.camera && view.zone === 'Gate'
            ? event.currentTarget.querySelector<HTMLButtonElement>('button[data-building-door]') : null;
          if (door) {
            event.preventDefault();
            door.click();
          } else if (canVisit) {
            event.preventDefault();
            visit(selected);
          } else if (!course && !view.camera && view.zone === 'Gate' && region) {
            const door = village.enterRegion?.(view.path);
            if (!door) return;
            event.preventDefault();
            interrupt.current();
            void region.enter(door.project, door.directory);
          }
        }
      }}
      onKeyUp={(event) => {
        resumable.current.delete(event.key);
        if (arrows.some(([key]) => key === event.key)) move.current(event.key, false, event.code || event.key);
      }}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) {
          (e.currentTarget.querySelector<HTMLElement>('.td-symbols') ?? e.currentTarget).focus({ preventScroll: true });
          pause(false);
        }
      }}
    >
      {village.symbols(view.zone === 'Gate' && !selected?.entry?.folder ? selected?.entry?.path : undefined, view.path, view.zone === 'Gate')}
      <div className="td-walk-side">
      <div className="td-walk-sign" role="status">
        <span className="td-walk-caption">Bramblewick</span>
        {blocked && <small>You can’t walk here.</small>}
        {view.zone === square ? (
          <label className="td-walk-footpath">
            <span aria-hidden="true">{selected && sign(selected)}</span>
            <select aria-label="Choose a road" value={view.path} onChange={event => chooseRoad.current(event.target.value)}>
              {plots.map(plot => <option key={plot.key} value={plot.key}>{sign(plot)}</option>)}
            </select>
          </label>
        ) : <strong className="td-walk-caption" title={selected?.key}>{selected && sign(selected)}</strong>}
        <small className={paused && !follow ? undefined : 'td-walk-caption'}>{paused && !follow ? 'Walk paused' : view.zone}
          {!!changed && ` · ${changed} ${changed === 1 ? 'file' : 'files'} changed`}
        </small>
        {selected?.gateway && view.zone === 'Gate' && <small className="td-walk-caption">{selected.gateway.kind === 'signpost' ? selected.gateway.begins.length ? 'The folder’s own street' : 'The project’s own street'
          : 'Entrance to the ' + selected.label.split('/').at(-1) + ' neighbourhood'}</small>}
        {course && view.express && <small>Fast travel · following the road</small>}
        {follow && <div className="td-coast-pages">
          {follow.phase === 'walking' || follow.phase === 'finding' || follow.phase === 'unknown' ? <>
            <small>{follow.phase === 'unknown' ? follow.name + ' · Location unknown' : (follow.agent ? 'Following ' : follow.phase === 'finding' ? 'Looking for ' : 'Going to ') + follow.name}</small>
            <button type="button" aria-disabled={false} onClick={() => interrupt.current()}>Stop</button>
          </> : follow.phase === 'arrived' ? <>
            <small>{follow.name === selected?.entry?.path ? follow.reason : follow.name + ' · ' + follow.reason}</small>
            {follow.explicit && <button type="button" aria-disabled={false} onClick={() => interrupt.current()}>Stop</button>}
          </> : <>
            {follow.phase === 'blocked' && <small>{follow.problem}</small>}
            {follow.failure && follow.problem === 'Route unavailable' && <small>{routeFailures[follow.failure]}</small>}
            {village.nearest}
            <button type="button" onClick={follow.resume}>{follow.agent ? 'Follow ' : 'Go to '}{follow.name}</button>
          </>}
        </div>}
        {region?.failure && <small>Route unavailable. {routeFailures[region.failure]}</small>}
        {region?.course && <div className="td-coast-pages">
          {waiting && <small>Checking the route…</small>}
          <button type="button" aria-disabled={false} onClick={() => interrupt.current()}>Stop walking</button>
        </div>}
        {/* The way back is part of moving, so it stays with the place's name. */}
        {!view.camera && (selected || departureGate) && view.zone !== square && <div className="td-coast-pages">
          <button type="button" {...touchButton} onClick={() => jump.current(false)}>Return to square</button>
        </div>}
        {/* Where to go next: the agents that need someone first. It stays in view, because it is how a person gets to their agent. */}
        {(walkTo.length > 0 || placeFilter !== '') && (
          <div className="td-walk-to">
            {(walkToCount > 8 || placeFilter !== '') && <input type="search" aria-label="Filter the places to walk to" placeholder="Filter places"
              value={placeFilter} onChange={event => setPlaceFilter(event.currentTarget.value)} />}
            <label className="td-walk-footpath"><span aria-hidden="true">{walkTo.length ? 'Walk to' : 'No place matches'}</span>
              <select aria-label="Walk to another door" value="" disabled={!walkTo.length} onChange={event => {
                const choice = event.currentTarget.value;
                const agent = chosenAgent(choice);
                if (agent) visitResident(agent);
                else if (destinations.some(p => p.key === choice)) walkToDoor(choice);
              }}>
                <option value="">Choose a door</option>
                {walkTo.map(group => <optgroup key={group.label} label={group.label}>
                  {group.options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                </optgroup>)}
              </select>
            </label>
          </div>
        )}
        {destination && !view.camera && <small>↓ Turn toward {guide?.to}</small>}
        {/* What is still being read, or cannot be, is said where the place is named. It never waits in the menu. */}
        {(view.zone === square || departureGate || (view.zone === 'Gate' && view.path === 'hall')) && village.directoryStatus}
        {!inspectable && !hasRooms && !view.camera && view.zone === 'Gate' && selected?.entry && !selected.entry.folder && (
          <small>{village.workspace ? 'This file is not in Git, so its source can’t be shown here.' : 'Open a thread of this project to look inside this file.'}</small>
        )}
      </div>
      <div id={menuId} className="td-walk-menu" role="group" aria-label="More places and views"
        onKeyDown={event => {
          // Escape puts the menu away. Without this it would leave the walk for the map.
          if (event.key !== 'Escape' || !more) return;
          event.preventDefault();
          event.stopPropagation();
          setMore(false);
          root.current?.focus({ preventScroll: true });
        }}>
        {village.agents}
        {village.landing}
        {view.zone === square && village.navigation}
        {view.zone === 'Gate' && !course && !view.camera && selected?.entry && !village.enterRegion?.(view.path) &&
          village.search && <div className="td-coast-pages">{village.search}</div>}
        {view.zone === square && warning && <div className="td-coast-pages">
          <button type="button" onClick={() => jump.current(true, warning.key)}>Find warning</button>
        </div>}
        {!view.camera && (selected || departureGate) && (
          <div className="td-coast-pages">
            {view.zone === square && !course && region && selected &&
              <button type="button" onClick={() => walkToDoor(selected.key)}>Walk to gate</button>}
            {view.zone !== 'Gate' && <button type="button" onClick={() => jump.current(true)}>Go to gate</button>}
            {selected && village.projects && (view.path !== 'hall' || view.zone !== 'Gate') &&
              <button type="button" onClick={() => jump.current(true, 'hall')}>Projects</button>}
          </div>
        )}
        <div className="td-walk-views" role="group" aria-label="Viewpoints">
          {!roaming && (['harbor', 'overlook'] as const).map((camera) => (
            <button type="button" key={camera} {...touchButton} aria-pressed={view.camera === camera}
              onClick={() => switchView.current(camera)}>
              {camera === 'harbor' ? 'Harbor' : 'Overlook'}
            </button>
          ))}
          {graphics.explore && !!routeCount && !unavailable && !course && !view.camera && !departureGate &&
            <button type="button" {...touchButton} aria-pressed={roaming} onClick={() => toggleWalk.current()}>
              {roaming ? 'Back to road' : 'Free walk'}
            </button>}
        </div>
      </div>
      </div>
      <div className="td-walk-compass" aria-hidden="true">
        <div ref={compass}>{['E', 'S', 'W', 'N', 'E', 'S', 'W'].map((name, i) =>
          <b key={i} style={{ left: (i - 3) * 100 + '%' }}>{name}</b>)}</div>
      </div>
      {characters.map(({ role, actorId, name, threadId, action, status, word, visit, doing = [], placed, matches, others }) => (
        <button key={actorId} type="button" data-character={role} data-status={status} data-look="pin"
          aria-description={(status === 'active' || status === 'request') && doing.length ? doing.join(' · ') : word || undefined}
          title={(visit ? [visit.reason, visit.path, ''].filter(part => part !== undefined).join(' · ') : '') +
            (action ? operatorLabels[action] + ' · ' : '') + [...new Set([name, word, ...doing, threadId])].filter(Boolean).join(' · ') +
              (matches ? ` · Last search matched ${matches} files. A sign marks each one on the loaded streets.` : '')}
          aria-label={'Visit ' + name + ' · ' + (!role.startsWith('file-') ? role : visit?.path === undefined ? 'doorstep' : 'file gate') + ' · ' + threadId}
          onClick={() => visitResident(actorId)}>
          <span data-character-name>{action && 'You · '}{name}</span>
          {visit && <small data-inferred style={{ display: 'none' }}>Inferred travel</small>}
          {word && status !== 'unknown' && !(status === 'active' && doing.length) && <small>{word}</small>}
          {doing.slice(0, 3).map(line => (status === 'active' || line !== word) && <small key={line} data-work>{line}</small>)}
          {visit?.path !== undefined && doing.length > 0 && status !== 'complete' && !placed && <small>{visit.reason} was here</small>}
          {village.benches?.filter(bench => bench.actorId === actorId).map(bench => <small key={bench.name}>Last edit in {bench.name}</small>)}
          {matches !== undefined && <small>{matches} files matched</small>}
          {others !== undefined && <small>+{others} more at this file</small>}
        </button>
      ))}
      <div className="td-walk-actions" aria-disabled={false}>
        {/* The place of the one control that says a person is needed. */}
        <span className="td-walk-needs-you">{village.requests}</span>
        <button type="button" className="td-walk-more" aria-expanded={more} aria-controls={menuId} onClick={() => setMore(!more)}>More</button>
      </div>
      {!!village.attending?.length && <p className="td-walk-work td-walk-attending" role="status">
        {village.attending.slice(0, doorGuests).map(({ actorId, name, line, endLine }) => <span key={actorId}>
          {nameOf(actorId) ?? 'An agent'} last edited {name} · L{line}–{endLine}
        </span>)}
        {village.attending.length > doorGuests && <span>+{village.attending.length - doorGuests} more edited this file</span>}
      </p>}
      {!village.attending?.length && matchedHere && !course && !view.camera && <p className="td-walk-work" role="status">
        {matchedHere.actors.length === 1 ? `Matched by the last search of ${nameOf(matchedHere.actors[0]!) ?? 'an agent elsewhere'}`
          : `Matched by the last searches of ${matchedHere.actors.length} agents`}
      </p>}
      {view.camera === 'harbor' && village.harbor}
      {!course && !view.camera && view.zone === 'Gate' && village.gate(view.path, present, to => {
        if (!to || !selected?.entry) return;
        setGuide({ from: selected.entry.path, to, generation: village.graph.generation });
        root.current?.focus({ preventScroll: true });
      })}
      <div className="td-walk-dock">
        <div className="td-walk-controls">
          {arrows.map(([key, text, label]) => (
            <button
              key={key}
              type="button"
              aria-label={roaming && key === 'ArrowLeft' ? 'Turn left' : roaming && key === 'ArrowRight' ? 'Turn right'
                : key === 'ArrowLeft' && neighbors?.previous ? 'Walk to previous door'
                : key === 'ArrowRight' && neighbors?.next ? 'Walk to next door' : label}
              onPointerDown={(event) => {
                event.preventDefault();
                if (event.button !== 0) return;
                if (!keys.current.size) root.current?.focus({ preventScroll: true });
                event.currentTarget.setPointerCapture(event.pointerId);
                move.current(key, true, event.pointerId);
              }}
              onPointerUp={(event) => move.current(key, false, event.pointerId)}
              onPointerCancel={(event) => move.current(key, false, event.pointerId)}
              onLostPointerCapture={(event) => move.current(key, false, event.pointerId)}
              onKeyDown={(event) => {
                if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
                if (event.key !== ' ' && event.key !== 'Enter') return;
                event.preventDefault();
                if (!event.repeat) move.current(key, true, `button:${event.code || event.key}`);
              }}
              onKeyUp={(event) => {
                if (event.key !== ' ' && event.key !== 'Enter') return;
                event.preventDefault();
                move.current(key, false, `button:${event.code || event.key}`);
              }}
              onBlur={() => {
                // After tabbing within the walk, keyup goes to the new control.
                for (const source of keys.current.get(key) ?? []) {
                  if (typeof source === 'string' && source.startsWith('button:')) move.current(key, false, source);
                }
              }}
              onClick={(event) => {
                if (event.detail !== 0) return;
                if (!keys.current.size) root.current?.focus({ preventScroll: true });
                move.current(key, true, 'click');
                move.current(key, false, 'click');
              }}
            >
              {text}
            </button>
          ))}
        </div>
        <div className="td-walk-hint">
          {roaming ? '← → Turn · ↑ ↓ Walk · Map trips rejoin the road' : destination ? '↓ Take the turning · ↑ Continue' : neighbors?.previous || neighbors?.next
            ? [neighbors.previous && '← Previous', neighbors.next && '→ Next', '↓ Back'].filter(Boolean).join(' · ')
            : view.zone === 'Gate' && village.enterRegion?.(view.path)
            ? 'Hold ↑ to enter · ↓ Back to square' : view.zone === square && routeCount > 1 ? '← → Choose road · ↑ Walk' : '↑ Forward · ↓ Back to square'}
        </div>
        <div className="td-walk-look"><i /> Drag to look</div>
        <button type="button" aria-disabled={false} onClick={exit} aria-label="Map overview" aria-keyshortcuts="M Escape" title="Map (M or Escape)"><kbd>M</kbd> Map</button>
      </div>
      {canVisit && (
        <button className="td-walk-enter" type="button" onClick={() => {
          if (selected.entry?.folder) root.current?.focus({ preventScroll: true });
          visit(selected);
        }}>
          {inner !== undefined ? 'Walk into ' + inner : selected.entry?.folder ? 'Enter folder' : 'Inspect file'}
        </button>
      )}
    </div>
  );
}
