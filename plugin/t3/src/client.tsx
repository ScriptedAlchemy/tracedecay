import { useFeatureClient } from '@t3tools/plugin-api/feature-client';
import type { ScreenViewProps } from '@t3tools/plugin-api/ui';
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { navigationNotice, NavigationRefusal, type Actor, type RequestOwner, type Squad, type ProjectWork, type FileGate } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import { useScopedRef, useScopedState } from '../../../dashboard/src/workspaces/agents/squad/scopedState.ts';
import { crossing, journeys, type Journey } from '../../../dashboard/src/workspaces/agents/squad/village/threadTravel.ts';
import { operatorVisit } from '../../../dashboard/src/workspaces/agents/squad/village/operatorVisit.ts';
import { useHeldVisit } from '../../../dashboard/src/workspaces/agents/squad/village/useHeldVisit.ts';
import { ResidentEvidence } from './ResidentEvidence.tsx';
import { readSymbolBench } from './residentBench.ts';
import { readRecordedEdits } from './recordedEdits.ts';
import { SquadView } from '../../../dashboard/src/workspaces/agents/squad/SquadView.tsx';
import { ThreadLoom } from './loom/ThreadLoom.tsx';
import type { ProjectSnapshot } from './loom/project.ts';
import { handOf, type Hand } from './hand.ts';
import { requireOpened } from './hostUi.ts';
import { ProjectNavigation, useProjectTravel } from './ProjectNavigation.tsx';
import { sourceOwner, squadForProject, threadKey } from './projection.ts';
import { heldRoster, readPages } from './readPages.ts';
import { requestRead, type RefreshPlan } from './refreshPlan.ts';
import { createRepositorySelection, projectFolderLabel, repositoryLabels, type RepositoryChoice } from './repositorySelection.ts';
import { ToolsDrawer } from './ToolsDrawer.tsx';
import { WorldNotice } from './WorldNotice.tsx';
import { boatChecks } from './impact.ts';
import { identity, openIssues, openPullRequests, readSquad } from './schema.ts';
import { DecisionCard, useSavedDecision } from './DecisionCard.tsx';
import '../../../dashboard/src/workspaces/agents/squad/tokens.css';
import './client.css';

declare const __TRACEDECAY_HAS_ENGINE__: boolean;

const selectionsKey = 'tracedecay.workspace.selection';
const keptLimit = 64;

/** The selected resident of each thread and project, which outlives a reload of T3. */
function restoreSelections(): Map<string, string> {
  try {
    const entries: unknown = JSON.parse(window.sessionStorage.getItem(selectionsKey) ?? '[]');
    if (Array.isArray(entries)) {
      return new Map(entries.slice(-keptLimit).flatMap(entry =>
        Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string'
          ? [[entry[0], entry[1]] as const] : [],
      ));
    }
  } catch {
    // Selections remain available in memory when browser storage is unavailable.
  }
  return new Map();
}

const selections = restoreSelections();
// An update that never finishes cannot keep old evidence on show for longer than this.
const evidenceLifetimeMs = 60_000;
const projectGates = new Map<string, FileGate>();

/** A request that took the user off this world. T3 can end the scene before they come back. */
type LeftFor = { readonly owner: RequestOwner; readonly onFoot: boolean | undefined };
const leftFor = new Map<string, LeftFor>();

function keep<T>(values: Map<string, T>, key: string, value: T | null) {
  values.delete(key);
  if (value !== null) values.set(key, value);
  const oldest = values.keys().next();
  if (values.size > keptLimit && !oldest.done) values.delete(oldest.value);
}

function saveSelection(key: string, selectedId: string | null) {
  keep(selections, key, selectedId);
  try {
    if (selections.size) window.sessionStorage.setItem(selectionsKey, JSON.stringify([...selections]));
    else window.sessionStorage.removeItem(selectionsKey);
  } catch {
    // Keep using the in-memory selection when browser storage is unavailable.
  }
}

/** The world before a project's first roster. It observes nobody and claims nothing about them. */
function unreadSquad(scope: string): Squad {
  return { scope, actors: [], operations: [], requests: [], coverage: {
    actors: 'unavailable', operations: 'unavailable', requests: 'unavailable', stale: false, reasons: [] } };
}

/**
 * Bramblewick, with a place and perhaps a thread in hand. T3 mounts it once in a window and moves it by new props,
 * so neither the place nor the thread is ever a key here.
 */
export function Bramblewick(props: ScreenViewProps) {
  return <ProjectNavigation environmentId={props.environmentId} place={props.place} hand={props.hand} travel={props.travel}>
    <World environmentId={props.environmentId} place={props.place} hand={props.hand} ready={props.ready} />
  </ProjectNavigation>;
}

