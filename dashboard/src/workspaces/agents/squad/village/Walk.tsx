import { type ReactNode, useCallback, useLayoutEffect, useRef, useState } from 'react';
import { worldSlots, type WorldMap } from './worldmap.ts';
import type { estate } from './estate.ts';
import { working, type Resident } from './residents.ts';
import { CandidateReview, warningLabel, type Review } from './CandidateReview.tsx';
import type { Plot } from './Repository.tsx';
import type { Vessel } from './harbor.ts';
import type { Look } from './springRoutes.ts';
import type { OperatorAction } from './operator.ts';
import { operatorLabels } from './operatorVisit.ts';
import { roadPosition, walkCourse, type Journey, type Street } from './threadTravel.ts';
import type { useThreadTravel } from './useThreadTravel.ts';
import { walkPeople } from './walkPeople.ts';
import { advance, restorePose, roadBearing, walkOrigin, walkZone, type Road, type RoadBounds, type WalkPose } from './walkRoad.ts';

export type WalkBookmark = {
  pose?: WalkPose;
  route?: RoadBounds & { key: string; generation: string | null };
  bearing?: number;
  look?: Look;
  slots?: ReadonlyMap<string, number>;
};

type Props = {
  plots: readonly Plot[];
  world: WorldMap;
  places?: () => ReadonlyMap<string, number>;
  checking?: boolean;
  explore?: (path: string, bearing?: number) => void;
  graphics: Pick<ReturnType<typeof estate>, 'walk' | 'step' | 'cast' | 'overview'>;
  bookmark: WalkBookmark;
  initial?: string | undefined;
  exit: (path: string) => void;
  visit: (plot: Plot) => void;
  traveller?: Resident | undefined;
  operator?: OperatorAction | undefined;
  boats?: readonly Vessel[];
  residents: (plot: Plot) => readonly Resident[];
  visitResident: (id: string) => void;
  inspectable: boolean;
  review?: Review;
  inspect?: ((path: string) => void) | undefined;
  back?: (() => void) | undefined;
};

const arrows = [
  ['ArrowLeft', '←', 'Previous road or step left'],
  ['ArrowUp', '↑', 'Walk forward'],
  ['ArrowDown', '↓', 'Walk back'],
  ['ArrowRight', '→', 'Next road or step right'],
] as const;

export function Walk(props: Props) {
  const { world, bookmark, graphics, plots, places } = props;
  const origin = world.order.find(key => (world.land.get(key)?.degree ?? 0) > 0);
  const start = useCallback(() => {
    const slots = places?.() ?? worldSlots(world, 6, bookmark.slots);
    bookmark.slots = slots;
    if (!walkOrigin(world, plots, slots)) { graphics.overview(); return []; }
    return graphics.walk(plots, slots, world).filter(road => slots.has(road.path)).sort((a, b) => slots.get(a.path)! - slots.get(b.path)!);
  }, [bookmark, graphics, plots, places, world]);
  return <GuidedWalk {...props} origin={origin} start={start} />;
}

type GuidedProps = Omit<Props, 'world' | 'places' | 'graphics'> & {
  world?: WorldMap;
  graphics: Omit<Props['graphics'], 'walk'>;
  start: () => Road[];
  origin?: string | undefined;
  village?: {
    workspace: boolean;
    projects: boolean;
    requests?: ReactNode;
    journey?: Journey | undefined;
    follow?: ReturnType<typeof useThreadTravel>;
    graph: WorldMap;
    symbols: (path?: string) => ReactNode;
    guide: (from: string, to: string) => { path: string; fork: number } | undefined;
    gate: (key: string, resident: Resident | undefined, guide: (path: string) => void) => ReactNode;
    arrive: (id: string) => void;
    harbor: ReactNode;
    navigation?: ReactNode;
    shop: readonly Resident[];
  };
};

