import { lazy, Suspense, type Ref, type RefCallback, type ReactNode, useCallback, useEffect, useId, useMemo, useLayoutEffect, useRef, useState } from 'react';
import { agentWord, needsYou, stateWords } from '../agentState.ts';
import { actorLabel, providerName } from '../model.ts';
import { residentStatus, residentThread } from './walkPeople.ts';
import { operatorLabels } from './operatorVisit.ts';
import { StreetGuide } from './StreetGuide.tsx';
import { matchLabel, neighborhoods, working, type Resident } from './residents.ts';
import { destinations, unlinkedWork, workName, workScope, workStatus, checkoutLabel, type Destination } from './work.ts';
import type { mountWorld } from './world.ts';
import { Doorstep } from './Doorstep.tsx';
import { homeFor, observations } from './history.ts';
import { PlaybackBar } from './PlaybackBar.tsx';
import { FoldedRequests, RequestLandmark, type ShowRequests } from './RequestLandmark.tsx';
import {
  pauseReplay, playReplay, reconstruct, replayFrame, retained, timeline, type Replay,
} from './playback.ts';
import { useWatch } from './useWatch.ts';
import { harborNotice, useOpenPullRequests } from './openPullRequests.ts';
import { CheckDetails, Excursions, useOrchard, WorkRoutes } from './Orchard.tsx';
import { region } from './region.ts';
import { tipLabel, boatWear, wearNames, wearGuide } from './wear.ts';
import { squadHash } from '../layout.ts';
import type { ProjectWork, SquadViewProps } from '../model.ts';
import { useScopedRef, useScopedState } from '../scopedState.ts';
import type { WorldView } from './world.ts';
import type { CoastalOuting, CoastalSurvey } from './CoastalWalk.tsx';
import { FirstVisit } from './FirstVisit.tsx';
import { worldStill } from './worldStill.ts';
import './Village.css';

const CoastalWalk = lazy(() => import('./CoastalWalk.tsx'));

