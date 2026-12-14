import { type RefCallback, useCallback, useEffect, useMemo, useLayoutEffect, useRef, useState } from 'react';
import { actorLabel, actorStatus } from '../model.ts';
import { operatorLabels } from './operatorVisit.ts';
import { StreetGuide } from './StreetGuide.tsx';
import { neighborhoods, working, type Resident } from './residents.ts';
import { destinations, workName, workScope, workStatus, checkoutLabel, type Destination } from './work.ts';
import type { mountWorld } from './world.ts';
import { Doorstep } from './Doorstep.tsx';
import { homeFor, observations } from './history.ts';
import { PlaybackBar } from './PlaybackBar.tsx';
import {
  pauseReplay, playReplay, reconstruct, replayFrame, retained, timeline, type Replay,
} from './playback.ts';
import { useWatch } from './useWatch.ts';
import { CheckDetails, Excursions, useOrchard, WorkRoutes } from './Orchard.tsx';
import { region } from './region.ts';
import { tipLabel, boatWear, wearNames, wearGuide } from './wear.ts';
import { squadHash } from '../layout.ts';
import type { Actor, ProjectWork } from '../model.ts';
import type { WorldView } from './world.ts';
import './Village.css';

interface VillageProps {
  streets: readonly (readonly Resident[])[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  walkToRepository?: (() => void) | undefined;
  onShowRequests?: (trigger: HTMLButtonElement) => void;
  requestTriggerRef?: RefCallback<HTMLButtonElement>;
  onUnavailable: () => void;
  stale: boolean;
  subtitle?: string;
  scope?: string;
  projectWork?: ProjectWork | undefined;
  visitFile?: ((path: string) => void) | undefined;
  inspect?: ((actor: Actor, path: string) => void) | undefined;
  discriminators: ReadonlyMap<string, string>;
  omissions: string;
  partialRoster?: boolean;
}
type Scene = ReturnType<typeof mountWorld>;
type Recording = Replay & { readonly speed: number };

function workPinScopes(places: ReadonlyMap<string, Destination>) {
  const groups = new Map<string, Destination['item'][]>();
  for (const { item } of places.values()) {
    const name = workName(item);
    const group = groups.get(name);
    if (group) group.push(item);
    else groups.set(name, [item]);
  }
  const labels = new Map<string, string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const scopes = [...new Set(group.map(workScope))].sort();
    if (scopes.length < 2) continue;
    // The map reserves 78px per pin. Prefer the repository, then an owner or
    // host whose visible prefix distinguishes it from every other scope.
    const parts = scopes.map(scope => scope.split('/').reverse());
    const counts = new Map<string, number>();
    for (const scope of parts) {
      for (const part of new Set(scope.map(value => value.slice(0, 10)))) {
        counts.set(part, (counts.get(part) ?? 0) + 1);
      }
    }
    const hints = new Map(scopes.map((scope, index) => {
      const hint = parts[index]!.find(part => part && counts.get(part.slice(0, 10)) === 1);
      return [scope, hint ?? `${index + 1} · ${scope}`] as const;
    }));
    for (const item of group) labels.set(item.id, hints.get(workScope(item))!);
  }
  return labels;
}

function startReplay(replay: Replay, speed: number): Recording {
  const playing = playReplay(replay);
  if (playing.clock.state !== 'playing' || speed === 1) return { ...playing, speed };
  const now = performance.now();
  return { ...playing, speed, clock: { state: 'playing', advanceAt: now + (playing.clock.advanceAt - now) / speed } };
}

function stopReplay(recording: Recording): Recording {
  const paused = pauseReplay(recording);
  if (paused === recording || paused.clock.state !== 'paused') return recording;
  return { ...paused, speed: recording.speed, clock: { state: 'paused', remaining: paused.clock.remaining * recording.speed } };
}

const icons = {
  zoomIn: 'M5 12h14M12 5v14',
  zoomOut: 'M5 12h14',
  home: 'M3 10V4h6m6 0h6v6M3 14v6h6m6 0h6v-6 M9 12a3 3 0 1 0 6 0 3 3 0 1 0-6 0',
  links:
    'M10 5a2 2 0 1 0 4 0 2 2 0 1 0-4 0M3 19a2 2 0 1 0 4 0 2 2 0 1 0-4 0M17 19a2 2 0 1 0 4 0 2 2 0 1 0-4 0M12 7v5M5 17v-5h14v5',
  pause: 'M8 5v14m8-14v14',
  play: 'M6 4 20 12 6 20Z',
};
function Icon({ name }: { name: keyof typeof icons }) {
  return (
    <svg
      aria-hidden="true"
      width="17"
      height="17"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2"
    >
      <path d={icons[name]} />
    </svg>
  );
}

