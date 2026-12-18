import type { DeliveryInboxV1, DeliveryPullRequestV1 } from '../../contracts/generated.ts';

/** A pull request's repository number (`#741`); the provider's internal id is
 * never a display name. The number arrives with the identity read. */
export function pullRequestNumberLabel(pullRequest: DeliveryPullRequestV1): string {
  return pullRequest.identity === null ? 'number not served' : `#${pullRequest.identity.number}`;
}

/** A truncated registry contributes one omission for the unseen tail. */
export function omittedProjectsLabel(inbox: DeliveryInboxV1): string {
  const count = inbox.omitted_projects;
  const qualifier = inbox.registry_state === 'partial' ? 'At least ' : '';
  return `${qualifier}${count} project${count === 1 ? '' : 's'} omitted`;
}
