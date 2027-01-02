import { checkoutLabel, workName, workStatus } from './village/work.ts';
import { Fragment, useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactNode, RefObject } from 'react';
import { assignSlots, mapSlots, SECTORS, slotPosition } from './layout.ts';
import { navigationNotice, actorLabel, actorOmissions, providerName, sessionDiscriminators, type Actor, type AttentionRequest, type DeliveryReceipt, type Operation, type Squad, type SquadViewProps } from './model.ts';
import './tokens.css';
import './SquadView.css';
import { agentState, agentWord, agentWork, needsYou, recordWord, requestWords, waitingRequests, type AgentState } from './agentState.ts';
import { useScopedState } from './scopedState.ts';
import { useThreadLeg } from './village/useThreadLeg.ts';
import { MapDoors } from './village/MapDoors.tsx';
import { useSurvey } from './village/useSurvey.ts';
import { currentHomes } from './village/history.ts';
import { Village } from './village/Village.tsx';
import { pressGuard } from './pressGuard.ts';
import { assignDistricts, isActive, matchLabel, streets, type Districts, type Resident } from './village/residents.ts';
import { observedDestination } from './village/workPlace.ts';
import { callText } from './village/workState.ts';

const EMPTY_SLOTS: ReadonlyMap<string, number> = new Map();
const SLOT_SCOPES = 8;
const ROSTER_PAGE_SIZE = 8;
const DELIVERY_PAGE_SIZE = 8;

type Point = { readonly x: number; readonly y: number };
type AgentOnBoard = Resident & {
  readonly operations: readonly Operation[];
};
type AgentDelivery = { receipt: DeliveryReceipt; sender: Actor; recipient: Actor };

function groupByActor<T>(items: readonly T[], actorId: (item: T) => string | null) {
  const groups = new Map<string | null, T[]>();
  for (const item of items) {
    const id = actorId(item);
    const current = groups.get(id);
    if (current) current.push(item);
    else groups.set(id, [item]);
  }
  return groups;
}

function indexDeliveries(actors: readonly Actor[], deliveries: Squad['deliveries']) {
  const index = new Map<string, AgentDelivery[]>();
  if (!deliveries?.length) return index;

  const byId = new Map(actors.map(actor => [actor.id, actor]));
  for (let position = deliveries.length - 1; position >= 0; position--) {
    const receipt = deliveries[position]!;
    const sender = byId.get(JSON.stringify(['thread', receipt.senderThreadId]));
    const recipient = byId.get(JSON.stringify(['thread', receipt.recipientThreadId]));
    if (!sender || !recipient || sender === recipient) continue;

    const delivery = { receipt, sender, recipient };
    for (const { id } of [sender, recipient]) {
      const rows = index.get(id);
      if (rows) rows.push(delivery);
      else index.set(id, [delivery]);
    }
  }
  return index;
}

const lastMessage = (sent: AgentDelivery | undefined) =>
  sent && { to: sent.recipient.id, at: Date.parse(sent.receipt.at) };

const tones: Partial<Record<AgentState, string>> = { 'needs-you': 'attention', failed: 'failure', working: 'active' };
const actorTone = (agent: AgentOnBoard) => tones[agentState(agent)] ?? 'quiet';

function hasDelegationIssue({ link }: Actor): boolean {
  return link === 'missing_parent' || link === 'cycle';
}

function requestKey(owner: AttentionRequest['owner'], response?: AttentionRequest['response']['type']): string {
  const { environmentId, projectId, threadId, requestId } = owner;
  return JSON.stringify([environmentId, projectId, threadId, requestId, response]);
}

function ownerKey(request: AttentionRequest): string {
  return requestKey(request.owner, request.response.type);
}

function positionStyle({ x, y }: Point): CSSProperties {
  return { left: `${x}%`, top: `${y}%` };
}

function Observation({ label, count, coverage }: {
  label: string;
  count: number;
  coverage: Squad['coverage']['actors'];
}) {
  return (
    <div className="td-squad-observation">
      <dt>{label}</dt>
      <dd>{coverage === 'unavailable' && count === 0 ? 'Unknown' : count}</dd>
      {coverage === 'partial' && <dd className="td-squad-qualifier">May be more</dd>}
      {coverage === 'unavailable' && count > 0 && <dd className="td-squad-qualifier">Can’t be read now</dd>}
    </div>
  );
}

function Portrait({ place }: { place: number }) {
  const coat = ['#ee863b', '#a7c75c', '#ffd9ce', '#82619a'][place];
  return (
    <svg className="td-squad-portrait" viewBox="0 0 40 40" fill={coat} aria-hidden="true">
      {place === 0 && <path d="M4 21 5 5 18 13h4L35 5l1 16Z" />}
      {place === 1 && <path d="M20 15Q7 13 8 3q11 0 12 10Q21 3 32 2q1 10-12 13Z" />}
      {place === 2 && <path d="M11 19Q2 1 10 1q5 0 8 16h5Q24 1 30 1q7 0-1 18Z" />}
      <ellipse cx="20" cy="24" rx="16" ry="13" />
      {place === 0 && <path fill="#fff0ca" d="M4 24q10-2 16 6 6-8 16-6c0 16-32 16-32 0" />}
      {place === 1 && <ellipse cx="20" cy="25" rx="13" ry="10" fill="#fff0ca" />}
      {place === 3 && <>
        <path fill="#534c89" d="M1 19 8 15 18 1l14 13 7 4Z" />
        <path fill="#ffc14b" d="m17 12 3-3 3 3-3 3Z" />
        <circle fill="#ffe4a9" cx="13" cy="25" r="6" />
        <circle fill="#ffe4a9" cx="27" cy="25" r="6" />
      </>}
      <g fill="#382232"><circle cx="13" cy="24" r="2.6" /><circle cx="27" cy="24" r="2.6" /></g>
      <path stroke="#382232" strokeWidth="1.6" d="M17 28q3 4 6 0" fill="none" />
    </svg>
  );
}

function DelegationLine({ from, to }: { from: Point; to: Point }) {
  const style = {
    left: `${Math.min(from.x, to.x)}%`,
    top: `${Math.min(from.y, to.y)}%`,
    width: `${Math.abs(from.x - to.x)}%`,
    height: `${Math.abs(from.y - to.y)}%`,
    '--line-start': from.x <= to.x ? '0%' : '100%',
    '--line-end': from.x <= to.x ? '100%' : '0%',
    '--line-mid': from.y === to.y ? '0%' : '50%',
  } as CSSProperties;
  return (
    <span
      aria-hidden="true"
      className="td-squad-line"
      data-down={from.y <= to.y}
      data-vertical={from.x === to.x}
      style={style}
    ><span /></span>
  );
}