export function Village({
  streets,
  selectedId,
  onSelect,
  onShowRequests,
  requestTriggerRef,
  onUnavailable,
  stale,
  subtitle,
  scope,
  walkToRepository,
  inspect,
  visitFile,
  projectWork,
  discriminators,
  omissions,
  partialRoster = false,
}: VillageProps) {
  const habitat = region(squadHash(scope ?? 'Bramblewick'));
  const live = scope !== 'codex-replay';
  const town = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLCanvasElement>(null);
  const graphics = useRef<Scene | null>(null);
  const replayWasOpen = useRef(false);
  const [view, show] = useState<WorldView | null>(null);
  const tags = view?.tags ?? [];
  const far = view?.level === 'district';
  const people = useMemo(() => streets.flat(), [streets]);
  const [recording, setRecording] = useState<Recording | null>(null);
  const [replayNotice, setReplayNotice] = useState<string | null>(null);
  const actors = useMemo(() => new Map(people.map(({ actor }) => [actor.id, actor])), [people]);
  const moments = useMemo(() => timeline(people), [people]);
  const replay = useMemo(
    () => (!stale && recording && retained(recording.moments, moments) ? recording : null),
    [recording, stale, moments],
  );
  const replayMoment = replay?.moments[replay.index];
  const replayMoments = replay?.moments;
  const replayIndex = replay?.index;
  const replayPlaying = replay?.clock.state === 'playing';
  useEffect(() => {
    if (!recording || replay) return;
    setRecording(null);
    setReplayNotice(stale ? 'Replay stopped because observations are stale.' : 'Replay stopped because recorded activity changed.');
  }, [recording, replay, stale]);
  useEffect(() => {
    setRecording(null);
    setReplayNotice(null);
  }, [selectedId, scope]);
  const sceneStreets = useMemo(
    () => (replayMoments && replayIndex !== undefined ? reconstruct(streets, replayMoments, replayIndex) : streets),
    [replayMoments, replayIndex, streets],
  );
  useEffect(() => {
    if (!replay || replay.clock.state !== 'playing') return;
    const region = town.current!;
    const doc = region.ownerDocument;
    const stop = () => setRecording((current) => (current === replay ? stopReplay(replay) : current));
    const visibility = () => {
      if (doc.hidden) stop();
    };
    if (doc.hidden) return stop();
    doc.addEventListener('visibilitychange', visibility);
    const observer =
      typeof IntersectionObserver === 'function'
        ? new IntersectionObserver(([entry]) => {
            if (entry && !entry.isIntersecting) stop();
          })
        : null;
    observer?.observe(region);
    const timer = setTimeout(() => {
      if (doc.hidden) return stop();
      setRecording((current) => {
        if (current !== replay) return current;
        const next = replay.index + 1;
        return next < replay.moments.length
          ? startReplay(replayFrame(replay.moments, next), replay.speed)
          : { ...replay, clock: { state: 'finished' } };
      });
    }, Math.max(0, replay.clock.advanceAt - performance.now()));
    return () => {
      clearTimeout(timer);
      doc.removeEventListener('visibilitychange', visibility);
      observer?.disconnect();
    };
  }, [replay]);
  const pages = useMemo(() => neighborhoods(sceneStreets), [sceneStreets]);
  const pins = new Map(tags.map((t) => [t.key, { left: t.x, top: t.y }]));
  const [historyAt, rewind] = useState<{ actor: string; id: string | null; path: string | null } | null>(null);
  const orchard = useOrchard(stale);
  const places = useMemo(
    () => (replay ? new Map<string, Destination>() : destinations(streets, orchard.value?.issues)),
    [replay, streets, orchard.value],
  );
  const pinScopes = useMemo(() => workPinScopes(places), [places]);
  const areaCount = pages.filter((p) => p.area.first === p.index).length;
  const [visiting, setVisiting] = useState<string | null>(null);
  const spot = visiting === null ? undefined : places.get(visiting);

  const [anchor, setAnchor] = useState(() => {
    if (streets.length <= 2) return null;
    const people = streets.flat();
    return (people.find((r) => r.requests > 0) ?? people.find(working))?.actor.id ?? null;
  });
  const [paused, pause] = useState(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const [links, toggleLinks] = useState(false);
  const [loaded, setLoaded] = useState<Scene | null>(null);
  const ready = loaded !== null;
  const focus = streets.findIndex((rows) => rows.some((r) => r.actor.id === selectedId));
  const page = streets.findIndex((rows) => rows.some((r) => r.actor.id === anchor));
  const index = focus < 0 ? Math.max(0, page) : focus;
  const residents = streets[index] ?? [];
  useEffect(() => {
    if (focus >= 0) setAnchor(selectedId);
  }, [focus, selectedId]);
  useEffect(() => {
    if (!spot || selectedId) setVisiting(null);
  }, [spot, selectedId]);
  const chosen = residents.find((a) => a.actor.id === selectedId);
  const history = useMemo(() => (chosen ? observations(chosen.actor) : []), [chosen]);
  const position =
    historyAt && historyAt.actor === selectedId
      ? historyAt.id === null
        ? 0
        : history.findIndex((f) => f.id === historyAt.id && f.path === historyAt.path) + 1
      : history.length;
  const count = position === 0 && historyAt?.id ? history.length : position;
  const scrubbing = count < history.length;
  const operator = live && !stale && !replay && !scrubbing ? projectWork?.operator : undefined;
  const owner = operator && actors.get(operator.actorId);
  const hostActor = owner?.threadId ? owner : undefined;
  const target = operator?.targetActorId && actors.get(operator.targetActorId);
  const targetActor = target && target.threadId ? target : hostActor;
  const localVisit = operator?.state === 'focused' ? spot?.item : undefined;
  const action = localVisit?.kind ?? operator?.state;
  const destinationId = localVisit?.id ?? operator?.destinationId;
  const atWork = destinationId && places.get(destinationId);
  const operatorScope = atWork && pinScopes.get(atWork.item.id);
  useLayoutEffect(() => {
    if (!loaded || !hostActor || !action) return;
    loaded.presence({
      actorId: hostActor.id,
      state: action,
      ...(targetActor && targetActor !== hostActor && { targetActorId: targetActor.id }),
      ...(destinationId && { destinationId }),
    });
    return () => loaded.presence();
  }, [loaded, hostActor, action, targetActor, destinationId]);
  const watch = useWatch(people, !live || paused || stale || !!replay || scrubbing || !ready, selectedId, host);
  const frame = replay?.actor ?? watch.shot?.actor ?? chosen?.actor.id ?? null;
  const visible = useMemo(
    () =>
      scrubbing && !replay
        ? streets.map((rows) =>
            rows.map((r) =>
              r === chosen
                ? {
                    ...r,
                    home: homeFor(r.actor, history.slice(0, count)),
                    tip: undefined,
                    active: [],
                    requests: 0,
                    actor: {
                      ...r.actor,
                      files: history.slice(0, count),
                      status: null,
                      settled: false,
                      quiet: false,
                    },
                  }
                : r,
            ),
          )
        : sceneStreets,
    [replay, scrubbing, sceneStreets, streets, chosen, history, count],
  );
  useEffect(() => rewind(null), [selectedId]);
  const travelStreet = useRef<(index: number, fit: boolean) => void>(() => {});
  const navigation = useRef(0);
  useLayoutEffect(() => {
    navigation.current++;
  }, [selectedId, scope]);
  const captionHeading = useRef<HTMLHeadingElement>(null);
  const resetButton = useRef<HTMLButtonElement>(null);
  const restoreCaptionFocus = useRef(false);
  const captionLink = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return;
    return () => {
      if (button.ownerDocument.activeElement === button) restoreCaptionFocus.current = true;
    };
  }, []);
  useLayoutEffect(() => {
    if (!restoreCaptionFocus.current) return;
    restoreCaptionFocus.current = false;
    (captionHeading.current ?? resetButton.current)?.focus();
  });
  const select = useRef(onSelect);
  function seek(index: number | null) {
    watch.stop();
    navigation.current++;
    rewind(null);
    setVisiting(null);
    if (index === null) {
      setRecording(null);
      return;
    }
    const window = replay?.moments ?? moments;
    if (!stale && ready && window[index]) {
      setReplayNotice(null);
      setRecording({ ...replayFrame(window, index), speed: replay?.speed ?? 1 });
    }
  }
  function toggleReplay() {
    if (!replay || host.current?.ownerDocument.hidden) return;
    setRecording(replayPlaying ? stopReplay(replay) : startReplay(replay, replay.speed));
  }
  function changeReplaySpeed(speed: number) {
    setRecording((current) => {
      if (!current || current.speed === speed) return current;
      return current.clock.state === 'playing'
        ? startReplay(stopReplay(current), speed)
        : { ...current, speed };
    });
  }
  const unavailable = useRef(onUnavailable);
  function follow(id: string) {
    if (replay) return;
    navigation.current++;
    setVisiting(null);
    setAnchor(id);
    onSelect(id);
  }
  const travel = useRef<(id: string) => void>(() => {});
  const visit = (id: string) => {
    if (replay) return;
    navigation.current++;
    if (selectedId) onSelect(selectedId);
    setVisiting(id);
  };
  function explore() {
    if (!projectWork) return;
    const start = navigation.current;
    void orchard.request(projectWork.readIssues, (fresh) => {
      if (orchard.value || navigation.current !== start) return;
      const first = fresh.issues.find((i) => !places.has(i.id)) ?? fresh.issues[0];
      if (first) travel.current(first.id);
    });
  }
  useLayoutEffect(() => {
    select.current = follow;
    travel.current = visit;
    travelStreet.current = walk;
    unavailable.current = onUnavailable;
  });
  useLayoutEffect(() => {
    if (!loaded || !ready) return;
    loaded.update(
      visible,
      frame,
      links && !replayMoment,
      paused || (!!replayMoment && !replayPlaying) || scrubbing,
      stale,
      places,
      spot?.item.id ?? null,
      replayMoment ? { moment: replayMoment, reducedMotion: paused } : undefined,
    );
    if (replayWasOpen.current && !replayMoment && !frame) loaded.reset();
    replayWasOpen.current = !!replayMoment;
  }, [visible, frame, links, paused, replayMoment, replayPlaying, scrubbing, stale, ready, loaded, places, spot, destinationId]);
  useEffect(() => {
    const canvas = host.current!;
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    function motionChanged() {
      pause(media.matches);
      if (media.matches) setRecording((current) => current && stopReplay(current));
    }
    media.addEventListener('change', motionChanged);
    let closed = false;
    function fallback() {
      if (!closed) unavailable.current();
    }
    canvas.addEventListener('webglcontextlost', fallback);
    async function mount() {
      const { mountWorld } = await import('./world.ts');
      if (closed) return;
      graphics.current = mountWorld(
        canvas,
        show,
        (id) => select.current(id),
        (id) => travel.current(id),
        (index, fit) => travelStreet.current(index, fit),
        squadHash(scope ?? 'Bramblewick'),
      );
      setLoaded(graphics.current);
    }
    void mount().catch(fallback);
    return () => {
      closed = true;
      media.removeEventListener('change', motionChanged);
      canvas.removeEventListener('webglcontextlost', fallback);
      graphics.current?.close();
      graphics.current = null;
    };
  }, [scope]);
  function walk(next: number, fit = false) {
    if (replay) {
      setRecording(stopReplay(replay));
      graphics.current?.visit(next, fit);
      return;
    }
    navigation.current++;
    setVisiting(null);
    graphics.current?.visit(next, fit);
    setAnchor(streets[next]?.[0]?.actor.id ?? null);
    if (chosen) onSelect(chosen.actor.id);
  }
  function reset() {
    watch.stop();
    setRecording(null);
    navigation.current++;
    if (!replay && chosen) onSelect(chosen.actor.id);
    setVisiting(null);
    graphics.current?.reset();
  }
  return (
    <>
      <div
        ref={town}
        className="td-town"
        data-ready={ready}
        data-world="true"
        onKeyDown={(e) => {
          if (e.key !== 'Escape') return;
          if (captionHeading.current?.parentElement?.contains(e.target as Node)) resetButton.current?.focus();
          reset();
        }}
      >
        <div
          className="td-town-viewport"
          onPointerDown={() => navigation.current++}
          onWheel={() => navigation.current++}
        >
          <canvas ref={host} aria-hidden="true" />
          {!ready && (
            <span className="td-town-loading" role="status">
              Opening the village…
            </span>
          )}
          <div className="td-town-title">
            <strong>Bramblewick</strong>
            {hostActor && targetActor && action && (
              <button type="button" className="td-town-operator"
                aria-pressed={atWork ? atWork === spot : targetActor.id === selectedId}
                title={atWork
                  ? 'Visit ' + atWork.item.key + (operatorScope ? ' · ' + workScope(atWork.item) : '')
                  : 'Visit your T3 thread'}
                onClick={() => atWork ? visit(atWork.item.id) : follow(targetActor.id)}>
                {atWork && operatorScope
                  ? `${atWork.item.key} · ${operatorScope} · ${operatorLabels[action]}`
                  : `${operatorLabels[action]} · ${atWork ? atWork.item.key : actorLabel(targetActor, discriminators)}`}
              </button>
            )}
            <span className="td-town-region">{habitat.title}</span>
            {(replay || watch.watching || subtitle || far || !people.length || spot || streets.length !== 1) && <span>
              {replay
                ? 'Replay'
                : watch.watching
                  ? 'Watching live'
                  : subtitle
                    ? subtitle
                    : far
                      ? areaCount + ' neighborhoods · ' + people.length + ' homes'
                      : !people.length || spot?.residents.length === 0
                        ? 'The orchard'
                        : spot?.item.kind === 'pr'
                          ? 'The harbor'
                          : spot
                            ? 'Linked garden'
                            : 'Street ' + (index + 1) + ' of ' + streets.length}
            </span>}
            {!replay && view && (
              <p className="td-town-map-counts">
                {view.detailed} visible · {view.residents - view.detailed}{' '}
                {view.level === 'home' ? 'outside view' : 'folded'} · {omissions}
              </p>
            )}
          </div>
          <div className="td-town-tools">
            {!replay && live && walkToRepository && <button type="button" onClick={walkToRepository}
              aria-label="Walk the repository">Walk</button>}
            {!replay && (
              <button
                type="button"
                aria-label="Delegation links"
                aria-pressed={links}
                title="Delegation links"
                onClick={() => toggleLinks(!links)}
              >
                <Icon name="links" />
              </button>
            )}
            <button
              type="button"
              aria-label={paused ? 'Resume animation' : 'Pause animation'}
              title={paused ? 'Resume animation' : 'Pause animation'}
              onClick={() => pause(!paused)}
            >
              <Icon name={paused ? 'play' : 'pause'} />
            </button>
          </div>
          {visible
            .flat()
            .filter((r) => pins.has(r.actor.id))
            .map(({ actor, active, requests }) => {
              const label = actorLabel(actor, discriminators);
              if (replay) {
                return (
                  <span key={actor.id} className="td-town-label" style={pins.get(actor.id)}>
                    <span>{label}</span>
                  </span>
                );
              }
              return (
                <button
                  type="button"
                  key={actor.id}
                  ref={captionLink}
                  className="td-town-label"
                  aria-pressed={actor.id === selectedId}
                  title={[label, ...active.map((o) => o.label)].join(' · ')}
                  aria-label={[
                    label,
                    actorStatus(actor),
                    ...(active.length ? [active.length + ' active operations'] : []),
                    ...(requests ? [requests + ' pending requests'] : []),
                  ].join(', ')}
                  style={pins.get(actor.id)}
                  onClick={() => {
                    follow(actor.id);
                  }}
                >
                  <span>
                    <span>{actor.name}</span>
                    {active.length > 0 && <b>{active.length}</b>}
                    {requests > 0 && <i>!</i>}
                  </span>
                  {discriminators.has(actor.id) && <small>{discriminators.get(actor.id)}</small>}
                </button>
              );
            })}
          {tags
            .filter((t) => t.key.startsWith('street:'))
            .map((t) => {
              const page = pages[Number(t.key.slice(7))];
              if (!page) return null;
              const summary = far ? page.area : page;
              return (
                <button
                  key={t.key}
                  type="button"
                  className="td-town-work td-town-pin"
                  style={pins.get(t.key)}
                  onClick={() => walk(page.index, far)}
                  aria-label={
                    (far
                      ? 'Neighborhood of ' + page.area.size + ' residents'
                      : 'Visit street ' + (page.index + 1)) +
                    (summary.requests ? `, ${summary.requests} pending request${summary.requests === 1 ? '' : 's'}` : '')
                  }
                >
                  {far ? page.area.size : 'St. ' + (page.index + 1)}
                  {summary.active > 0 ? ' · ' + summary.active + ' active' : ''}
                  {summary.requests > 0 ? ' · ! ' + summary.requests : ''}
                </button>
              );
            })}
          {[...places.values()]
            .filter(({ item }, i) => i < 24 || pins.has('work:' + item.id))
            .map(({ item }) => (
              <button
                key={item.id}
                type="button"
                ref={pins.has('work:' + item.id) ? captionLink : null}
                hidden={!pins.has('work:' + item.id)}
                className="td-town-work"
                data-kind={item.kind}
                style={pins.get('work:' + item.id)}
                aria-label={workName(item) + ' · ' + workScope(item)}
                title={[workScope(item), item.title, workStatus(item)].filter(Boolean).join(' · ')}
                aria-pressed={spot?.item.id === item.id}
                onClick={() => visit(item.id)}
              >
                {workName(item)}
                {pinScopes.has(item.id) && <small> {pinScopes.get(item.id)}</small>}
              </button>
            ))}
          <div className="td-town-camera">
            <button type="button" aria-label="Zoom out" onClick={() => graphics.current?.zoom(0.8)}>
              <Icon name="zoomOut" />
            </button>
            <button ref={resetButton} type="button" aria-label="Reset view" onClick={reset}>
              <Icon name="home" />
            </button>
            <button type="button" aria-label="Zoom in" onClick={() => graphics.current?.zoom(1.25)}>
              <Icon name="zoomIn" />
            </button>
          </div>
          {!chosen && !spot && streets.length !== 2 && (
            <span className="td-town-hint">
              {people.length ? 'Drag to explore · Scroll or pinch to zoom' : 'No agents in this view'}
            </span>
          )}
        </div>
        {(people.length > 0 || replayNotice) && (
          <PlaybackBar
            replay={replay}
            speed={replay?.speed ?? 1}
            changeSpeed={changeReplaySpeed}
            notice={replayNotice}
            live={live}
            seek={seek}
            focusActor={(actor) => {
              if (replay) setRecording({ ...stopReplay(replay), actor });
            }}
            toggleReplay={toggleReplay}
            replayDisabled={stale || !ready}
            watching={watch.watching}
            shot={watch.shot}
            toggle={() => {
              if (watch.watching) watch.stop();
              else {
                navigation.current++;
                setVisiting(null);
                watch.start();
              }
            }}
            disabled={paused || stale || scrubbing || !ready || !people.length}
            actors={actors}
            discriminators={discriminators}
            available={moments.length > 0}
          />
        )}
        <div className="td-town-world-menus">
        {!replay && (projectWork || places.size > 0) && <details>
          <summary>Explore</summary>
          <div className="td-town-menu-content"><Excursions
            explore={explore}
            places={places}
            visit={visit}
            selected={spot?.item.id ?? null}
            source={projectWork}
            partialRoster={partialRoster}
            orchard={orchard}
            stale={stale}
          /></div>
        </details>}
        {!replay && streets.length > 1 && <details>
          <summary>Streets</summary>
          <div className="td-town-menu-content"><StreetGuide
            streets={streets}
            index={index}
            walk={walk}
            discriminators={discriminators}
            stale={stale}
          /></div>
        </details>}
        </div>
        {replay || watch.watching ? null : spot ? (
          <div className="td-town-caption td-town-destination" aria-live="polite">
            <h3 ref={captionHeading} tabIndex={-1} title={spot.item.title ?? workScope(spot.item)}>
              {workScope(spot.item)} · {workName(spot.item)}
            </h3>
            {spot.item.title && <span>{spot.item.title}</span>}
            <span>
              {spot.item.kind === 'pr' && spot.item.snapshot ? 'Saved snapshot · ' : ''}
              {stale ? 'Stale · ' : ''}
              {workStatus(spot.item)}
            </span>
            {spot.item.kind === 'pr' && spot.item.snapshot && (
              <time dateTime={spot.item.snapshot.syncedAt}>
                Synced {new Date(spot.item.snapshot.syncedAt).toLocaleString()}
              </time>
            )}
            {spot.item.kind === 'pr' && spot.item.snapshot?.state === 'open' && (
              <span title={wearGuide}>
                {boatWear(spot.item).days === null
                  ? 'Update age unknown'
                  : [
                      wearNames[boatWear(spot.item).level],
                      boatWear(spot.item).days + ' days since update at sync',
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                {spot.item.snapshot.linesChanged !== undefined && (
                  <> · {spot.item.snapshot.linesChanged.toLocaleString()} lines changed</>
                )}
                {spot.item.snapshot.rebaseRequired && ' · Rebase required'}
              </span>
            )}
            {spot.item.kind === 'issue' && (
              <span>
                {spot.residents.length ? 'Linked in this squad' : partialRoster || stale
                            ? 'No link observed · incomplete roster' : 'No link in this squad'}
                {spot.item.stateName && orchard.value && (
                  <>
                    {' '}
                    ·{' '}
                    <time dateTime={orchard.value.observedAt}>
                      Read {new Date(orchard.value.observedAt).toLocaleString()}
                    </time>
                  </>
                )}
              </span>
            )}
            <WorkRoutes destination={spot} places={places} visit={visit} />
            {spot.item.kind === 'pr' && projectWork && (
              <CheckDetails
                key={JSON.stringify([
                  spot.item.id,
                  spot.item.snapshot?.syncedAt,
                  projectWork.linkedHere?.includes(spot.item.id),
                ])}
                item={spot.item}
                source={projectWork}
                stale={stale}
              />
            )}
            <div>
              {spot.residents.map((actor) => (
                <button key={actor.id} ref={captionLink} type="button" onClick={() => follow(actor.id)}>
                  {actorLabel(actor, discriminators)}
                </button>
              ))}
            </div>
          </div>
        ) : chosen ? (
          <div className="td-town-caption" aria-live="polite">
            <h3 ref={captionHeading} tabIndex={-1}>
              {actorLabel(chosen.actor, discriminators)} · {chosen.actor.provider}
            </h3>
            {chosen.actor.checkout && <span>{checkoutLabel(chosen.actor)}</span>}
            {!scrubbing && !stale && chosen.tip && (
              <span title={wearGuide}>
                {tipLabel(chosen.tip.value, chosen.tip.observed, chosen.tip.baseline)}
              </span>
            )}
            {!scrubbing && chosen.actor.work?.length ? (
              <div>
                {chosen.actor.work.map((item) => (
                  <button key={item.id} ref={captionLink} type="button" aria-label={workName(item) + ' · ' + workScope(item)} title={workScope(item)} onClick={() => visit(item.id)}>
                    {workName(item)}{pinScopes.has(item.id) && ' · ' + workScope(item)}
                  </button>
                ))}
              </div>
            ) : null}
            {!scrubbing && chosen.active.length > 0 && (
              <span>{chosen.active.map((o) => o.label).join(' · ')}</span>
            )}
            {!scrubbing && chosen.requests > 0 && (
              <span>
                {chosen.requests} pending {chosen.requests === 1 ? 'request' : 'requests'}
                {onShowRequests && (
                  <button type="button" ref={requestTriggerRef} onClick={(event) => onShowRequests(event.currentTarget)}>
                    Show requests
                  </button>
                )}
              </span>
            )}
            {!scrubbing && !chosen.requests && !chosen.active.length && (
              <span>{actorStatus(chosen.actor)}</span>
            )}
            <Doorstep
              row={chosen}
              people={people}
              stale={stale}
              discriminators={discriminators}
              history={history}
              count={count}
              seek={(n) =>
                rewind(
                  n === history.length
                    ? null
                    : {
                        actor: chosen.actor.id,
                        id: history[n - 1]?.id ?? null,
                        path: history[n - 1]?.path ?? null,
                      },
                )
              }
              follow={(id) => {
                restoreCaptionFocus.current = true;
                follow(id);
              }}
              inspect={inspect}
              visitFile={replay ? undefined : visitFile}
            />
          </div>
        ) : streets.length === 2 ? (
          <div className="td-town-pages">
            <button
              type="button"
              aria-label="Previous street"
              disabled={index === 0}
              onClick={() => walk(index - 1)}
            >
              ‹
            </button>
            <span>
              {index + 1} / {streets.length}
            </span>
            <button
              type="button"
              aria-label="Next street"
              disabled={index === streets.length - 1}
              onClick={() => walk(index + 1)}
            >
              ›
            </button>
          </div>
        ) : null}
      </div>
    </>
  );
}
