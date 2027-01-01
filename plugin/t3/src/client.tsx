import { useFeatureClient } from '@t3tools/plugin-api/feature-client';
import type { PluginPageProps, WorkspacePanelProps } from '@t3tools/plugin-api/ui';
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { navigationNotice, NavigationRefusal, type Actor, type RequestOwner, type Squad, type ProjectWork, type FileGate, type VillageViewpoint } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import { useScopedRef, useScopedState } from '../../../dashboard/src/workspaces/agents/squad/scopedState.ts';
import { beginVisit, crossingFor, passage } from '../../../dashboard/src/workspaces/agents/squad/village/threadTravel.ts';
import { operatorVisit } from '../../../dashboard/src/workspaces/agents/squad/village/operatorVisit.ts';
import { useHeldVisit } from '../../../dashboard/src/workspaces/agents/squad/village/useHeldVisit.ts';
import { ResidentEvidence } from './ResidentEvidence.tsx';
import { readSymbolBench } from './residentBench.ts';
import { readRecordedEdits } from './recordedEdits.ts';
import { SquadView } from '../../../dashboard/src/workspaces/agents/squad/SquadView.tsx';
import { ThreadLoom } from './loom/ThreadLoom.tsx';
import type { ProjectSnapshot } from './loom/project.ts';
import { handOf, type Hand, type Place, type Standing } from './hand.ts';
import { requireOpened } from './hostUi.ts';
import { openingProject, ProjectNavigation, useProjectsSettling, useProjectTravel } from './ProjectNavigation.tsx';
import { sourceOwner, squadForProject, threadKey } from './projection.ts';
import { heldRoster, readPages } from './readPages.ts';
import { requestRead, type RefreshPlan } from './refreshPlan.ts';
import { createRepositorySelection, projectFolderLabel, repositoryLabels, type RepositoryChoice } from './repositorySelection.ts';
import { ToolsDrawer } from './ToolsDrawer.tsx';
import { boatChecks } from './impact.ts';
import { identity, openIssues, openPullRequests, readSquad } from './schema.ts';
import { DecisionSearchResult } from './DecisionSearchResult.tsx';
import { decisionThreadKey } from './decisionSearchSource.ts';
import './client.css';

declare const __TRACEDECAY_HAS_ENGINE__: boolean;

type SourceVisit = {
  origin: NonNullable<ProjectWork['sourceReturn']>;
  failure: Promise<string | null>;
};
type PanelState = { selectedId: string | null; source?: SourceVisit };
const panelStateKey = 'tracedecay.workspace.selection';
const panelLimit = 64;

function restorePanelStates(): Map<string, PanelState> {
  try {
    const entries: unknown = JSON.parse(window.sessionStorage.getItem(panelStateKey) ?? '[]');
    if (Array.isArray(entries)) {
      return new Map(entries.slice(-panelLimit).flatMap(entry =>
        Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string'
          ? [[entry[0], { selectedId: entry[1] }] as const] : [],
      ));
    }
  } catch {
    // Panel selection remains available in memory when browser storage is unavailable.
  }
  return new Map();
}

const panelStates = restorePanelStates();
// An update that never finishes cannot keep old evidence on show for longer than this.
const evidenceLifetimeMs = 60_000;
const projectGates = new Map<string, FileGate>();

type RequestIntent = { readonly owner: RequestOwner; readonly onFoot: boolean | undefined; completed: boolean; onComplete?: () => void };
const requests = new Map<string, RequestIntent>();

function rememberPanelValue<T>(values: Map<string, T>, panel: string, value: T | null) {
  values.delete(panel);
  if (value !== null) values.set(panel, value);
  const oldest = values.keys().next();
  if (values.size > panelLimit && !oldest.done) values.delete(oldest.value);
}

function savePanelState(panel: string, state: PanelState) {
  rememberPanelValue(panelStates, panel, state.selectedId === null ? null : state);
  try {
    const selections = [...panelStates].flatMap(([scope, { selectedId }]) =>
      selectedId === null ? [] : [[scope, selectedId]],
    );
    if (selections.length) window.sessionStorage.setItem(panelStateKey, JSON.stringify(selections));
    else window.sessionStorage.removeItem(panelStateKey);
  } catch {
    // Keep using the in-memory selection when browser storage is unavailable.
  }
}

type Passage = ReturnType<typeof passage>;

