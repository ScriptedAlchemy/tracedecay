// What a context item must still match when T3 sends it. Another attempt that
// may have delivered the same message refuses it, and so does a delivery
// history that no longer reaches back far enough. The workspace and checkout
// must be the ones the item was selected from, and an item must be one that a
// fresh selection gives again. plugin/t3/tla/scoutDelivery.tla.ts checks
// selectContext and revalidate in context.ts with these rules.
import type { FeatureContextDeliveryPage, FeatureContextItem, FeatureContextRequest } from '@t3tools/plugin-api/feature-context';
import type { FeatureEvidenceWorkspace } from '@t3tools/plugin-api/feature-evidence';

type Request = Pick<FeatureContextRequest, 'messageId' | 'runId' | 'attemptId' | 'phase'>;
type Workspace = Pick<FeatureEvidenceWorkspace, 'revision' | 'cwd' | 'workspaceRoot' | 'worktreePath' | 'branch'>;
type Item = Pick<FeatureContextItem, 'localId' | 'sourceId' | 'sourceRevision' | 'text'>;
type Page = { readonly coverage: FeatureContextDeliveryPage['coverage']; readonly nextCursor: FeatureContextDeliveryPage['nextCursor']; readonly items: readonly Pick<FeatureContextDeliveryPage['items'][number], 'receipt'>[] };

/** Whether this page of the delivery history refuses another send of this contributor's context. */
const deliveredElsewhere = (page: Page, request: Request, contributorId: string) =>
  page.coverage === 'expired' || page.items.some(({ receipt }) =>
    receipt.contributorId === contributorId && receipt.messageId === request.messageId &&
    (receipt.runId !== request.runId || receipt.attemptId !== request.attemptId || receipt.phase !== request.phase) &&
    receipt.sources.length > 0 && (receipt.status === 'accepted' || receipt.status === 'uncertain'));

/** What follows a page of the delivery history. A cursor that comes back would repeat pages without reaching the end. */
export const afterPage = (page: Page, request: Request, contributorId: string, visited: { has(cursor: string): boolean }) =>
  deliveredElsewhere(page, request, contributorId) ? 'refuse' as const : page.nextCursor === null ? 'end' as const
    : visited.has(page.nextCursor) ? 'refuse' as const : 'more' as const;

export const sameWorkspace = (a: Workspace, b: Workspace) => a.revision === b.revision && a.cwd === b.cwd &&
  a.workspaceRoot === b.workspaceRoot && a.worktreePath === b.worktreePath && a.branch === b.branch;

type Identity = { readonly digest: unknown; readonly binding: unknown };
export const sameCheckout = (a: Identity, b: Identity) =>
  a.digest === b.digest && a.binding === b.binding;

export const sameItem = (a: Item, b: Item) =>
  a.localId === b.localId && a.sourceId === b.sourceId && a.sourceRevision === b.sourceRevision && a.text === b.text;
