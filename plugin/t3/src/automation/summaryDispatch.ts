// Who may dispatch a summary, and what happens to a claim whose holder stopped.
// plugin/t3/test/model/summaryDispatch.tla.ts checks these rules against
// processes of two checkouts that see an unbound store and crash at any point.
// The steps are lists so that the lease, the worker and the model all run them.

/** What a new lease holder does before any other work. Another checkout can have bound the store since preflight. */
export const leaseEntry = ['verify-owner', 'recover'] as const;

/** What a request passes before the transport owns it. Its sources can also change while the reservation commits. */
export const admission = ['check', 'reserve', 'check'] as const;

/** What a saved answer passes before readers see it. */
export const publication = ['check', 'publish'] as const;

/** Whether a summary store may serve this history owner. An unbound store serves anyone, who then binds it. */
export const ownerAdmits = (bound: { readonly owner: unknown } | undefined, owner: string | null) =>
  bound === undefined || bound.owner === owner;

/** Whether the queue row still holds the claim as it was read. Any change to its sources gives it a new revision. */
export const claimHolds = (row: { readonly claimId: string | null; readonly revision: number } | null | undefined,
  claim: { readonly claimId: string; readonly revision: number }) =>
  row?.claimId === claim.claimId && row.revision === claim.revision;

/**
 * What recovery makes of a claim its holder abandoned. A saved answer keeps the claim for publication. A dispatched
 * request without one may have been charged, so it waits as uncertain for an acknowledgement and is never sent again
 * on its own. Anything else is pending again.
 */
export const abandonedState = (dispatched: boolean, answered: boolean) =>
  dispatched && answered ? 'claimed' as const : dispatched ? 'uncertain' as const : 'pending' as const;
