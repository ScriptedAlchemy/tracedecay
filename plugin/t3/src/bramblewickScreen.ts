import { ProjectId, RuntimeRequestId, ThreadId } from '@t3tools/contracts';
import { defineFeatureScreenOperation, type PluginScreenItem, type PluginScreenParameters, type PluginScreenView } from '@t3tools/plugin-api/feature';
import * as Schema from 'effect/Schema';
import * as Struct from 'effect/Struct';
import {
  actorLabel, actorStatus, sessionDiscriminators,
  type Actor, type AttentionRequest, type FileObservation, type LinkedWork, type Operation, type RepositorySurvey, type Squad, type ToolObservation,
} from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import { isActive } from '../../../dashboard/src/workspaces/agents/squad/village/residents.ts';
import { recentDestinationPaths } from '../../../dashboard/src/workspaces/agents/squad/village/threadTravel.ts';
import { codePath } from './core/path.ts';
import type { workerSurveyInput } from './core/survey.ts';
import { runOutcomes, squadForProject, threadKey } from './projection.ts';
import type { readSquad } from './schema.ts';

/** The one way into Bramblewick. T3 draws it as a list, and where it can it shows the live view: the world itself. */
export const bramblewickScreen = {
  localId: 'bramblewick', title: 'Bramblewick', operationId: 'bramblewick-screen', placements: ['sidebar'],
  description: 'Walk this project with its agents, or list them with their pending requests.', view: true,
} as const;
export const readBramblewickScreen = defineFeatureScreenOperation({
  localId: bramblewickScreen.operationId, version: '1', scope: 'project',
});

export const refresh = { kind: 'submit', label: 'Refresh' } as const;

type Page = typeof readSquad.output.Type;
type Presentation = NonNullable<Extract<PluginScreenItem, { kind: 'text' }>['presentation']>;
type Tone = NonNullable<Presentation['status']>;

const tones: Readonly<Record<string, Tone>> = {
  running: 'active', active: 'active', starting: 'active', in_progress: 'active',
  waiting: 'warning', completed: 'positive', failed: 'negative',
};
const toneOf = (status: string | null): Tone => tones[status ?? ''] ?? 'neutral';
const toolNames: Record<ToolObservation['kind'], string> = {
  command: 'Ran a command', test: 'Ran tests', file_search: 'Searched files',
  web_search: 'Searched the web', message: 'Sent a message',
};
const recentLimit = 20;

/** The lists that a link can continue, by what it calls their rows. */
const rosterLists = { requests: 'pending requests', working: 'working agents', others: 'agents', operations: 'operations' } as const;
const agentLists = { requests: 'pending requests', operations: 'operations', work: 'linked work', activity: 'activity', delegates: 'delegates' } as const;
const listNames = { ...rosterLists, ...agentLists };
type List = keyof typeof listNames;
export const rosterListIds = Struct.keys(rosterLists);
export const agentListIds = Struct.keys(agentLists);

function clip(value: string, max = 256) {
  const line = value.trim();
  return line.length > max ? line.slice(0, max - 1).toWellFormed() + '…' : line;
}
/** Keeps the end too, where long names differ and a shared name has its session. */
function clipName(value: string, max: number) {
  const line = value.trim();
  const tail = 40;
  return line.length > max ? `${line.slice(0, max - tail - 1).toWellFormed()}…${line.slice(-tail).toWellFormed()}` : line;
}
const join = (...parts: readonly (string | false | null | undefined)[]) => parts.filter(Boolean).join(' · ');
const words = (value: string) => value.charAt(0).toUpperCase() + value.slice(1).replaceAll('_', ' ');
const count = (value: number, one: string) => `${value} ${one}${value === 1 ? '' : 's'}`;
// The server does not know the reader's time zone, so times are ages.
function ago(at: string | null | undefined, now: number) {
  const minutes = Math.floor((now - Date.parse(at ?? '')) / 60_000);
  if (Number.isNaN(minutes)) return undefined;
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  return minutes < 48 * 60 ? `${Math.floor(minutes / 60)} h ago` : `${Math.floor(minutes / 1440)} days ago`;
}
const text = (value: string, presentation: Presentation, tone?: 'muted') =>
  ({ kind: 'text', text: value, ...(tone && { tone }), presentation }) as const;

