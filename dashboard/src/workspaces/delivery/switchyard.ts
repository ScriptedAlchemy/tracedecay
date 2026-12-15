import type { DeliveryInboxPullRequestV1, DeliveryInboxV1 } from '../../contracts/generated.ts';
import { pullRequestNumberLabel } from './deliveryReading.ts';
import type { ReviewModel } from './ReviewPanels.tsx';
import { activeAttention } from './inboxFilter.ts';

export type GateSource = 'unresolved_review' | 'ci_failure';

// Both branches measure attention on the same inbox row. A clear flag is
// neither a review decision nor evidence that a check actually ran.
function gate(row: DeliveryInboxPullRequestV1, source: GateSource) {
  const item = row.attention.find((candidate) => candidate.source === source);
  const review = source === 'unresolved_review';
  const active = item?.state === 'active';
  const gap = !item || item.state === 'unavailable' || item.state === 'denied';
  const reading = !item ? 'Not served'
    : active ? (review ? 'Unresolved' : 'CI failure')
    : item.state === 'clear' ? 'No flag'
    : item.state === 'denied' ? 'Denied'
    : 'Unavailable';
  const coverage = item && item.coverage !== 'complete' && item.coverage !== item.state
    ? item.coverage : null;
  return { source, name: review ? 'Review' : 'Checks', active, gap, reading, coverage };
}

export type Gate = ReturnType<typeof gate>;

export function switchyardTracks(inbox: DeliveryInboxV1, rows: readonly DeliveryInboxPullRequestV1[]) {
  const projects = new Map(inbox.projects.map((project) => [project.project_id, project]));
  return rows.map((row) => {
    const { identity } = row.pull_request;
    const project = projects.get(row.project_id)?.label ?? row.project_id;
    const number = pullRequestNumberLabel(row.pull_request);
    const title = identity?.title ?? row.pull_request.label;
    const state = identity ? (identity.draft ? 'draft · ' : '') + identity.state : 'identity unavailable';
    const review = gate(row, 'unresolved_review');
    const checks = gate(row, 'ci_failure');
    const attention = activeAttention(row);
    const label = [
      project, number, title, state, row.state, `${attention} active`,
      ...[review, checks].map(g => [g.name, g.reading, g.coverage].filter(Boolean).join(' · ')),
    ].join(' · ');
    return { row, project, number, title, state, attention, review, checks, label };
  });
}

export type Track = ReturnType<typeof switchyardTracks>[number];

export function yardView(width: number, height: number, count: number, selected: boolean) {
  const portrait = width < 610;
  const capacity = portrait ? 1 : Math.max(1, Math.floor((height - 24) / (selected ? 178 : 113)));
  return { portrait, slots: Math.min(capacity, count) };
}

// Overview records are project-wide. A shared head admits its checks across
// PRs but never transfers a review decision to a different PR.
export function matchingEvidence(model: ReviewModel, row: DeliveryInboxPullRequestV1) {
  const threads = model.allThreads.filter(({ item, latest }) =>
    item.provider === row.pull_request.provider &&
    item.pull_request_id === row.pull_request.pull_request_id &&
    latest.repository_id === row.repository_id,
  );
  const checks = (model.checkRows ?? []).filter(({ check }) =>
    check.provider_head_commit === row.indexed_head_commit_id,
  );
  return {
    threads: threads.sort((a, b) => Number(b.latest.lifecycle === 'current') - Number(a.latest.lifecycle === 'current')),
    checks: checks.sort((a, b) => Number(b.status === 'error') - Number(a.status === 'error')),
  };
}