function AgentMarker({ agent, selected, onSelect, label, rosterMatch }: {
  rosterMatch: boolean;
  agent: AgentOnBoard & { position: Point };
  selected: boolean;
  onSelect: SquadViewProps['onSelect'];
  label: string;
}) {
  const { actor, wants } = agent;
  // Calls that wait for an answer are not progress.
  const active = wants ? [] : agent.active;
  return (
    <div className="td-squad-marker" data-tone={actorTone(agent)} style={positionStyle(agent.position)}>
      <button
        type="button"
        className="td-squad-marker-button"
        data-look="pin"
        data-roster-match={rosterMatch || undefined}
        aria-description={rosterMatch ? 'Roster match' : undefined}
        aria-label={[label, agentWord(agent), wants, active.length && `${active.length} active operations`].filter(Boolean).join(', ')}
        aria-pressed={selected}
        title={label}
        onClick={() => onSelect(actor.id)}
      >
        <span className="td-squad-pedestal"><Portrait place={agent.place} /></span>
        <span className="td-squad-call-sign">{label}</span>
      </button>
      {active.length > 0 && (
        <span className="td-squad-call-chips">
          {active.slice(0, 2).map((operation) => (
            <span key={operation.id} title={operation.label}>{operation.label}</span>
          ))}
          {active.length > 2 && <span title={`${active.length - 2} more active operations`}>+{active.length - 2}</span>}
        </span>
      )}
    </div>
  );
}

/** What an agent without a running call did last. The same evidence decides where it stands and where following it leads. */
function LatestWork({ agent, head }: { agent: AgentOnBoard; head: string | null | undefined }) {
  const { actor } = agent, latest = observedDestination(agent, head);
  if (latest?.path) return (
    <ul className="td-squad-operations">
      <li>
        <span><strong>{latest.reason}</strong><small>{latest.path}</small></span>
        <span><time dateTime={new Date(latest.at).toISOString()}>{new Date(latest.at).toLocaleString()}</time></span>
      </li>
    </ul>
  );
  const recorded = latest || actor.files?.length || actor.tools?.length || actor.refusals?.length || actor.historyIncomplete || actor.editsIncomplete;
  return <p className="td-squad-muted">{recorded ? 'Work location unknown.' : 'No activity yet.'}</p>;
}

function OperationList({ operations, stopped = false }: { operations: readonly Operation[]; stopped?: boolean }) {
  return (
    <ul className="td-squad-operations">
      {operations.map((operation) => (
        <li key={operation.id}>
          <span><strong>{callText(operation)}</strong></span>
          <span data-tone={!stopped && isActive(operation.status) ? 'active' : 'quiet'}>{recordWord(stopped ? 'waiting' : operation.status)}</span>
        </li>
      ))}
    </ul>
  );
}

/** Who asks, what they want, what it is about, and the way to answer. It shows no identifier and no kind code. */
function RequestCard({ request, actor, thread, blocked, onOpenRequest, onSelect, restoreFocus, returnButton, discriminators }: {
  request: AttentionRequest;
  actor: Actor | undefined;
  /** The thread that holds the request, when another agent asks through it. */
  thread: Actor | undefined;
  blocked: boolean;
  onOpenRequest: SquadViewProps['onOpenRequest'];
  onSelect: SquadViewProps['onSelect'];
  restoreFocus: () => void;
  returnButton: RefObject<HTMLButtonElement | null> | null;
  discriminators: ReadonlyMap<string, string>;
}) {
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string>();
  const whoId = useId(), wantsId = useId();
  const attempt = useRef<object | null>(null);
  const card = useRef<HTMLLIElement>(null);
  useLayoutEffect(() => {
    const entry = card.current;
    return () => {
      attempt.current = null;
      if (entry?.contains(entry.ownerDocument.activeElement)) restoreFocus();
    };
  }, [restoreFocus]);

  async function openRequest() {
    if (attempt.current || !onOpenRequest || blocked) return;
    const token = {};
    attempt.current = token;
    setOpening(true);
    setError(undefined);
    try {
      await onOpenRequest(request.owner);
    } catch (cause) {
      if (attempt.current === token) setError(navigationNotice(cause, 'Could not open this request. Try again.'));
    } finally {
      if (attempt.current === token) {
        attempt.current = null;
        setOpening(false);
      }
    }
  }

  const { response } = request;
  const { wants, about } = requestWords(request);

  return (
    <li className="td-squad-request" ref={card}>
      <div className="td-squad-request-heading">
        <strong id={whoId}>{actor ? <button type="button" className="td-squad-link" onClick={() => onSelect(actor.id)}>{actorLabel(actor, discriminators)}</button>
          : 'An agent outside this view'}</strong>
        {thread && <span>In the thread “{actorLabel(thread, discriminators)}”</span>}
      </div>
      <div id={wantsId}>
        <p>{wants}</p>
        {about && <p className="td-squad-attribution">{about}</p>}
      </div>
      {response.type === 'not_resumable' && <p className="td-squad-muted">{response.reason}</p>}
      {blocked ? <p className="td-squad-muted">Opening is paused until the request is refreshed.</p> :
        onOpenRequest ? (
          <button ref={returnButton} type="button" className="td-squad-control" aria-describedby={`${whoId} ${wantsId}`} aria-disabled={opening}
            onKeyDown={event => { if (event.key === 'Enter' && event.repeat) event.preventDefault(); }} onClick={openRequest}>
            {opening ? 'Opening…' : 'Open request'}
          </button>
        ) : <p className="td-squad-muted">Opening is unavailable in this view.</p>}
      {error && <p role="alert">{error}</p>}
    </li>
  );
}

function Paging({ index, count, label, onChange }: {
  index: number;
  count: number;
  label: string;
  onChange: (index: number) => void;
}) {
  if (count <= 1) return null;
  return (
    <nav className="td-squad-paging" aria-label={label}>
      <button type="button" className="td-squad-control" aria-disabled={index === 0} onClick={() => { if (index > 0) onChange(index - 1); }}>Previous</button>
      <span>{index + 1} / {count}</span>
      <button type="button" className="td-squad-control" aria-disabled={index + 1 === count} onClick={() => { if (index + 1 < count) onChange(index + 1); }}>Next</button>
    </nav>
  );
}