/** The scene that this surface shows, and a key that ends its visit when the host replaces the identity. */
function useScene(presentation: object | undefined, own?: object) {
  function open() {
    const bridge = passage(own && crossingFor(own));
    if (presentation) bridge.share(crossingFor(presentation));
    return { bridge, presentation, session: 0 };
  }
  const [scene, save] = useState(open);
  let held = scene;
  if (presentation && scene.presentation !== presentation) {
    if (scene.presentation) held = { ...open(), session: scene.session + 1 };
    else {
      // The host resolves its session after the first render. The mounted scene joins without a rebuild.
      scene.bridge.share(crossingFor(presentation));
      held = { ...scene, presentation };
    }
    save(held);
  }
  return held;
}

/** The world before a project's first roster. It observes nobody and claims nothing about them. */
function unreadSquad(scope: string): Squad {
  return { scope, actors: [], operations: [], requests: [], coverage: {
    actors: 'unavailable', operations: 'unavailable', requests: 'unavailable', stale: false, reasons: [] } };
}

/** One world. Its place and the thread in hand are props that can change while it stays mounted. */
export function ProjectPanel({ place: { environmentId, projectId }, standing, session, placeActions, bridge, pageBridge }: {
  place: Place;
  standing: Standing;
  /** Joins the walker's journeys from thread to thread, also across mounts. */
  session?: object | undefined;
  /** What the surface opens in this place without a thread. */
  placeActions?: PluginPageProps['actions'];
  bridge: Passage;
  pageBridge?: Passage | undefined;
}) {
  const client = useFeatureClient();
  const projectTravel = useProjectTravel();
  const settling = useProjectsSettling() && bridge.shared;
  const squadScope = JSON.stringify([environmentId, projectId]);
  const inspect = useRef<NonNullable<ProjectWork['inspectPath']> | null>(null);
  const drawer = useRef<HTMLDetailsElement | null>(null);
  const inspectionOrigin = useRef<HTMLElement | null>(null);
  // The roster, the repository choice and the gates belong to one stay in the place. The next thread there finds
  // them as they are. What was selected, opened or asked for belongs to the thread and starts again with each.
  const [canInspect, setCanInspect] = useScopedState(squadScope, () => false);
  const [refused, setRefused] = useScopedState(squadScope, () => false);
  const [handAt, setHandAt] = useState<Hand['at']>('none');
  const hand = handOf(handAt, standing, refused ? 'refused' : canInspect ? 'read' : 'unread');
  if (hand.at !== handAt) setHandAt(hand.at);
  const tools = hand.at === 'here' ? hand.tools : undefined;
  const threadId = hand.at === 'here' || hand.at === 'returning' ? hand.thread.threadId : undefined;
  const home = threadId !== undefined;
  const panel = JSON.stringify([environmentId, projectId, threadId]);
  const [visitingProject] = useScopedState(squadScope, () => !home && openingProject(environmentId, projectId));
  const [snapshot, setSnapshot] = useScopedState<ProjectSnapshot | null>(squadScope, () => null);
  const model: Squad | undefined = snapshot?.squad;
  const [loomOpen, setLoomOpen] = useScopedState(panel, () => false);
  const loomButton = useRef<HTMLButtonElement>(null);
  const [warning, setWarning] = useScopedState<string | null>(squadScope, () => 'Reading project evidence…');
  // A read in progress keeps the last evidence. Only a warning withholds it.
  const [progress, setProgress] = useScopedState<string | null>(squadScope, () => null);
  const notice = warning;
  const [paging, setPaging] = useScopedState(squadScope, () => false);
  const activity = tools?.activity;
  const current = threadId === undefined ? undefined : model?.actors.find(actor => actor.id === threadKey(threadId));
  const operator = useHeldVisit(tools && current && model && !notice && !model.coverage.stale
    ? { owner: JSON.stringify([model.scope, current.id]), visit: operatorVisit(current, model.actors, tools.scope.threadId, tools.operatorActivity, tools.operatorPresence) }
    : undefined);
  const chosen = useScopedRef<RepositoryChoice | undefined>(squadScope, () => undefined);
  const repositories = useMemo(() => createRepositorySelection(client, threadId === undefined
    ? { type: 'project', environmentId, projectId }
    : { environmentId, projectId, threadId }, undefined, chosen.current), [client, environmentId, projectId, threadId]);
  useLayoutEffect(() => {
    // A choice made for the last thread stands only while T3 offers it to this one.
    if (repositories.getSnapshot().selected !== undefined) repositories.refresh();
    return repositories.close;
  }, [repositories]);
  const repositoryChoice = useSyncExternalStore(repositories.subscribe, repositories.getSnapshot);
  useLayoutEffect(() => { chosen.current = repositoryChoice; }, [chosen, repositoryChoice]);
  const repository = repositoryChoice.selected;
  const worldReaders = repositories.readers(repository);
  const currentChoice = () => repositories.isCurrent(worldReaders);
  const gateKey = (checkoutId: string) => JSON.stringify([environmentId, projectId, repository, checkoutId]);
  const actorActions = home || repository === undefined;
  const repositoryNames = useMemo(() => repositoryLabels(repositoryChoice.offered), [repositoryChoice.offered]);
  const [sourceError, setSourceError] = useScopedState<string | null>(panel, () => null);
  // A journey begins with each thread. After the first render, the world it begins in is already mounted.
  const [{ visit }] = useScopedState(panel, (before?: { visit: ReturnType<typeof beginVisit> | undefined }) => ({
    visit: session && threadId !== undefined
      ? beginVisit(session, environmentId, projectId, panel, bridge, before !== undefined) : undefined,
  }));
  useLayoutEffect(() => { visit?.activate(); }, [visit]);
  const [sourceReturn, setSourceReturn] = useScopedState(panel, () => panelStates.get(panel)?.source);
  const [inspection, setInspection] = useScopedState(panel, () => sourceReturn);
  const [returning, setReturning] = useScopedState<RequestIntent | undefined>(panel, () => undefined);
  const [selectedId, select] = useScopedState<string | null>(panel, () => panelStates.get(panel)?.selectedId ?? null);
  // The walk goes on while this project's first roster is read. An explicit return waits for its resident instead.
  const staged = useRef(false);
  // A project page can survey streets after the first successful page. A thread still needs its checkout.
  const canStart = !!bridge.stance || (!home && paging);
  const resumed = returning ?? requests.get(panel);
  const onFoot = useRef<boolean>(undefined);
  const arriving = !model && !refused && (staged.current || (canStart && !sourceReturn && !returning && !requests.has(panel)));
  const shown = model ?? (arriving ? unreadSquad(squadScope) : undefined);
  useLayoutEffect(() => { staged.current = !!shown; });
  // The surface that this one replaces parks its scene after this first render. Look again before painting.
  const [, lookAgain] = useState(false);
  useLayoutEffect(() => { if (bridge.shared) lookAgain(true); }, [bridge]);
  const crossing = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const { canvas } = bridge;
    if (!shown && canvas && crossing.current)
      crossing.current.replaceChildren(canvas);
  }, [!shown, bridge]);
  useLayoutEffect(() => {
    if (!inspection) return;
    let active = true;
    void inspection.failure.then(message => {
      if (!active || !message) return;
      if (panelStates.get(panel)?.source === inspection) savePanelState(panel, { selectedId });
      setSourceError(message);
    });
    return () => { active = false; };
  }, [inspection, panel, selectedId]);
  useLayoutEffect(() => {
    if (threadId !== undefined) return;
    // T3 can unmount before confirming focus. A changed or revoked repository cancels the return.
    return repositories.subscribe(() => {
      if (!repositories.isCurrent(worldReaders)) requests.delete(panel);
    });
  }, [panel, threadId, repositories, worldReaders]);
  useLayoutEffect(() => {
    // Only the returning mount can claim focus. The host may still be resolving the handoff.
    const request = requests.get(panel);
    if (!request) return;
    const restore = () => {
      requests.delete(panel);
      setReturning(request);
    };
    if (request.completed) {
      restore();
      return;
    }
    request.onComplete = restore;
    return () => {
      if (request.onComplete === restore) delete request.onComplete;
    };
  }, [panel]);
  useEffect(() => {
    if (model && sourceReturn && panelStates.get(panel)?.source === sourceReturn)
      savePanelState(panel, { selectedId });
    if (returning && model) {
      setReturning(undefined);
    }
  }, [returning, model, panel, selectedId, sourceReturn]);

  const world = useRef<HTMLDivElement>(null);
  const noticeActivity = useRef<(() => void) | undefined>(undefined);
  /** T3 refused this place. Whatever thread is in hand by then, nothing read here stays on show. */
  const withdraw = useEffectEvent(() => {
    repositories.revoke();
    setPaging(false);
    setRefused(true);
    setSnapshot(null);
    setLoomOpen(false);
    setCanInspect(false);
    select(null);
    setReturning(undefined);
    setSourceReturn(undefined);
    setInspection(undefined);
    setSourceError(null);
    requests.delete(panel);
    savePanelState(panel, { selectedId: null });
    setWarning('Project evidence is unavailable for this project.');
  });
  useEffect(() => {
    const doc = world.current!.ownerDocument;
    const scope = { type: 'project' as const, environmentId, projectId };
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let plan: RefreshPlan = { busy: false, dirty: false };
    let revision: number | undefined;
    const held = heldRoster();
    let updatingSince: number | undefined;
    // Whether this mount has read a current roster. Until then, saved threads are of unknown age.
    let confirmed = false;
    function schedule(delay: number) {
      if (abort.signal.aborted || doc.hidden) return;
      const next = requestRead(plan, performance.now(), delay);
      if (next.due !== plan.due) {
        clearTimeout(timer);
        timer = setTimeout(refresh, delay);
      }
      plan = next;
    }
    async function refresh() {
      plan = { ...plan, due: undefined };
      if (doc.hidden || abort.signal.aborted) return;
      plan = { busy: true, dirty: false };
      let waiting: string | undefined;
      function waitForUpdate(message: string) {
        waiting = message;
        updatingSince ??= performance.now();
        if (performance.now() - updatingSince > evidenceLifetimeMs) setWarning(message);
      }
      const updating = 'Refreshing project evidence…';
      const offline = 'Project evidence is temporarily unavailable. Retrying…';
      const changed = 'Project evidence changed while loading. Reading the latest revision…';
      try {
        const outcome = await readPages({
          signal: abort.signal, held,
          ...(revision !== undefined && { knownRevision: revision }),
          onRetry: ({ kind }) => {
            if (!abort.signal.aborted) setProgress(kind === 'conflict' ? changed : offline);
          },
          readPage: async (input, signal) => {
            const result = await client.invoke(identity, readSquad, input, { scope, signal });
            if (!signal.aborted && result.ok && result.value.next) {
              setPaging(true);
              setProgress(updating);
            }
            return result;
          },
        });
        if (abort.signal.aborted) return;
        if (outcome.status === 'cancelled') {
          setWarning(offline);
          return;
        }
        if (outcome.status === 'failed') {
          if (outcome.kind === 'denied' || outcome.kind === 'terminal') {
            revision = undefined;
            confirmed = false;
            withdraw();
          } else if (outcome.kind === 'conflict') waitForUpdate(changed);
          else setWarning(offline);
          return;
        }
        setCanInspect(true);
        setRefused(false);
        if (outcome.status === 'saved' || outcome.status === 'complete') {
          const saved = outcome.status === 'saved';
          setSnapshot({
            squad: squadForProject(squadScope, outcome.threads, outcome.truncated,
              saved ? undefined : outcome.actorCount, outcome.lastReplayGap, saved),
            threads: outcome.threads,
          });
        }
        if (outcome.status === 'busy' || outcome.status === 'saved') {
          // An unchanged answer must not leave saved threads in place of the current ones.
          if (outcome.status === 'saved') revision = undefined;
          // While the server retries it may have missed events, so the last evidence is not current.
          if (outcome.state === 'retrying') setWarning('Recovering project evidence…');
          else if (confirmed || outcome.status === 'busy') waitForUpdate(updating);
          else setWarning(waiting = 'Showing saved activity while T3 catches up…');
          return;
        }
        confirmed = true;
        revision = outcome.revision;
        updatingSince = undefined;
        setWarning(null);
      } catch {
        if (!abort.signal.aborted) setWarning(offline);
      } finally {
        if (!abort.signal.aborted) setProgress(waiting ?? null);
        plan = { ...plan, busy: false };
        schedule(plan.dirty ? 250 : 5000);
      }
    }
    noticeActivity.current = () => schedule(250);
    const visibility = () => {
      // Nobody reads while hidden, so that time does not count against an update.
      updatingSince = undefined;
      schedule(0);
    };
    doc.addEventListener('visibilitychange', visibility);
    schedule(0);
    return () => {
      abort.abort();
      clearTimeout(timer);
      noticeActivity.current = undefined;
      doc.removeEventListener('visibilitychange', visibility);
    };
  }, [client, environmentId, projectId]);
  // T3 can wrap the same activity in a new object on every render. That must not restart the read above.
  useEffect(() => activity?.subscribe(() => noticeActivity.current?.()), [activity]);

  const sourceAction = (tools?.actions ?? placeActions)?.openSource;
  const selected = model?.actors.find(actor => actor.id === selectedId);
  const owner = selected && sourceOwner(selected);
  const inspectSelected = selected && selected === current && canInspect
    ? (path: string) => inspectPath(path)
    : sourceAction && owner && selected ? (path: string, camera?: VillageViewpoint) => {
      setSourceError(null);
      const open = async () => sourceAction({ kind: 'workspace', environmentId, projectId, ...owner, path });
      const unavailable = 'Source navigation is unavailable.';
      const source = {
        origin: { actorId: selected.id, checkoutDigest: owner.checkoutDigest, path, ...(camera && { camera }) },
        failure: open().then(requireOpened).then(() => null, cause => navigationNotice(cause, unavailable) ?? null),
      };
      savePanelState(panel, { selectedId, source });
      setInspection(source);
    } : undefined;

  async function openRequest(owner: RequestOwner) {
    if (!currentChoice()) return;
    // T3 shows another project's request over this world and gives focus back itself.
    if (owner.projectId !== projectId && projectTravel?.openRequest) return projectTravel.openRequest(owner);
    const request: RequestIntent = { owner, onFoot: onFoot.current, completed: false };
    setReturning(undefined);
    rememberPanelValue(requests, panel, request);
    try {
      if (owner.environmentId !== environmentId || owner.projectId !== projectId)
        throw new NavigationRefusal('scope-mismatch');
      const resource = { kind: 'runtime-request', environmentId, threadId: owner.threadId, requestId: owner.requestId } as const;
      const action = tools
        ? tools.actions.openResource(resource)
        : await placeActions?.openRuntimeRequest({ ...resource, projectId });
      const result = action?.status === 'pending' ? await action.result : action;
      if (requests.get(panel) !== request) return;
      if (!result) throw new NavigationRefusal('unavailable');
      if (requireOpened(result).returnFocus === false) return;
      request.completed = true;
      request.onComplete?.();
    } finally {
      if (!request.completed && requests.get(panel) === request) requests.delete(panel);
    }
  }

  function inspectPath(path: string, symbol?: string) {
    const details = drawer.current;
    if (!details || !inspect.current) return;
    const { activeElement: origin, defaultView } = details.ownerDocument;
    inspectionOrigin.current = defaultView && origin instanceof defaultView.HTMLElement && !details.contains(origin) &&
      details.closest('.td-project-world')?.contains(origin) ? origin : null;
    details.open = true;
    inspect.current(path, symbol);
  }

  const toolsDrawer = hand.at !== 'none' && <ToolsDrawer key={hand.thread.threadId} ref={drawer} hand={hand} ready={canInspect} refused={refused}
    work={current?.work} compaction={notice ? undefined : current?.compaction} inspectFile={inspect} origin={inspectionOrigin} />;
  // Drawn once, above the loading screen and the village alike, so an open form outlives the change between them.
  const toolbar = (model || toolsDrawer) && <div className="td-world-toolbar" onKeyDown={event => {
    if (event.key !== 'Escape') return;
    // Tools is closed here. A drawer still open in the village closes as if the key was pressed there.
    const village = event.currentTarget.closest('.td-project-world')?.querySelector('.td-squad');
    const view = village?.ownerDocument.defaultView;
    if (view && village?.dispatchEvent(new view.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) === false)
      event.preventDefault();
  }}>
    {model && <button ref={loomButton} type="button" onClick={() => {
      if (drawer.current) drawer.current.open = false;
      setLoomOpen(true);
    }}>Loom</button>}
    {toolsDrawer}
  </div>;

  return <div ref={world} className={`td-project-world${shown ? '' : ' td-project-world-loading'}`}
    onClickCapture={event => {
      const view = event.currentTarget.ownerDocument.defaultView;
      if (drawer.current?.open && view && event.target instanceof view.Element && event.target.closest('.td-symbol-open')) {
        drawer.current.open = false;
      }
    }}
    onKeyDownCapture={event => {
      if (event.key !== 'Escape' || !drawer.current?.open) return;
      event.preventDefault();
      event.stopPropagation();
      drawer.current.open = false;
      drawer.current.querySelector<HTMLElement>(':scope > summary')?.focus();
    }}>
    {toolbar}
    {!shown && (pageBridge || bridge.canvas || visit?.journey.switched) && <div className="td-crossing" ref={crossing} aria-hidden="true" />}
    {model && (repositoryChoice.offered.length > 0 || repositoryChoice.withdrawn || repositoryChoice.worktree) &&
      <div className="td-project-navigation-controls">
        {(repositoryChoice.offered.length > 0 || repositoryChoice.worktree) && <label>Repository
          <select value={repository ?? ''} onFocus={() => { if (currentChoice()) repositories.refresh(2000); }}
            onChange={event => { if (currentChoice()) repositories.choose(event.currentTarget.value || undefined); }}>
            <option value="">{projectFolderLabel}</option>
            {repositoryChoice.worktree && <option value={repositoryChoice.worktree.id}>Worktree · {repositoryChoice.worktree.label}</option>}
            {repositoryChoice.offered.map(({ id }) => <option key={id} value={id}>{repositoryNames.get(id)}</option>)}
          </select>
        </label>}
        {repositoryChoice.withdrawn && <p role="status">That {repositoryChoice.withdrawn} is no longer available. Showing the project folder.</p>}
      </div>}
    {(progress || notice || sourceError) && <p className="td-project-world-notice" role="status">{sourceError || progress || notice}</p>}
    {shown && <SquadView
      model={model && warning ? { ...model, coverage: { ...model.coverage, stale: true } } : shown}
      selectedId={arriving ? null : selectedId}
      projectTravel={projectTravel}
      {...(tools && canInspect && model && {
        renderEvidence: (actor: Actor) => <ResidentEvidence key={actor.id} scope={tools.scope}
          actor={actor} stale={!!notice || model.coverage.stale} />,
      })}
      projectWork={{
        pageBridge: pageBridge ?? (bridge.shared ? bridge : undefined),
        // Whatever changes while this stays mounted, the scene stays too.
        continuous: true,
        ...(settling && { settling }),
        returnOnFoot: resumed?.onFoot,
        rememberView: walking => { onFoot.current = walking; },
        ...(arriving && { arriving }),
        ...(home && { currentActorId: threadKey(threadId) }),
        ...(actorActions && sourceReturn && sourceAction && { sourceReturn: sourceReturn.origin }),
        ...(projectTravel && model && !notice && !model.coverage.stale && {
          rememberGate: (gate: FileGate) => {
            if (currentChoice()) rememberPanelValue(projectGates, gateKey(gate.checkoutId), gate);
          },
        }),
        ...(!home && (arriving || projectTravel) && (arriving || resumed || (!notice && !model?.coverage.stale)) && {
          returnGate: (checkoutId: string) => currentChoice() ? projectGates.get(gateKey(checkoutId)) : undefined,
        }),
        // A thread's roster names its checkout. Its readers wait for that, so its streets are read once.
        ...(__TRACEDECAY_HAS_ENGINE__ && {
          ...(!(arriving && home) && worldReaders),
          startOnFoot: !!visit || (!!projectTravel && (home || visitingProject || !!bridge.stance || !!resumed?.onFoot)),
        }),
        ...(repository !== undefined && { selectedRepository: repository }),
        ...(__TRACEDECAY_HAS_ENGINE__ && !refused && {
          readWorktrees: repositories.readWorktrees, findWorktree: repositories.findWorktree,
        }),
        ...(repositoryChoice.worktree && { worktree: { id: repositoryChoice.worktree.id, leave: () => repositories.choose(undefined) } }),
        ...(!refused && { async readPullRequests(signal) {
          const result = await client.invoke(identity, openPullRequests, {}, {
            scope: { type: 'project', environmentId, projectId }, signal, deadlineMs: 30000,
          });
          if (!result.ok) throw new Error('Open pull requests unavailable');
          return result.value;
        } }),
        // The Tools drawer reads this thread's checkout. A path in a chosen repository is not a path there.
        ...(tools && canInspect && !notice && !model?.coverage.stale && repository === undefined && {
          inspectPath: (path, symbol) => {
            if (currentChoice()) inspectPath(path, symbol);
          },
        }),
        ...(tools && canInspect && !notice && !model?.coverage.stale && repository === undefined && {
          readBench: (actor: Actor, path: string, signal: AbortSignal) => readSymbolBench(client, tools.scope, actor, path, signal),
        }),
        async readIssues(signal) {
          if (!currentChoice()) throw new DOMException('Project changed.', 'AbortError');
          const result = await client.invoke(identity, openIssues, {}, {
            scope: { type: 'project', environmentId, projectId }, signal, deadlineMs: 20000,
          });
          if (!currentChoice()) throw new DOMException('Project changed.', 'AbortError');
          if (!result.ok) throw new Error('Project issues unavailable');
          return result.value;
        },
        // The journey holds the scene and the walker's own places. Only the followed file is evidence.
        ...(visit && model && { journey: visit.journey }),
        ...(tools && current && {
          ...(visit && repository === undefined && !notice && !model?.coverage.stale && typeof tools.followFile === 'string' && {
            followFile: tools.followFile,
          }),
          ...(operator && repository === undefined && { operator }),
          ...(canInspect && repository === undefined && {
            readEdits: (path: string, signal: AbortSignal) => readRecordedEdits(client, tools.scope, path, signal),
          }),
          linkedHere: (current.work ?? []).filter(w => w.kind === 'pr' && w.linkKey).map(w => w.id),
          async readChecks(item, signal) {
            const link = current.work?.find(w => w.id === item.id);
            if (link?.kind !== 'pr' || !link.linkKey) return { state: 'unlinked' } as const;
            const result = await client.invoke(identity, boatChecks, link.linkKey, {
              scope: tools.scope, signal, deadlineMs: 20000,
            });
            return result.ok ? result.value : { state: 'unavailable' } as const;
          },
        }),
      }}
      {...(inspectSelected && actorActions && !notice && !model?.coverage.stale && {
        onInspectFile: (actor: Actor, path: string, camera?: VillageViewpoint) => { if (currentChoice() && actor.id === selectedId) void inspectSelected(path, camera); },
      })}
      {...(returning && !arriving && { returnToRequest: returning.owner })}
      onSelect={id => {
        if (!currentChoice()) return;
        const next = selectedId === id ? null : id;
        requests.delete(panel);
        setReturning(undefined);
        savePanelState(panel, { selectedId: next });
        setSourceError(null);
        setSourceReturn(undefined);
        setInspection(undefined);
        select(next);
      }}
      {...(actorActions && (tools || placeActions?.openRuntimeRequest) && !notice && !model?.coverage.stale && { onOpenRequest: openRequest })}
    />}
    {snapshot && loomOpen && <ThreadLoom snapshot={snapshot} notice={notice} currentId={current?.id}
      onClose={() => {
        setLoomOpen(false);
        requestAnimationFrame(() => loomButton.current?.focus({ preventScroll: true }));
      }} />}
  </div>;
}