/** One answer is at most 64 KiB. The sections share this, and the rest is for notices, the cursor and controls. */
const answerBytes = 54_000;
function sectionsWithin(bytes: number, place: PluginScreenParameters, only: { list: List; offset: number } | undefined) {
  return function rows<T>(list: List, title: string, values: readonly T[], item: (row: T) => PluginScreenItem, share = bytes) {
    if (only ? only.list !== list : !values.length) return [];
    if (!values.length) return [{ title, items: [text('Nothing is left in this list.', { icon: 'check' })] }];
    // The list can have become shorter since the link was made.
    const from = only && only.offset < values.length ? only.offset : 0;
    let room = only ? bytes : Math.min(share, bytes);
    const items: PluginScreenItem[] = [];
    for (const value of values.slice(from)) {
      const row = item(value);
      const size = Buffer.byteLength(JSON.stringify(row)) + 1;
      if (size > room || items.length === 255) break;
      room -= size;
      bytes -= size;
      items.push(row);
    }
    const shown = items.length;
    const end = from + shown;
    if (end < values.length) items.push({ kind: 'link', label: `Show more ${listNames[list]}`, detail: `${values.length - end} left`,
      screenId: bramblewickScreen.localId, parameters: { ...place, list, offset: String(end) } });
    return [{ title, items, ...(shown < values.length && {
      footer: `Showing ${shown ? `${from + 1}–${end}` : 0} of ${values.length} on this page.` }) }];
  };
}

/** The build sets this when the release has the world's script. */
declare const __TRACEDECAY_SQUAD_VISUAL_SHA256__: string | undefined;
export const visualSha256 = () => typeof __TRACEDECAY_SQUAD_VISUAL_SHA256__ === 'string' ? __TRACEDECAY_SQUAD_VISUAL_SHA256__ : '';
const visualCharacters = 32_768;
/** The visual's most of `answerBytes`, as JSON inside JSON. The list gets the rest and links to what it cannot show. */
const visualBytes = 30_000;
const bytesOf = (value: string) => Buffer.byteLength(JSON.stringify(value));

/** The largest count that fits, where nothing always does. */
function largest(max: number, fits: (count: number) => boolean) {
  if (fits(max)) return max;
  let low = 0, high = max;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (fits(middle)) low = middle; else high = middle;
  }
  return low;
}

/**
 * The squad as JSON for the 3D world. What does not fit is left out and named in its coverage.
 * `ranked` has the agents to keep first.
 */
export type PortableSquad = Squad & { readonly residentSurvey?: RepositorySurvey };
type ResidentTarget = NonNullable<typeof workerSurveyInput.Type.residentTargets>[number];
const canLocate = Schema.is(codePath);

export function residentTargets(squad: Squad) {
  const active = Map.groupBy(squad.operations.filter(({ status }) => isActive(status)), ({ actorId }) => actorId);
  const actors = squad.actors.filter(({ threadId, retained, checkout }) => threadId && !retained && checkout)
    .sort((a, b) => Number(active.has(b.id) || isActive(b.status)) - Number(active.has(a.id) || isActive(a.status)));
  const candidates = actors.flatMap(actor => {
    if (!actor.checkout) return [];
    const paths = recentDestinationPaths({ actor, active: active.get(actor.id) ?? [] }).filter(canLocate);
    return paths.length ? [{ checkout: actor.checkout, paths }] : [];
  }).slice(0, 6);
  const targets = new Map<string, ResidentTarget>();
  for (const index of [0, 1]) {
    // Include the two ends of a walk before spending the whole budget on other residents.
    for (const { checkout, paths } of candidates) {
      const path = paths[index];
      if (path) targets.set(JSON.stringify([checkout.id, checkout.branch, path]), { checkoutId: checkout.id, branch: checkout.branch, path });
    }
  }
  return [...targets.values()];
}