function useRoster(scope: string, agents: readonly AgentOnBoard[], discriminators: ReadonlyMap<string, string>) {
  const [search, setSearch] = useScopedState(scope, () => '');
  const [exceptionsOnly, setExceptionsOnly] = useScopedState(scope, () => false);
  const [page, setPage] = useScopedState(scope, () => 0);
  const filter = search.trim().toLowerCase();
  // Whoever needs you is on the first page.
  const ordered = useMemo(() => {
    const first = needsYou(agents);
    return first.length ? [...first, ...agents.filter(row => !first.includes(row))] : agents;
  }, [agents]);
  const exceptions = useMemo(() => ordered.filter(row =>
    ['needs-you', 'failed'].includes(agentState(row)) || hasDelegationIssue(row.actor)), [ordered]);
  const candidates = exceptionsOnly ? exceptions : ordered;
  const matches = useMemo(() => !filter ? candidates : candidates.filter(({ actor }) => {
    const work = actor.work?.flatMap(item => [item.scope, workName(item), item.title]) ?? [];
    return [actorLabel(actor, discriminators), providerName(actor.provider), actor.provider, checkoutLabel(actor), ...work]
      .join(' ').toLowerCase().includes(filter);
  }), [candidates, discriminators, filter]);
  const filtering = exceptionsOnly || filter !== '';
  const matchIds = useMemo(() => filtering ? new Set(matches.map(row => row.actor.id)) : undefined,
    [filtering, matches]);
  return { search, setSearch, exceptionsOnly, setExceptionsOnly, page, setPage, exceptions, matches, matchIds };
}

