import { useLayoutEffect, useRef, useState } from 'react';
import { worldSlots, type WorldMap } from './worldmap.ts';
import type { estate } from './estate.ts';
import { working, type Resident } from './residents.ts';
import type { Plot } from './Repository.tsx';
import type { Vessel } from './harbor.ts';
import type { Look } from './springRoutes.ts';
import type { OperatorAction } from './operator.ts';
import { operatorLabels } from './operatorVisit.ts';
import { walkPeople } from './walkPeople.ts';
import { advance, restorePose, roadBearing, walkOrigin, walkZone, type Road, type RoadBounds, type WalkPose } from './walkRoad.ts';

export type WalkBookmark = {
  pose?: WalkPose;
  route?: RoadBounds & { key: string; generation: string | null };
  bearing?: number;
  look?: Look;
  islands?: boolean;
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
  back?: (() => void) | undefined;
};

const arrows = [
  ['ArrowLeft', '←', 'Previous road or step left'],
  ['ArrowUp', '↑', 'Walk forward'],
  ['ArrowDown', '↓', 'Walk back'],
  ['ArrowRight', '→', 'Next road or step right'],
] as const;

type InputSource = string | number;

export function Walk({
  plots,
  world,
  places,
  checking = false,
  explore,
  graphics,
  bookmark,
  initial,
  exit,
  visit,
  inspectable,
  back,
  traveller,
  operator,
  boats,
  residents,
  visitResident,
}: Props) {
  const root = useRef<HTMLDivElement>(null);
  const move = useRef<(key: string, down: boolean, source: InputSource) => void>(() => {});
  const switchView = useRef<(view: Look['view']) => void>(() => {});
  const keys = useRef(new Map<string, Set<InputSource>>());
  const suspendWalk = useRef<() => void>(() => {});
  const islands = !!bookmark.islands;
  const compass = useRef<HTMLDivElement>(null);
  const [paused, pause] = useState(false);
  const [view, update] = useState({ path: '', zone: '', camera: bookmark.look?.view, origin: undefined as string | undefined });
  const [routeCount, countRoutes] = useState(0);
  const { origin } = view;
  const selected = plots.find((p) => p.key === view.path);
  const shop = !islands && plots.find(p => p.key === origin);
  const linked = selected ? residents(selected).filter(row => row.actor.threadId) : [];
  const characters = walkPeople(traveller, shop ? residents(shop) : [], linked, operator);
  const present = linked.find((r) => r.requests) ?? linked.find(working) ?? linked[0];
  const canVisit =
    !checking && !view.camera && view.zone === 'Gate' &&
    selected &&
    (selected.entry?.folder || (inspectable && selected.key.trim() === selected.key));
  const leave = () => exit(bookmark.pose?.path ?? plots[0]!.key);
  useLayoutEffect(() => {
    const target = root.current!;
    keys.current.clear();
    if (
      document.activeElement === document.body ||
      target.closest('.td-estate')?.contains(document.activeElement)
    )
      target.focus({ preventScroll: true });
  }, [bookmark]);
  useLayoutEffect(() => {
    const target = root.current!;
    const doc = target.ownerDocument;
    const win = doc.defaultView!;
    const pressed = keys.current;
    function releaseKey(key: string, source: InputSource) {
      const sources = pressed.get(key);
      if (!sources?.delete(source) || sources.size) return false;
      return pressed.delete(key);
    }
    suspendWalk.current = () => {
      keys.current.clear();
      pause(true);
    };
    if (checking) {
      move.current = (key, down, source) => { if (!down) releaseKey(key, source); };
      switchView.current = () => {};
      return;
    }
    const slots = places?.() ?? worldSlots(world, 6, bookmark.slots);
    bookmark.slots = slots;
    const origin = walkOrigin(world, plots, slots);
    const roads = origin ? graphics.walk(plots, slots, islands, world)
      .filter(road => slots.has(road.path))
      .sort((a, b) => slots.get(a.path)! - slots.get(b.path)!) : [];
    countRoutes(roads.length);
    if (!roads.length) {
      if (!origin) graphics.overview();
      keys.current.clear();
      delete bookmark.pose;
      delete bookmark.route;
      delete bookmark.bearing;
      move.current = () => {};
      switchView.current = () => {};
      delete bookmark.look;
      update({ path: '', zone: 'No walkable graph routes', camera: undefined, origin });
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
        if (!islands) bookmark.look = { yaw: Math.max(-0.63, Math.min(0.63, yaw)), pitch: bookmark.look?.pitch ?? 0 };
      }
    }
    function remember({ path, id, near, far, length }: Road) {
      const route = world.routes.find(route => route.from === origin && route.to === path ||
        route.to === origin && route.from === path);
      const edges = route?.edges.map(({ source, target, kind, authority }) =>
        JSON.stringify([source, target, kind, authority])).sort();
      const key = JSON.stringify([islands, origin, path, id, route?.id, edges]);
      return { key, generation: world.generation, path, near, far, length };
    }
    const previous = bookmark.route;
    bookmark.route = remember(road);
    const sameRoute = previous !== undefined && previous.key === bookmark.route.key;
    if (!sameRoute || previous.generation !== world.generation || !target.contains(doc.activeElement) || doc.hidden)
      pressed.clear();
    if (!sameRoute && bookmark.pose) delete bookmark.look;
    let pose: WalkPose = sameRoute && bookmark.pose ? restorePose(bookmark.pose, previous, road)
      : { path: road.path, distance: 0, side: 0, facing: 1 };
    let last = 0,
      frame: number | undefined,
      phase = 0,
      shown = '';
    function paint() {
      bookmark.pose = pose;
      const angle = graphics.step(pose, phase, bookmark.look);
      const bearing = typeof angle === 'number' ? angle : roadBearing(road);
      if (bearing !== undefined && Number.isFinite(bearing)) bookmark.bearing = bearing;
      else delete bookmark.bearing;
      if (compass.current && typeof angle === 'number')
        compass.current.style.transform = 'translateX(' + (-angle * 200 / Math.PI) + '%)';
      const zone = walkZone(road, pose.distance);
      const camera = bookmark.look?.view;
      const key = (camera ?? 'street') + ':' + zone + ':' + pose.path;
      if (shown !== key) {
        update({ path: pose.path, zone, camera, origin });
        shown = key;
      }
    }
    let pointer: number | undefined;
    let x = 0, y = 0;
    function grab(event: PointerEvent) {
      if (islands || event.target !== target || event.button !== 0 || pointer !== undefined) return;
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
      if (doc.hidden || !target.contains(doc.activeElement)) return suspend();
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
      pose = next;
      paint();
      frame = win.requestAnimationFrame(tick);
    }
    switchView.current = (view) => {
      target.focus({ preventScroll: true });
      if (view && view !== bookmark.look?.view) bookmark.look = { view, yaw: 0, pitch: 0 };
      else delete bookmark.look;
      stop();
    };
    move.current = (key, down, source) => {
      if (!down) {
        if (!releaseKey(key, source)) return;
        if (!pressed.size) stop();
        else if (frame === undefined) {
          last = win.performance.now();
          frame = win.requestAnimationFrame(tick);
        }
        return;
      }
      if (doc.hidden || !target.contains(doc.activeElement)) return;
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
        const index = roads.indexOf(road) + (key === 'ArrowRight' ? 1 : -1);
        road = roads[(index + roads.length) % roads.length]!;
        bookmark.route = remember(road);
        delete bookmark.look;
        pose = { path: road.path, distance: 0, side: 0, facing: 1 };
        paint();
        return;
      }
      pressed.set(key, new Set([source]));
      if (frame === undefined) {
        last = win.performance.now() - 16;
        step(last + 16);
      }
    };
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
      target.removeEventListener('pointerdown', grab);
      target.removeEventListener('pointermove', turn);
      target.removeEventListener('lostpointercapture', release);
    };
  }, [plots, graphics, bookmark, initial, islands, places, world, checking]);
  useLayoutEffect(() => {
    const target = root.current!;
    const doc = target.ownerDocument;
    const win = doc.defaultView!;
    const suspend = () => suspendWalk.current();
    win.addEventListener('blur', suspend);
    doc.addEventListener('visibilitychange', suspend);
    target.addEventListener('focusout', suspend);
    const observer =
      typeof IntersectionObserver === 'function'
        ? new IntersectionObserver(([entry]) => {
            if (!entry?.isIntersecting) suspend();
          })
        : null;
    observer?.observe(target);
    return () => {
      win.removeEventListener('blur', suspend);
      doc.removeEventListener('visibilitychange', suspend);
      target.removeEventListener('focusout', suspend);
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
      aria-label="Walk the repository"
      aria-busy={checking}
      tabIndex={0}
      data-zone={view.zone}
      data-islands={islands}
      onFocus={() => pause(false)}
      onKeyDown={(event) => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
        if (arrows.some(([key]) => key === event.key)) {
          event.preventDefault();
          if (!event.repeat) move.current(event.key, true, event.code || event.key);
        } else if (event.key === 'Escape' || event.key === 'm' || event.key === 'M') {
          event.preventDefault();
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
          e.currentTarget.focus();
          pause(false);
        }
      }}
    >
      <div className="td-walk-sign" role="status">
        Bramblewick
        <strong title={selected?.key}>{selected?.label}</strong>
        <small>{checking ? 'Checking road…' : paused ? 'Walk paused' : view.zone} · {routeCount} {routeCount === 1 ? 'road' : 'roads'}</small>
        {origin && <small title={origin}>From {plots.find(plot => plot.key === origin)?.label ?? origin}</small>}
        {!inspectable && !checking && !view.camera && view.zone === 'Gate' && selected?.entry && !selected.entry.folder && (
          <small>Inspect files in a thread workspace</small>
        )}
      </div>
      {!islands && <div className="td-walk-compass" aria-hidden="true">
        <div ref={compass}>{['S', 'W', 'N', 'E', 'S'].map((name, i) =>
          <b key={i} style={{ left: (i - 2) * 100 + '%' }}>{name}</b>)}</div>
      </div>}
      {characters.map(({ role, actorId, name, threadId, requests, action }) => (
        <button key={actorId} type="button" data-character={role}
          title={(action ? operatorLabels[action] + ' · ' : '') + name + ' · ' + threadId}
          aria-label={'Visit ' + name + ' · ' + role + ' · ' + threadId}
          onClick={() => visitResident(actorId)}>
          {action ? 'You · ' : requests > 0 && '⚑ '}{name}
        </button>
      ))}
      <div className="td-walk-actions">
        {present && (
          <button type="button" title={'Visit ' + present.actor.name} onClick={() => visitResident(present.actor.id)}>
            {requests ? <>Requests <b>{requests}</b></> : 'Visit ' + present.actor.name}
            {linked.length > 1 ? ' · +' + (linked.length - 1) : ''}
          </button>
        )}
        {back && <button type="button" onClick={back}>Return</button>}
        {explore && !checking && !view.camera && view.zone === 'Gate' && selected &&
          <button type="button" onClick={() => explore(selected.key, bookmark.bearing)}>Free roam</button>}
      </div>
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
                if (event.detail !== 0) return;
                move.current(key, true, 'click');
                move.current(key, false, 'click');
              }}
            >
              {text}
            </button>
          ))}
        </div>
        <div className="td-walk-hint">
          {view.zone === 'Graph junction' && routeCount > 1 ? 'Choose road · ↑ Walk' : '↑ Forward · ↓ Back to junction'}
        </div>
        {!islands && <div className="td-walk-views" role="group" aria-label="Viewpoints">
          {(['harbor', 'overlook'] as const).map((camera) => (
            <button type="button" key={camera} aria-pressed={view.camera === camera}
              onClick={() => switchView.current(camera)}>
              {camera === 'harbor' ? 'Harbor' : 'Overlook'}
            </button>
          ))}
        </div>}
        {!islands && <div className="td-walk-look"><i /> Drag to look</div>}
        <button type="button" onClick={leave} aria-label="Map overview" title="Map (M or Escape)"><kbd>M</kbd> Map</button>
        <button type="button" onClick={() => {
          root.current?.focus({ preventScroll: true });
          bookmark.islands = !islands;
          delete bookmark.look;
          if (bookmark.pose) bookmark.pose = { ...bookmark.pose, distance: 0, side: 0, facing: 1 };
          keys.current.clear();
          update({ path: view.path, zone: 'Graph junction', camera: undefined, origin });
        }}>{islands ? 'Street' : 'Islands'}</button>
      </div>
      {canVisit && (
        <button className="td-walk-enter" type="button" onClick={() => visit(selected)}>
          {selected.entry?.folder ? 'Enter folder' : 'Inspect file'}
        </button>
      )}
    </div>
  );
}
