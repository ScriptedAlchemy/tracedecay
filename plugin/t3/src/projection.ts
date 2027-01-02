import type { Actor, AttentionRequest, DeliveryReceipt, FileObservation, Operation, Squad, ToolObservation } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import type { ReplayGap, ThreadSummary } from './schema.ts';

export const threadKey = (id: string) => JSON.stringify(['thread', id]);
export function sourceOwner(actor: Actor) {
  const checkoutDigest = actor.checkout && 'digest' in actor.checkout && actor.checkout.digest;
  if (typeof checkoutDigest !== 'string' || !checkoutDigest) return undefined;
  try {
    const key: unknown = JSON.parse(actor.id);
    if (Array.isArray(key) && key.length === 2 && key[0] === 'thread' && typeof key[1] === 'string' && key[1])
      return { threadId: key[1], checkoutDigest };
  } catch {
    // Non-thread residents have no host source destination.
  }
  return undefined;
}
export const toolOrder = (a: Pick<ToolObservation, 'at' | 'id'>, b: Pick<ToolObservation, 'at' | 'id'>) =>
  a.at.localeCompare(b.at) || a.id.localeCompare(b.id);
export const fileOrder = (a: FileObservation, b: FileObservation) => toolOrder(a, b) || a.path.localeCompare(b.path);
export const unreadGap = 'The latest activity in a thread could not be read. TraceDecay is retrying.';
export const linkedWorkGap = 'Some linked work exceeded the thread display budget.';
export const threadMetadataGap = 'Thread metadata is unavailable.';
export const deliveryOrder = (a: DeliveryReceipt, b: DeliveryReceipt) =>
  a.at.localeCompare(b.at) || a.messageId.localeCompare(b.messageId);
export const sameDelivery = (a: DeliveryReceipt, b: DeliveryReceipt) =>
  a.messageId === b.messageId && a.senderThreadId === b.senderThreadId &&
  a.recipientThreadId === b.recipientThreadId && a.at === b.at;

export const runOutcomes: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled', 'interrupted']);

interface Observation {
  actor: Actor;
  watermark: number;
  delegate: boolean;
  thread: string;
}

// A row without a provider belongs to the resident as its own thread's record named it. That can differ from the
// provider the merged resident shows. A checkpoint does not identify a writer.
function credited<Row extends FileObservation | ToolObservation>(row: Row, { actor }: Observation, shown: string): Row {
  return row.provider !== undefined || row.kind === 'checkpoint' || actor.provider === shown
    ? row : { ...row, provider: actor.provider };
}

/** Rows saved before attribution called all of the thread's work its current provider's. Until T3 is read again, nobody is named. */
export function withoutAttribution(thread: ThreadSummary): ThreadSummary {
  const unnamed = <Row extends { readonly provider?: string | null }>(row: Row): Row =>
    row.provider === undefined ? { ...row, provider: null } : row;
  return { ...thread, actors: thread.actors.map(actor => actor.id !== threadKey(thread.threadId) ? actor : {
    ...actor,
    ...(actor.files && { files: actor.files.map(row => row.kind === 'checkpoint' ? row : unnamed(row)) }),
    ...(actor.refusals && { refusals: actor.refusals.map(unnamed) }),
    ...(actor.tools && { tools: actor.tools.map(unnamed) }),
  }) };
}

function newer(a: Observation, b: Observation) {
  if (a.watermark !== b.watermark) return a.watermark > b.watermark;
  const left = a.actor.endedAt ?? a.actor.startedAt ?? '';
  const right = b.actor.endedAt ?? b.actor.startedAt ?? '';
  if (left !== right) return left > right;
  if (a.delegate !== b.delegate) return a.delegate;
  return a.thread < b.thread;
}