function visualData(squad: Squad, ranked: readonly Actor[], residentSurvey: RepositorySurvey | undefined) {
  const known = new Set(ranked.map(({ id }) => id));
  const firsts = new Set<AttentionRequest | Operation>();
  const claim = (row: AttentionRequest | Operation, actorId: string | null | undefined, seen: Set<string>) => {
    if (typeof actorId !== 'string' || !known.has(actorId) || seen.has(actorId)) return;
    seen.add(actorId);
    firsts.add(row);
  };
  const [asking, busy] = [new Set<string>(), new Set<string>()];
  const priority = (row: Operation) => isActive(row.status) ? (row.target ? 2 : 1) : 0;
  const operations = [...squad.operations].sort((a, b) => priority(b) - priority(a));
  for (const request of squad.requests) claim(request, request.implicated?.actorId, asking);
  for (const operation of operations) claim(operation, operation.actorId, busy);
  const others = [...squad.requests, ...operations].filter(row => !firsts.has(row));
  const sent = Map.groupBy(squad.deliveries ?? [], ({ senderThreadId }) => threadKey(senderThreadId));

  const build = (keep: { agents: number; others: number; links: number; events: number }): PortableSquad => {
    const kept = new Set(ranked.slice(0, keep.agents).map(({ id }) => id));
    const linked = new Set(ranked.slice(0, Math.min(keep.agents, keep.links)).map(({ id }) => id));
    const rows = new Set([...firsts, ...others.slice(0, keep.others)]);
    const holds = (id: string | null | undefined) => typeof id !== 'string' || !known.has(id) || kept.has(id);
    // Every kind of an agent's activity ends at one time. A gap or a split tie would show a journey that nobody made.
    const since = new Map<string, string>();
    for (const { id, files = [], refusals = [], tools = [] } of ranked) {
      const times = [...files, ...refusals, ...tools, ...(sent.get(id) ?? [])].map(({ at }) => at);
      if (times.length > keep.events) since.set(id, times.sort((a, b) => b.localeCompare(a))[keep.events]!);
    }
    const recent = <Row extends { readonly at: string }>(id: string, observed: readonly Row[]) => {
      const after = since.get(id);
      return after === undefined ? observed : observed.filter(({ at }) => at.localeCompare(after) > 0);
    };
    const actors = squad.actors.filter(({ id }) => kept.has(id)).map((actor): Actor => {
      const { files, refusals, tools, work, ...profile } = actor;
      return {
        ...profile, name: clipName(actor.name, 120),
        ...(actor.parentId !== null && known.has(actor.parentId) && !kept.has(actor.parentId) && { link: 'missing_parent' }),
        ...(files && { files: recent(actor.id, files) }), ...(refusals && { refusals: recent(actor.id, refusals) }),
        ...(tools && { tools: recent(actor.id, tools) }),
        ...(work && linked.has(actor.id) && { work: work.map(item => ({ ...item, title: item.title && clip(item.title, 200) })) }),
      };
    });
    const requests = squad.requests.filter(row => rows.has(row) && holds(row.implicated?.actorId)).map(({ reason, response, ...request }) => ({
      ...request, reason: reason && clip(reason),
      response: response.type === 'not_resumable' ? { ...response, reason: clip(response.reason) } : response,
    }));
    const calls = squad.operations.filter(row => rows.has(row) && holds(row.actorId)).map(row => ({ ...row, label: clip(row.label) }));
    const deliveries = (squad.deliveries ?? []).filter(row => kept.has(threadKey(row.senderThreadId)) &&
      kept.has(threadKey(row.recipientThreadId)) && recent(threadKey(row.senderThreadId), [row]).length);
    const shownLinks = new Set(actors.flatMap(({ work = [] }) => work.map(({ id }) => id)));
    const lost = {
      agents: squad.actors.length - actors.length, requests: squad.requests.length - requests.length,
      operations: squad.operations.length - calls.length,
      links: new Set(squad.actors.flatMap(({ work = [] }) => work.map(({ id }) => id)).filter(id => !shownLinks.has(id))).size,
      deliveries: (squad.deliveries?.length ?? 0) - deliveries.length,
    };
    const omitted = [
      lost.agents && count(lost.agents, 'agent'), lost.requests && count(lost.requests, 'request'),
      lost.operations && count(lost.operations, 'operation'), lost.links && count(lost.links, 'linked item'),
      (since.size || lost.deliveries) && 'older activity',
    ].filter(Boolean);
    const { coverage } = squad;
    return {
      scope: squad.scope, actors, operations: calls, requests, ...(deliveries.length && { deliveries }),
      ...(residentSurvey && { residentSurvey }),
      coverage: {
        ...coverage,
        ...(lost.agents && { actors: 'partial',
          // Without a count, agents were already missing and the total is unknown.
          ...((coverage.actors === 'complete' || coverage.omittedActors !== undefined) &&
            { omittedActors: (coverage.omittedActors ?? 0) + lost.agents }) }),
        ...(lost.requests && { requests: 'partial' }), ...(lost.operations && { operations: 'partial' }),
        ...(lost.links && { links: 'partial', omittedLinks: (coverage.omittedLinks ?? 0) + lost.links }),
        ...(lost.deliveries && { deliveries: 'partial' }),
        reasons: [...coverage.reasons, ...(omitted.length ? [`Left out to fit this view: ${omitted.join(', ')}.`] : [])],
      },
    };
  };
  const encode = (keep: Parameters<typeof build>[0], share = 1) => {
    const data = JSON.stringify(build(keep));
    return data.length <= visualCharacters * share && bytesOf(data) <= visualBytes * share ? data : undefined;
  };

  const whole = encode({ agents: ranked.length, others: others.length, links: ranked.length, events: Infinity });
  if (whole !== undefined) return whole;
  const keep = { agents: 0, others: 0, links: 0, events: 0 };
  // A crowd leaves room for what its first agents are doing.
  for (const [part, max, share] of [
    ['agents', ranked.length, 0.6], ['others', others.length, 0.7], ['links', ranked.length, 0.85], ['events', 256, 1],
  ] as const) keep[part] = largest(max, value => encode({ ...keep, [part]: value }, share) !== undefined);
  return keep.agents ? encode(keep) : undefined;
}