interface VillageProps {
  agentsControl?: ReactNode;
  onVisitResident?: (id: string, trigger?: HTMLButtonElement) => void;
  followRequest?: { actorId: string } | undefined;
  streets: readonly (readonly Resident[])[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onShowRequests?: ShowRequests;
  pendingRequests?: boolean;
  requestTriggerRef?: RefCallback<HTMLButtonElement>;
  /** The control that opens the requests, on the map or on foot. A closed drawer gives focus back to it. */
  requestsControl?: Ref<HTMLButtonElement> | undefined;
  controls?: ReactNode;
  drawerOpen?: boolean;
  onDismissDrawer?: () => void;
  onReplayChange?: (active: boolean) => void;
  renderEvidence?: SquadViewProps['renderEvidence'];
  onUnavailable: () => void;
  stale: boolean;
  survey?: CoastalSurvey | undefined;
  projectTravel?: SquadViewProps['projectTravel'];
  subtitle?: string;
  scope?: string;
  /** Counts the threads handed to this world. What belongs to one thread starts again with the next. */
  leg?: number;
  projectWork?: ProjectWork | undefined;
  inspect?: SquadViewProps['onInspectFile'];
  discriminators: ReadonlyMap<string, string>;
  omissions: string;
  actorsAvailable?: boolean;
  partialRoster?: boolean;
  /** Some linked work is not loaded, whether or not every agent is. */
  partialLinks?: boolean;
  omittedLinks?: number | undefined;
  /** Every pending request, or nothing when requests cannot be read. */
  requestCount?: number | undefined;
  partialRequests?: boolean;
  rosterMatches?: ReadonlySet<string> | undefined;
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
  people: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M5 7a4 4 0 1 0 8 0 4 4 0 1 0-8 0M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75',
};
function Icon({ name }: { name: keyof typeof icons }) {
  return (
    <svg
      aria-hidden="true"
      width="16"
      height="16"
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
  agentsControl,
  onVisitResident,
  followRequest,
  streets,
  selectedId,
  onSelect,
  onShowRequests,
  pendingRequests,
  controls,
  drawerOpen,
  onDismissDrawer,
  onReplayChange,
  renderEvidence,
  requestTriggerRef,
  requestsControl,
  onUnavailable,
  stale,
  subtitle,
  scope,
  leg = 0,
  projectTravel,
  survey,
  inspect,
  projectWork,
  discriminators,
  omissions,
  actorsAvailable = true,
  partialRoster = false,
  partialLinks = partialRoster,
  omittedLinks,
  requestCount,
  partialRequests = false,
  rosterMatches,
}: VillageProps) {
  const habitat = region(squadHash(scope ?? 'Bramblewick'));
  const live = scope !== 'codex-replay';
  const stay = leg ? JSON.stringify([scope, leg]) : scope ?? '';
  const town = useRef<HTMLDivElement>(null);
  const exploreId = useId();
  const exploreButton = useRef<HTMLButtonElement>(null);
  const walkButton = useRef<HTMLButtonElement>(null);
  const returnToWalk = useRef(false);
  // The first project decides how the land is trimmed for as long as the world stands.
  const [seed] = useState(() => squadHash(scope ?? 'Bramblewick'));
  // The scene's own way on and off this surface. It outlives every thread and project shown in it.
  const [bridge] = useState(() => projectWork?.bridge);
  // The last mount's view, read before its scene is taken over.
  const [stance] = useState(() => bridge?.stance);
  const [mapped, setOverview] = useState<boolean>();
  const [outing, setOuting] = useScopedState<(CoastalOuting & {
    owner: string | undefined;
    gate?: ProjectWork['returnGate'];
  }) | null>(stay, before => {
    const onFoot = before !== undefined ? !!before && !mapped
      : live && projectWork?.startOnFoot && (projectWork.returnOnFoot ??
        (!drawerOpen && (stance ? !stance.overview : !selectedId || projectWork.journey?.switched)));
    return onFoot ? { owner: projectWork?.currentActorId, gate: projectWork?.returnGate, file: projectWork?.startFile } : null;
  });
  const overview = mapped ?? !outing;
  const [exploring, setExploring] = useScopedState(scope ?? '', () => false);
  function closeExplore() {
    setExploring(false);
    exploreButton.current?.focus({ preventScroll: true });
  }
  const host = useRef<HTMLCanvasElement>(null);
  const canvasSlot = useRef<HTMLDivElement>(null);
  const graphics = useRef<Scene | null>(null);
  const replayWasOpen = useRef(false);
  const openedStreet = useRef<{ scene: Scene; leg: number }>(undefined);
  const [view, show] = useState<WorldView | null>(null);
  const tags = view?.tags ?? [];
  const far = view?.level === 'district';
  const livePeople = useMemo(() => streets.flat(), [streets]);
  const [recording, setRecording] = useScopedState<Recording | null>(scope ?? '', () => null);
  const [replayNotice, setReplayNotice] = useScopedState<string | null>(scope ?? '', () => null);
  const actors = useMemo(() => new Map(livePeople.map(({ actor }) => [actor.id, actor])), [livePeople]);
  const moments = useMemo(() => timeline(livePeople, scope), [livePeople, scope]);
  const replay = useMemo(
    () => (actorsAvailable && !stale && recording && retained(recording.moments, moments) ? recording : null),
    [recording, stale, actorsAvailable, moments],
  );
  const replayActive = replay !== null;
  useLayoutEffect(() => onReplayChange?.(replayActive), [onReplayChange, replayActive]);
  const replayMoment = replay?.moments[replay.index];
  const replayMoments = replay?.moments;
  const replayIndex = replay?.index;
  const replayPlaying = replay?.clock.state === 'playing';
  useEffect(() => {
    if (!recording || replay) return;
    setRecording(null);
    setReplayNotice(stale ? 'Replay stopped because the activity is out of date.'
      : !actorsAvailable ? 'Replay stopped because agents can’t be read right now.'
      : 'Replay stopped because recorded activity changed.');
  }, [recording, replay, stale, actorsAvailable]);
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
  const people = useMemo(() => replayMoments ? sceneStreets.flat() : livePeople, [sceneStreets, replayMoments, livePeople]);
  const residentsById = useMemo(() => new Map(people.map(row => [row.actor.id, row])), [people]);
  const liveRosterMatches = replay ? undefined : rosterMatches;
  const pages = useMemo(() => neighborhoods(sceneStreets, liveRosterMatches), [sceneStreets, liveRosterMatches]);
  const partialOwnership = partialRoster || partialLinks || stale;
  const unlinkedPullRequest = unlinkedWork(partialOwnership);
  const unlinkedCaption = partialOwnership ? 'No agent among those loaded is linked to it' : 'No agent here is linked to it';
  const pins = new Map(tags.map((t) => [t.key, { left: t.x, top: t.y }]));
  const [historyAt, rewind] = useScopedState<{ actor: string; id: string | null; path: string | null } | null>(scope ?? '', () => null);
  const orchard = useOrchard(stale, scope ?? '');
  const openPullRequests = useOpenPullRequests(projectWork?.readPullRequests, scope ?? '', town);
  const harborState = harborNotice(openPullRequests);
  const places = useMemo(
    () => (replay ? new Map<string, Destination>() : destinations(streets, orchard.value?.issues, openPullRequests.pullRequests)),
    [replay, streets, orchard.value, openPullRequests.pullRequests],
  );
  const pinScopes = useMemo(() => workPinScopes(places), [places]);
  const areaCount = pages.filter((p) => p.area.first === p.index).length;
  const [visiting, setVisiting] = useScopedState<{ id: string; issue: boolean } | null>(scope ?? '', () => null);
  const spot = visiting && places.get(visiting.id);

  const [anchor, setAnchor] = useScopedState<string | null>(projectWork?.arriving ? stay + ' arriving' : stay, () => {
    if (projectWork?.currentActorId && actors.has(projectWork.currentActorId)) return projectWork.currentActorId;
    if (streets.length <= 2) return null;
    return (needsYou(people)[0] ?? people.find(working))?.actor.id ?? null;
  });
  const [paused, pause] = useState(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const [links, toggleLinks] = useState(false);
  const [loaded, setLoaded] = useState<Scene | null>(null);
  const ready = loaded !== null;
  // Streets, surveys and travel stay verified without the roster. Only the agents are withheld while it is stale.
  const onFoot = !overview && live;
  useLayoutEffect(() => projectWork?.rememberView?.(onFoot), [onFoot]);
  const lastStreetOwner = useScopedRef<CoastalOuting['previousCheckout']>(scope ?? '', () => undefined);
  const streetActor = outing?.owner === undefined ? undefined : actors.get(outing.owner);
  const currentActor = projectWork?.currentActorId === undefined ? undefined : actors.get(projectWork.currentActorId);
  const streetScope = scope ?? '';
  useLayoutEffect(() => {
    if (outing?.owner === undefined) lastStreetOwner.current = undefined;
    else if (streetActor?.threadId) {
      lastStreetOwner.current = streetActor.checkout
        ? { scope: streetScope, actorId: streetActor.id, checkout: streetActor.checkout } : undefined;
    }
    if (!outing || projectWork?.arriving) return;
    if (!people.length && outing.owner !== undefined) {
      const last = lastStreetOwner.current;
      const previousCheckout = last?.scope === streetScope && last.actorId === outing.owner ? last : undefined;
      setOuting({ owner: undefined, ...(previousCheckout && { previousCheckout }), gate: outing.gate });
    } else if (outing.previousCheckout && currentActor?.threadId && currentActor.checkout && !currentActor.retained &&
        currentActor.id !== outing.previousCheckout.actorId) {
      setOuting({ owner: currentActor.id });
    } else if ((!actorsAvailable || !people.length) && outing.follow) {
      const { previousCheckout } = outing;
      setOuting({ owner: outing.owner, ...(previousCheckout && { previousCheckout }) });
    }
  }, [actorsAvailable, currentActor, outing, people.length, streetActor, streetScope, projectWork?.arriving]);
  const visited = useRef(scope);
  useLayoutEffect(() => {
    if (visited.current === scope) return;
    visited.current = scope;
    watch.stop();
    // The control that opened this project is spent. Leave any other focus in the host alone.
    const walk = town.current?.querySelector<HTMLElement>('.td-walk');
    const focused = walk?.ownerDocument.activeElement;
    if (focused && (focused === focused.ownerDocument.body || focused.closest('.td-project-navigation-controls')))
      walk!.focus({ preventScroll: true });
  }, [scope]);
  // The map turns to the next thread. Focus stays where the user chose that thread.
  const ledBy = useRef(leg);
  useLayoutEffect(() => {
    if (ledBy.current === leg) return;
    ledBy.current = leg;
    watch.stop();
  }, [leg]);
  useLayoutEffect(() => {
    if (!onFoot && returnToWalk.current) {
      returnToWalk.current = false;
      walkButton.current?.focus({ preventScroll: true });
    }
  }, [onFoot]);
  function leaveStreet() {
    returnToWalk.current = true;
    setOverview(true);
  }
  function streetOwner() {
    const rows = people.filter(r => r.actor.threadId);
    const checkout = survey?.projectCheckout;
    // A project switch can leave a globally selected resident in the roster
    // before this project's first survey arrives. Only its host may own it.
    const project = projectTravel?.currentId || projectWork?.currentActorId;
    if (project && !checkout && projectWork?.readMap)
      return rows.find(r => r.actor.id === projectWork?.currentActorId);
    const local = checkout ? rows.filter(({ actor }) =>
      actor.checkout?.id === checkout.id && actor.checkout.branch === checkout.branch) : rows;
    // In a standalone resident visit, retain the chosen person's checkout.
    // A mismatched survey must not turn that visit into a foreign street.
    if (!project && !local.length)
      return rows.find(r => r.actor.id === selectedId && r.actor.checkout);
    return local.find(r => r.actor.id === selectedId) ?? needsYou(local)[0] ??
      local.find(r => r.actor.id === projectWork?.currentActorId) ?? local.find(working) ?? local[0];
  }
  function enterStreet(file?: string) {
    watch.stop();
    setExploring(false);
    onDismissDrawer?.();
    rewind(null);
    if (!outing || file) {
      lastStreetOwner.current = undefined;
      setOuting({ owner: streetOwner()?.actor.id, file, gate: file ? undefined : projectWork?.returnGate });
    }
    setOverview(false);
  }
  const sought = useRef(projectWork?.startFile);
  useLayoutEffect(() => {
    const file = projectWork?.startFile;
    if (sought.current === file) return;
    sought.current = file;
    if (file !== undefined && live) enterStreet(file);
  }, [projectWork?.startFile]);
  // A roster pick is an inspection. Only an explicit follow request may move
  // the walker. Keep the current checkout owner when following a colleague.
  function followResident(id: string) {
    const target = actors.get(id);
    const thread = target && residentThread({ actor: target });
    if (!thread || !actorsAvailable || target?.retained || !live || stale || replay) return;
    rewind(null);
    const host = outing?.owner ?? projectWork?.currentActorId;
    const current = host ? actors.get(host) : undefined;
    const checkout = survey?.projectCheckout;
    const local = !checkout || (checkout.id === current?.checkout?.id && checkout.branch === current.checkout.branch);
    const owner = current?.threadId && local ? current.id : streetOwner()?.actor.id;
    watch.stop();
    setExploring(false);
    setVisiting(null);
    onDismissDrawer?.();
    lastStreetOwner.current = undefined;
    setOuting({ owner, follow: id, thread, followDigest: target?.checkout?.digest });
    setOverview(false);
    town.current?.querySelector<HTMLElement>('.td-walk')?.focus({ preventScroll: true });
  }
  // Everyone who needs you, most urgent first. Saved or stale evidence cannot tell who still does.
  const asking = useMemo(() => live && !stale && actorsAvailable && !replay ? needsYou(livePeople) : [],
    [live, stale, actorsAvailable, replay, livePeople]);
  /** Brings an agent into view on the map, with its card, from wherever the user is. Nobody has to walk there. */
  function showAgent(id: string) {
    watch.stop();
    setExploring(false);
    onDismissDrawer?.();
    if (onFoot) setOverview(true);
    restoreCaptionFocus.current = true;
    if (selectedId === id) graphics.current?.visit(streets.findIndex(rows => rows.some(r => r.actor.id === id)));
    else follow(id);
  }
  const nextAsking = asking[(asking.findIndex(row => row.actor.id === selectedId) + 1) % asking.length];
  const needsControl = nextAsking && <button type="button" data-attention="true"
    aria-label={'Needs you: ' + actorLabel(nextAsking.actor, discriminators)}
    aria-description={[nextAsking.wants, asking.length > 1 && `${asking.length} agents need you`].filter(Boolean).join(' · ') || undefined}
    onClick={() => showAgent(nextAsking.actor.id)}>
    {stateWords['needs-you']}{asking.length > 1 && <b aria-hidden="true">{asking.length}</b>}
  </button>;
  const consumed = useRef<typeof followRequest>(undefined);
  const focus = streets.findIndex((rows) => rows.some((r) => r.actor.id === selectedId));
  const page = streets.findIndex((rows) => rows.some((r) => r.actor.id === anchor));
  const index = focus < 0 ? Math.max(0, page) : focus;
  const residents = streets[index] ?? [];
  useEffect(() => {
    if (focus >= 0) setAnchor(selectedId);
  }, [focus, selectedId]);
  useEffect(() => {
    const partial = partialOwnership || (visiting?.issue && orchard.value?.partial);
    if (selectedId || (!spot && !partial)) setVisiting(null);
  }, [spot, selectedId, partialOwnership, visiting, orchard.value?.partial]);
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
  const reportsOperator = live && projectWork?.operator !== undefined;
  const [operatorVisible, setOperatorVisible] = useState(false);
  useLayoutEffect(() => {
    const region = town.current;
    if (!region || !reportsOperator) {
      setOperatorVisible(false);
      return;
    }
    const doc = region.ownerDocument;
    const Observer = doc.defaultView?.IntersectionObserver;
    let intersecting = !Observer;
    const sync = () => setOperatorVisible(intersecting && !doc.hidden);
    const observer = Observer && new Observer(([entry]) => {
      intersecting = !!entry?.isIntersecting;
      sync();
    });
    sync();
    observer?.observe(region);
    doc.addEventListener('visibilitychange', sync);
    return () => {
      observer?.disconnect();
      doc.removeEventListener('visibilitychange', sync);
    };
  }, [reportsOperator]);
  const operator = live && operatorVisible && !stale && !replay && !scrubbing ? projectWork?.operator : undefined;
  const owner = operator && actors.get(operator.actorId);
  const hostActor = owner?.threadId ? owner : undefined;
  const target = operator?.targetActorId && actors.get(operator.targetActorId);
  const targetActor = target && target.threadId ? target : hostActor;
  const localVisit = operator?.state === 'focused' ? spot?.item : undefined;
  const action = localVisit?.kind ?? operator?.state;
  const destinationId = localVisit?.id ?? operator?.destinationId;
  const atWork = destinationId && places.get(destinationId);
  const hostActorId = hostActor?.id;
  const targetActorId = targetActor?.id;
  const operatorScope = atWork && pinScopes.get(atWork.item.id);
  useLayoutEffect(() => {
    if (!loaded || !hostActorId || !action) return;
    loaded.presence({
      actorId: hostActorId,
      state: action,
      ...(targetActorId && targetActorId !== hostActorId && { targetActorId }),
      ...(destinationId && { destinationId }),
    });
    return () => loaded.presence();
  }, [loaded, hostActorId, action, targetActorId, destinationId]);
  const watch = useWatch(livePeople, !live || paused || stale || !!replay || scrubbing || !ready, selectedId, host);
  useEffect(() => {
    if (drawerOpen) {
      watch.stop();
      setExploring(false);
    }
  }, [drawerOpen, watch.stop]);
  useLayoutEffect(() => {
    if (!followRequest || consumed.current === followRequest) return;
    consumed.current = followRequest;
    if (selectedId === followRequest.actorId) followResident(followRequest.actorId);
  });
  const recordedActor = replay && replayMoment?.records[replay.selectedRecord]?.actor;
  const frame = recordedActor ?? watch.shot?.actor ?? chosen?.actor.id ?? null;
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
  const shown = useRef<{ scene?: Scene; at?: number; id?: string }>({});
  const firstAsking = asking[0]?.actor.id;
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
    setExploring(false);
    navigation.current++;
    rewind(null);
    setVisiting(null);
    if (index === null) {
      setRecording(null);
      return;
    }
    const window = replay?.moments ?? moments;
    if (actorsAvailable && !stale && ready && window[index]) {
      setReplayNotice(null);
      if (outing?.follow) setOuting({ owner: outing.owner });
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
  const travel = useRef<(id: string, issue?: boolean) => void>(() => {});
  const visit = (id: string, issue = places.get(id)?.item.kind === 'issue') => {
    if (replay) return;
    navigation.current++;
    if (selectedId) onSelect(selectedId);
    setVisiting({ id, issue });
  };
  function explore() {
    if (!projectWork?.readIssues) return;
    const start = navigation.current;
    void orchard.request(projectWork.readIssues, (fresh) => {
      if (orchard.value || navigation.current !== start) return;
      const first = fresh.issues.find((i) => !places.has(i.id)) ?? fresh.issues[0];
      if (first) travel.current(first.id, true);
    });
  }
  useLayoutEffect(() => {
    select.current = follow;
    travel.current = visit;
    travelStreet.current = walk;
    unavailable.current = onUnavailable;
  });
  const unavailableGraphics = useCallback(() => unavailable.current(), []);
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
      replay && replayMoment ? { moment: replayMoment, selectedRecord: replay.selectedRecord, reducedMotion: paused } : undefined,
    );
    if ((openedStreet.current?.scene !== loaded || openedStreet.current.leg !== leg) && people.length) {
      openedStreet.current = { scene: loaded, leg };
      if (!frame && !spot && streets.length > 1 && anchor && anchor === projectWork?.currentActorId)
        loaded.visit(index);
    }
    // The resident to return to arrives with the roster.
    if (projectWork?.arriving) return;
    // Turn to whoever needs you when the map opens, and when a request arrives, until the user looks elsewhere.
    if (shown.current.scene !== loaded) shown.current = { scene: loaded, at: stance?.overview ? -1 : navigation.current };
    if (firstAsking && shown.current.id !== firstAsking && !onFoot) {
      shown.current.id = firstAsking;
      const street = streets.findIndex(rows => rows.some(r => r.actor.id === firstAsking));
      if (shown.current.at === navigation.current && !frame && !spot && streets.length > 1) {
        loaded.visit(street);
        setAnchor(firstAsking);
      }
    }
    if (replayWasOpen.current && recording && !replayMoment && !frame) loaded.reset();
    replayWasOpen.current = !!replayMoment;
  }, [visible, frame, links, paused, replayMoment, replay?.selectedRecord, replayPlaying, scrubbing, stale, ready, loaded, places, spot, destinationId, people, streets, anchor, index, leg, projectWork?.currentActorId, firstAsking, onFoot]);
  // Reparent the cleared surface before paint. The actual world teardown
  // runs later so the outgoing street can remove all scoped content first.
  useLayoutEffect(() => {
    const slot = canvasSlot.current!;
    const canvas = bridge?.canvas ?? slot.ownerDocument.createElement('canvas');
    canvas.setAttribute('aria-hidden', 'true');
    slot.replaceChildren(canvas);
    host.current = canvas;
    return () => { host.current = null; };
  }, [bridge]);
  useEffect(() => {
    const canvas = host.current!;
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    function motionChanged() {
      pause(media.matches);
      if (media.matches) setRecording((current) => current && stopReplay(current));
    }
    media.addEventListener('change', motionChanged);
    let closed = false;
    let construction: ReturnType<typeof setTimeout> | undefined;
    let recovery: ReturnType<typeof setTimeout> | undefined;
    let closeStill: (() => void) | undefined;
    function fallback() {
      if (!closed) unavailable.current();
    }
    function contextLost(event: Event) {
      if (!event.cancelable || !graphics.current) return fallback();
      event.preventDefault();
      // The browser can restore the same canvas, but permanent loss has no further event.
      recovery ??= setTimeout(fallback, 2000);
    }
    function contextRestored() {
      clearTimeout(recovery);
      recovery = undefined;
    }
    canvas.addEventListener('webglcontextlost', contextLost);
    canvas.addEventListener('webglcontextrestored', contextRestored);
    void import('./world.ts').then(({ mountWorld }) => {
      if (closed) return;
      // Leave the first controls commit and pending browser input ahead of WebGL setup.
      construction = setTimeout(() => {
        if (closed || !canvas.isConnected) return;
        try {
          const scene = mountWorld(
            canvas,
            show,
            (id) => select.current(id),
            (id) => travel.current(id),
            (index, fit) => travelStreet.current(index, fit),
            seed,
            bridge,
          );
          graphics.current = scene;
          // Hold the last frame under the canvas, so a change of size or a reload never shows the dark behind it.
          const still = worldStill(canvas, scope ?? 'Bramblewick');
          // A world that cannot say when a frame is drawn keeps whatever picture the session had.
          scene.onFrame?.(still.keep);
          closeStill = still.close;
          setLoaded(scene);
          if (stance?.overview) scene.restore(stance.overview);
        } catch {
          fallback();
        }
      }, 0);
    }, fallback);
    return () => {
      closed = true;
      clearTimeout(construction);
      clearTimeout(recovery);
      media.removeEventListener('change', motionChanged);
      canvas.removeEventListener('webglcontextlost', contextLost);
      canvas.removeEventListener('webglcontextrestored', contextRestored);
      graphics.current?.onFrame?.(undefined);
      closeStill?.();
      graphics.current?.close();
      graphics.current = null;
    };
  }, [bridge]);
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
    if (replay) return;
    if (chosen) onSelect(chosen.actor.id);
    setVisiting(null);
    graphics.current?.reset();
  }
  const openingStreet = onFoot && <>
    <div className="td-town-dock">
      <nav aria-label="Village controls">{needsControl}{controls}{projectTravel?.picker}</nav>
    </div>
    <button type="button" className="td-town-loading" onClick={leaveStreet}>Opening streets… Cancel</button>
  </>;
  return (
    <>
      <div
        ref={town}
        className="td-town"
        data-ready={ready}
        data-world="true"
        onKeyDown={(e) => {
          const target = e.target as HTMLElement;
          if (e.key.toLowerCase() === 'r' && onShowRequests && pendingRequests && live && !stale && !replay && !drawerOpen &&
              !e.altKey && !e.ctrlKey && !e.metaKey && !e.nativeEvent.isComposing &&
              !target.closest('input, textarea, select, [contenteditable]')) {
            e.preventDefault();
            e.stopPropagation();
            if (!e.repeat) onShowRequests(target);
            return;
          }
          if (!onFoot && (e.key === 'm' || e.key === 'M') && !e.altKey && !e.ctrlKey && !e.metaKey &&
              !e.nativeEvent.isComposing && !(e.target as Element).closest('input, textarea, select, [contenteditable]') &&
              live && !replay && !drawerOpen) {
            e.preventDefault();
            e.stopPropagation();
            if (!e.repeat) enterStreet();
            return;
          }
          if (e.key !== 'Escape') return;
          if (onFoot) leaveStreet();
          else if (exploring) closeExplore();
          else {
            if (captionHeading.current?.parentElement?.contains(e.target as Node)) resetButton.current?.focus();
            reset();
          }
        }}
      >
        {!onFoot && (
          <div className="td-town-dock" data-replay={Boolean(replay)}>
            {!replay && (
              <nav aria-label="Village controls">
                {needsControl}
                {controls}
                {(controls || projectWork || places.size > 0 || streets.length > 1) && (
                  <button type="button" ref={exploreButton} aria-expanded={exploring && !drawerOpen}
                    aria-controls={exploreId} onClick={() => {
                      if (exploring) closeExplore();
                      else {
                        watch.stop();
                        onDismissDrawer?.();
                        setExploring(true);
                      }
                    }}>Explore</button>
                )}
              </nav>
            )}
            {(people.length > 0 || replayNotice) && (
              <PlaybackBar
                replay={replay}
                speed={replay?.speed ?? 1}
                changeSpeed={changeReplaySpeed}
                notice={replayNotice}
                live={live}
                seek={seek}
                focusRecord={(selectedRecord) => {
                  if (replay) setRecording({ ...stopReplay(replay), selectedRecord });
                }}
                toggleReplay={toggleReplay}
                replayDisabled={stale || !actorsAvailable || !ready}
                watching={watch.watching}
                shot={watch.shot}
                toggle={() => {
                  if (watch.watching) watch.stop();
                  else {
                    navigation.current++;
                    setVisiting(null);
                    onDismissDrawer?.();
                    watch.start();
                  }
                }}
                disabled={paused || stale || scrubbing || !ready || !people.length}
                actors={actors}
                discriminators={discriminators}
                available={moments.length > 0}
              />
            )}
            <div className="td-town-camera" onPointerDown={() => navigation.current++}>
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
          </div>
        )}
        <div
          className="td-town-viewport"
          data-crossing={bridge?.canvas ? true : undefined}
          onPointerDown={() => navigation.current++}
          onWheel={() => navigation.current++}
        >
          <div ref={canvasSlot} style={{ display: 'contents' }} />
          <Suspense fallback={stance ? null : openingStreet}>
            {onFoot && !ready && !stance && <span className="td-town-loading">Opening streets…</span>}
            <CoastalWalk leg={leg} town={town} world={loaded} bridge={bridge} stance={stance} unavailable={unavailableGraphics} people={people} actorsAvailable={actorsAvailable && live && !stale && !scrubbing && !replay}
              partialRoster={partialRoster} partialLinks={partialLinks} requestCount={requestCount} partialRequests={partialRequests} ownerId={outing ? outing.owner : streetOwner()?.actor.id}
              outing={outing} returnGate={outing?.gate} overview={!onFoot}
              mapTags={live && !replay && !stale && !drawerOpen && !exploring ? tags : []}
              resume={enterStreet} pullRequestVisit={visiting?.issue ? null : visiting} replay={!!replay}
              survey={survey} projectTravel={projectTravel} scope={scope ?? ''} projectWork={projectWork}
              travellerId={hostActorId ?? projectWork?.currentActorId} exit={leaveStreet}
              selectedId={selectedId} arrive={id => { if (selectedId !== id) follow(id); }}
              agentsControl={agentsControl} needsControl={needsControl}
              visit={id => {
                if (stale || replay || !actors.has(id)) return;
                const active = town.current?.ownerDocument.activeElement;
                if (onVisitResident) onVisitResident(id, active?.tagName === 'BUTTON' ? active as HTMLButtonElement : undefined);
                else if (selectedId !== id) follow(id);
              }}
              visitBoat={id => {
                restoreCaptionFocus.current = true;
                setOverview(true);
                visit(id);
              }} inspect={inspect}
              openPullRequests={openPullRequests}
              requests={onShowRequests} requestsControl={requestsControl} discriminators={discriminators} />
          </Suspense>
          {onFoot && ready && (action === 'sent' || action === 'approved') && targetActor &&
            <span className="td-town-operator td-walk-action" role="status">{operatorLabels[action]} · {actorLabel(targetActor, discriminators)}</span>}
          {!onFoot && <>
          {!ready && !stance && (
            <span className="td-town-loading" role="status">
              Opening the village…
            </span>
          )}
          <div className="td-town-title">
            <strong>Bramblewick</strong>
            {live && !replay && <span>Map</span>}
            {hostActor && targetActor && action && (
              <span className="td-town-operator">
                {atWork && operatorScope
                  ? `${atWork.item.key} · ${operatorScope} · ${operatorLabels[action]}`
                  : `${operatorLabels[action]} · ${atWork ? atWork.item.key : actorLabel(targetActor, discriminators)}`}
              </span>
            )}
            <span className="td-town-region">{projectTravel?.title ?? habitat.title}</span>
            {(replay || watch.watching || subtitle || far || !people.length || spot) && <span>
              {replay
                ? 'Replay'
                : watch.watching
                  ? 'Watching live'
                  : subtitle
                    ? subtitle
                    : far
                      ? people.length + (partialRoster ? '+' : '') + (people.length === 1 && !partialRoster ? ' agent in ' : ' agents in ') + areaCount + ' neighbourhoods'
                      : spot?.item.kind !== 'pr' && (!people.length || spot?.residents.length === 0)
                        ? 'The orchard'
                        : spot?.item.kind === 'pr'
                          ? 'The harbor'
                          : spot
                            ? 'Linked garden'
                            // The map is one view that pans and zooms. It has no pages to count.
                            : ''}
            </span>}
          </div>
          <div className="td-town-tools">
            {/* The streets do not wait for the roster, so neither does the way down to them. */}
            {!replay && live && <button type="button" ref={walkButton}
              onClick={() => enterStreet()} aria-label="Walk Bramblewick" title="Walk (M)" aria-keyshortcuts="M">Walk</button>}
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
          {live && !stale && !scrubbing && !replay && !drawerOpen && !exploring && onShowRequests && tags.map(tag => {
            if (!tag.key.startsWith('request:')) return null;
            const resident = residentsById.get(tag.key.slice('request:'.length));
            return resident && <RequestLandmark key={tag.key} resident={resident} names={discriminators}
              at={pins.get(tag.key)} show={onShowRequests} />;
          })}
          {visible
            .flat()
            .filter((r) => pins.has(r.actor.id))
            .map(row => {
              const { actor, requests } = row, wants = 'wants' in row ? row.wants : undefined;
              // The calls behind a request wait with it.
              const active = requests ? [] : row.active;
              const status = stale || scrubbing ? undefined : residentStatus(row);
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
                  data-look="pin"
                  data-resident-state={status}
                  data-roster-match={liveRosterMatches?.has(actor.id) || undefined}
                  aria-pressed={actor.id === selectedId}
                  title={[label, ...active.map((o) => o.label), wants].filter(Boolean).join(' · ')}
                  aria-label={[
                    label,
                    agentWord(row),
                    ...(active.length ? [active.length + ' active operations'] : []),
                    wants,
                    ...(liveRosterMatches?.has(actor.id) ? ['roster match'] : []),
                  ].filter(Boolean).join(', ')}
                  style={pins.get(actor.id)}
                  onClick={() => {
                    follow(actor.id);
                  }}
                >
                  <span>
                    <span>{actor.name}</span>
                    {active.length > 0 && <b>{active.length}</b>}
                    {requests > 0 && <i>!</i>}
                    {status === 'failed' && <i aria-hidden="true">×</i>}
                    {status === 'waiting' && <i aria-hidden="true">…</i>}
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
              const route = live && !stale && !scrubbing && !replay && !drawerOpen && !exploring &&
                summary.rows.some(row => row.requestIds?.length) && onShowRequests;
              return (
                <div key={t.key} className="td-town-folded" style={pins.get(t.key)}>
                  <button
                    type="button"
                    className="td-town-work td-town-pin"
                    data-look="pin"
                    data-roster-match={summary.matches > 0 || undefined}
                    onClick={() => walk(page.index, far)}
                    aria-label={
                      (far
                        ? 'Neighborhood of ' + page.area.size + ' agents'
                        : 'Visit street ' + (page.index + 1)) +
                      (summary.requests ? `, ${summary.requests} request${summary.requests === 1 ? ' needs' : 's need'} you` : '') +
                      (summary.matches ? ', ' + matchLabel(summary.matches) : '')
                    }
                  >
                    {far ? page.area.size : 'St. ' + (page.index + 1)}
                    {summary.active > 0 ? ' · ' + summary.active + ' working' : ''}
                    {/* The button beside it carries the mark and the count. */}
                    {summary.requests > 0 && !route ? ' · ! ' + summary.requests : ''}
                    {summary.matches > 0 && <small>{matchLabel(summary.matches)}</small>}
                  </button>
                  {route &&
                    <FoldedRequests rows={summary.rows} names={discriminators} show={route}
                      place={far ? 'the neighborhood of ' + page.area.size + ' agents' : 'street ' + (page.index + 1)} />}
                </div>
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
                data-look="pin"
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
          {!chosen && !spot && (people.length ? <span className="td-town-hint">Drag to explore · Scroll or pinch to zoom</span>
            // Nobody lives here yet. Said as T3 says an empty page: a mark, a title and one quiet line.
            : <p className="td-town-empty" role="status">
                <Icon name="people" />
                <strong>No agents yet</strong>
                <span>An agent moves in when a thread of this project starts work. You can walk the files meanwhile.</span>
              </p>)}
          </>}
        </div>
        {!onFoot && <>
        {!replay && exploring && !drawerOpen && (
          <section id={exploreId} className="td-town-explore" aria-label="Explore">
            <button type="button" onClick={closeExplore}>Close Explore</button>
            {view && <p className="td-town-map-counts">
              {[`${view.detailed} shown`, `${view.residents - view.detailed} ${view.level === 'home' ? 'outside the view' : 'grouped'}`, omissions]
                .filter(Boolean).join(' · ')}
            </p>}
            {hostActor && targetActor && (
              <button type="button" onClick={() => {
                closeExplore();
                if (atWork) visit(atWork.item.id);
                else follow(targetActor.id);
              }}>
                {atWork ? 'Visit ' + atWork.item.key : 'Visit your T3 thread'}
              </button>
            )}
            {streets.length > 1 && <StreetGuide
              streets={streets}
              index={index}
              walk={(next, fit) => { closeExplore(); walk(next, fit); }}
              discriminators={discriminators}
              stale={stale}
            />}
            {(projectWork?.readIssues || places.size > 0 || harborState) && <Excursions
              harborState={harborState}
              explore={() => { closeExplore(); explore(); }}
              places={places}
              visit={id => { closeExplore(); visit(id); }}
              selected={spot?.item.id ?? null}
              source={projectWork}
              unlinkedCaption={unlinkedCaption}
              unlinkedPullRequest={unlinkedPullRequest}
              partialLinks={partialLinks}
              omittedLinks={omittedLinks}
              orchard={orchard}
              stale={stale}
            />}
          </section>
        )}
        {replay || watch.watching || (exploring && !drawerOpen) ? null : spot ? (
          <div className="td-town-caption td-town-destination" aria-live="polite">
            <h3 ref={captionHeading} tabIndex={-1} title={spot.item.title ?? workScope(spot.item)}>
              {workScope(spot.item)} · {workName(spot.item)}
            </h3>
            {spot.item.title && <span>{spot.item.title}</span>}
            <span>
              {spot.item.kind === 'pr' && spot.item.snapshot && spot.residents.length ? 'As last saved · ' : ''}
              {stale ? 'Out of date · ' : ''}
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
                {spot.item.snapshot.author && ' · By ' + spot.item.snapshot.author}
              </span>
            )}
            {spot.item.kind === 'pr' && !spot.residents.length && <span>{unlinkedPullRequest}</span>}
            {spot.item.kind === 'issue' && (
              <span>
                {spot.residents.length ? 'Linked to an agent here' : unlinkedCaption}
                {orchard.value?.partial && ' · More may exist'}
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
              {actorLabel(chosen.actor, discriminators)} · {providerName(chosen.actor.provider)}
            </h3>
            {chosen.actor.checkout && <span>{checkoutLabel(chosen.actor)}</span>}
            {actorsAvailable && live && !stale && !drawerOpen && !scrubbing && !replay && chosen.actor.threadId && !chosen.actor.retained &&
              <button type="button" onClick={() => followResident(chosen.actor.id)}>Follow in world</button>}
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
            {!scrubbing && !chosen.requests && chosen.active.length > 0 && (
              <span>{chosen.active.map((o) => o.label).join(' · ')}</span>
            )}
            {!scrubbing && chosen.requests > 0 && (
              <span>
                {[agentWord(chosen), chosen.wants].filter(Boolean).join(' · ')}
                {onShowRequests && (
                  <button type="button" ref={requestTriggerRef} onClick={(event) => onShowRequests(event.currentTarget)}>
                    Show requests
                  </button>
                )}
              </span>
            )}
            {!scrubbing && !chosen.requests && !chosen.active.length && (
              <span>{agentWord(chosen)}</span>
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
              visitFile={!replay && !stale && survey?.projectCheckout && chosen.actor.checkout?.id === survey.projectCheckout.id &&
                chosen.actor.checkout.branch === survey.projectCheckout.branch ? enterStreet : undefined}
            />
            {!stale && !scrubbing && !replay && renderEvidence?.(chosen.actor)}
          </div>
        ) : null}
        </>}
        {ready && !replay && <FirstVisit onFoot={onFoot} />}
      </div>
    </>
  );
}
