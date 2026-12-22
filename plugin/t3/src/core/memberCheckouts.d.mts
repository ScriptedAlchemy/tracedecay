import type * as Effect from 'effect/Effect';

type Checkout = { readonly root: string; readonly projectId: string; readonly checkoutId: string; readonly commonDirectory: string };
export type ClosedReason = 'missing' | 'outside' | 'not-initialised' | 'unproven' | 'worktree' | 'unreadable' | 'limit' | 'bare' | 'not-listed';
/** Whether the project leaves out the checkout at a canonical path. */
export type Withheld = (path: string) => boolean;
export type MemberProof = { readonly checkout?: Checkout; readonly closed?: ClosedReason };
export type MemberRow = MemberProof & { readonly path: string; readonly kind: 'repository' | 'submodule' };

export const maxMembers: number;
export const maxFolderFiles: number;
export type CheckoutMark = { readonly id: string; readonly commit: string | null };
export function memberKey(project: string, root: string): string;
export function checkoutMark(checkout: Pick<Checkout, 'root' | 'commonDirectory'>): Effect.Effect<CheckoutMark, Error>;
export function holdsCommit(root: string, commit: string): Effect.Effect<boolean, Error>;
/** `unsure` when part of the project could not be looked through. */
export function seekCheckout(project: string, id: string): Effect.Effect<'here' | 'gone' | 'unsure', Error>;
export function proveMember(root: string, path: string): Effect.Effect<MemberProof, Error>;
export function isBare(folder: string): Effect.Effect<boolean, Error>;
export function tracksInside(root: string, directory: string): Effect.Effect<boolean, Error>;
export function submodulePaths(root: string): Effect.Effect<ReadonlySet<string>, Error>;
export function withheldCheckouts(project: string, base?: string): Effect.Effect<Withheld, Error>;
export function submoduleCheckout(root: string, steps: readonly string[], withheld: Withheld): Effect.Effect<Checkout | null, Error>;
export function dropMemberFiles(paths: Set<string>, members: ReadonlyMap<string, unknown>): void;
export function insideMember(path: string, members: ReadonlyMap<string, unknown>): boolean;
export function ownSample<File extends { readonly path: string }>(root: string, files: readonly File[], withheld: Withheld): Effect.Effect<File[], Error>;
export function checkoutMembers(root: string, withheld: Withheld, untracked?: Iterable<string>): Effect.Effect<{ readonly rows: readonly MemberRow[]; readonly partial: boolean }, Error>;
export function folderCensus(root: string, withheld: Withheld, limits?: { readonly files: number; readonly entries: number }): Effect.Effect<{ readonly files: readonly string[]; readonly limited: boolean; readonly rows: readonly MemberRow[] }, Error>;