export function GuidedWalk({
  origin, start, village,
  plots,
  world,
  checking = false,
  explore,
  graphics,
  bookmark,
  initial,
  exit,
  visit,
  inspectable, review, inspect,
  back,
  traveller,
  operator,
  boats,
  residents,
  visitResident,
}: GuidedProps) {
  const root = useRef<HTMLDivElement>(null);
  const move = useRef<(key: string, down: boolean, source?: string | number) => void>(() => {});
  const switchView = useRef<(view: Look['view']) => void>(() => {});
  const chooseRoad = useRef<(path: string) => void>(() => {});
  const jump = useRef<(gate: boolean, path?: string) => void>(() => {});
  const [guide, setGuide] = useState<{ from: string; to: string; generation: string | null }>();
  const destination = guide && village && guide.generation === village.graph.generation &&
    village.graph.routes.some(r => (r.from === guide.from && r.to === guide.to) || (r.to === guide.from && r.from === guide.to))
    ? village.guide(guide.from, guide.to) : undefined;
  const turnAt = useRef<typeof destination>(undefined);
  useLayoutEffect(() => {
    turnAt.current = destination;
    if (guide && !destination) setGuide(undefined);
  }, [guide, destination]);
  const follow = village?.follow;
  const journey = village?.journey;
  const course = follow?.course;
  const tracking = useRef(follow);
  useLayoutEffect(() => { tracking.current = follow; });
  const motion = useRef<{ course: NonNullable<typeof course>; sample: NonNullable<ReturnType<typeof walkCourse>>;
    elapsed: number } | undefined>(undefined);
  const interrupt = useRef<() => void>(() => {});
  const keys = useRef(new Map<string, Set<string | number>>());
  const visible = useRef(true);

  const suspendWalk = useRef<() => void>(() => {});
  const compass = useRef<HTMLDivElement>(null);

  const [paused, pause] = useState(false);
  const [view, update] = useState({ path: '', zone: '', camera: bookmark.look?.view });
  const [routeCount, countRoutes] = useState(0);
  const junction = village ? 'Market square' : 'Graph junction';
  const selected = plots.find((p) => p.key === view.path);
  const warnings = selected?.entry && review?.plots.get(selected.entry.path);
  function sign(plot: Plot) {
    const rows = plot.entry && review?.plots.get(plot.entry.path);
    return rows ? `⚠ ${plot.label} · ${warningLabel(rows)}` : plot.label;
  }
  const shop = plots.find(p => p.key === origin);
  const linked = selected ? residents(selected).filter(row => row.actor.threadId) : [];
  const characters = walkPeople(traveller, village?.shop ?? (shop ? residents(shop) : []), linked, operator);
  const guest = characters.find(person => person.role === 'gate');
  const present = linked.find(r => r.actor.id === guest?.actorId) ?? linked.find((r) => r.requests) ?? linked.find(working) ?? linked[0];
  const arrival = village && !follow && !view.camera && view.zone === 'Gate' ? present?.actor.id : undefined;
  const arrive = useRef(village?.arrive);
  useLayoutEffect(() => { arrive.current = village?.arrive; });
  useLayoutEffect(() => {
    if (arrival) arrive.current?.(arrival);
  }, [arrival]);
  const canVisit =
    !course && !checking && !view.camera && view.zone === 'Gate' &&
    selected && (!village || selected.entry) &&
    (selected.entry?.folder || (inspectable && selected.key.trim() === selected.key));
  const leave = () => exit(bookmark.pose?.path ?? plots[0]!.key);
  useLayoutEffect(() => {
    const target = root.current!;
    if (
      (!journey?.switched && document.activeElement === document.body) ||
      target.closest('.td-estate, .td-town')?.contains(document.activeElement)
    )
      target.focus({ preventScroll: true });
  }, [bookmark, journey?.switched]);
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
    if (checking) {
      move.current = (key, down, source = -1) => { if (!down) releaseKey(key, source); };
      switchView.current = () => {};
      return;
    }
    const roads = start();
    const choices = journey ? roads.filter(r => r.path !== 'departure') : roads;
    countRoutes(choices.length);
    if (!roads.length) {
      keys.current.clear();
      delete bookmark.pose;
      delete bookmark.route;
      delete bookmark.bearing;
      move.current = () => {};
      switchView.current = () => {};
      delete bookmark.look;
      update({ path: '', zone: 'No walkable graph routes', camera: undefined });
      return;
    }
    let road = roads.find(r => r.path === bookmark.pose?.path) ?? roads.find(r => r.path === initial) ?? roads[0]!;
    if (!bookmark.pose && !initial && bookmark.bearing !== undefined) {
      let closest = Infinity;
      for (const candidate of roads) {
        const angle = roadBearing(candidate);
        if (angle === undefined || !Number.isFinite(angle)) continue;
        const turn = bookmark.bearing - angle;
        const yaw = Math.atan2(Math.sin(turn), Math.cos(turn));
        if (Math.abs(yaw) >= closest) continue;
        closest = Math.abs(yaw);
        road = candidate;
        bookmark.look = { yaw: Math.max(-0.63, Math.min(0.63, yaw)), pitch: bookmark.look?.pitch ?? 0 };
      }
    }
    function remember({ path, id, near, far, length }: Road) {
      const route = world?.routes.find(route => route.from === origin && route.to === path ||
        route.to === origin && route.from === path);
      const edges = route?.edges.map(({ source, target, kind, authority }) =>
        JSON.stringify([source, target, kind, authority])).sort();
      const key = JSON.stringify([origin, path, id, route?.id, edges]);
      return { key, generation: world?.generation ?? null, path, near, far, length };
    }
    const previous = bookmark.route;
    bookmark.route = remember(road);
    const sameRoute = previous !== undefined && previous.key === bookmark.route.key;
    if (!sameRoute || previous.generation !== (world?.generation ?? null) || !target.contains(doc.activeElement) || doc.hidden)
      pressed.clear();
    if (!sameRoute && bookmark.pose) delete bookmark.look;
    let pose: WalkPose = sameRoute && bookmark.pose ? restorePose(bookmark.pose, previous, road)
      : !previous && bookmark.pose?.path === road.path ? bookmark.pose
      : { path: road.path, distance: 0, side: 0, facing: 1 };
    let last = 0,
      frame: number | undefined,
      phase = 0,
      shown = '';
    function paint(lift = 0) {
      bookmark.pose = pose;
      if (journey) {
        journey.remember(roadPosition(pose, (road as Street).site));
        target.dataset.distance = pose.distance.toFixed(4);
      }
      const angle = graphics.step(pose, phase, lift ? { yaw: 0, pitch: 0, lift } : bookmark.look);
      const bearing = typeof angle === 'number' ? angle : roadBearing(road);
      if (bearing !== undefined && Number.isFinite(bearing)) bookmark.bearing = bearing;
      else delete bookmark.bearing;
      if (compass.current && typeof angle === 'number')
        compass.current.style.transform = 'translateX(' + (-angle * 200 / Math.PI) + '%)';
      const zone = pose.distance ? walkZone(road, pose.distance) : junction;
      const camera = bookmark.look?.view;
      const key = (camera ?? 'street') + ':' + zone + ':' + pose.path;
      if (shown !== key) {
        update({ path: pose.path, zone, camera });
        shown = key;
      }
    }
    let pointer: number | undefined;
    let x = 0, y = 0;
    function grab(event: PointerEvent) {
      if (event.target !== target || event.button !== 0 || pointer !== undefined) return;
      const panel = target.querySelector<HTMLElement>('.td-symbols');
      if (panel) {
        panel.focus({ preventScroll: true });
        return;
      }
      interrupt.current();
      target.setPointerCapture(event.pointerId);
      pointer = event.pointerId;
      x = event.clientX;
      y = event.clientY;
    }
    function turn(event: PointerEvent) {
      if (pointer === undefined || event.pointerId !== pointer) return;
      const prior = bookmark.look ?? { yaw: 0, pitch: 0 };
      const yaw = prior.yaw - (event.clientX - x) * 0.004;
      const pitch = prior.pitch + (event.clientY - y) * 0.002;
      x = event.clientX;
      y = event.clientY;
      bookmark.look = {
        ...prior,
        yaw: Math.max(-0.63, Math.min(0.63, yaw)),
        pitch: Math.max(-0.25, Math.min(0.25, pitch)),
      };
      paint();
    }
    function release(event: PointerEvent) {
      if (event.pointerId === pointer) pointer = undefined;
    }
    function cancelFrame() {
      if (frame !== undefined) win.cancelAnimationFrame(frame);
      frame = undefined;
    }
    function stop() {
      cancelFrame();
      pressed.clear();
      phase = 0;
      if (target.isConnected) paint();
    }
    function suspend() {
      pointer = undefined;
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
      const next = advance(road, pose, forward, right, (now - last) / 1000);
      last = now;
      if (next === pose) return;
      phase += Math.hypot(next.distance - pose.distance, next.side - pose.side) * 135;
      const turn = turnAt.current;
      if (turn && forward < 0 && next.distance <= turn.fork) {
        const onward = roads.find(r => r.path === turn.path);
        turnAt.current = undefined;
        setGuide(undefined);
        if (onward) {
          road = onward;
          bookmark.route = remember(road);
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
      cancelTravel();
      motion.current = undefined;
      tracking.current?.cancel();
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
        bookmark.route = remember(road);
      }
      target.focus({ preventScroll: true });
      setGuide(undefined);
      delete bookmark.look;
      pose = { path: road.path, distance: gate ? road.length : 0, side: 0, facing: 1 };
      stop();
    };
    chooseRoad.current = (path) => {
      const selected = roads.find(r => r.path === path);
      if (!selected || pose.distance) return;
      interrupt.current();
      target.focus({ preventScroll: true });
      road = selected;
      bookmark.route = remember(road);
      delete bookmark.look;
      pose = { path: road.path, distance: 0, side: 0, facing: 1 };
      stop();
    };
    move.current = (key, down, source = -1) => {
      if (!down) {
        if (!releaseKey(key, source)) return;
        if (!pressed.size) stop();
        else if (frame === undefined) {
          last = win.performance.now();
          frame = win.requestAnimationFrame(tick);
        }
        return;
      }
      if (doc.hidden || !visible.current || !target.contains(doc.activeElement)) return;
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
      if (!pose.distance && (key === 'ArrowRight' || key === 'ArrowLeft')) {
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
    if (course) {
      pressed.clear();
      pause(false);
      if (motion.current?.course !== course) {
        const sample = walkCourse(pose, roads, course);
        motion.current = sample ? { course, sample, elapsed: 0 } : undefined;
      }
      const trip = motion.current;
      const reduced = win.matchMedia('(prefers-reduced-motion: reduce)');
      let previousTime = 0;
      function travel(now: number) {
        if (!trip || motion.current !== trip || tracking.current?.course !== trip.course) return;
        if (!visible.current || doc.hidden) {
          previousTime = 0;
        } else {
          if (previousTime) trip.elapsed += Math.max(0, Math.min(100, now - previousTime));
          previousTime = now;
          const step = trip.sample(reduced.matches ? Infinity : trip.elapsed);
          const next = roads.find(r => r.path === step.pose.path);
          if (!next) return tracking.current.finish(false);
          road = next;
          bookmark.route = remember(next);
          phase = step.done ? 0 : step.at * 135;
          pose = step.pose;
          paint(step.lift);
          if (step.done) {
            motion.current = undefined;
            tracking.current.finish(true);
            return;
          }
        }
        travelFrame = win.requestAnimationFrame(travel);
      }
      delete bookmark.look;
      if (!trip) tracking.current?.finish(false);
      else travelFrame = win.requestAnimationFrame(travel);
    }
    paint();
    if (pressed.size) {
      last = win.performance.now();
      frame = win.requestAnimationFrame(tick);
    }
    target.addEventListener('pointerdown', grab);
    target.addEventListener('pointermove', turn);
    target.addEventListener('lostpointercapture', release);
    suspendWalk.current = suspend;
    return () => {
      cancelFrame();
      cancelTravel();
      target.removeEventListener('pointerdown', grab);
      target.removeEventListener('pointermove', turn);
      target.removeEventListener('lostpointercapture', release);
    };
  }, [start, graphics, bookmark, initial, world, checking, origin, junction, course, journey]);
  useLayoutEffect(() => {
    const target = root.current!;
    const doc = target.ownerDocument;
    const win = doc.defaultView!;
    const suspend = () => suspendWalk.current();
    const leaveWalk = (event: FocusEvent) => {
      if (!target.contains(event.relatedTarget as Node | null)) suspend();
    };
    win.addEventListener('blur', suspend);
    doc.addEventListener('visibilitychange', suspend);
    target.addEventListener('focusout', leaveWalk);
    const observer =
      typeof IntersectionObserver === 'function'
        ? new IntersectionObserver(([entry]) => {
            visible.current = !!entry?.isIntersecting;
            if (!visible.current) suspend();
          })
        : null;
    observer?.observe(target);
    return () => {
      win.removeEventListener('blur', suspend);
      doc.removeEventListener('visibilitychange', suspend);
      target.removeEventListener('focusout', leaveWalk);
      observer?.disconnect();
    };
  }, []);
  useLayoutEffect(() => () => graphics.overview(), [graphics]);
  const requests = present?.requests ?? 0;
  useLayoutEffect(() => {
    if (!checking) graphics.cast(characters, boats);
  }, [graphics, characters, boats, checking]);
  return (
    <div
      ref={root}
      className="td-walk"
      role="group"
      aria-label={village ? 'Walk Bramblewick' : 'Walk the repository'}
      aria-busy={checking}
      tabIndex={0}
      data-zone={view.zone}
      data-follow={follow?.phase}
      onClickCapture={e => {
        if (follow && (e.target as Element).closest('.td-symbol-open, .td-walk-enter, [data-character]'))
          interrupt.current();
      }}
      onFocus={e => {
        if (e.target.closest('.td-symbols') && keys.current.size) suspendWalk.current();
        pause(false);
      }}
      onKeyDown={(event) => {
        if (event.target instanceof HTMLSelectElement || root.current?.querySelector('.td-symbols')) return;
        if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
        if (arrows.some(([key]) => key === event.key)) {
          event.preventDefault();
          // Doorstep controls unmount on the first step away. Keep held
          // movement and its keyup on the walk after a source return.
          if (!event.repeat) {
            event.currentTarget.focus({ preventScroll: true });
            move.current(event.key, true, event.code || event.key);
          }
        } else if (event.key === 'Escape' || event.key === 'm' || event.key === 'M') {
          event.preventDefault();
          event.stopPropagation();
          leave();
        } else if (event.key === 'Enter' && event.target === event.currentTarget && canVisit) {
          event.preventDefault();
          visit(selected);
        }
      }}
      onKeyUp={(event) => {
        if (arrows.some(([key]) => key === event.key)) move.current(event.key, false, event.code || event.key);
      }}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) {
          (e.currentTarget.querySelector<HTMLElement>('.td-symbols') ?? e.currentTarget).focus();
          pause(false);
        }
      }}
    >
      {village?.symbols(view.zone === 'Gate' && !selected?.entry?.folder ? selected?.entry?.path : undefined)}
      <div className="td-walk-sign" role="status">
        Bramblewick
        {village && view.zone === junction ? (
          <label className="td-walk-footpath">
            <span aria-hidden="true">{selected && sign(selected)}</span>
            <select aria-label="Village footpath" value={view.path} onChange={event => chooseRoad.current(event.target.value)}>
              {plots.map(plot => <option key={plot.key} value={plot.key}>{sign(plot)}</option>)}
            </select>
          </label>
        ) : <strong title={selected?.key}>{selected && sign(selected)}</strong>}
        <small>{checking ? 'Checking road…' : paused && !follow ? 'Walk paused' : view.zone} · {routeCount} {village ? 'footpaths' : routeCount === 1 ? 'road' : 'roads'}</small>
        {follow && <div className="td-coast-pages">
          {follow.phase === 'walking' || follow.phase === 'finding' ? <>
            <small>Following {follow.name}</small>
            <button type="button" onClick={() => interrupt.current()}>Stop</button>
          </> : follow.phase === 'arrived' ? <small>{follow.name} · {follow.reason}</small> : <>
            {follow.phase === 'blocked' && <small>Route unavailable</small>}
            <button type="button" onClick={follow.resume}>Follow {follow.name}</button>
          </>}
        </div>}
        {village && view.zone === junction && village.navigation}
        {village && !view.camera && selected && (
          <div className="td-coast-pages">
            {view.zone !== 'Gate' && <button type="button" onClick={() => jump.current(true)}>Go to gate</button>}
            {view.zone !== junction && <button type="button" onClick={() => jump.current(false)}>Return to square</button>}
            {village.projects && (view.path !== 'hall' || view.zone !== 'Gate') &&
              <button type="button" onClick={() => jump.current(true, 'hall')}>Projects</button>}
            {destination && <small>↓ Turn toward {guide?.to}</small>}
          </div>
        )}
        {origin && <small title={origin}>From {plots.find(plot => plot.key === origin)?.label ?? origin}</small>}
        {!inspectable && !checking && !view.camera && view.zone === 'Gate' && selected?.entry && !selected.entry.folder && (
          <small>{village?.workspace ? 'Workspace file · No Git source view' : 'Inspect files in a thread workspace'}</small>
        )}
      </div>
      <div className="td-walk-compass" aria-hidden="true">
        <div ref={compass}>{['S', 'W', 'N', 'E', 'S'].map((name, i) =>
          <b key={i} style={{ left: (i - 2) * 100 + '%' }}>{name}</b>)}</div>
      </div>
      {characters.map(({ role, actorId, name, threadId, requests, action }) => (
        <button key={actorId} type="button" data-character={role}
          title={(action ? operatorLabels[action] + ' · ' : '') + name + ' · ' + threadId}
          aria-label={'Visit ' + name + ' · ' + role + ' · ' + threadId}
          onClick={() => visitResident(actorId)}>
          {action ? 'You · ' : requests > 0 && '⚑ '}{name}
        </button>
      ))}
      <div className="td-walk-actions">
        {village?.requests}
        {!village && present && (
          <button type="button" title={'Visit ' + present.actor.name} onClick={() => visitResident(present.actor.id)}>
            {requests ? <>Requests <b>{requests}</b></> : 'Visit ' + present.actor.name}
            {linked.length > 1 ? ' · +' + (linked.length - 1) : ''}
          </button>
        )}
        {back && <button type="button" onClick={back}>Return</button>}
        {explore && !checking && !view.camera && view.zone === 'Gate' && selected &&
          <button type="button" onClick={() => explore(selected.key, bookmark.bearing)}>Free roam</button>}
      </div>
      {!village && review && warnings && selected && !checking && view.zone === 'Gate' &&
        <div className="td-coast-card"><CandidateReview review={review} path={selected.key} inspect={inspect} /></div>}
      {village && view.camera === 'harbor' && village.harbor}
      {village && !course && !view.camera && view.zone === 'Gate' && village.gate(view.path, present, to => {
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
              aria-label={label}
              onPointerDown={(event) => {
                event.preventDefault();
                if (event.button !== 0 || checking) return;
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
                if (!event.repeat) move.current(key, true, event.code || event.key);
              }}
              onKeyUp={(event) => {
                if (event.key !== ' ' && event.key !== 'Enter') return;
                event.preventDefault();
                move.current(key, false, event.code || event.key);
              }}
              onClick={(event) => {
                if (event.detail !== 0 || checking) return;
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
          {destination ? '↓ Take the turning · ↑ Continue' : view.zone === junction && routeCount > 1 ? '← → Choose road · ↑ Walk' : '↑ Forward · ↓ Back to junction'}
        </div>
        <div className="td-walk-views" role="group" aria-label="Viewpoints">
          {(['harbor', 'overlook'] as const).map((camera) => (
            <button type="button" key={camera} aria-pressed={view.camera === camera}
              onClick={() => switchView.current(camera)}>
              {camera === 'harbor' ? 'Harbor' : 'Overlook'}
            </button>
          ))}
        </div>
        <div className="td-walk-look"><i /> Drag to look</div>
        <button type="button" onClick={leave} aria-label="Map overview" title="Map (M or Escape)"><kbd>M</kbd> Map</button>
      </div>
      {canVisit && (
        <button className="td-walk-enter" type="button" onClick={() => visit(selected)}>
          {selected.entry?.folder ? 'Enter folder' : 'Inspect file'}
        </button>
      )}
    </div>
  );
}
