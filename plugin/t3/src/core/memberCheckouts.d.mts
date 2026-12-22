import type * as Effect from 'effect/Effect';

type Checkout = { readonly root: string; readonly projectId: string; readonly checkoutId: string; readonly commonDirectory: string };
export type ClosedReason = 'missing' | 'outside' | 'not-initialised' | 'unproven' | 'worktree' | 'unreadable' | 'limit';
export type MemberProof = { readonly checkout?: Checkout; readonly closed?: ClosedReason };
export type MemberRow = MemberProof & { readonly path: string; readonly kind: 'repository' | 'submodule' };

export const maxMembers: number;
export const maxFolderFiles: number;
export type CheckoutMark = { readonly id: string; readonly commit: string | null };
export function memberKey(project: string, root: string): string;
export function checkoutMark(checkout: Pick<Checkout, 'root' | 'commonDirectory'>): Effect.Effect<CheckoutMark, Error>;
export function holdsCommit(root: string, commit: string): Effect.Effect<boolean, Error>;
export function proveMember(root: string, path: string): Effect.Effect<MemberProof, Error>;
export function submodulePaths(root: string): Effect.Effect<ReadonlySet<string>, Error>;
export function submoduleCheckout(root: string, steps: readonly string[]): Effect.Effect<Checkout | null, Error>;
export function checkoutMembers(root: string, nested?: readonly string[]): Effect.Effect<{ readonly rows: readonly MemberRow[]; readonly partial: boolean }, Error>;
export function folderCensus(root: string): Effect.Effect<{ readonly files: readonly string[]; readonly limited: boolean; readonly rows: readonly MemberRow[] }, Error>;