/** Parents before their delegates, and the latest first among siblings. */
function familyOrder(actors: readonly Actor[]) {
  const ids = new Set(actors.map(actor => actor.id));
  const latest = (actor: Actor) => actor.endedAt ?? actor.startedAt ?? actor.lastRun?.at ?? '';
  const children = Map.groupBy([...actors].sort((a, b) => latest(b).localeCompare(latest(a))),
    actor => actor.parentId !== null && ids.has(actor.parentId) ? actor.parentId : null);
  const ordered = new Set<Actor>();
  const visit = (actor: Actor) => {
    if (ordered.has(actor)) return;
    ordered.add(actor);
    children.get(actor.id)?.forEach(visit);
  };
  children.get(null)?.forEach(visit);
  // Agents in a cycle have no root.
  actors.forEach(visit);
  return { ordered: [...ordered], children };
}

function notices(page: Page, squad: Squad, whole: boolean): PluginScreenItem[] {
  const { actors, coverage } = squad;
  const items: PluginScreenItem[] = [];
  if (page.state === 'retrying') items.push(text('TraceDecay could not read all agents yet and is retrying. Refresh to check again.',
    { icon: 'warning', status: 'warning' }));
  else if (page.state !== 'ready') items.push(text(actors.length
    ? 'TraceDecay is still catching up with this project. Refresh to see the latest.'
    : 'TraceDecay is still reading this project’s agents. A large project can take a few minutes. Refresh to check again.',
  { icon: 'clock', status: 'active' }));
  else if (!actors.length && whole) items.push(text('No agents in this project yet. Start a thread and its agents appear here.', { icon: 'group' }));
  if (!actors.length) return items;
  if (coverage.stale) items.push(text('Saved activity may be out of date.', { icon: 'clock' }, 'muted'));
  if (coverage.actors === 'partial' || page.lastReplayGap)
    items.push(text('This page shows only part of the project’s activity.', { icon: 'warning' }, 'muted'));
  return items;
}