function World({ environmentId, place: { projectId, stay, actions }, hand: held, ready }:
  Pick<ScreenViewProps, 'environmentId' | 'place' | 'hand' | 'ready'>) {
  const client = useFeatureClient();
  const projectTravel = useProjectTravel();
  // Keeps the scene while the world is off this mount, as after T3 refused a project.
  const [bridge] = useState(crossing);
  const [beginJourney] = useState(journeys);
  const scope = JSON.stringify([environmentId, projectId]);
  // What was read belongs to one stay in the place. The same project can come back with another root.
  const visiting = JSON.stringify([scope, stay]);
  const inspect = useRef<NonNullable<ProjectWork['inspectPath']> | null>(null);
  const drawer = useRef<HTMLDetailsElement | null>(null);
  const inspectionOrigin = useRef<HTMLElement | null>(null);
  // The roster, the repository choice and the gates belong to one stay in the place. The next thread there finds
  // them as they are. What was selected, opened or asked for belongs to the thread and starts again with each.
  const [canInspect, setCanInspect] = useScopedState(visiting, () => false);
  const [refused, setRefused] = useScopedState(visiting, () => false);
  const [handAt, setHandAt] = useState<Hand['at']>('none');
  const hand = handOf(handAt, held, refused ? 'refused' : canInspect ? 'read' : 'unread');
  if (hand.at !== handAt) setHandAt(hand.at);
  const tools = hand.at === 'here' ? hand.tools : undefined;
  const threadId = hand.at === 'here' || hand.at === 'returning' ? hand.thread.threadId : undefined;
  const home = threadId !== undefined;
  /** Names what is remembered for the thread in hand, or for the project without one. */
  const memory = JSON.stringify([environmentId, projectId, threadId]);
  const leg = JSON.stringify([visiting, threadId]);
  const [snapshot, setSnapshot] = useScopedState<ProjectSnapshot | null>(visiting, () => null);
  const model: Squad | undefined = snapshot?.squad;
  const [loomOpen, setLoomOpen] = useScopedState(leg, () => false);
  const loomButton = useRef<HTMLButtonElement>(null);
  const [warning, setWarning] = useScopedState<string | null>(visiting, () => 'Reading this project…');
  // A read in progress keeps the last evidence. Only a warning withholds it.
  const [progress, setProgress] = useScopedState<string | null>(visiting, () => null);
  const notice = warning;
  const [paging, setPaging] = useScopedState(visiting, () => false);
  const activity = tools?.activity;
  const current = threadId === undefined ? undefined : model?.actors.find(actor => actor.id === threadKey(threadId));
  const operator = useHeldVisit(tools && current && model && !notice && !model.coverage.stale
    ? { owner: JSON.stringify([model.scope, current.id]), visit: operatorVisit(current, model.actors, tools.scope.threadId, tools.operatorActivity, tools.operatorPresence) }
    : undefined);
  const chosen = useScopedRef<RepositoryChoice | undefined>(visiting, () => undefined);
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
  const [sourceError, setSourceError] = useScopedState<string | null>(leg, () => null);
  // A journey begins with each thread. After the first render, the world it begins in is already mounted.
  const [{ visit }] = useScopedState(leg, (before?: { visit: { journey: Journey; activate: () => void } | undefined }) => ({
    visit: threadId !== undefined ? beginJourney(scope, memory, before !== undefined) : undefined,
  }));
  useLayoutEffect(() => { visit?.activate(); }, [visit]);
  const [selectedId, select] = useScopedState<string | null>(leg, () => selections.get(memory) ?? null);
  // Only a new scene can return from a request. One that stayed mounted is still where the user left it.
  const [{ left }, setReturn] = useScopedState(leg, (before?: { left: LeftFor | undefined }) =>
    ({ left: before ? undefined : leftFor.get(memory) }));
  useEffect(() => { leftFor.delete(memory); }, [memory]);
  const cited = useSavedDecision(client, tools?.scope, held.at === 'here' ? held.result : undefined);
  // Tools hangs over the card. Whoever opens a decision wants to read that.
  useLayoutEffect(() => { if (cited && drawer.current) drawer.current.open = false; }, [cited?.key]);
  // The walk goes on while this project's first roster is read. An explicit return waits for its resident instead.
  const staged = useRef(false);
  // Without a thread, streets can be surveyed after the first successful page. A thread still needs its checkout.
  const canStart = !!bridge.stance || (!home && paging);
  const onFoot = useRef<boolean>(undefined);
  const arriving = !model && !refused && (staged.current || (canStart && !left));
  const shown = model ?? (arriving ? unreadSquad(scope) : undefined);
  useLayoutEffect(() => { staged.current = !!shown; });
  const parked = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const { canvas } = bridge;
    if (!shown && canvas) parked.current?.replaceChildren(canvas);
  }, [!shown, bridge]);
  useEffect(() => {
    if (left && model) setReturn({ left: undefined });
  }, [left, model]);

  const world = useRef<HTMLDivElement>(null);
  const noticeActivity = useRef<(() => void) | undefined>(undefined);
  // The roster on show belongs to the place. T3 reads it through another client for each thread, and a thread change
  // neither unproves it nor starts its age again. Without a confirmed one, saved threads are of unknown age.
  const read = useScopedRef<{ confirmed: boolean; revision?: number | undefined; updatingSince?: number | undefined }>(visiting, () => ({ confirmed: false }));
  /** T3 refused this place. Whatever thread is in hand by then, nothing read here stays on show. */
  const withdraw = useEffectEvent(() => {
    repositories.revoke();
    setPaging(false);
    setRefused(true);
    setSnapshot(null);
    setLoomOpen(false);
    setCanInspect(false);
    select(null);
    setReturn({ left: undefined });
    setSourceError(null);
    saveSelection(memory, null);
    setWarning('T3 did not allow this project to be read. Check this connection’s access in T3, then open the project again.');
  });
  useEffect(() => {
    const doc = world.current!.ownerDocument;
    const project = { type: 'project' as const, environmentId, projectId };
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let plan: RefreshPlan = { busy: false, dirty: false };
    const held = read.current, roster = heldRoster();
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
        held.updatingSince ??= performance.now();
        if (performance.now() - held.updatingSince > evidenceLifetimeMs) setWarning(message);
      }
      const updating = 'Reading the latest activity…';
      const offline = 'Can’t reach T3 right now. Trying again…';
      const changed = 'The project changed while it was being read. Reading it again…';
      try {
        const outcome = await readPages({
          signal: abort.signal, held: roster,
          ...(held.revision !== undefined && { knownRevision: held.revision }),
          onRetry: ({ kind }) => {
            if (!abort.signal.aborted) setProgress(kind === 'conflict' ? changed : offline);
          },
          readPage: async (input, signal) => {
            const result = await client.invoke(identity, readSquad, input, { scope: project, signal });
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
            held.revision = undefined;
            held.confirmed = false;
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
            squad: squadForProject(scope, outcome.threads, outcome.truncated,
              saved ? undefined : outcome.actorCount, outcome.lastReplayGap, saved),
            threads: outcome.threads,
          });
        }
        if (outcome.status === 'busy' || outcome.status === 'saved') {
          // An unchanged answer must not leave saved threads in place of the current ones.
          if (outcome.status === 'saved') held.revision = undefined;
          // While the server retries it may have missed events, so the last evidence is not current.
          if (outcome.state === 'retrying') setWarning('T3 is catching up after a restart. What you see may be behind…');
          else if (held.confirmed || outcome.status === 'busy') waitForUpdate(updating);
          else setWarning(waiting = 'Showing saved activity while T3 catches up…');
          return;
        }
        held.confirmed = true;
        held.revision = outcome.revision;
        held.updatingSince = undefined;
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
      held.updatingSince = undefined;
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
  }, [client, visiting]);
  // T3 can wrap the same activity in a new object on every render. That must not restart the read above.
  useEffect(() => activity?.subscribe(() => noticeActivity.current?.()), [activity]);

  const openSource = actions?.openSource;
  const selected = model?.actors.find(actor => actor.id === selectedId);
  const owner = selected && sourceOwner(selected);
  const inspectSelected = selected && selected === current && canInspect
    ? (path: string) => inspectPath(path)
    : openSource && owner && selected ? async (path: string) => {
      setSourceError(null);
      try {
        requireOpened(await openSource({ kind: 'workspace', environmentId, projectId, ...owner, path }));
      } catch (cause) {
        setSourceError(navigationNotice(cause, 'This file can’t be opened right now.') ?? null);
      }
    } : undefined;

  const asked = useRef<object>(undefined);
  // Whoever turns to another thread, project or repository is no longer leaving for that request.
  useLayoutEffect(() => { asked.current = undefined; }, [leg, repository]);
  async function openRequest(owner: RequestOwner) {
    if (!currentChoice()) return;
    if (owner.environmentId !== environmentId) throw new NavigationRefusal('scope-mismatch');
    if (!actions) throw new NavigationRefusal('unavailable');
    const own = asked.current = {};
    const walking = onFoot.current;
    const result = requireOpened(await actions.openRuntimeRequest({ kind: 'runtime-request', environmentId,
      projectId: owner.projectId, threadId: owner.threadId, requestId: owner.requestId }));
    // T3 opened it over this world, beside it or in another window, and gives focus back itself.
    if (asked.current !== own || result.returnFocus === false || world.current?.getClientRects().length) return;
    keep(leftFor, memory, { owner, onFoot: walking });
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

  const toolsDrawer = hand.at !== 'none' && <ToolsDrawer key={hand.thread.threadId} ref={drawer} hand={hand} openSource={openSource} ready={canInspect} refused={refused}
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
    }}>Timeline</button>}
    {toolsDrawer}
  </div>;

  return <div ref={world} className={`td-project-world${shown ? '' : ' td-project-world-loading'}`}
    onClickCapture={event => {
      // Whoever acts here has come back to this scene.
      leftFor.delete(memory);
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
    {!shown && <div className="td-crossing" ref={parked} aria-hidden="true" />}
    {model && (repositoryChoice.offered.length > 0 || repositoryChoice.withdrawn || repositoryChoice.worktree) &&
      <div className="td-project-navigation-controls">
        {(repositoryChoice.offered.length > 0 || repositoryChoice.worktree) && <label><span>Repository</span>
          <select value={repository ?? ''} onFocus={() => { if (currentChoice()) repositories.refresh(2000); }}
            onChange={event => { if (currentChoice()) repositories.choose(event.currentTarget.value || undefined); }}>
            <option value="">{projectFolderLabel}</option>
            {repositoryChoice.worktree && <option value={repositoryChoice.worktree.id}>Worktree · {repositoryChoice.worktree.label}</option>}
            {repositoryChoice.offered.map(({ id }) => <option key={id} value={id}>{repositoryNames.get(id)}</option>)}
          </select>
        </label>}
        {repositoryChoice.withdrawn && <p role="status">That {repositoryChoice.withdrawn} is no longer available. Showing the project folder.</p>}
      </div>}
    {(progress || notice || sourceError) && <WorldNotice text={(sourceError || progress || notice)!} alone={!shown} />}
    {cited && <DecisionCard key={cited.key} decision={cited} openSource={openSource} />}
    {shown && <SquadView
      model={model && warning ? { ...model, coverage: { ...model.coverage, stale: true } } : shown}
      selectedId={arriving ? null : selectedId}
      projectTravel={projectTravel}
      {...(tools && canInspect && model && {
        // The agent's card beside it is keyed by the agent alone, and two siblings cannot share a key.
        renderEvidence: (actor: Actor) => <ResidentEvidence key={JSON.stringify([threadId, actor.id])} scope={tools.scope}
          actor={actor} stale={!!notice || model.coverage.stale} />,
      })}
      projectWork={{
        bridge,
        drawn: ready,
        returnOnFoot: left?.onFoot,
        rememberView: walking => { onFoot.current = walking; },
        ...(arriving && { arriving }),
        ...(home && { currentActorId: threadKey(threadId) }),
        // The Tools drawer and a saved decision name files of this project's own checkout.
        ...(cited?.hit && repository === undefined && { startFile: cited.hit.path }),
        ...(projectTravel && model && !notice && !model.coverage.stale && {
          rememberGate: (gate: FileGate) => {
            if (currentChoice()) keep(projectGates, gateKey(gate.checkoutId), gate);
          },
        }),
        ...(!home && (arriving || projectTravel) && (arriving || left || (!notice && !model?.coverage.stale)) && {
          returnGate: (checkoutId: string) => currentChoice() ? projectGates.get(gateKey(checkoutId)) : undefined,
        }),
        // A thread's roster names its checkout. Its readers wait for that, so its streets are read once.
        ...(__TRACEDECAY_HAS_ENGINE__ && {
          ...(!(arriving && home) && worldReaders),
          startOnFoot: !!projectTravel && (home || !!bridge.stance || !!left?.onFoot),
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
        onInspectFile: (actor: Actor, path: string) => { if (currentChoice() && actor.id === selectedId) void inspectSelected(path); },
      })}
      {...(left && !arriving && { returnToRequest: left.owner })}
      onSelect={id => {
        if (!currentChoice()) return;
        const next = selectedId === id ? null : id;
        asked.current = undefined;
        setReturn({ left: undefined });
        saveSelection(memory, next);
        setSourceError(null);
        select(next);
      }}
      {...(actorActions && actions && !notice && !model?.coverage.stale && { onOpenRequest: openRequest })}
    />}
    {snapshot && loomOpen && <ThreadLoom snapshot={snapshot} notice={notice} currentId={current?.id}
      onClose={() => {
        setLoomOpen(false);
        requestAnimationFrame(() => loomButton.current?.focus({ preventScroll: true }));
      }} />}
  </div>;
}