function Roster({ roster, agents, selectedId, onSelect, coverage, omissions, discriminators, hidden, headingRef, rosterRef }: {
  roster: ReturnType<typeof useRoster>;
  agents: readonly AgentOnBoard[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  rosterRef: RefObject<HTMLElement | null>;
  hidden: boolean;
  headingRef: RefObject<HTMLHeadingElement | null>;
  coverage: Squad['coverage']['actors'];
  omissions: string;
  discriminators: ReadonlyMap<string, string>;
}) {
  const { search, setSearch, exceptionsOnly, setExceptionsOnly, page, setPage, exceptions, matches, matchIds } = roster;
  const pageCount = Math.ceil(matches.length / ROSTER_PAGE_SIZE);
  const index = Math.min(page, Math.max(0, pageCount - 1));
  const first = index * ROSTER_PAGE_SIZE + 1;
  const last = Math.min((index + 1) * ROSTER_PAGE_SIZE, matches.length);
  const shown = matches.length === 0 ? '0' : first === last ? `${first}` : `${first}–${last}`;
  const filtering = matchIds !== undefined;
  const counts = [
    `${shown} of ${filtering ? `${matches.length} matching` : agents.length}`,
    ...filtering ? [`${agents.length - matches.length} filtered out`] : [],
    omissions,
  ].filter(Boolean).join(' · ');

  return (
    <section ref={rosterRef} className="td-squad-card td-squad-roster" aria-label="Agent roster" hidden={hidden}>
      <header>
        <h3 ref={headingRef} tabIndex={-1}>Roster</h3>
        {(exceptions.length > 0 || exceptionsOnly) && (
          <button type="button" className="td-squad-control" aria-pressed={exceptionsOnly} onClick={() => { setExceptionsOnly(!exceptionsOnly); setPage(0); }}>
            Exceptions
          </button>
        )}
      </header>
      {(agents.length > ROSTER_PAGE_SIZE || search !== '' || agents.some(r => r.actor.work?.length || r.actor.checkout)) && (
        <input
          type="search"
          aria-label="Find an agent"
          placeholder="Find an agent"
          value={search}
          onChange={(event) => { setSearch(event.target.value); setPage(0); }}
        />
      )}
      {agents.length > 0 && <p className="td-squad-muted">{counts}</p>}
      {matches.length === 0 && (
        <p className="td-squad-muted">
          {filtering ? 'No matching agents.' : coverage === 'unavailable' ? 'Agents can’t be read right now.' : 'No agents yet.'}
        </p>
      )}
      <ul>
        {matches.slice(index * ROSTER_PAGE_SIZE, (index + 1) * ROSTER_PAGE_SIZE).map((agent) => (
          <li key={agent.actor.id}>
            <button
              type="button"
              data-tone={actorTone(agent)}
              aria-label={[actorLabel(agent.actor, discriminators), providerName(agent.actor.provider), agentWord(agent)].filter(Boolean).join(', ')}
              aria-pressed={agent.actor.id === selectedId}
              data-resident-id={agent.actor.id}
              data-look="row"
              onClick={() => onSelect(agent.actor.id)}
            >
              <Portrait place={agent.place} />
              <span>
                <strong>{agent.actor.name}</strong>
                <small>
                  {providerName(agent.actor.provider)}
                  {discriminators.has(agent.actor.id) && <> · {discriminators.get(agent.actor.id)}</>}
                </small>
              </span>
              <span className="td-squad-roster-status">{agentWord(agent)}</span>
            </button>
          </li>
        ))}
      </ul>
      <Paging index={index} count={pageCount} label="Roster pages" onChange={setPage} />
    </section>
  );
}

function MessageDeliveries({ deliveries, partial, selectedId, onSelect, discriminators, slots }: {
  deliveries: readonly AgentDelivery[];
  partial: boolean;
  selectedId: string;
  onSelect: SquadViewProps['onSelect'];
  discriminators: ReadonlyMap<string, string>;
  slots: ReadonlyMap<string, number>;
}) {
  const heading = useId();
  const [page, setPage] = useState(0);
  const count = Math.ceil(deliveries.length / DELIVERY_PAGE_SIZE);
  const index = Math.min(page, count - 1);

  function endpoint(actor: Actor, threadId: string) {
    const alias = `Agent ${slots.get(actor.id)! + 1}`;
    const name = actor.name.includes(threadId) ? alias : discriminators.get(actor.id)?.includes(threadId)
      ? `${actor.name} · ${alias}` : actorLabel(actor, discriminators);
    return actor.id === selectedId ? name : (
      <button type="button" className="td-squad-link" onClick={() => onSelect(actor.id)}>{name}</button>
    );
  }

  return (
    <section className="td-squad-deliveries" aria-labelledby={heading}>
      <h4 id={heading}>Messages between agents</h4>
      {partial && <p className="td-squad-muted">Some messages may be missing.</p>}
      <ul role="list">
        {deliveries.slice(index * DELIVERY_PAGE_SIZE, (index + 1) * DELIVERY_PAGE_SIZE).map(({ receipt, sender, recipient }) => (
          <li key={receipt.messageId}>
            <span>{endpoint(sender, receipt.senderThreadId)} to {endpoint(recipient, receipt.recipientThreadId)}</span>
            <time dateTime={receipt.at} title={receipt.at}>{new Date(receipt.at).toLocaleString()}</time>
          </li>
        ))}
      </ul>
      <Paging index={index} count={count} label="Message delivery pages" onChange={setPage} />
    </section>
  );
}

function SelectedAgent({ agent, parent, children, coverage, onSelect, locate, follow, discriminators, deliveries, headingRef, head }: {
  agent: AgentOnBoard;
  /** The revision that the map shows. */
  head: string | null | undefined;
  parent: Actor | undefined;
  children: readonly Actor[];
  coverage: Squad['coverage'];
  onSelect: SquadViewProps['onSelect'];
  locate: (() => void) | undefined;
  follow: (() => void) | undefined;
  discriminators: ReadonlyMap<string, string>;
  deliveries: ReactNode;
  headingRef: RefObject<HTMLHeadingElement | null>;
}) {
  const { actor, place, operations } = agent;
  const [page, setPage] = useState(0);
  const count = Math.ceil(children.length / ROSTER_PAGE_SIZE);
  const index = Math.min(page, Math.max(0, count - 1));
  return (
    <section className="td-squad-card td-squad-inspector" aria-label="Selected agent">
      <header>
        <Portrait place={place} />
        <div><h3 ref={headingRef} tabIndex={-1}>{actorLabel(actor, discriminators)}</h3><p>{[providerName(actor.provider), agentWord(agent)].filter(Boolean).join(' · ')}</p></div>
        {follow && <button type="button" className="td-squad-control" onClick={follow}>Follow in world</button>}
        {locate && <button type="button" className="td-squad-control" onClick={locate}>Locate on map</button>}
      </header>
      <dl className="td-squad-metadata">
        {actor.checkout && <><dt>Checkout</dt><dd>{checkoutLabel(actor)} · {actor.checkout.id.slice(0, 6)}</dd></>}
        {actor.work?.map(item => <Fragment key={item.id}>
          <dt>{workName(item)}</dt>
          <dd>{item.scope} · {item.title ?? workStatus(item)}</dd>
        </Fragment>)}
        <dt>Started by</dt>
        <dd>
          {actor.link === 'root' ? 'A person, not another agent' : actor.link === 'cycle' ? 'Unclear: the record names it as its own parent' :
            actor.link === 'linked' && parent
              ? <button type="button" className="td-squad-link" onClick={() => onSelect(parent.id)}>{actorLabel(parent, discriminators)}</button>
              : 'An agent that is no longer listed'}
        </dd>
        {children.length > 0 && <>
          <dt>Delegated to</dt>
          <dd className="td-squad-children">
            {children.slice(index * ROSTER_PAGE_SIZE, (index + 1) * ROSTER_PAGE_SIZE).map((child) => <button type="button" className="td-squad-link" key={child.id} onClick={() => onSelect(child.id)}>{actorLabel(child, discriminators)}</button>)}
            <Paging index={index} count={count} label="Delegate pages" onChange={setPage} />
          </dd>
        </>}
        {!coverage.stale && coverage.actors !== 'unavailable' && actor.compaction && <>
          <dt>Last context compaction</dt>
          <dd>{recordWord(actor.compaction.status)} · {actor.compaction.provider ? providerName(actor.compaction.provider) : 'provider not recorded'} · <time dateTime={actor.compaction.updatedAt}>
            {new Date(actor.compaction.updatedAt).toLocaleString()}
          </time></dd>
        </>}
        {actor.startedAt && <><dt>Started</dt><dd><time dateTime={actor.startedAt}>{actor.startedAt}</time></dd></>}
        {actor.endedAt && <><dt>{actor.status === null ? 'Last observed' : 'Ended'}</dt><dd><time dateTime={actor.endedAt}>{actor.endedAt}</time></dd></>}
      </dl>
      {deliveries}
      <h4>Activity</h4>
      {coverage.operations === 'unavailable' && <p className="td-squad-muted">Activity can’t be read right now.</p>}
      {coverage.operations === 'partial' && <p className="td-squad-muted">Some activity may be missing.</p>}
      {operations.length > 0 ? <OperationList operations={operations} stopped={agentState(agent) === 'needs-you'} /> :
        coverage.operations !== 'unavailable' && <LatestWork agent={agent} head={head} />}
    </section>
  );
}

function supportsVillage() {
  return typeof WebGL2RenderingContext === 'function' && typeof IntersectionObserver === 'function'
    && typeof ResizeObserver === 'function';
}

function SquadBoard({ model, selectedId, onSelect, onOpenRequest, projectWork, onInspectFile, renderEvidence, slots, returnToRequest, projectTravel }: SquadViewProps & {
  slots: ReadonlyMap<string, number>;
}) {
  const { scope } = model;
  const leg = useThreadLeg(projectWork);
  // Another thread in hand brings its own selection and closes what was open for the last one. The roster stays.
  const stay = leg ? JSON.stringify([scope, leg]) : scope;
  const headingId = useId();
  const unavailableId = useId();
  const board = useRef<HTMLElement>(null);
  const mapHeading = useRef<HTMLHeadingElement>(null);
  const rosterHeading = useRef<HTMLHeadingElement>(null);
  const focusRosterOnOpen = useRef(false);
  const attentionHeading = useRef<HTMLHeadingElement>(null);
  const returnButton = useRef<HTMLButtonElement>(null);
  const selectedHeading = useRef<HTMLHeadingElement>(null);
  const deliveryFocus = useRef<string | null>(null);
  const drawerControl = useRef<HTMLElement | null>(null);
  const focusAfterClose = useRef<HTMLElement | null>(null);
  const focusAttentionOnOpen = useRef(false);
  const rosterPanel = useRef<HTMLElement>(null);
  const [rosterOrigin, setRosterOrigin] = useScopedState<string | null>(stay, () => null);
  const agentsControl = useRef<HTMLButtonElement>(null);
  const requestsControl = useRef<HTMLButtonElement>(null);
  const requestTriggerRef = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return;
    return () => {
      if (button === button.ownerDocument.activeElement) requestsControl.current?.focus();
    };
  }, []);
  const detailsControl = useRef<HTMLButtonElement | null>(null);
  const restoreRequestFocus = useCallback(() => {
    (attentionHeading.current ?? selectedHeading.current ?? detailsControl.current)?.focus();
  }, []);
  const drawerId = useId();
  const returning = returnToRequest && requestKey(returnToRequest);
  const [requestTarget, setRequestTarget] = useScopedState(stay, () => returning);
  const savedDrawer = () => returnToRequest ? 'requests'
    : selectedId === null || (onInspectFile && supportsVillage()) ? null : 'agent';
  const [liveDrawer, setDrawer] = useScopedState<'agents' | 'requests' | 'agent' | null>(stay, savedDrawer);
  // A saved selection can only be shown once the first roster names its resident. A drawer opened before then stays.
  const arriving = !!projectWork?.arriving;
  const [awaitsRoster, setAwaitsRoster] = useScopedState(stay, () => arriving);
  if (awaitsRoster && !arriving) {
    setAwaitsRoster(false);
    if (liveDrawer === null) setDrawer(savedDrawer());
  }
  const [replaying, setReplaying] = useScopedState(scope, () => false);
  const drawer = replaying ? null : liveDrawer;
  const [requestActors, setRequestActors] = useScopedState<readonly string[] | undefined>(stay, () => undefined);
  if (liveDrawer !== 'requests' && requestActors !== undefined) setRequestActors(undefined);
  useLayoutEffect(() => {
    if (returning) {
      setRequestActors(undefined);
      drawerControl.current = requestsControl.current;
      setDrawer('requests');
      setRequestTarget(returning);
    }
  }, [returning]);
  useLayoutEffect(() => {
    if (drawer === 'agents') {
      if (rosterOrigin !== null) {
        const rows = rosterPanel.current?.querySelectorAll<HTMLButtonElement>('[data-resident-id]');
        const row = rows && Array.from(rows).find(button => button.dataset.residentId === rosterOrigin);
        const trigger = drawerControl.current?.isConnected ? drawerControl.current : agentsControl.current;
        (row ?? trigger ?? rosterHeading.current)?.focus();
      } else if (focusRosterOnOpen.current) rosterHeading.current?.focus({ preventScroll: true });
    }
    focusRosterOnOpen.current = false;
    if (liveDrawer !== 'agent' && rosterOrigin !== null) setRosterOrigin(null);
    if (drawer === 'requests' && focusAttentionOnOpen.current) attentionHeading.current?.focus();
    focusAttentionOnOpen.current = false;
    if (drawer === null) focusAfterClose.current?.focus();
    focusAfterClose.current = null;
  }, [drawer, liveDrawer, rosterOrigin]);
  useLayoutEffect(() => {
    if (!requestTarget || drawer !== 'requests') return;
    (returnButton.current ?? attentionHeading.current)?.focus();
    // A stale roster cannot open its requests. The heading keeps the return until a current roster arrives or focus leaves.
    if (returnButton.current || !model.coverage.stale) setRequestTarget(undefined);
  }, [requestTarget, drawer, model.coverage.stale]);
  const [drilldown, setDrilldown] = useScopedState<{ sector: number; page: number } | null>(scope, () => null);
  const [villageAvailable, setVillageAvailable] = useState(supportsVillage);
  const [press] = useState(pressGuard);
  const [followRequest, setFollowRequest] = useScopedState<{ actorId: string } | undefined>(stay, () => undefined);
  const { coverage } = model;
  const omissions = actorOmissions(coverage);
  const requestsBlocked = model.scope === 'codex-replay' || coverage.stale || coverage.requests === 'unavailable';
  const discriminators = useMemo(() => sessionDiscriminators(model.actors), [model.actors]);
  const deliveryIndex = useMemo(() => indexDeliveries(model.actors, model.deliveries), [model.actors, model.deliveries]);

  function selectActor(id: string) {
    if (id !== selectedId) deliveryFocus.current = id;
    onSelect(id);
    setDrawer(id === selectedId ? null : 'agent');
  }

  function closeDrawer() {
    setRequestTarget(undefined);
    if (drawer === 'agent' && rosterOrigin !== null) {
      setDrawer('agents');
      return;
    }
    const fallback = drawer === 'requests' ? requestsControl.current : detailsControl.current ?? agentsControl.current;
    focusAfterClose.current = drawerControl.current?.isConnected ? drawerControl.current : fallback;
    setDrawer(null);
  }

  function showSector(position: { sector: number; page: number } | null) {
    setDrilldown(position);
    mapHeading.current?.focus();
  }
  const [districts, setDistricts] = useScopedState<Districts>(scope, () => new Map());
  const fileKey = useMemo(() => JSON.stringify(model.actors.map(({ id, checkout, files }) =>
    [id, checkout?.id, checkout?.branch, files?.length, files?.at(-1)?.id, files?.at(-1)?.at])), [model.actors]);
  const currentActorId = projectWork?.currentActorId;
  const checkout = model.actors.find(actor => actor.id === currentActorId)?.checkout;
  const readMap = model.scope === 'codex-replay' ? undefined : projectWork?.readMap;
  const [showDoors, setShowDoors] = useScopedState(scope, () => false);
  const survey = useSurvey(
    !villageAvailable && !showDoors && projectWork?.source === 'indexed' ? undefined : readMap,
    fileKey, checkout, currentActorId, board,
  );
  // A walk mounts at the root street. The survey outlives the village, so it must be reading that street
  // too, or a new walk finds only a page it cannot show.
  function surveyRoot() {
    const { directory, offset, branches, search, locate, filesOnly } = survey.query;
    if (directory || offset || branches || search || locate || filesOnly) survey.go({ directory: '', offset: 0, branches: false });
  }
  const snapshot = survey.rootData;
  const homes = useMemo(() => currentHomes(model.actors, snapshot), [model.actors, snapshot]);
  const planned = useMemo(() => assignDistricts(model.actors, districts, homes), [model.actors, districts, homes]);
  if (planned !== districts) setDistricts(planned);
  const { agents, neighborhoods, byId, childrenByParent, unattributed, askers } = useMemo(() => {
    const operations = groupByActor(model.operations, (operation) => operation.actorId);
    const { work } = agentWork(model);
    const askers = new Map([...work].flatMap(([id, { requests }]) => requests.map(request => [request, id] as const)));
    const neighborhoods = streets(model.actors.map((actor) => {
      const { active, requests } = work.get(actor.id)!;
      const tip = snapshot?.tips.find(row => row.checkoutId === actor.checkout?.id && row.name === actor.checkout?.branch);
      return {
        actor,
        home: homes.get(actor.id)!,
        ...(tip && snapshot && { tip: { value: tip, observed:snapshot.observedAt, baseline:snapshot.baseline } }),
        operations: operations.get(actor.id) ?? [],
        active, requests: requests.length,
        ...(requests[0] && { asked: requests[0].at, wants: requestWords(requests[0]).wants }),
        message: lastMessage(deliveryIndex.get(actor.id)?.find(row => row.sender === actor)),
        requestIds: coverage.requests === 'unavailable' ? [] : requests.map(ownerKey),
      };
    }), slots, planned);
    const byId = new Map(neighborhoods.flat().map((agent) => [agent.actor.id, agent]));
    const agents = model.actors.map((actor) => byId.get(actor.id)!);
    return {
      agents,
      neighborhoods,
      byId,
      askers,
      childrenByParent: groupByActor(model.actors.filter((actor) => actor.link === 'linked'), (actor) => actor.parentId),
      unattributed: model.operations.filter((operation) => operation.actorId === null || !byId.has(operation.actorId)),
    };
  }, [model, slots, planned, homes, snapshot, coverage.requests, deliveryIndex]);

  const roster = useRoster(scope, agents, discriminators);
  const { matchIds } = roster;
  const loadedCount = coverage.actors === 'complete' ? `${agents.length}`
    : coverage.actors === 'unavailable' && !agents.length ? '—' : `${agents.length}+`;
  const residentCount = matchIds ? `${roster.matches.length}/${loadedCount}` : loadedCount;
  const requestCount = coverage.requests === 'unavailable' ? '—'
    : model.requests.length + (coverage.requests === 'partial' ? '+' : '');
  const requestDescription = requestsBlocked ? undefined : !model.requests.length ? 'No requests need you'
    : requestCount === '1' ? '1 request needs you' : `${requestCount} requests need you`;
  // Only build the flat sector layout when the 3D surface is unavailable.
  const deployed = useMemo(() => {
    if (villageAvailable) return [];
    const slotsById = mapSlots(model.scope, agents.map(({ actor }) => actor.id), slots);
    return agents.map(agent => ({ ...agent, position: slotPosition(slotsById.get(agent.actor.id)!) }));
  }, [villageAvailable, agents, slots, model.scope]);
  const folded = deployed.some(({ position }) => position.page > 0);
  const sectors = folded ? SECTORS.map((sector, index) => ({
    ...sector,
    agents: deployed.filter(({ position }) => position.sector === index),
  })) : [];
  const opened = folded && drilldown ? sectors[drilldown.sector] : undefined;
  const pages = opened ? [...new Set(opened.agents.map(({ position }) => position.page))].sort((a, b) => a - b) : [];
  const pageIndex = Math.max(0, pages.indexOf(drilldown?.page ?? 0));
  const visible = folded ? opened?.agents.filter(({ position }) => position.page === pages[pageIndex]) ?? [] : deployed;
  const visibleById = new Map(visible.map((agent) => [agent.actor.id, agent]));
  const selected = selectedId === null ? undefined : byId.get(selectedId);
  const locate = selected && folded && !visibleById.has(selected.actor.id)
    ? deployed.find(({ actor }) => actor.id === selected.actor.id)?.position : undefined;
  const canFollow = villageAvailable && !coverage.stale && coverage.actors !== 'unavailable' &&
    model.scope !== 'codex-replay' && !!selected?.actor.threadId && !selected.actor.retained;
  if (followRequest && (!canFollow || followRequest.actorId !== selectedId)) setFollowRequest(undefined);

  function inspectResident(id: string) {
    deliveryFocus.current = id;
    if (id !== selectedId) onSelect(id);
    setDrawer('agent');
  }

  const lostResident = drawer === 'agent' && rosterOrigin !== null && !selected;
  useLayoutEffect(() => {
    if (lostResident || (deliveryFocus.current !== null && selectedId === deliveryFocus.current))
      selectedHeading.current?.focus();
    deliveryFocus.current = null;
  }, [selectedId, drawer, villageAvailable, lostResident]);
  const parent = selected?.actor.parentId ? byId.get(selected.actor.parentId)?.actor : undefined;
  const deliveries = selected ? deliveryIndex.get(selected.actor.id) : undefined;
  const requestsOf = (id: string | null) => model.requests.filter(request => id !== null && askers.get(request) === id);
  const selectedRequests = requestsOf(selectedId);
  const leading = requestActors
    ? requestActors.flatMap(requestsOf)
    : selectedRequests;
  const shownRequests = drawer === 'agent' ? selectedRequests
    : villageAvailable && leading.length
      ? [...leading, ...model.requests.filter(request => !leading.includes(request))]
      : model.requests;
  const partial = Object.values({ actors: coverage.actors, operations: coverage.operations, requests: coverage.requests })
    .some(value => value !== 'complete');

  const coverageInDrawer = villageAvailable && drawer !== null;
  // Said only when it is true. A complete, current list needs no note.
  const observations = (coverage.stale || partial) && (
    <details className="td-squad-coverage">
      <summary>{coverage.stale ? 'Showing older activity' : 'Some activity may be missing'}</summary>
      <div>
        <dl className="td-squad-observations" aria-label="What is shown">
          <Observation label="Agents" count={agents.length} coverage={coverage.actors} />
          <Observation label="Working now" count={agents.filter(agent => agentState(agent) === 'working').length} coverage={coverage.operations} />
          <Observation label="Requests" count={model.requests.length} coverage={coverage.requests} />
        </dl>
        {coverage.reasons.length > 0 && <ul>{coverage.reasons.map((reason, index) => <li key={index}>{reason}</li>)}</ul>}
      </div>
    </details>
  );

  const rosterButton = (
      <button type="button" className="td-squad-control" aria-label="Agents" ref={agentsControl}
        aria-description={matchIds
          ? [`${roster.matches.length} matching of ${agents.length} loaded`, omissions].filter(Boolean).join(' · ') : undefined}
        aria-expanded={drawer === 'agents'} aria-controls={drawer ? drawerId : undefined}
        onClick={event => {
          focusRosterOnOpen.current = drawer !== 'agents' && event.detail === 0;
          drawerControl.current = event.currentTarget;
          setDrawer(drawer === 'agents' ? null : 'agents');
        }}>
        Agents <span aria-hidden="true">{residentCount}</span>
      </button>
  );
  const drawerActions = (
    <>
      {rosterButton}
      <button type="button" className="td-squad-control" aria-label="Requests" ref={requestsControl}
        aria-expanded={drawer === 'requests'} aria-controls={drawer ? drawerId : undefined}
        aria-description={requestDescription}
        aria-keyshortcuts={villageAvailable && !requestsBlocked && model.requests.length ? 'R' : undefined}
        data-attention={coverage.requests !== 'unavailable' && model.requests.length > 0}
        onClick={event => {
          focusAttentionOnOpen.current = drawer !== 'requests' && event.detail === 0;
          drawerControl.current = event.currentTarget;
          setDrawer(drawer === 'requests' ? null : 'requests');
        }}>
        Requests <span aria-hidden="true">{requestCount}</span>
      </button>
      {selectedId !== null && <button ref={detailsControl} type="button" className="td-squad-control" aria-expanded={drawer === 'agent'} aria-controls={drawer ? drawerId : undefined}
        onClick={event => { drawerControl.current = event.currentTarget; setDrawer(drawer === 'agent' ? null : 'agent'); }}>Agent details</button>}
    </>
  );

  return (
    <section ref={board} className="td-squad" aria-labelledby={headingId} data-display={villageAvailable ? 'village' : 'fallback'}
      {...press.handlers}
      onKeyDownCapture={event => {
        if (drawer && event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          closeDrawer();
        }
      }}>
      <header className="td-squad-header">
        <h2 id={headingId} className="td-squad-sr-only">Bramblewick</h2>
        {!villageAvailable && (
          <button type="button" className="td-squad-control" aria-describedby={unavailableId}
            onClick={() => { setShowDoors(false); surveyRoot(); setVillageAvailable(supportsVillage()); }}>Retry village</button>
        )}
        <div className="td-squad-hud-actions">
          {!villageAvailable && drawerActions}
          {!villageAvailable && projectTravel?.picker}
        </div>
      </header>
      <div className="td-squad-status">
        <span className="td-squad-sr-only" role="status">{requestDescription}</span>
        {!villageAvailable && (
          <p id={unavailableId} role="status" className="td-squad-fallback">
            3D isn’t available here. Agents and requests are shown on a flat map instead.
          </p>
        )}
        {!coverageInDrawer && observations}
      </div>
      <div className="td-squad-panels">
        <div className="td-squad-main">
          <section className="td-squad-board" aria-label={villageAvailable ? 'Bramblewick village' : 'Squad map'}>
            {villageAvailable ? (
              <Village
                streets={neighborhoods}
                rosterMatches={matchIds}
                projectTravel={projectTravel}
                controls={drawerActions}
                agentsControl={rosterButton}
                followRequest={followRequest}
                onVisitResident={(id, trigger) => {
                  if (!byId.has(id) || coverage.stale || coverage.actors === 'unavailable') return;
                  drawerControl.current = trigger ?? agentsControl.current;
                  inspectResident(id);
                }}
                drawerOpen={drawer !== null}
                onDismissDrawer={() => setDrawer(null)}
                renderEvidence={liveDrawer ? undefined : renderEvidence}
                onReplayChange={setReplaying}
                scope={model.scope}
                leg={leg}
                survey={readMap ? survey : undefined}
                actorsAvailable={coverage.actors !== 'unavailable'}
                partialRoster={coverage.actors !== 'complete'}
                partialLinks={(coverage.links ?? coverage.actors) !== 'complete'}
                omittedLinks={coverage.omittedLinks}
                requestCount={coverage.requests === 'unavailable' ? undefined : model.requests.length}
                partialRequests={coverage.requests === 'partial'}
                projectWork={projectWork}
                inspect={onInspectFile}
                selectedId={selectedId}
                onSelect={id => { onSelect(id); setDrawer(null); }}
                requestTriggerRef={requestTriggerRef}
                requestsControl={requestsControl}
                pendingRequests={!requestsBlocked && model.requests.length > 0}
                onShowRequests={(trigger, actorId, id, street) => {
                  const lead = actorId ?? selectedId;
                  const target = id
                    ? requestsOf(actorId ?? null).find(request => ownerKey(request) === id)
                    : requestsOf(lead)[0] ??
                      (actorId === undefined && model.requests.length === 1 ? model.requests[0] : undefined);
                  if (id && (!target || requestsBlocked)) return;
                  drawerControl.current = trigger;
                  setRequestActors(street ?? (actorId === undefined ? undefined : [actorId]));
                  if (target) setRequestTarget(ownerKey(target));
                  else focusAttentionOnOpen.current = true;
                  setDrawer('requests');
                }}
                onUnavailable={() => { setVillageAvailable(false); setReplaying(false); }}
                stale={coverage.stale}
                discriminators={discriminators}
                omissions={omissions}
              />
            ) : (
              <>
                <div className="td-squad-board-bar">
                  <h3 ref={mapHeading} tabIndex={-1}>{opened ? opened.name : 'Map'}</h3>
                  <p className="td-squad-map-counts">{[`${visible.length} shown`, `${agents.length - visible.length} grouped`, omissions].filter(Boolean).join(' · ')}</p>
                  {readMap && <button type="button" className="td-squad-control" aria-expanded={showDoors}
                    onClick={() => {
                      if (!showDoors) surveyRoot();
                      setShowDoors(!showDoors);
                    }}>Files</button>}
                  {opened && (
                    <>
                      <Paging
                        index={pageIndex}
                        count={pages.length}
                        label="Sector pages"
                        onChange={(index) => setDrilldown({ sector: drilldown!.sector, page: pages[index]! })}
                      />
                      <button type="button" className="td-squad-control" onClick={() => showSector(null)}>All groups</button>
                    </>
                  )}
                </div>
                {readMap && showDoors && <MapDoors survey={survey} travel={projectTravel} inspect={projectWork?.inspectPath} />}
                <div className="td-squad-field">
                  <div className="td-squad-terrain" aria-hidden="true" />
                  {agents.length === 0 && (
                    // T3's empty page: a title, then one quiet line.
                    <p className="td-squad-empty-map">
                      <strong>{coverage.actors === 'unavailable' ? 'Agents can’t be read right now' : 'No agents yet'}</strong>
                      <span>{coverage.actors === 'unavailable' ? 'This view tries again by itself.'
                        : 'An agent appears here when a thread of this project starts work.'}</span>
                    </p>
                  )}
                  {folded && sectors.map((sector, index) => {
                    if (sector === opened || sector.agents.length === 0) return null;
                    const attention = sector.agents.reduce((count, agent) => count + agent.requests, 0);
                    const active = sector.agents.filter(agent => agentState(agent) === 'working').length;
                    const exceptions = sector.agents.filter(({ actor }) => actor.status === 'failed' || hasDelegationIssue(actor)).length;
                    const count = `${sector.agents.length} agents`;
                    const matches = matchIds && sector.agents.filter(row => matchIds.has(row.actor.id)).length;
                    const details = [
                      matches && matchLabel(matches),
                      active && `${active} working`,
                      attention && `${attention} ${attention === 1 ? 'request' : 'requests'}`,
                      exceptions && `${exceptions} unresolved or failed`,
                    ].filter(Boolean).join(' · ');
                    return (
                      <button
                        type="button"
                        key={sector.name}
                        className="td-squad-sector"
                        data-look="pin"
                        data-roster-match={matches ? true : undefined}
                        aria-label={`${sector.name}, ${count}${details ? `, ${details}` : ''}`}
                        data-selected={sector.agents.some(({ actor }) => actor.id === selectedId)}
                        data-tone={attention ? 'attention' : exceptions ? 'failure' : active ? 'active' : 'quiet'}
                        style={positionStyle(sector)}
                        onClick={() => showSector({ sector: index, page: 0 })}
                      >
                        <strong>{sector.name}</strong>
                        <span>{count}</span>
                        {details && <small>{details}</small>}
                      </button>
                    );
                  })}
                  {visible.map(({ actor, position }) => {
                    const from = actor.link === 'linked' && actor.parentId ? visibleById.get(actor.parentId) : undefined;
                    return from && <DelegationLine key={actor.id} from={from.position} to={position} />;
                  })}
                  {visible.map((agent) => (
                    <AgentMarker
                      key={agent.actor.id}
                      agent={agent}
                      rosterMatch={matchIds?.has(agent.actor.id) ?? false}
                      selected={agent.actor.id === selectedId}
                      onSelect={selectActor}
                      label={actorLabel(agent.actor, discriminators)}
                    />
                  ))}
                </div>
              </>
            )}
          </section>
        </div>
        {drawer && <aside id={drawerId} className="td-squad-drawer" aria-label={drawer === 'agent' ? 'Agent details' : drawer === 'agents' ? 'Agents' : 'Requests'}>
          <div className="td-squad-drawer-heading">
            <span>{drawer === 'agent' ? 'Agent details' : drawer === 'agents' ? 'Agents' : 'Requests'}</span>
            <button type="button" className="td-squad-control" aria-label="Close details" onClick={closeDrawer}>Close <span aria-hidden="true">×</span></button>
          </div>
          {coverageInDrawer && observations}
          {(drawer === 'requests' || drawer === 'agent' && shownRequests.length > 0) && <section className="td-squad-card td-squad-attention" aria-label="Needs you">
            <h3 ref={attentionHeading} tabIndex={-1} onBlur={({ currentTarget }) => {
              // Switching windows also blurs the heading, but leaves it the active element.
              if (currentTarget !== currentTarget.ownerDocument.activeElement) setRequestTarget(undefined);
            }}>Needs you</h3>
            {shownRequests.length === 0 ? (
              <p className="td-squad-muted">
                {coverage.requests === 'unavailable' ? 'Requests cannot be read now.' : 'No requests need you.'}
              </p>
            ) : (
              <ul>
                {shownRequests.map((request) => (
                  <RequestCard
                    key={JSON.stringify([ownerKey(request), requestsBlocked, Boolean(onOpenRequest)])}
                    request={request}
                    actor={byId.get(askers.get(request) ?? '')?.actor}
                    thread={model.actors.find(actor => actor.threadId === request.owner.threadId && actor.id !== askers.get(request))}
                    blocked={requestsBlocked}
                    onOpenRequest={onOpenRequest}
                    onSelect={selectActor}
                    restoreFocus={restoreRequestFocus}
                    discriminators={discriminators}
                    returnButton={requestTarget && (ownerKey(request) === requestTarget || requestKey(request.owner) === requestTarget)
                      ? returnButton : null}
                  />
                ))}
              </ul>
            )}
          </section>}
          {(drawer === 'agent' || drawer === 'requests' && selected) && (selected ? (
            <>
              <SelectedAgent
                key={selected.actor.id}
                agent={selected}
                head={snapshot?.head}
                parent={parent}
                children={childrenByParent.get(selected.actor.id) ?? []}
                coverage={coverage}
                onSelect={selectActor}
                locate={locate ? () => showSector(locate) : undefined}
                follow={canFollow ? () => {
                  setFollowRequest({ actorId: selected.actor.id });
                  setDrawer(null);
                } : undefined}
                discriminators={discriminators}
                headingRef={selectedHeading}
                deliveries={deliveries && <MessageDeliveries
                  deliveries={deliveries}
                  partial={coverage.deliveries === 'partial'}
                  selectedId={selected.actor.id}
                  onSelect={(id) => {
                    deliveryFocus.current = id;
                    selectActor(id);
                  }}
                  discriminators={discriminators}
                  slots={slots}
                />}
              />
              {(!villageAvailable || drawer === 'agent') && renderEvidence?.(selected.actor)}
            </>
          ) : selectedId !== null && (
            <section className="td-squad-card" aria-label="Selected agent">
              <h3 ref={selectedHeading} tabIndex={-1}>This agent is no longer listed</h3>
              <p>It may have been archived, or T3 has not loaded it yet.</p>
              <button type="button" className="td-squad-control" onClick={() => {
                onSelect(selectedId);
                closeDrawer();
              }}>Clear selection</button>
            </section>
          ))}
          {drawer === 'agents' && unattributed.length > 0 && (
            <details className="td-squad-card">
              <summary>Activity without a known agent ({unattributed.length})</summary>
              <OperationList operations={unattributed} />
            </details>
          )}
          {(drawer === 'agents' || rosterOrigin !== null) && <Roster
            roster={roster}
            rosterRef={rosterPanel}
            hidden={drawer !== 'agents'}
            headingRef={rosterHeading}
            agents={agents}
            selectedId={selectedId}
            onSelect={id => {
              setRosterOrigin(id);
              inspectResident(id);
            }}
            coverage={coverage.actors}
            omissions={omissions}
            discriminators={discriminators}
          />}
        </aside>}
      </div>
    </section>
  );
}

export function SquadView(props: SquadViewProps) {
  const { model } = props;
  const normalizedModel = useMemo(
    () => ({ ...model, requests: waitingRequests(model.requests) }),
    [model],
  );
  const [history, setHistory] = useState<ReadonlyMap<string, ReadonlyMap<string, number>>>(() => new Map());
  const previous = history.get(model.scope) ?? EMPTY_SLOTS;
  const slots = assignSlots(model.scope, model.actors.map(({ id }) => id), previous);
  if (slots !== previous) {
    const next = new Map(history);
    next.delete(model.scope);
    next.set(model.scope, slots);
    if (next.size > SLOT_SCOPES) next.delete(next.keys().next().value!);
    setHistory(next);
  }

  return <SquadBoard {...props} model={normalizedModel} slots={slots} />;
}