/**
 * `after` is the thread before this page. Links carry it, so an agent is found again when the roster has changed.
 * `only` shows one list of the page or agent, from an offset.
 */
export const squadPageModel = (scope: string, page: Page, after?: string) =>
  squadForProject(scope, page.threads, after !== undefined || !!page.next, undefined, page.lastReplayGap, page.state !== 'ready');

export function screenView(squad: Squad, page: Page, { after, agent, only, now, canShowVisual, residentSurvey }: {
  canShowVisual?: true | undefined;
  after?: string | undefined; agent?: string | undefined; only?: { list: List; offset: number } | undefined; now: number;
  residentSurvey?: RepositorySurvey | undefined;
}): PluginScreenView {
  const whole = after === undefined && !page.next;
  const { actors, requests, operations } = squad;
  const names = sessionDiscriminators(actors);
  const labels = new Map(actors.map(actor => [actor.id, clipName(actorLabel(actor, names), 120) || 'Unnamed agent']));
  const { ordered, children } = familyOrder(actors);
  const requestsOf = (id: string) => requests.filter(request =>
    threadKey(request.owner.threadId) === id || request.implicated?.actorId === id);
  const running = Map.groupBy(operations.filter(({ status }) => toneOf(status) === 'active'), ({ actorId }) => actorId);
  const isWorking = (actor: Actor) => toneOf(actor.status) === 'active' || running.has(actor.id);
  const statusOf = (actor: Actor) => !actor.status && isWorking(actor) ? 'Working' : words(actorStatus(actor));
  const place = { ...(agent !== undefined && { agent }), ...(after !== undefined && { after }) };
  const here = { ...place, ...(only && { list: only.list, offset: String(only.offset) }) };
  const fromStart: PluginScreenItem[] = only?.offset
    ? [{ kind: 'submit', label: 'Show from the start', parameters: { ...here, offset: '0' } }] : [];
  const sha256 = canShowVisual && agent === undefined && !only && actors.length ? visualSha256() : '';
  const waitingIds = new Set(requests.flatMap(({ owner, implicated }) => [threadKey(owner.threadId), implicated?.actorId]));
  const rank = (actor: Actor) => waitingIds.has(actor.id) ? 0 : isWorking(actor) ? 1 : 2;
  const ranked = sha256 ? [...ordered].sort((a, b) => rank(a) - rank(b)) : [];
  const data = sha256 ? visualData(squad, ranked, residentSurvey) ?? (residentSurvey
    ? visualData({ ...squad, coverage: { ...squad.coverage,
      reasons: [...squad.coverage.reasons, 'File locations did not fit in this view.'] } }, ranked, undefined)
    : undefined) : undefined;
  const rows = sectionsWithin(answerBytes - (data === undefined ? 0 : bytesOf(data)), place, only);

  const open = (id: string, label: string, detail: string, presentation: Presentation): PluginScreenItem => {
    const shown = clip(detail) || 'Open for details';
    return id.length > 4096 ? text(clip(join(label, shown)), presentation) : {
      kind: 'link', label, detail: shown, screenId: bramblewickScreen.localId,
      parameters: { agent: id, ...(after !== undefined && { after }) }, presentation,
    };
  };
  const agentRow = (actor: Actor) => {
    const waiting = requestsOf(actor.id).length;
    const parent = actor.parentId !== null && labels.get(actor.parentId);
    return open(actor.id, labels.get(actor.id)!, join(
      statusOf(actor), actor.provider, clip(running.get(actor.id)?.[0]?.label ?? '', 60),
      parent ? `Delegated by ${clipName(parent, 60)}` : actor.parentId !== null && 'Delegate', actor.checkout?.branch,
    ), {
      icon: actor.parentId === null ? 'person' : 'branch',
      status: waiting ? 'warning' : isWorking(actor) ? 'active' : toneOf(actor.status),
      ...(waiting && { badge: count(waiting, 'request') }),
    });
  };
  const requestText = ({ kind, reason, response }: AttentionRequest) =>
    join(words(kind), response.type === 'not_resumable' && 'Cannot resume', reason);
  /** T3 opens the request itself. A client that cannot follows the link, so that screen says what waits and where. */
  const requestRow = ({ owner: { threadId, requestId, projectId }, response }: AttentionRequest, label: string, detail: string,
    parameters: PluginScreenParameters) => ({
    kind: 'link' as const, label: clip(label, 512) || 'Pending request', detail: clip(detail, 512) || 'Open this request',
    screenId: bramblewickScreen.localId, parameters,
    presentation: { icon: 'warning' as const, status: response.type === 'not_resumable' ? 'negative' as const : 'warning' as const },
    request: { threadId: ThreadId.make(threadId), requestId: RuntimeRequestId.make(requestId), projectId: ProjectId.make(projectId) },
  });
  const operationRow = ({ label, status }: Operation) =>
    text(clip(join(label, words(status))), { icon: 'activity', status: toneOf(status) });
  const notes = notices(page, squad, whole);
  const noteSections = notes.length ? [{ items: notes }] : [];

  if (agent !== undefined) {
    const actor = actors.find(({ id }) => id === agent);
    if (!actor) return { sections: [...noteSections, { items: [
      text('This agent is no longer on this page of the roster.', { icon: 'warning', status: 'warning' }),
      { ...refresh, label: 'Show all agents', parameters: {} },
    ] }] };
    const parent = actors.find(({ id }) => id === actor.parentId);
    const delegates = children.get(actor.id) ?? [];
    const waiting = requestsOf(actor.id);
    const { checkout, files = [], tools = [], work = [] } = actor;
    const [started, ended] = [ago(actor.startedAt, now), ago(actor.endedAt, now)];
    return {
      title: labels.get(actor.id)!,
      sections: [
        ...noteSections,
        ...(only ? [] : [{ items: [text(clip(join(statusOf(actor), actor.provider,
          ended ? `ended ${ended}` : started && `started ${started}`)), {
          icon: 'person', status: waiting.length ? 'warning' : isWorking(actor) ? 'active' : toneOf(actor.status),
          metrics: [
            { label: 'Requests', value: String(waiting.length) }, { label: 'Delegates', value: String(delegates.length) },
            { label: 'Files', value: String(new Set(files.map(({ path }) => path)).size) }, { label: 'Tool calls', value: String(tools.length) },
          ],
        })] }]),
        ...rows('requests', 'Pending requests', waiting, request => requestRow(request, requestText(request),
          request.response.type === 'not_resumable' ? request.response.reason || 'This request cannot resume.'
            : `It waits in the thread “${labels.get(threadKey(request.owner.threadId)) ?? 'that owns it'}”.`, here), 12_000),
        ...rows('operations', 'Working on', operations.filter(({ actorId }) => actorId === actor.id), operationRow, 8_000),
        ...(parent && !only ? [{ title: 'Delegated by', items: [agentRow(parent)] }] : []),
        ...rows('work', 'Branch and linked work', [
          ...(checkout ? [text(clip(join(checkout.branch ?? 'No branch', checkout.name)), { icon: 'branch' })] : []),
          ...work.map(workRow),
        ], item => item, 8_000),
        ...rows('activity', 'Recent activity', recentActivity(files, tools, now), item => item, 10_000),
        ...rows('delegates', 'Delegates', delegates, agentRow),
        { items: [...fromStart, { ...refresh, label: 'Refresh agent', parameters: here }] },
      ],
    };
  }

  const controls = [...fromStart];
  if (page.next && !only) {
    const cursor = JSON.stringify(page.next);
    controls.push(cursor.length <= 4096 ? { kind: 'submit', label: 'Next page', parameters: { cursor } }
      : { kind: 'text', tone: 'danger', text: 'The next page could not be opened.' });
  }
  controls.push(only ? { ...refresh, parameters: here } : refresh);
  const working = ordered.filter(isWorking);
  return { sections: [
    ...(actors.length && !only ? [{ ...(!whole && { title: 'On this page' }), items: [
      text(working.length ? `${working.length} of ${count(actors.length, 'agent')} working` : `${count(actors.length, 'agent')}, none working`, {
        icon: 'group', status: requests.length ? 'warning' : working.length ? 'active' : 'neutral',
        ...(requests.length && { badge: count(requests.length, 'request') }),
      }),
    ] }] : []),
    ...noteSections,
    ...rows('requests', 'Pending requests', requests, request => {
      const id = threadKey(request.owner.threadId);
      const label = labels.get(id);
      return requestRow(request, label ?? 'Unknown owner', requestText(request), label === undefined || id.length > 4096
        ? { ...place, list: 'requests', offset: '0' } : { agent: id, ...(after !== undefined && { after }) });
    }, 12_000),
    ...rows('working', 'Working', working, agentRow),
    ...rows('others', working.length ? 'Other agents' : 'Agents', ordered.filter(actor => !isWorking(actor)), agentRow),
    ...rows('operations', 'Other operations', operations.filter(({ actorId }) => actorId === null || !labels.has(actorId)), operationRow),
    { items: controls },
  ], ...(data !== undefined && { visual: { sha256, data } }) };
}

