import { basename, isAbsolute, resolve } from 'node:path';
import {
  threadIssueKeyOf, type ThreadIssueKey, type OrchestrationV2AppThreadJson,
  type ThreadPullRequestLink, type ThreadPullRequestStack,
} from '@t3tools/contracts';
import { FeatureEvidenceError, type FeatureEvidence, type FeatureEvidenceWorkspace } from '@t3tools/plugin-api/feature-evidence';
import * as Effect from 'effect/Effect';
import type { FeatureOpenPullRequest } from '@t3tools/plugin-api/feature-services';
import type { Checkout, LinkedWork, PullRequest, StackGap } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import { jsonDigest } from './core/digest.ts';
import { stackGaps } from './stackGaps.ts';

export function threadCheckout(workspace: FeatureEvidenceWorkspace): Checkout | undefined {
  if (!workspace.cwd || !isAbsolute(workspace.cwd)) return undefined;
  const path = resolve(workspace.cwd);
  return {
    id: jsonDigest([workspace.scope.environmentId, path]),
    name: basename(path).slice(0, 120) || 'Project root',
    branch: workspace.branch,
  };
}

const checkoutInvalidations = new Set([
  'thread.created', 'thread.metadata-updated', 'thread.provider-switched', 'thread.deleted',
  'checkpoint.rollback-requested', 'execution-evidence.invalidated', 'thread.invalidated',
]);
// A coalesced invalidation can hide a provider switch.
const providerInvalidations = new Set([
  'thread.provider-switched', 'execution-evidence.invalidated', 'thread.invalidated',
]);

export const checkoutHistory = Effect.fn('TraceDecay.checkoutHistory')(function* (
  source: FeatureEvidence['Service'], { watermark }: FeatureEvidenceWorkspace,
) {
  // The event window establishes a continuous registered checkout since execution began.
  // A current path alone cannot place a historical tool call in that checkout.
  let afterSequence = Math.max(0, watermark - 2048);
  let invalidatedAt = afterSequence;
  let providerChangedAt = afterSequence;
  let threadCreatedAt = 0;
  const runs = new Map<string, number>();
  // T3 creates a launched thread's first run before it binds the workspace, and starts the provider only once it
  // releases the run. Until a provider reports anything, a run's first update is that release.
  const preparing = new Set<string>();
  const releases = new Map<string, number>();
  const items = new Map<string, number>();
  const forget = () => {
    for (const seen of [runs, preparing, releases, items]) seen.clear();
    threadCreatedAt = 0;
  };
  for (let i = 0; i < 8; i++) {
    const page = yield* source.readChanges({ afterSequence, throughSequence: watermark, limit: 100 });
    if (page.throughSequence !== watermark) return yield* new FeatureEvidenceError({ reason: 'stale' });
    if (page.items.length > 100) return;
    if (page.completeness === 'resync-required') {
      if (page.prunedThroughSequence <= afterSequence || page.prunedThroughSequence >= watermark) return;
      forget();
      afterSequence = invalidatedAt = providerChangedAt = page.prunedThroughSequence;
      continue;
    }
    if (page.prunedThroughSequence > afterSequence) return;
    let previousSequence = afterSequence;
    for (const { sequence, eventType, entityId, subject } of page.items) {
      if (sequence <= previousSequence || sequence > page.nextSequence) return;
      previousSequence = sequence;
      if (subject === 'project' || checkoutInvalidations.has(eventType)) invalidatedAt = sequence;
      if (subject !== 'thread') continue;
      if (providerInvalidations.has(eventType)) providerChangedAt = sequence;
      if (eventType === 'thread.created') threadCreatedAt = sequence;
      if (eventType.startsWith('provider-')) preparing.clear();
      if (entityId === null) continue;
      if (eventType === 'run.created' && !runs.has(entityId)) {
        runs.set(entityId, sequence);
        preparing.add(entityId);
      }
      if (eventType === 'run.updated' && preparing.delete(entityId)) releases.set(entityId, sequence);
      if (eventType === 'turn-item.updated' && !items.has(entityId)) items.set(entityId, sequence);
    }
    if (page.completeness === 'complete') {
      if (page.nextSequence !== watermark) return;
      const since = (changedAt: number) => ({ id, runId }: { id: string; runId: string | null }) => {
        const firstUpdate = items.get(id);
        const release = runId === null ? undefined : releases.get(runId);
        const startedAt = runId === null ? threadCreatedAt
          : release !== undefined && firstUpdate !== undefined && firstUpdate > release ? release : runs.get(runId);
        return startedAt !== undefined && firstUpdate !== undefined && startedAt > 0 &&
          startedAt >= changedAt && firstUpdate > startedAt;
      };
      return Object.assign(since(invalidatedAt), {
        metadataChanged: invalidatedAt > threadCreatedAt && threadCreatedAt > 0,
        usedCurrentProvider: since(providerChangedAt),
      });
    }
    if (previousSequence === afterSequence || page.nextSequence !== previousSequence || page.nextSequence >= watermark)
      return;
    // Reserve half the read budget for recent events when a busy project
    // exceeds the history window. No identity can cross the skipped range.
    const suffix = watermark - (7 - i) * 100;
    if (i === 3 && suffix > page.nextSequence) {
      forget();
      afterSequence = invalidatedAt = providerChangedAt = suffix;
    } else afterSequence = page.nextSequence;
  }
});

