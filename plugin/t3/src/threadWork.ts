import { createHash } from 'node:crypto';
import { basename, isAbsolute, resolve } from 'node:path';
import {
  threadIssueKeyOf, type ThreadIssueKey, type OrchestrationV2AppThreadJson, type ThreadLinkedPullRequest,
  type ThreadPullRequestLink,
} from '@t3tools/contracts';
import type { FeatureEvidenceWorkspace } from '@t3tools/plugin-api/feature-evidence';
import type { Checkout, LinkedWork, PullRequest } from '../../../dashboard/src/workspaces/agents/squad/model.ts';

const digest = (identity: unknown) => createHash('sha256').update(JSON.stringify(identity)).digest('hex');

export function threadCheckout(workspace: FeatureEvidenceWorkspace): Checkout | undefined {
  if (!workspace.cwd || !isAbsolute(workspace.cwd)) return undefined;
  const path = resolve(workspace.cwd);
  return {
    id: digest([workspace.scope.environmentId, path]),
    name: basename(path).slice(0, 120) || 'Project root',
    branch: workspace.branch,
  };
}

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

function pullRequest(link: ThreadPullRequestLink | ThreadLinkedPullRequest): PullRequest {
  const url = URL.parse(link.url);
  const web = url?.protocol === 'https:' || url?.protocol === 'http:' ? url : null;
  const storedHost = 'host' in link ? link.host.trim().toLowerCase() : null;
  const host = (storedHost === null || storedHost === web?.hostname ? web?.host : storedHost) ?? 'unknown';
  const repository = link.repository.trim().replace(/^\/+|\/+$/g, '');
  const segments = repository.split('/');
  const rawKey = host + '/' + segments.map(repositorySegment).join('/');
  const identity = pullRequestRepository(rawKey);
  const separator = identity.indexOf('/');
  const displayHost = identity.slice(0, separator);
  const displayRepository = identity === rawKey ? repository : identity.slice(separator + 1);
  const scope = displayScope(displayHost, displayRepository);
  const snapshot = 'snapshot' in link ? link.snapshot : null;
  return {
    id: digest(['pr', identity, link.number]),
    kind: 'pr',
    ...(host !== 'unknown' && { linkKey: { host, repository, number: link.number } }),
    scope,
    key: '#' + link.number,
    title: snapshot?.title ?? null,
    snapshot: snapshot && {
      state: snapshot.state, draft: snapshot.isDraft, checks: snapshot.checksState ?? null,
      review: snapshot.reviewDecision ?? null, syncedAt: snapshot.syncedAt,
      ...(snapshot.updatedAt && { updatedAt: snapshot.updatedAt }),
      ...(snapshot.rebaseRequired && { rebaseRequired: true }),
    },
  };
}

export function issueWork(issue: ThreadIssueKey & { displayKey: string; title: string }) {
  return {
    id: digest(['issue', threadIssueKeyOf(issue)]), kind: 'issue' as const,
    scope: displayScope(issue.host.trim().toLowerCase(), issue.scope.trim()),
    key: issue.displayKey, title: issue.title,
  };
}

export function threadLinkedWork(thread: OrchestrationV2AppThreadJson): readonly LinkedWork[] {
  const byId = new Map<string, LinkedWork>();
  const links = (thread.pullRequests ?? []).map(link => ({ link, work: pullRequest(link) }));
  const tombstones = links.filter(({ link }) => link.source === 'stack-dismissed');
  const dismissed = new Set(tombstones.map(({ work }) => work.id));
  const dismissedUrls = new Set(tombstones.map(({ link }) => link.url.toLowerCase()));
  for (const { link, work } of links) {
    if (dismissed.has(work.id) || dismissedUrls.has(link.url.toLowerCase())) continue;
    const current = byId.get(work.id);
    if (current?.kind !== 'pr' || (work.snapshot && (!current.snapshot ||
      Date.parse(work.snapshot.syncedAt) > Date.parse(current.snapshot.syncedAt)))) {
      byId.set(work.id, work);
    }
  }
  // An explicit empty array supersedes the old single-link field.
  const fallback = thread.pullRequests === undefined ? thread.linkedPullRequest : null;
  if (byId.size === 0 && fallback) {
    const work = pullRequest(fallback);
    if (!dismissed.has(work.id) && !dismissedUrls.has(fallback.url.toLowerCase())) byId.set(work.id, work);
  }
  for (const issue of thread.issues ?? []) {
    const work = issueWork(issue);
    if (!byId.has(work.id)) byId.set(work.id, work);
  }
  return [...byId.values()];
}