function workRow(item: LinkedWork): PluginScreenItem {
  const title = clip(join(`${item.scope} ${item.key}`, item.title), 200);
  if (item.kind === 'issue') return text(title, { icon: 'message' });
  const { snapshot } = item;
  return text(join(title, snapshot && (snapshot.draft ? 'draft' : snapshot.state), snapshot?.checks && `checks ${snapshot.checks}`,
    snapshot?.review?.replaceAll('-', ' ')), {
    icon: snapshot?.state === 'merged' ? 'check' : 'branch',
    status: snapshot?.checks === 'failing' || snapshot?.review === 'changes-requested' ? 'negative'
      : snapshot?.state === 'merged' || snapshot?.checks === 'passing' ? 'positive' : 'neutral',
  });
}

/** The latest edits and tool calls, with equal neighbours as one row. */
function recentActivity(files: readonly FileObservation[], tools: readonly ToolObservation[], now: number) {
  const events = [
    ...files.map(({ at, kind, path, status, additions, deletions }) => ({ at, status, icon: 'activity' as const,
      name: join(`${kind === 'checkpoint' ? 'Checkpoint of' : 'Edited'} ${path}`,
        additions !== undefined && deletions !== undefined && `+${additions} −${deletions}`) })),
    ...tools.map(({ at, kind, status, exitCode }) => ({ at, status: exitCode ? 'failed' : status,
      icon: kind === 'message' ? 'message' as const : 'activity' as const, name: toolNames[kind] })),
  ].sort((a, b) => b.at.localeCompare(a.at));
  const groups: { event: typeof events[number]; times: number }[] = [];
  for (const event of events) {
    const last = groups.at(-1);
    if (last?.event.name === event.name && last.event.status === event.status) last.times++;
    else if (groups.length === recentLimit) break;
    else groups.push({ event, times: 1 });
  }
  return groups.map(({ event: { at, icon, name, status }, times }) =>
    text(clip(join(name, runOutcomes.has(status) && status !== 'completed' && status, times > 1 && `${times} times`, ago(at, now))), {
      icon, status: status === 'failed' ? 'negative' : 'neutral',
    }));
}