const defaultHosts = new Set(['github.com', 'gitlab.com', 'bitbucket.org', 'linear.app', 'atlassian.net']);
const displayScope = (host: string, scope: string) =>
  defaultHosts.has(host) ? scope : `${host}/${scope}`;

function repositorySegment(segment: string) {
  try {
    return encodeURIComponent(decodeURIComponent(segment).toLowerCase()).toLowerCase();
  } catch {
    return segment.toLowerCase();
  }
}

function pullRequestRepository(key: string) {
  return key
    .replace(/^altssh\.gitlab\.com\//, 'gitlab.com/')
    .replace(/^(?:alt)?ssh\.bitbucket\.org\//, 'bitbucket.org/')
    .replace(/^(?:ssh\.dev\.azure\.com|vs-ssh\.visualstudio\.com)\/v3\/([^/]+)\/([^/]+)\/([^/]+)$/, 'dev.azure.com/$1/$2/_git/$3')
    .replace(/^([^./]+)\.visualstudio\.com\/(?:defaultcollection\/)?((?:[^/]+\/)?_git\/[^/]+)$/, 'dev.azure.com/$1/$2')
    .replace(/^(dev\.azure\.com\/[^/]+)\/(?:defaultcollection\/)?_git\/([^/]+)$/, '$1/$2/_git/$2')
    // Source serves pull requests for a private companion repository under its public path.
    .replace(/^(source\.tanstack\.com\/)(?:%40)?(.*?)(?:\.private)?$/, '$1$2');
}

function pullRequestIdentity(link: Pick<ThreadPullRequestLink, 'url' | 'host' | 'repository' | 'number'>) {
  const url = URL.parse(link.url);
  const web = url?.protocol === 'https:' || url?.protocol === 'http:' ? url : null;
  const storedHost = link.host.trim().toLowerCase();
  const host = storedHost === web?.hostname ? web.host : storedHost;
  const repository = link.repository.trim().replace(/^\/+|\/+$/g, '');
  const segments = repository.split('/');
  const rawKey = host + '/' + segments.map(repositorySegment).join('/');
  const identity = pullRequestRepository(rawKey);
  const separator = identity.indexOf('/');
  const displayHost = identity.slice(0, separator);
  const displayRepository = identity === rawKey ? repository : identity.slice(separator + 1);
  return { identity, linkKey: host !== 'unknown' && { host, repository, number: link.number }, base: {
    id: jsonDigest(['pr', identity, link.number]), kind: 'pr' as const,
    scope: displayScope(displayHost, displayRepository), key: '#' + link.number,
  } };
}

/** An open pull request from the project's own list. It shares its identity with a link to the same one. */
export function openPullRequestWork(row: FeatureOpenPullRequest, observedAt: string | null): PullRequest {
  return {
    ...pullRequestIdentity(row).base, title: row.title,
    snapshot: {
      state: 'open', draft: row.isDraft, checks: null, review: null, syncedAt: observedAt ?? row.updatedAt,
      updatedAt: row.updatedAt, headBranch: row.headBranch, baseBranch: row.baseBranch,
      ...(row.author !== null && { author: row.author }),
    },
  };
}

function pullRequest(link: ThreadPullRequestLink) {
  const { identity, linkKey, base } = pullRequestIdentity(link);
  const { snapshot } = link;
  const work: PullRequest = {
    ...base,
    ...(linkKey && { linkKey }),
    title: snapshot?.title ?? null,
    snapshot: snapshot && {
      state: snapshot.state, draft: snapshot.isDraft, checks: snapshot.checksState ?? null,
      review: snapshot.reviewDecision ?? null, syncedAt: snapshot.syncedAt,
      ...(snapshot.additions !== undefined && snapshot.deletions !== undefined &&
        { linesChanged: snapshot.additions + snapshot.deletions }),
      ...(snapshot.updatedAt && { updatedAt: snapshot.updatedAt }),
      ...(snapshot.rebaseRequired && { rebaseRequired: true }),
    },
  };
  return { identity, work };
}

export function issueWork(issue: ThreadIssueKey & { displayKey: string; title: string }) {
  const host = issue.host.trim().toLowerCase();
  const scope = issue.scope.trim();
  return {
    id: jsonDigest(['issue', threadIssueKeyOf(issue)]), kind: 'issue' as const,
    scope: scope.includes('/') ? `${host}/${scope}` : displayScope(host, scope),
    key: issue.displayKey, title: issue.title,
  };
}

type SavedPullRequest = ReturnType<typeof pullRequest> & { link: ThreadPullRequestLink };
interface RepositoryLinks {
  members: Map<number, SavedPullRequest>;
  dismissed: Set<number>;
  hiddenBranches: Set<string>;
}

// T3 can save the full stack on every member. Share a thread budget across
// those copies, retaining each owner's position and its nearest neighbors.
const stackLayerBudget = 160;

function projectStack(stack: ThreadPullRequestStack, id: string, repo: RepositoryLinks, limit: number) {
  const seen = new Set<number>();
  const ambiguous = new Set<number>();
  for (const { number } of stack.layers) {
    if (seen.has(number)) ambiguous.add(number);
    seen.add(number);
  }
  const gaps: StackGap[] = [];
  const miss = (position: number, reason: StackGap['reason']) => gaps.push({ first: position, last: position, reason });
  const layers = stack.layers.flatMap(({ number, headBranch }, index) => {
    const member = repo.members.get(number);
    if (!member || ambiguous.has(number) || (member.link.stack && member.link.stack.id !== stack.id)) {
      repo.hiddenBranches.add(headBranch);
      miss(index + 1, repo.dismissed.has(number) ? 'dismissed' : member || ambiguous.has(number) ? 'unverified' : 'unlinked');
      return [];
    }
    return [{ id: member.work.id, position: index + 1 }];
  });
  const owner = layers.findIndex(layer => layer.id === id);
  if (owner < 0) return;
  const start = Math.max(0, Math.min(owner - Math.floor(limit / 2), layers.length - limit));
  const retained = layers.slice(start, start + limit);
  for (const layer of layers) if (!retained.includes(layer)) miss(layer.position, 'omitted');
  return { base: stack.base, layers: retained, partial: retained.length !== stack.layers.length,
    ...(gaps.length && { gaps: stackGaps(gaps, limit) }) };
}

function visiblePullRequests(links: SavedPullRequest[]) {
  const tombstones = links.filter(({ link }) => link.source === 'stack-dismissed');
  const dismissed = new Set(tombstones.map(({ work }) => work.id));
  const dismissedUrls = new Set(tombstones.map(({ link }) => link.url.toLowerCase()));
  const visible = new Map<string, SavedPullRequest>();
  for (const entry of links) {
    const { link, work } = entry;
    if (dismissed.has(work.id) || dismissedUrls.has(link.url.toLowerCase())) continue;
    const current = visible.get(work.id)?.work;
    if (!current || (work.snapshot && (!current.snapshot ||
      Date.parse(work.snapshot.syncedAt) > Date.parse(current.snapshot.syncedAt)))) {
      visible.set(work.id, entry);
    }
  }

  const repositories = new Map<string, RepositoryLinks>();
  for (const entry of links) {
    const { identity, work, link } = entry;
    let repo = repositories.get(identity);
    if (!repo) {
      repo = { members: new Map(), dismissed: new Set(), hiddenBranches: new Set() };
      repositories.set(identity, repo);
    }
    if (visible.get(work.id) === entry) repo.members.set(link.number, entry);
    if (!visible.has(work.id)) {
      repo.dismissed.add(link.number);
      if (link.snapshot) repo.hiddenBranches.add(link.snapshot.headBranch);
      for (const layer of link.stack?.layers ?? [])
        if (layer.number === link.number) repo.hiddenBranches.add(layer.headBranch);
    }
  }
  const entries = [...visible.values()];
  const owners = entries.filter(({ link }) => link.stack).length;
  const limit = Math.max(1, Math.floor(stackLayerBudget / Math.max(1, owners)));
  const projected = entries.map(({ work, link, identity }) => {
    const repo = repositories.get(identity)!;
    const stack = link.stack && projectStack(link.stack, work.id, repo, limit);
    return { work, snapshot: link.snapshot, stack, hiddenBranches: repo.hiddenBranches };
  });
  return projected.map(({ work, snapshot, stack, hiddenBranches }) => {
    // A visible PR's base can itself name a dismissed or unlinked layer.
    const allowed = (branch: string | undefined) =>
      !!branch && !hiddenBranches.has(branch) && Buffer.byteLength(branch) <= 1024;
    return {
      ...work,
      ...(work.linkKey && stack && allowed(stack.base) && { stack }),
      snapshot: snapshot && work.snapshot && {
        ...work.snapshot,
        ...(allowed(snapshot.headBranch) && { headBranch: snapshot.headBranch }),
        ...(allowed(snapshot.baseBranch) && { baseBranch: snapshot.baseBranch }),
      },
    };
  });
}

export function threadLinkedWork(thread: OrchestrationV2AppThreadJson): readonly LinkedWork[] {
  const links = (thread.pullRequests ?? []).map(link => ({ link, ...pullRequest(link) }));
  const byId = new Map<string, LinkedWork>(visiblePullRequests(links).map(work => [work.id, work]));
  for (const issue of thread.issues ?? []) {
    const work = issueWork(issue);
    if (!byId.has(work.id)) byId.set(work.id, work);
  }
  return [...byId.values()];
}