export function Panel(props: WorkspacePanelProps) {
  const { environmentId, projectId } = props.scope;
  const { bridge, session } = useScene(props.presentation);
  return <ProjectNavigation key={JSON.stringify([environmentId, projectId, props.scope.threadId, session])}
    environmentId={environmentId} projectId={projectId} {...(props.projectNavigation && { navigation: props.projectNavigation })}>
    <ProjectPanel place={props.scope} standing={{ at: 'home', tools: props }} session={props.followSession} bridge={bridge} />
  </ProjectNavigation>;
}

// A host identity can recover only the cleared renderer, the anonymous coast and where the walker stood.
export function ProjectPage({ pageInstance, presentation, scope: { environmentId, projectId, threadId }, resultKey, actions, projectNavigation }: PluginPageProps) {
  const { bridge, session } = useScene(presentation, pageInstance);
  if (!environmentId || !projectId) return <p role="status">Select a project to see its agents.</p>;
  return <ProjectNavigation key={JSON.stringify([environmentId, session])}
    environmentId={environmentId} projectId={projectId} {...(projectNavigation && { navigation: projectNavigation })}>
    {resultKey?.startsWith('decision:') ? threadId
      ? <DecisionSearchResult key={JSON.stringify([environmentId, projectId, threadId, resultKey])}
        scope={{ environmentId, projectId, threadId }} resultKey={resultKey} actions={actions} />
      : <p role="status">{resultKey === decisionThreadKey
        ? 'Saved decisions are searched from a thread. Open a thread in this project, then search again.'
        : 'Open this decision from a thread.'}</p>
      : <ProjectPanel place={{ environmentId, projectId }} standing={{ at: 'project' }} placeActions={actions} bridge={bridge}
        pageBridge={projectNavigation ? bridge : undefined} />}
  </ProjectNavigation>;
}