export function squadForProject(
  scope: string, threads: readonly ThreadSummary[], incomplete: boolean, actorCount?: number, lastReplayGap?: ReplayGap,
  saved = false,
): Squad {
  const profiles = new Map<string, Observation>();
  const statuses = new Map<string, Observation>();
  const threadOwners = new Map<string, Observation & { compaction: ThreadSummary['compaction'] }>();
  const filesByActor = new Map<string, Map<string, { file: FileObservation; source: Observation }>>();
  const refusalsByActor: typeof filesByActor = new Map();
  const toolsByActor = new Map<string, Map<string, { tool: ToolObservation; source: Observation }>>();
  const incompleteHistory = new Set<string>(), incompleteEdits = new Set<string>();
  const operations = new Map<string, Operation>();
  const requests: AttentionRequest[] = [];
  const reasons = new Set<string>();
  if (incomplete) reasons.add('Only part of the project was loaded.');
  for (const thread of threads) {
    for (const reason of thread.gaps) reasons.add(reason);
    for (const actor of thread.actors) {
      if (actor.historyIncomplete) incompleteHistory.add(actor.id);
      if (actor.editsIncomplete) incompleteEdits.add(actor.id);
      const row = { actor, watermark: thread.watermark ?? -1, thread: thread.threadId,
        delegate: actor.id !== threadKey(thread.threadId) };
      const owner = threadOwners.get(actor.id);
      if (!row.delegate && (!owner || newer(row, owner))) {
        // A delegation can name a child, but only the child's own thread reports its compaction.
        threadOwners.set(actor.id, { ...row, compaction: saved || thread.gaps.includes(unreadGap) ? undefined : thread.compaction });
      }
      const profile = profiles.get(actor.id);
      if (!profile || (row.delegate !== profile.delegate ? row.delegate : newer(row, profile)))
        profiles.set(actor.id, row);
      const status = statuses.get(actor.id);
      if (actor.status !== null && (!status || newer(row, status))) statuses.set(actor.id, row);
      for (const [byActor, rows] of [[filesByActor, actor.files], [refusalsByActor, actor.refusals]] as const) {
        if (!rows?.length) continue;
        const files = byActor.get(actor.id) ?? new Map();
        byActor.set(actor.id, files);
        for (const file of rows) {
          const key = JSON.stringify([file.id, file.path]);
          const previous = files.get(key);
          if (!previous || file.at > previous.file.at || (file.at === previous.file.at && newer(row, previous.source)))
            files.set(key, { file, source: row });
        }
      }
      if (actor.tools?.length) {
        const tools = toolsByActor.get(actor.id) ?? new Map();
        toolsByActor.set(actor.id, tools);
        for (const tool of actor.tools) {
          const previous = tools.get(tool.id);
          if (!previous || newer(row, previous.source)) tools.set(tool.id, { tool, source: row });
        }
      }
    }
    for (const operation of thread.operations) operations.set(operation.id, operation);
    requests.push(...thread.requests);
  }
  const actors: Actor[] = [];
  for (const [id, { actor }] of profiles) {
    const reported = statuses.get(id)?.actor ?? actor;
    const { threadId: _threadId, checkout: _checkout, work: _work, files: _files, refusals: _refusals, tools: _tools, lastRun: _lastRun, ...profile } = actor;
    const owner = threadOwners.get(id);
    const { checkout, work, settled, quiet, lastRun } = owner?.actor ?? {};
    // T3 keeps a delegation's original provider after the delegated thread moves to another one.
    const provider = owner?.actor.provider ?? actor.provider;
    // A delegation keeps the result it returned. What the same thread did since is newer, whichever thread was read last.
    const own = owner?.actor;
    const since = own?.status != null ? own
      : lastRun ? { status: lastRun.status, startedAt: null, endedAt: lastRun.at } : undefined;
    const current = since && reported.status !== null && runOutcomes.has(reported.status) && reported.endedAt !== null &&
      Date.parse(since.endedAt ?? since.startedAt ?? '') > Date.parse(reported.endedAt) ? since : reported;
    const [files, refusals] = [filesByActor, refusalsByActor].map(byActor => {
      const observations = byActor.get(id);
      return observations && Array.from(observations.values(), ({ file, source }) => credited(file, source, provider)).sort(fileOrder);
    });
    const outcomes = toolsByActor.get(id);
    const tools = outcomes && Array.from(outcomes.values(), ({ tool, source }) => credited(tool, source, provider)).sort(toolOrder);
    // A task can outlive its execution node. Preserve the canonical thread
    // relationship when the task's display ancestry is no longer available.
    const lineage = actor.link === 'missing_parent' && owner?.actor.link === 'linked' ? owner.actor : actor;
    const missing = lineage.parentId !== null && !profiles.has(lineage.parentId);
    if (missing) reasons.add('A parent is outside the loaded project.');
    actors.push({
      ...profile, provider,
      ...(owner && { threadId: owner.thread }),
      ...(owner?.compaction && { compaction: owner.compaction }),
      ...(quiet && !current.status && { quiet }), ...(settled && { settled }),
      ...(lastRun && { lastRun }), ...(checkout && { checkout }), ...(work && { work }), ...(files && { files }),
      ...(refusals && { refusals }), ...(tools && { tools }),
      ...(incompleteHistory.has(id) && { historyIncomplete: true }), ...(incompleteEdits.has(id) && { editsIncomplete: true }),
      parentId: lineage.parentId, link: missing ? 'missing_parent' : lineage.link,
      status: current.status, startedAt: current.startedAt, endedAt: current.endedAt,
    });
  }
  const deliveriesById = new Map<string, DeliveryReceipt | null>();
  for (const thread of threads) {
    for (const delivery of thread.deliveries ?? []) {
      if (delivery.recipientThreadId !== thread.threadId || delivery.senderThreadId === thread.threadId) {
        deliveriesById.set(delivery.messageId, null);
        reasons.add('Message receipts with conflicting source identities were omitted.');
        continue;
      }
      const previous = deliveriesById.get(delivery.messageId);
      if (previous === undefined) deliveriesById.set(delivery.messageId, delivery);
      else if (previous !== null && !sameDelivery(previous, delivery)) {
        deliveriesById.set(delivery.messageId, null);
        reasons.add('Message receipts with conflicting source identities were omitted.');
      }
    }
  }
  const deliveries: DeliveryReceipt[] = [];
  for (const delivery of deliveriesById.values()) {
    if (delivery === null) continue;
    if (threadOwners.has(threadKey(delivery.senderThreadId)) && threadOwners.has(threadKey(delivery.recipientThreadId)))
      deliveries.push(delivery);
    else reasons.add('Message receipts require both owning threads in the loaded project.');
  }
  deliveries.sort(deliveryOrder);
  if (saved) reasons.add('This is saved activity. T3 is still catching up, so newer threads and activity can be missing.');
  const receiptsPartial = incomplete || saved || reasons.has(unreadGap) || [...reasons].some(reason => reason.startsWith('Message receipts'));
  const coverage = incomplete || [...reasons].some(reason => !reason.startsWith('Message receipts')) ? 'partial' : 'complete';
  // A missing tool call says nothing about links. These are the ways a link itself can be missing.
  const linksPartial = incomplete || saved || [unreadGap, linkedWorkGap, threadMetadataGap].some(gap => reasons.has(gap));
  const omittedLinks = threads.reduce((sum, thread) => sum + (thread.omittedWork ?? 0), 0);
  if (lastReplayGap) {
    const { afterSequence, throughSequence } = lastReplayGap;
    reasons.add(`The last recovery rebuilt current state without replaying events ${afterSequence + 1}–${throughSequence}. Some earlier activity may be missing.`);
  }
  return {
    scope,
    actors,
    operations: [...operations.values()],
    requests,
    ...(deliveries.length && { deliveries }),
    coverage: {
      actors: coverage, requests: coverage, operations: 'partial', deliveries: receiptsPartial ? 'partial' : 'complete',
      ...(incomplete && actorCount !== undefined && actorCount >= actors.length &&
        { omittedActors: actorCount - actors.length }),
      links: linksPartial ? 'partial' : 'complete', ...(omittedLinks && { omittedLinks }),
      stale: threads.some(thread => thread.watermark === undefined),
      reasons: [...reasons, 'Operations show current calls and recorded background tasks.'],
    },
  };
}
