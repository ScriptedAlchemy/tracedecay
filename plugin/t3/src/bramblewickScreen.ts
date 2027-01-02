import { ProjectId, RuntimeRequestId, ThreadId } from '@t3tools/contracts';
import { defineFeatureScreenOperation, type PluginScreenItem, type PluginScreenParameters, type PluginScreenView } from '@t3tools/plugin-api/feature';
import * as Struct from 'effect/Struct';
import { agentState, agentWork, askingAgent, needsYou, recordWord, requestWords, stateWords, type AgentState } from '../../../dashboard/src/workspaces/agents/squad/agentState.ts';
import {
  actorLabel, providerName, sessionDiscriminators,
  type Actor, type AttentionRequest, type FileObservation, type LinkedWork, type Operation, type Squad, type ToolObservation,
} from '../../../dashboard/src/workspaces/agents/squad/model.ts';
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

const tones: Partial<Record<AgentState, Tone>> = { 'needs-you': 'warning', working: 'active', done: 'positive', failed: 'negative' };
const toolNames: Record<ToolObservation['kind'], string> = {
  command: 'Ran a command', test: 'Ran tests', file_search: 'Searched files',
  web_search: 'Searched the web', message: 'Sent a message',
};
const recentLimit = 20;

/** The lists that a link can continue, by what it calls their rows. */
const rosterLists = { requests: 'requests', working: 'working agents', others: 'agents', operations: 'operations' } as const;
const agentLists = { requests: 'requests', operations: 'operations', work: 'linked work', activity: 'activity', delegates: 'delegates' } as const;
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

export function screenView(squad: Squad, page: Page, { after, agent, only, now }: {
  after?: string | undefined; agent?: string | undefined; only?: { list: List; offset: number } | undefined; now: number;
}): PluginScreenView {
  const whole = after === undefined && !page.next;
  const { actors, requests, operations } = squad;
  const names = sessionDiscriminators(actors);
  const labels = new Map(actors.map(actor => [actor.id, clipName(actorLabel(actor, names), 120) || 'Unnamed agent']));
  const { ordered, children } = familyOrder(actors);
  const { work, unowned } = agentWork(squad);
  const rowOf = new Map(actors.map(actor => {
    const { active, requests } = work.get(actor.id)!;
    return [actor.id, { actor, active, requests: requests.length, asked: requests[0]?.at }];
  }));
  const stateOf = (actor: Actor) => agentState(rowOf.get(actor.id)!);
  const isWorking = (actor: Actor) => stateOf(actor) === 'working';
  const toneOf = (actor: Actor) => tones[stateOf(actor)] ?? 'neutral';
  // A thread's page also lists what its delegates ask through it, because T3 opens those requests there.
  const requestsOf = (id: string) => [...work.get(id)!.requests, ...[...work].flatMap(([other, { requests }]) => other === id ? []
    : requests.filter(request => threadKey(request.owner.threadId) === id))];
  const place = { ...(agent !== undefined && { agent }), ...(after !== undefined && { after }) };
  const here = { ...place, ...(only && { list: only.list, offset: String(only.offset) }) };
  const fromStart: PluginScreenItem[] = only?.offset
    ? [{ kind: 'submit', label: 'Show from the start', parameters: { ...here, offset: '0' } }] : [];
  const rows = sectionsWithin(answerBytes, place, only);

  const open = (id: string, label: string, detail: string, presentation: Presentation): PluginScreenItem => {
    const shown = clip(detail) || 'Open for details';
    return id.length > 4096 ? text(clip(join(label, shown)), presentation) : {
      kind: 'link', label, detail: shown, screenId: bramblewickScreen.localId,
      parameters: { agent: id, ...(after !== undefined && { after }) }, presentation,
    };
  };
  const agentRow = (actor: Actor) => {
    const { active, requests: [asked] } = work.get(actor.id)!;
    const parent = actor.parentId !== null && labels.get(actor.parentId);
    return open(actor.id, labels.get(actor.id)!, join(
      stateWords[stateOf(actor)], asked ? requestWords(asked).wants : clip(active[0]?.label ?? '', 60), providerName(actor.provider),
      parent ? `Delegated by ${clipName(parent, 60)}` : actor.parentId !== null && 'Delegate', actor.checkout?.branch,
    ), {
      icon: actor.parentId === null ? 'person' : 'branch',
      status: toneOf(actor),
      ...(asked && { badge: stateWords['needs-you'] }),
    });
  };
  const requestText = (request: AttentionRequest) => {
    const { wants, about } = requestWords(request);
    return join(wants, about, request.response.type === 'not_resumable' && 'Cannot resume');
  };
  /** T3 opens the request itself. A client that cannot follows the link, so that screen says what waits and where. */
  const requestRow = ({ owner: { threadId, requestId, projectId }, response }: AttentionRequest, label: string, detail: string,
    parameters: PluginScreenParameters) => ({
    kind: 'link' as const, label: clip(label, 512) || 'Request', detail: clip(detail, 512) || 'Open this request',
    screenId: bramblewickScreen.localId, parameters,
    presentation: { icon: 'warning' as const, status: response.type === 'not_resumable' ? 'negative' as const : 'warning' as const },
    request: { threadId: ThreadId.make(threadId), requestId: RuntimeRequestId.make(requestId), projectId: ProjectId.make(projectId) },
  });
  const operationRow = ({ label, status }: Operation) =>
    text(clip(join(label, recordWord(status))), { icon: 'activity', status: recordWord(status) === stateWords.working ? 'active' : 'neutral' });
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
        ...(only ? [] : [{ items: [text(clip(join(stateWords[stateOf(actor)], providerName(actor.provider),
          ended ? `ended ${ended}` : started && `started ${started}`)), {
          icon: 'person', status: toneOf(actor),
          metrics: [
            { label: 'Requests', value: String(waiting.length) }, { label: 'Delegates', value: String(delegates.length) },
            { label: 'Files', value: String(new Set(files.map(({ path }) => path)).size) }, { label: 'Tool calls', value: String(tools.length) },
          ],
        })] }]),
        ...rows('requests', 'Needs you', waiting, request => requestRow(request, requestText(request),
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
  const needs = needsYou([...rowOf.values()]).map(({ actor }) => actor);
  return { sections: [
    ...(actors.length && !only ? [{ ...(!whole && { title: 'On this page' }), items: [
      text(join(needs.length > 0 && `${count(needs.length, 'agent')} ${needs.length === 1 ? 'needs' : 'need'} you`,
        working.length ? `${working.length} of ${count(actors.length, 'agent')} working` : `${count(actors.length, 'agent')}, none working`), {
        icon: 'group', status: requests.length ? 'warning' : working.length ? 'active' : 'neutral',
        ...(requests.length && { badge: stateWords['needs-you'] }),
      }),
    ] }] : []),
    ...noteSections,
    ...rows('requests', 'Needs you', [...needs.flatMap(({ id }) => work.get(id)!.requests), ...unowned], request => {
      const id = askingAgent(request, labels) ?? '';
      const label = labels.get(id);
      return requestRow(request, label ?? 'An agent on another page', requestText(request), label === undefined || id.length > 4096
        ? { ...place, list: 'requests', offset: '0' } : { agent: id, ...(after !== undefined && { after }) });
    }, 12_000),
    ...rows('working', 'Working', working, agentRow),
    ...rows('others', working.length ? 'Other agents' : 'Agents', [...needs, ...ordered.filter(actor => !isWorking(actor) && !needs.includes(actor))], agentRow),
    ...rows('operations', 'Other operations', operations.filter(({ actorId }) => actorId === null || !labels.has(actorId)), operationRow),
    { items: controls },
  ] };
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
    text(clip(join(name, runOutcomes.has(status) && status !== 'completed' && recordWord(status), times > 1 && `${times} times`, ago(at, now))), {
      icon, status: status === 'failed' ? 'negative' : 'neutral',
    }));
}
